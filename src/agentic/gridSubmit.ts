import { randomBytes } from "node:crypto";
import type { Hex } from "viem";
import type { AgenticFence, AgenticOrder } from "./domain.js";
import type { AgenticStore } from "./store.js";
import { BankrRunner, GRID_REFUSALS, acquireBankrWriteSlot, bankrCredentialRef, bankrGridConfine, type BankrResult } from "./bankr.js";
import { BANKR_HOLD_RETRY_MS, BANKR_WRITE_SPACING_MS, BASE_CHAIN_ID } from "./base.js";
import { recordAgenticConnection } from "./execute.js";
import { GRID_SEAL_RETRY_MS, gridStepDigest, isGridShiftSkipReason, type GridDispatchProof, type GridStep } from "./grid.js";
import { checkGridArmLatest, gridShiftLatestScope, isGridArmOrder } from "./gridArmLatest.js";
import { checkGridShiftSend, clearGridCrossEvidence, type GridCrossSampler } from "./gridCrossLatest.js";
import type { GridChain } from "./slipstream.js";
import type { BaseAgenticConfig } from "./base.js";

/**
 * GRID-SPEC 19 item 4, `gridSubmit.ts`: preparation, claim and send of one grid order (7.2), the one-time permission (7.3) and the
 * answer's writes (7.4). A request leaves at most once: only an acknowledged `GRID_SEND_SQL` row grants the `fetch`, nothing is ever
 * resent, and every path that cannot prove a non-send leaves the order held for `dispose` (7.5, CORE-SPEC 7.1).
 */

export type GridSendDeps = { store: AgenticStore; runner: BankrRunner; chain: GridChain; masterKey: Buffer; base: BaseAgenticConfig;
  canClaim?: () => boolean; gridShiftLatest?: true; crossSampler?: GridCrossSampler;
  /** Test seams: the monotonic clock in nanoseconds, the pause between marker-seal attempts, the marker. Production passes none. */
  hrtime?: () => bigint; sleep?: (ms: number) => Promise<void>; marker?: () => string };
export type GridSendOutcome = "broadcast" | "sealed" | "held" | "lost" | "unclear";

const START_BUDGET_NS = 5_000_000_000n;
const stepOf = (order: AgenticOrder): GridStep => order.gridStep as GridStep;

/**
 * 7.2 step 7 (V09, W07): the marker seal after a send whose outcome this invocation cannot know, retried for at most GRID_SEAL_RETRY_MS. It
 * waits on the wallet's advisory lock (the store takes it first), so it runs after the sender's transaction committed or aborted. Zero rows:
 * the marker never committed (the 30 s sweep seals the null marker) or another writer resolved the row. A failure settles nothing.
 */
async function markerSeal(deps: GridSendDeps, key: string, marker: string, note: string): Promise<GridSendOutcome> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const until = Date.now() + GRID_SEAL_RETRY_MS;
  for (;;) {
    try { return await deps.store.sealGridOrder(key, "marker", "not-started", { note, marker }) === null ? "unclear" : "sealed"; }
    catch { if (Date.now() >= until) return "unclear"; await sleep(1_000); }
  }
}

/**
 * 7.2 steps 3 to 7 for an order whose plan is written (step 2). The fence is the lane's, held for the whole call and renewed before the grant.
 * Returns what became of the order; the row itself is the record.
 */
export async function gridSendOrder(deps: GridSendDeps, order: AgenticOrder, fence: AgenticFence): Promise<GridSendOutcome> {
  try { return await sendGridOrder(deps, order, fence); }
  finally { await deps.crossSampler?.stop(); }
}

async function sendGridOrder(deps: GridSendDeps, order: AgenticOrder, fence: AgenticFence): Promise<GridSendOutcome> {
  const { store } = deps, key = order.idempotencyKey, step = stepOf(order);
  const digest = order.gridDigest ?? "";
  const clearCross = async (): Promise<void> => {
    if (deps.crossSampler === undefined) return;
    try { await clearGridCrossEvidence(store, order.agentId, await store.gridOpenPositions(order.agentId), await store.now()); }
    catch { /* Clearing evidence cannot grant a send. */ }
  };
  const refuseBeforeClaim = async (note: string, disposition: "refused" | "not-started"): Promise<GridSendOutcome> => {
    await deps.crossSampler?.stop();
    if (deps.crossSampler?.priceReturned()) {
      await clearCross();
      note = "grid-price-returned";
      disposition = "not-started";
    }
    return await store.sealGridOrder(key, "prepare", disposition, { note, digest }) === null ? "lost" : "sealed";
  };
  // Step 3: the adapter's confinement, before the claim; a refusal seals with the digest-qualified CAS (only this builder wrote the plan).
  if (digest !== gridStepDigest(step)) return refuseBeforeClaim("grid-plan-integrity", "refused");
  const confined = await bankrGridConfine({ store, chain: deps.chain }, order);
  if (!confined.ok) {
    console.error("grid_confinement_refused", key, confined.reason);
    return refuseBeforeClaim(deps.crossSampler === undefined ? `grid-confine:${confined.reason}` : "grid-safety-check", "refused");
  }
  const wallet = await store.byAgent(order.agentId);
  if (wallet === null || wallet.sessionCiphertext === null) return refuseBeforeClaim("grid-no-key", "not-started");
  if (deps.crossSampler?.priceReturned()) return refuseBeforeClaim("grid-price-returned", "not-started");
  const command = await deps.runner.prepare(["wallet", "submit", "--to", confined.to, "--data", confined.data, "--description", confined.description, "--chain", String(BASE_CHAIN_ID)],
    bankrCredentialRef(wallet, deps.masterKey));
  const hrtime = deps.hrtime ?? (() => process.hrtime.bigint());
  try {
    // Step 4: the write-slot grant (at most BANKR_WRITE_WAIT_MS), then the fence renewed; the claim enforces the grant's expiry.
    const grant = await acquireBankrWriteSlot(store);
    if (grant === null) return refuseBeforeClaim("BANKR_WRITE_BUSY", "not-started");
    const renewed = await store.renewFence(fence);
    if (renewed === null) return refuseBeforeClaim("agentic_wallet_busy", "not-started");
    if (deps.canClaim?.() === false) return refuseBeforeClaim("grid-sender-stopped", "not-started");
    if (deps.crossSampler?.priceReturned()) return refuseBeforeClaim("grid-price-returned", "not-started");
    // Step 5 (U11): the monotonic origin before awaiting the claim.
    const origin = hrtime();
    const late = (): boolean => hrtime() - origin > START_BUDGET_NS;
    const claimed = await store.claimGridOrder(key, renewed, grant, digest, deps.gridShiftLatest);
    if (claimed === null) return refuseBeforeClaim("GRID_CLAIM_REFUSED", "not-started");
    const scoped = { note: "spawn-late", claimant: renewed.holder, fenceToken: renewed.token };
    const refuseAfterClaim = async (note: string): Promise<GridSendOutcome> => {
      await deps.crossSampler?.stop();
      if (deps.crossSampler?.priceReturned()) note = "grid-price-returned";
      if (isGridShiftSkipReason(note)) await clearCross();
      return await store.sealGridOrder(key, "late", "not-started", { ...scoped, note }) === null ? "lost" : "sealed";
    };
    if (late()) return refuseAfterClaim("spawn-late");
    // Step 6: integrity, the prepared target, calldata and digest equal the claimed plan's.
    const claimedStep = stepOf(claimed);
    if (claimed.gridDigest !== digest || claimedStep.to !== confined.to || claimedStep.data !== confined.data || gridStepDigest(claimedStep) !== digest) {
      return refuseAfterClaim(deps.crossSampler === undefined ? "grid-integrity" : "grid-safety-check");
    }
    // Check dependencies after waiting for a write slot. The send CAS also checks the durable witness states under the wallet lock.
    const latest = await checkGridArmLatest(store, deps.chain, order.agentId);
    const shiftLatest = deps.gridShiftLatest === true && gridShiftLatestScope(claimed) !== undefined;
    if (latest !== "clear" && !(latest === "canonical-pending" && (isGridArmOrder(claimed) || shiftLatest))) {
      return refuseAfterClaim(deps.crossSampler === undefined ? "grid-reorg" : "grid-safety-check");
    }
    let proof: GridDispatchProof | undefined;
    if (shiftLatest) {
      const validation = await checkGridShiftSend({ store, chain: deps.chain }, claimed, deps.crossSampler);
      if (!validation.ok) return refuseAfterClaim(validation.reason);
      proof = validation.proof;
    }
    if (deps.canClaim?.() === false) return refuseAfterClaim("grid-sender-stopped");
    // Step 7: the start budget again, then the one-time permission.
    if (late()) return refuseAfterClaim("spawn-late");
    const marker = deps.marker?.() ?? randomBytes(16).toString("hex");
    let sent: AgenticOrder | null;
    try { sent = await store.sendGridOrder(key, renewed.holder, renewed.token, marker, digest, deps.gridShiftLatest, proof); }
    catch { return markerSeal(deps, key, marker, "grid-send-unclear"); }
    // Zero rows (U02): nothing is fetched; a lost permission never seals the winner.
    if (sent === null) {
      if (proof !== undefined && await store.now() > proof.validThroughMs) return refuseAfterClaim("grid-cross-unavailable");
      return "lost";
    }
    if (proof !== undefined) {
      let now: number;
      try { now = await store.now(); } catch { return markerSeal(deps, key, marker, "grid-cross-unavailable"); }
      if (now < proof.checkedAtMs || now > proof.validThroughMs) {
        await clearCross();
        return markerSeal(deps, key, marker, "grid-cross-unavailable");
      }
    }
    if (late()) return markerSeal(deps, key, marker, "spawn-late");
    if (deps.canClaim?.() === false) return markerSeal(deps, key, marker, "grid-sender-stopped");
    const result: BankrResult = await command.start();
    // U13: `fetch` never invoked in this live call is a proven local non-send.
    if (result.kind === "not-started") return markerSeal(deps, key, marker, "grid-not-invoked");
    await recordAgenticConnection(store, order.agentId, result, deps.base);
    return await recordGridAnswer(deps, key, marker, result);
  } finally { await command.close(); }
}

/** 7.4: the answer's class written in one transaction each: broadcast binds the hash; not-sent, refused and validation seal with their cooldowns; anything else is held. */
async function recordGridAnswer(deps: GridSendDeps, key: string, marker: string, result: BankrResult): Promise<GridSendOutcome> {
  const { store } = deps, cls = result.meta?.cls;
  if (result.kind === "ok" && cls === "broadcast") {
    const hash = (result.data as { transactionHash?: unknown }).transactionHash;
    if (typeof hash !== "string" || !/^0x[0-9a-f]{64}$/u.test(hash)) return await store.holdGridOrder(key, "no-response", { unknown: true, when: "marker", marker }) === null ? "unclear" : "held";
    const bound = await store.recordGridBroadcast(key, marker, hash as Hex);
    if (bound === "hash-taken") return await store.holdGridOrder(key, "chain-verification", { unknown: true, when: "marker", marker }) === null ? "unclear" : "held";
    return bound === null ? "unclear" : "broadcast";
  }
  if (result.kind === "cli-error" && cls === "not-sent") {
    return await store.sealGridOrder(key, "answer", "not-sent", { marker, note: "bankr:429", cooldownMs: BANKR_WRITE_SPACING_MS, response: "rejected" }) === null ? "unclear" : "sealed";
  }
  if (result.kind === "cli-error" && cls === "refused") {
    const row = GRID_REFUSALS.find(r => r.name === result.name);
    // U14: every refusal row writes next_write_at = dbnow + 300,000 in the same transaction as the seal, in every wallet state.
    return await store.sealGridOrder(key, "answer", "refused", { marker, note: `bankr:${result.code}:${result.name}`, cooldownMs: BANKR_HOLD_RETRY_MS, hold: row?.hold ?? null,
      response: "rejected" }) === null ? "unclear" : "sealed";
  }
  if (result.kind === "cli-error" && cls === "validation") {
    console.error("grid_invalid_body", key);
    return await store.sealGridOrder(key, "answer", "validation", { marker, note: "bankr:400:validation", cooldownMs: BANKR_WRITE_SPACING_MS, response: "rejected" }) === null ? "unclear" : "sealed";
  }
  return await store.holdGridOrder(key, "no-response", { unknown: true, when: "marker", marker }) === null ? "unclear" : "held";
}
