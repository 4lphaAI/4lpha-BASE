import type { Address, Hex } from "viem";
import type { AgenticTradeWorkerDeps } from "./worker.js";
import type { TradeRequest } from "../http/wire.js";
import type { TradePositionStore } from "../store/tradePositions.js";
import type { AgenticFence, AgenticOrder, AgenticWallet } from "./domain.js";
import type { AgenticStore } from "./store.js";
import type { AgenticInstanceManager } from "./instances.js";
import type { AgenticExecutionDeps } from "./execute.js";
import { BankrRunner, checkGridCloseDispositions } from "./bankr.js";
import { bankrDcaQuote } from "./rfq.js";
import { dcaMinOut } from "./dca.js";
import { BASE_USDC, baseToLane, baseToRaw, type BaseAgenticConfig } from "./base.js";
import { GRID_LATEST_SAMPLE_MS, GRID_MIN_MINUTES_BETWEEN_EXITS, GRID_RAILS, gridArmAmounts, gridArmDecisionId, gridArmQuoteCheck, gridBuildApprove, gridBuildArm,
  gridBuildClose, gridBuildShift, gridClearLatestEvidence, gridDecide, gridDecisionWitness, gridEvidenceDigest, gridEvidenceStep, gridFunded, gridLatestEvidenceStep, gridLatestFresh,
  gridLatestObservation, gridLatestScope, gridOrderKey, gridRails, gridReading, gridShapeOf, gridStepDigest, isGridKind, type GridApproveStep, type GridBalances,
  type GridDecisionRecord, type GridHoldCode, type GridLatestHead, type GridOrderKind, type GridPin, type GridRun, type GridRung, type GridShape, type GridShiftSkipReason, type GridStep } from "./grid.js";
import { clearGridCrossEvidence, gridCrossPairCanonical, gridCrossPosition, startGridCrossSampler, type GridCrossSampler } from "./gridCrossLatest.js";
import { gridSendOrder } from "./gridSubmit.js";
import { checkGridArmLatest, gridInventoryBlockedBy, gridShiftLatestScope, isGridAcceptedBroadcast, isGridArmOrder, isGridArmSwap, type GridArmLatestStatus } from "./gridArmLatest.js";
import { gridArmSwapAnswerHash } from "./resolve.js";
import { completeGridVerdict, gridBurnProven, gridDeadlineBearing, gridHashlessCandidates, gridInventoryUpdates, gridStepIds, verifyGridOrder, type GridInventoryRead } from "./gridResolve.js";
import { GRID_USDC as GRID_USDC_TOKEN, readGridAllowance, readGridBalance, readGridPool, readGridPoolPins, readGridPosition, readGridSlot0, type GridChain, type GridPositionRead } from "./slipstream.js";

/**
 * GRID-SPEC 19 item 5, `gridLane.ts`: `runAgenticGridStep`, run by `runAgenticCycle` after the generic resolver loop and before the ending
 * stage, for grid rows in `bound`, `ending` and `ended`, under the wallet fence (6.1): close requests, the recovery sweep, resolution and
 * reconciliation, then (sending modes only) the stranded rule, the close path, the arm path, or observe, evaluate and dispatch.
 */

export type GridLaneDeps = { store: AgenticStore; positions: TradePositionStore; instance: AgenticInstanceManager; worker: AgenticTradeWorkerDeps; execution: AgenticExecutionDeps;
  runner: BankrRunner; gridChain: GridChain; masterKey: Buffer; base: BaseAgenticConfig; gridEnabled: boolean };
export type GridLaneOptions = { dryRun?: boolean; reconciliationOnly?: boolean; cmcOnly?: boolean; gridArmLatest?: true; openingOnly?: boolean;
  gridShiftLatest?: true; shiftOnly?: boolean; onOpeningProgress?: (canContinue: boolean) => void; onShiftProgress?: (delayMs?: number) => void };

const ALLOW = { async evaluate() { return { verdict: "allow" as const, reasons: [] }; } };
const WALLET_HOLDS: ReadonlySet<string> = new Set(["contract-calls-off", "restricted-key", "gas-low", "daily-limit", "wallet-paused", "region-unverified"]);
const GRID_FAST_RECEIPT_WAIT_MS = 90_000;
const stepOf = (o: AgenticOrder): GridStep | null => typeof o.gridStep === "object" && o.gridStep !== null ? o.gridStep as GridStep : null;
const openingBroadcast = (o: AgenticOrder): boolean => o.outcome === "open" && (isGridArmSwap(o) ? gridArmSwapAnswerHash(o) !== null
  : isGridArmOrder(o) && o.txHash !== null && o.response === "accepted" && o.holdReason === null);
function shiftBroadcast(order: AgenticOrder, now: number): boolean {
  return gridShiftLatestScope(order) !== undefined && isGridAcceptedBroadcast(order) && order.requestStartedAt != null
    && now - order.requestStartedAt < GRID_FAST_RECEIPT_WAIT_MS;
}

type Ctx = { deps: GridLaneDeps; row: AgenticWallet; agentId: string; W: Address; shape: GridShape; fence: AgenticFence; now: number; code: GridHoldCode | GridShiftSkipReason | null;
  options: GridLaneOptions; openingProgress: boolean; openingBlocked: boolean; shiftProgress: boolean; shiftBlocked: boolean; shiftDelayMs?: number };

/**
 * The lane's code of this cycle, written as the agent's run row (the public view reads the newest), the DCA lane's precedent.
 * GRID-DETAIL-HOTFIX H5: only when it differs from the newest row's, so a waiting grid no longer writes a row every cycle (the
 * schedule lane's rule, `trade/worker.ts`); the page's run log is the grid's orders, not these rows.
 */
async function note(ctx: Ctx, dryRun: boolean): Promise<void> {
  if (ctx.code === null) return;
  try {
    const [latest] = await ctx.deps.positions.listRuns(ctx.W, ctx.agentId, 1);
    if (latest !== undefined && latest.dryRun === dryRun && latest.reason === ctx.code) return;
    await ctx.deps.positions.insertRun({ agentId: ctx.agentId, ownerAddress: ctx.W, dryRun, reason: ctx.code, events: [] });
  } catch { console.error("grid_note_failed"); }
}

export async function runAgenticGridStep(deps: GridLaneDeps, row: AgenticWallet, options: GridLaneOptions = {}): Promise<AgenticWallet> {
  if (row.agentId === null || row.walletAddress === null || row.hireParams === null || row.hireFacts === null) return row;
  const shape = gridShapeOf(row.hireParams.settings);
  if (shape === null) return row;
  const noSend = options.dryRun === true || options.reconciliationOnly === true || options.cmcOnly === true || deps.execution.gateRunId !== undefined;
  const fast = options.openingOnly === true || options.shiftOnly === true;
  if (fast && (noSend || (options.openingOnly ? !options.gridArmLatest : !options.gridShiftLatest) || !deps.instance.canClaim)) return row;
  const now = await deps.store.now();
  // T05: a fence replacement by the grid lane takes the wallet's advisory lock, so it is ordered with every send.
  const fence = await deps.store.acquireGridFence(row.walletAddress, deps.instance.row.instanceId);
  if (fence === null) return row;
  const ctx: Ctx = { deps, row, agentId: row.agentId, W: row.walletAddress, shape, fence, now, code: null,
    options, openingProgress: false, openingBlocked: false, shiftProgress: false, shiftBlocked: false };
  try {
    // 1. Close requests first: at entry_cutoff_ms the term-end request (the wallet stays `bound` until hireEndMs). Written also once the
    // wallet is `ending` (a worker that first runs after hireEndMs, when `leaveBound` already moved it), so no armed run is ever left open;
    // the request is idempotent, keeps the first cause and never moves `closed` or `stranded`.
    if (fast) {
      const [wallet, run] = await Promise.all([deps.store.getWallet(row.pairingId), deps.store.gridRun(ctx.agentId)]);
      const phase = options.openingOnly ? "arming" : "armed";
      if (wallet === null || run?.phase !== phase || run.revokedAt !== null || !await canArm(ctx, wallet)) return wallet ?? row;
    } else if (!noSend && (row.state === "bound" || row.state === "ending") && row.entryCutoffMs !== null && ctx.now >= row.entryCutoffMs) {
      const run = await deps.store.gridRun(ctx.agentId);
      if (run === null || run.phase === "arming" || run.phase === "armed") await deps.store.requestGridClose(ctx.agentId, ctx.W, "term-end");
    }
    // 2. The recovery sweep (7.5).
    if (!fast) await sweep(ctx);
    // 3. Resolve open grid orders (7.6) and reconcile positions (7.9).
    let latest = await checkGridArmLatest(deps.store, deps.gridChain, ctx.agentId);
    if (await resolveOpen(ctx, latest)) latest = await checkGridArmLatest(deps.store, deps.gridChain, ctx.agentId);
    // Hotfix 2026-12-02: a pending shift or refill witness alone no longer suspends the inventory (`gridInventoryBlockedBy`).
    if (!fast && (latest === "clear" || latest === "canonical-pending"
      && !(await deps.store.gridArmLatestOrders(ctx.agentId, true)).some(gridInventoryBlockedBy))) await reconcile(ctx);
    if (noSend) return await deps.store.getWallet(row.pairingId) ?? row;
    await renew(ctx);
    await act(ctx, latest);
    await note(ctx, false);
    return await deps.store.getWallet(row.pairingId) ?? row;
  } catch (error) {
    ctx.shiftBlocked = true;
    console.error("grid_lane_failed", error instanceof Error ? error.message.slice(0, 80) : "unknown");
    return row;
  } finally {
    await deps.store.releaseFence(ctx.fence);
    options.onOpeningProgress?.(ctx.openingProgress && !ctx.openingBlocked);
    if (ctx.shiftProgress && !ctx.shiftBlocked) options.onShiftProgress?.(ctx.shiftDelayMs);
  }
}

async function canArm(ctx: Ctx, wallet: AgenticWallet): Promise<boolean> {
  return ctx.deps.gridEnabled && ctx.deps.instance.canClaim && wallet.state === "bound" && wallet.settingsHold === null && wallet.entriesStopped === null
    && wallet.probe?.firstUAtMs == null && wallet.entryCutoffMs !== null && await ctx.deps.store.now() + 5_000 < wallet.entryCutoffMs
    && !await ctx.deps.store.agentBlocked(ctx.agentId, ctx.W);
}

async function renew(ctx: Ctx): Promise<void> {
  const renewed = await ctx.deps.store.renewFence(ctx.fence);
  if (renewed === null) throw new Error("grid-fence-lost");
  ctx.fence = renewed;
}
const gridOrders = async (ctx: Ctx): Promise<AgenticOrder[]> => (await ctx.deps.store.orders(ctx.W)).filter(o => o.agentId === ctx.agentId && isGridKind(o.kind))
  .sort((a, b) => a.createdAt - b.createdAt || a.idempotencyKey.localeCompare(b.idempotencyKey));

/** 7.5: conditional writes with the journal: stale unclaimed (60 s) and spawned with a null marker (30 s) sealed `not-started`; a started request with no answer after 90 s held unknown. */
async function sweep(ctx: Ctx): Promise<void> {
  const { store } = ctx.deps;
  for (const o of (await gridOrders(ctx)).filter(o => o.outcome === "open")) {
    if (o.dispatch === "unclaimed" && o.createdAt < ctx.now - 60_000) await store.sealGridOrder(o.idempotencyKey, "sweep-unclaimed", "not-started", { note: "sweep-unclaimed" });
    else if (o.dispatch === "spawned" && o.gridSendMarker == null && o.requestStartedAt == null && o.claimedAt !== null && o.claimedAt < ctx.now - 30_000) {
      await store.sealGridOrder(o.idempotencyKey, "sweep-spawned", "not-started", { note: "sweep-spawned" });
    } else if (o.dispatch === "spawned" && o.gridSendMarker != null && o.response === null && o.txHash === null && o.requestStartedAt != null && o.requestStartedAt < ctx.now - 90_000) {
      await store.holdGridOrder(o.idempotencyKey, "no-response", { unknown: true, when: "sweep" });
    }
  }
}

/** 7.6: every open grid order with a returned hash is verified from it; a hashless held order with a deadline only after `finalized` passes it, by a unique candidate. */
async function resolveOpen(ctx: Ctx, latest: GridArmLatestStatus): Promise<boolean> {
  const { store } = ctx.deps, v = { store, chain: ctx.deps.gridChain };
  const dependenciesCanonical = latest === "clear" || latest === "canonical-pending";
  const { gridArmLatest, gridShiftLatest, openingOnly, shiftOnly } = ctx.options;
  if ((openingOnly || shiftOnly) && !dependenciesCanonical) return false;
  let wroteWitness = false;
  // A verdict hold (`chain-verification`) never changes by time or retries (BSC I5): only `dispose` moves it.
  for (const o of await store.gridOpenOrders(ctx.agentId)) {
    if (o.requestStartedAt == null || o.holdReason === "chain-verification") continue;
    const step = stepOf(o);
    if (step === null) continue;
    if (openingOnly && !openingBroadcast(o) || shiftOnly && !shiftBroadcast(o, ctx.now)) continue;
    const shift = gridShiftLatest === true && dependenciesCanonical && gridShiftLatestScope(o) !== undefined && isGridAcceptedBroadcast(o);
    let hash: Hex | null = o.txHash;
    if (hash === null) {
      // Hashless (U05, V05, W03, X03): an approve or a collect-only close is released only by its own returned hash (D20); never here.
      if (o.gridDisposition !== "unknown" || !gridDeadlineBearing(step) || step.deadline === null) continue;
      let finTs: bigint;
      try { finTs = (await ctx.deps.gridChain.header("finalized")).timestamp; } catch { continue; }
      if (finTs <= BigInt(step.deadline)) continue;
      const candidates = await gridHashlessCandidates(v, o);
      if (candidates === null || candidates.length !== 1) continue;
      hash = candidates[0]!.hash;
    }
    const opening = gridArmLatest === true && dependenciesCanonical && openingBroadcast(o);
    const mode = opening ? openingOnly ? "opening-latest-only" : "opening-latest" : shift ? shiftOnly ? "shift-latest-only" : "shift-latest" : "finalized";
    let verdict = await verifyGridOrder(v, o, hash, mode);
    if ((opening || shift) && (verdict.kind === "hold" || verdict.kind === "refuse" || verdict.kind === "wait" && verdict.finalizedOnly === true)) {
      if (openingOnly) ctx.openingBlocked = true;
      if (shift) ctx.shiftBlocked = true;
      if (openingOnly || shiftOnly) continue;
      verdict = await verifyGridOrder(v, o, hash);
    }
    if (verdict.kind === "wait") continue;
    if (verdict.kind === "hold" || verdict.kind === "refuse") { await store.holdGridOrder(o.idempotencyKey, "chain-verification", { unknown: false, when: "any" }); continue; }
    const done = await completeGridVerdict(v, o, verdict);
    if (done === "hash-taken") {
      if (shift) ctx.shiftBlocked = true;
      if (!openingOnly && !shiftOnly) await store.holdGridOrder(o.idempotencyKey, "chain-verification", { unknown: false, when: "any" });
    } else if (done !== null && verdict.gridArmLatest !== undefined) wroteWitness = true;
  }
  return wroteWitness;
}

/** 7.9: one inventory pass at the finalized head, every `open` and `residual` row read by hash; rows named by an unresolved order are left to it (W02). */
async function reconcile(ctx: Ctx): Promise<void> {
  const { store, gridChain } = ctx.deps;
  const rows = (await store.gridRungs(ctx.agentId)).filter(r => r.state === "open" || r.state === "residual");
  if (rows.length === 0) return;
  let F: { number: bigint; hash: Hex };
  try { F = await gridChain.header("finalized"); } catch { return; }
  const orders = await store.orders(ctx.W);
  const protectedIds = new Set(orders.filter(o => o.agentId === ctx.agentId && isGridKind(o.kind) && o.outcome === "open").flatMap(o => gridStepIds(stepOf(o), o.gridDecision)));
  const reads = new Map<string, GridInventoryRead>();
  for (const r of rows) {
    if (protectedIds.has(r.tokenId)) continue;
    try {
      const read = await readGridPosition(gridChain, BigInt(r.tokenId), F.hash);
      reads.set(r.tokenId, read.kind === "absent" ? (await gridBurnProven(gridChain, ctx.W, r.tokenId, r.openedBlock, F.number) ? { kind: "burned" } : { kind: "failed" }) : read);
    } catch { reads.set(r.tokenId, { kind: "failed" }); }
  }
  const run = await store.gridRun(ctx.agentId);
  const exitedKinds = new Map(orders.filter(o => o.agentId === ctx.agentId).map(o => [o.idempotencyKey, o.kind] as const));
  await store.applyGridInventory(ctx.agentId, { number: Number(F.number), hash: F.hash }, gridInventoryUpdates(rows, reads, ctx.W, run?.closeCause ?? null, exitedKinds, protectedIds));
}

/** 6.1 steps 4 and 5. */
async function act(ctx: Ctx, latest: GridArmLatestStatus): Promise<void> {
  const { store } = ctx.deps;
  const wallet = await store.getWallet(ctx.row.pairingId) ?? ctx.row;
  const orders = ctx.options.shiftOnly ? await store.gridOpenOrders(ctx.agentId) : await store.orders(ctx.W);
  const grid = orders.filter(o => o.agentId === ctx.agentId && isGridKind(o.kind) && o.outcome === "open");
  const armSwapOpen = orders.find(o => o.agentId === ctx.agentId && isGridArmSwap(o) && o.outcome === "open");
  let run = await store.gridRun(ctx.agentId);
  const latestArmed = ctx.options.gridShiftLatest === true && run?.phase === "armed";
  const eligibleArmed = latestArmed && run?.revokedAt === null && await canArm(ctx, wallet);
  if (ctx.options.shiftOnly && !eligibleArmed) return;
  if (latest === "orphaned" || latest === "wait" || latest === "canonical-pending" && run?.phase !== "arming" && !latestArmed) {
    ctx.code = latest === "canonical-pending" ? "grid-waiting" : "grid-reorg";
    ctx.openingProgress = latest === "wait" && run?.phase === "arming" && await canArm(ctx, wallet);
    ctx.shiftProgress = latest === "wait" && eligibleArmed && (grid.length === 0 || grid.some(order => shiftBroadcast(order, ctx.now)));
    return;
  }
  if (ctx.shiftBlocked) return;
  if (ctx.options.openingOnly && eligibleArmed) { ctx.shiftProgress = true; return; }
  if (ctx.openingBlocked || ctx.options.openingOnly && (run?.phase !== "arming" || run.revokedAt !== null || !await canArm(ctx, wallet))) return;
  // 4. A grid motion or the arm swap open or held stops this step; a held approve stops motions only.
  const motion = grid.find(o => o.kind !== "grid-approve");
  if (motion !== undefined || armSwapOpen !== undefined) {
    ctx.openingProgress = run?.phase === "arming" && grid.concat(armSwapOpen === undefined ? [] : [armSwapOpen]).some(openingBroadcast);
    ctx.shiftProgress = eligibleArmed && motion !== undefined && shiftBroadcast(motion, ctx.now);
    ctx.code = motion?.holdReason != null ? "held" : run?.phase === "closing" ? "closing" : "grid-waiting";
    return;
  }
  const heldApprove = grid.some(o => o.kind === "grid-approve" && o.holdReason !== null), openApprove = grid.some(o => o.kind === "grid-approve" && o.holdReason === null);
  // 5. A confirmed revocation: nothing is built; once nothing but a held approve is open, the run is `stranded` (9.3).
  if (run?.revokedAt != null) {
    if (!openApprove) await store.setGridPhase(ctx.agentId, ["arming", "armed", "closing"], "stranded");
    ctx.code = "stranded"; return;
  }
  if (run?.phase === "closed" || run?.phase === "stranded") { ctx.code = run.phase === "stranded" ? "stranded" : heldApprove ? "approval-unresolved" : null; return; }
  if (run?.phase === "closing") { await closePath(ctx, run, openApprove); return; }
  if (openApprove) {
    // Audit M7(a), 6.1 step 4: an open approve stops motions only; an armed run keeps observing (evidence only, no dispatch), so a cross
    // seen while an approve waits for finality is ready when it resolves.
    if (!latestArmed && run?.phase === "armed" && wallet.state === "bound" && ctx.deps.gridEnabled) await observe(ctx);
    ctx.openingProgress = run?.phase === "arming" && grid.some(openingBroadcast);
    ctx.shiftProgress = eligibleArmed && !heldApprove && grid.some(order => shiftBroadcast(order, ctx.now));
    ctx.code = "grid-waiting"; return;
  }
  if (wallet.state !== "bound") return;
  if (wallet.settingsHold !== null) { ctx.code = WALLET_HOLDS.has(wallet.settingsHold.code) ? wallet.settingsHold.code as GridHoldCode : "held"; return; }
  if (wallet.entriesStopped !== null) { ctx.code = "entries-stopped"; return; }
  // 4.5: with the flag off no arm or shift starts (recovery, resolution, the close and the ending ran above).
  if (!ctx.deps.gridEnabled) { ctx.code = "grid-waiting"; return; }
  if (run === null) run = await store.ensureGridRun(ctx.agentId, ctx.W);
  if (run.phase === "arming") { if (await canArm(ctx, wallet)) await armPath(ctx, run, heldApprove); return; }
  if (heldApprove) { ctx.code = "approval-unresolved"; return; }
  if (run.phase === "armed") {
    if (latestArmed && !eligibleArmed) return;
    ctx.shiftProgress = eligibleArmed;
    await armedPath(ctx, run, orders);
  }
}

/* ---- Pinning (6.4 T07) ---- */

async function pin(ctx: Ctx, observeLatest = false): Promise<(GridPin & { latestReadAtMs?: number }) | null> {
  const chain = ctx.deps.gridChain;
  try {
    const [current, fin] = await Promise.all([chain.header("latest").then(async latest => ({ latest,
      ...(observeLatest ? { latestReadAtMs: await ctx.deps.store.now() } : {}) })), chain.header("finalized")]);
    const { latest, latestReadAtMs } = current;
    const [nonceLatest, nonceFin] = await Promise.all([chain.nonceAt(ctx.W, latest.hash), chain.nonceAt(ctx.W, fin.hash)]);
    return { latest: { number: latest.number, hash: latest.hash, timestamp: latest.timestamp }, fin: { number: fin.number, hash: fin.hash }, nonceLatest, nonceFin,
      ...(latestReadAtMs === undefined ? {} : { latestReadAtMs }) };
  } catch { return null; }
}
/** The wallet's USDC, stock and ETH at one block by hash; either token failing makes both unread (6.3 Reads). */
async function balancesAt(ctx: Ctx, hash: Hex): Promise<GridBalances | null> {
  try {
    const [usdc, stock, eth] = await Promise.all([readGridBalance(ctx.deps.gridChain, GRID_USDC_TOKEN, ctx.W, hash), readGridBalance(ctx.deps.gridChain, ctx.shape.stock, ctx.W, hash),
      ctx.deps.gridChain.balanceAt(ctx.W, hash)]);
    return { usdc, stock, eth };
  } catch { return null; }
}
const anchorsOf = (step: GridStep) => ({ anchorBlock: step.anchor.block, anchorHash: step.anchor.hash, finAnchorBlock: step.fin.block, finAnchorHash: step.fin.hash,
  finAnchorNonce: step.fin.nonce, walletNoncePre: step.nonceLatest });

/** 5.1, 7.2 steps 1 and 2: the order inserted with its decision; the build at the pin; a refusal sealed only while the plan is null; the plan written once. */
async function insertAndBuild(ctx: Ctx, kind: GridOrderKind, decision: unknown,
  build: () => Promise<{ kind: "plan"; step: GridStep } | { kind: "refuse"; code: GridHoldCode | GridShiftSkipReason }>, crossSampler?: GridCrossSampler): Promise<void> {
  const { store } = ctx.deps;
  const now = await store.now();
  const latestShiftAttempt = ctx.options.gridShiftLatest === true && (kind === "grid-shift" || kind === "grid-approve"
    && (decision as { cause?: unknown } | null)?.cause === "refill");
  if (latestShiftAttempt) ctx.shiftBlocked = true;
  // U14: while the wallet cools down after a refusal every grid claim refuses, so no order is inserted only to be sealed.
  if (await store.gridWalletCooling(ctx.W, now)) { ctx.code ??= "grid-waiting"; return; }
  const key = gridOrderKey(ctx.agentId, kind, await store.countGridOrders(ctx.agentId, kind) + 1);
  const order: AgenticOrder = { idempotencyKey: key, kind, walletAddress: ctx.W, agentId: ctx.agentId, decisionId: key, side: null, fromToken: null, toToken: null, amountAtomic: null,
    intendedRaw: null, fromQty: null, minOutAtomic: null, binanceQuoteOutAtomic: null, slippagePct: null, multiplierPre: null, multiplierUsed: null, listSnapshot: null, operationId: null,
    walletNoncePre: null, quoteAt: null, dispatch: "unclaimed", claimedAt: null, claimant: null, fenceToken: null, claimDeadline: null, response: null, cliResult: null,
    returnedOrderId: null, listedOrderId: null, txHash: null, approveTxHash: null, outcome: "open", holdReason: null, evidence: null, fillCheck: "none", createdAt: now, updatedAt: now,
    gridDecision: decision, gridStep: null, gridDigest: null, anchorBlock: null, anchorHash: null, finAnchorBlock: null, finAnchorHash: null, finAnchorNonce: null,
    requestStartedAt: null, gridSendMarker: null, gridDisposition: null };
  if (!await store.insertGridOrder(order, { idempotencyKey: key, agentId: ctx.agentId, ownerAddress: ctx.W, kind: "execute", decisionId: key, externalRef: {}, nativeSpendWei: 0n })) {
    ctx.code = "grid-waiting"; return;
  }
  let built = await build();
  if (crossSampler !== undefined && (built.kind === "refuse" || crossSampler.priceReturned())) {
    await crossSampler.stop();
    if (crossSampler.priceReturned()) built = { kind: "refuse", code: "grid-price-returned" };
    try { await clearGridCrossEvidence(store, ctx.agentId, await store.gridOpenPositions(ctx.agentId), await store.now()); }
    catch { /* The attempt still seals without issuing a request. */ }
  }
  if (built.kind === "refuse") {
    ctx.code = built.code;
    await store.sealGridOrder(key, "build", "refused", { note: built.code });
    return;
  }
  const written = await store.writeGridStep(key, built.step, gridStepDigest(built.step), anchorsOf(built.step));
  if (written === null) { ctx.code = "grid-waiting"; return; }
  await renew(ctx);
  const outcome = await gridSendOrder({ store, runner: ctx.deps.runner, chain: ctx.deps.gridChain, masterKey: ctx.deps.masterKey, base: ctx.deps.base,
    canClaim: () => ctx.deps.instance.canClaim, ...(ctx.options.gridShiftLatest ? { gridShiftLatest: true } : {}),
    ...(crossSampler === undefined ? {} : { crossSampler }) }, written, ctx.fence);
  if (outcome === "broadcast" && isGridArmOrder(written)) ctx.openingProgress = true;
  if (outcome === "broadcast" && latestShiftAttempt) ctx.shiftBlocked = false;
  if (outcome === "held" || outcome === "unclear") ctx.code = "held";
}

/* ---- The arm (6.2) ---- */

async function armPath(ctx: Ctx, run: GridRun, heldApprove: boolean): Promise<void> {
  const { store } = ctx.deps, swapInRaw = ctx.shape.capitalRaw / 2n;
  const orders = await store.orders(ctx.W);
  const swaps = orders.filter(o => o.agentId === ctx.agentId && isGridArmSwap(o)).sort((a, b) => a.createdAt - b.createdAt);
  const committed = swaps.find(o => o.outcome === "committed" && o.txHash !== null);
  if (committed === undefined) {
    if (!ctx.options.openingOnly) await armSwap(ctx, swaps.length + 1, swapInRaw);
    return;
  }
  // 6.2 step 3: the exact amounts and ceilings, written once, from the arm fill's own flows.
  if (run.armStockRaw === null) {
    const flows = (committed.evidence as { flows?: { outputRaw?: unknown } } | null)?.flows;
    const out = flows?.outputRaw;
    const armStock = typeof out === "bigint" ? out : typeof out === "string" && /^\d+$/u.test(out) ? BigInt(out) : null;
    if (armStock === null || armStock <= 0n) { ctx.code = "held"; console.error("grid_arm_flows_missing", committed.idempotencyKey); return; }
    const a = gridArmAmounts(ctx.shape, armStock, ctx.shape.capitalRaw - swapInRaw);
    run = await store.setGridArmFill(ctx.agentId, { armStockRaw: armStock, armQuoteRaw: ctx.shape.capitalRaw - swapInRaw, mBuy: a.mBuy, mSell: a.mSell, ceilingUsdc: a.ceilingUsdc,
      ceilingStock: a.ceilingStock }) ?? await store.gridRun(ctx.agentId) ?? run;
  }
  if (heldApprove) { ctx.code = "approval-unresolved"; return; }
  // 6.2 step 4: the exact approves, USDC then stock, each `approve(NFPM, m)` with the persisted m.
  const grid = (await store.orders(ctx.W)).filter(o => o.agentId === ctx.agentId && isGridKind(o.kind));
  for (const [token, amount] of [[GRID_USDC_TOKEN, run.mBuyRaw], [ctx.shape.stock, run.mSellRaw]] as const) {
    if (amount === null) { ctx.code = "grid-arm-short"; return; }
    const done = grid.some(o => o.kind === "grid-approve" && o.outcome === "committed" && stepOf(o)?.kind === "grid-approve"
      && (stepOf(o) as { token: string; purpose: string; amount: string }).token === token && (stepOf(o) as { purpose: string }).purpose === "arm"
      && (stepOf(o) as { amount: string }).amount === amount);
    if (done) continue;
    if (ctx.options.openingOnly && grid.some(o => {
      const step = stepOf(o), decision = o.gridDecision as { cause?: unknown; token?: unknown } | null;
      return o.kind === "grid-approve" && (step?.kind === "grid-approve" && step.purpose === "arm" && step.token === token
        || decision?.cause === "arm-approve" && decision.token === token);
    })) return;
    await insertAndBuild(ctx, "grid-approve", { cause: "arm-approve", token }, async () => {
      const p = await pin(ctx);
      return p === null ? { kind: "refuse", code: "grid-reorg" } : { kind: "plan", step: gridBuildApprove({ token, purpose: "arm", amount: BigInt(amount), pin: p }) };
    });
    return;
  }
  // 6.2 step 5: the arm mint, at the pinned tick, rails passing; `grid-arm-short` when either rung cannot mint.
  if (ctx.options.openingOnly && grid.some(o => o.kind === "grid-arm")) return;
  await insertAndBuild(ctx, "grid-arm", { cause: "arm" }, async () => {
    const p = await pin(ctx);
    if (p === null) return { kind: "refuse", code: "grid-reorg" };
    let pool;
    try { pool = await readGridPool(ctx.deps.gridChain, ctx.shape.pool, p.latest.hash, GRID_RAILS.twapWindowSeconds); } catch { return { kind: "refuse", code: "grid-reorg" }; }
    return gridBuildArm({ shape: ctx.shape, run: (await store.gridRun(ctx.agentId))!, W: ctx.W, pin: p, pool });
  });
}

/** 6.2 steps 1 and 2 (T06, R07): the market and quote check before spending, then the half swap through the executor with the DCA fence hand-off. */
async function armSwap(ctx: Ctx, attempt: number, swapInRaw: bigint): Promise<void> {
  const { deps } = ctx, chain = deps.gridChain;
  const p = await pin(ctx);
  if (p === null) { ctx.code = "grid-reorg"; return; }
  const pins = await readGridPoolPins(chain, ctx.shape.pool, ctx.shape.stock, p.latest.hash, null);
  if (!pins.ok) { ctx.code = "grid-gate"; return; }
  let pool;
  try { pool = await readGridPool(chain, ctx.shape.pool, p.latest.hash, GRID_RAILS.twapWindowSeconds); } catch { ctx.code = "grid-reorg"; return; }
  if (gridRails(pool, p.latest.number, p.latest.number) !== undefined) { ctx.code = "grid-rails"; return; }
  const agent = await deps.worker.agentStore.getAgentById(ctx.agentId);
  if (agent === null || agent.sessionFacts === null) { ctx.code = "grid-waiting"; return; }
  const amountAtomic = baseToLane(BASE_USDC, swapInRaw);
  await renew(ctx);
  const quote = await bankrDcaQuote(deps.execution, { agent, side: "buy", token: ctx.shape.stock, amountAtomic, slippageBps: 50 });
  if (!quote.ok || quote.outAtomic <= 0n) { ctx.code = "grid-arm-quote"; return; }
  let quotedRaw: bigint;
  try { quotedRaw = baseToRaw(ctx.shape.stock, quote.outAtomic); } catch { ctx.code = "grid-arm-quote"; return; }
  if (!gridArmQuoteCheck({ swapInRaw, quotedRaw, sqrtPriceX96: pool.sqrtPriceX96 }).ok) { ctx.code = "grid-arm-impact"; return; }
  const request: TradeRequest = { decisionId: gridArmDecisionId(ctx.agentId, attempt), venue: "pancake", side: "buy", token: ctx.shape.stock, amountWei: amountAtomic,
    minOutWei: dcaMinOut(quote.outAtomic, 50), quotedOutWei: quote.outAtomic, settlementAsset: "USDT", platformFeeAtomic: 0n };
  const identity = deps.worker.executionIdentity(agent, request);
  // The executor takes the wallet fence itself (it is not reentrant): hand it over, then take it back.
  await deps.store.releaseFence(ctx.fence);
  try {
    await deps.worker.executor.execute({ agent, request, scanGate: ALLOW, ...identity, deps: deps.worker.executorDeps },
      ctx.options.gridArmLatest ? { gridArmLatest: true } : undefined);
  }
  finally {
    const next = await deps.store.acquireGridFence(ctx.W, deps.instance.row.instanceId);
    if (next === null) throw new Error("grid-fence-lost");
    ctx.fence = next;
  }
  const result = (await deps.store.orders(ctx.W)).find(o => o.agentId === ctx.agentId && o.decisionId === request.decisionId);
  ctx.openingProgress = result !== undefined && (openingBroadcast(result) || result.outcome === "committed" && result.txHash !== null);
  ctx.code = "grid-waiting";
}

/* ---- Armed: standing allowances (6.6), observe, evaluate, dispatch (6.3) ---- */

async function armedPath(ctx: Ctx, run: GridRun, orders: readonly AgenticOrder[]): Promise<void> {
  const { store, gridChain: chain } = ctx.deps;
  if (ctx.options.gridShiftLatest === true) {
    // The opening's standing allowances still follow the arm. An additional refill is built only for an eligible shift that needs it.
    for (const [token, ceiling, standing] of [[GRID_USDC_TOKEN, run.ceilingUsdcRaw, run.standingUsdcRaw], [ctx.shape.stock, run.ceilingStockRaw, run.standingStockRaw]] as const) {
      if (ceiling === null || standing !== null) continue;
      const p = await pin(ctx);
      if (p === null) { ctx.code = "grid-reorg"; return; }
      let allowance: bigint;
      try { allowance = await readGridAllowance(chain, token, ctx.W, p.latest.hash); } catch { ctx.code = "grid-reorg"; return; }
      if (!gridLatestFresh(Number(p.latest.timestamp), await store.now())) { ctx.code = "grid-reorg"; return; }
      if (allowance >= BigInt(ceiling)) continue;
      const step: GridApproveStep = { ...gridBuildApprove({ token, purpose: "refill", amount: BigInt(ceiling), pin: p }), refill: { kind: "standing" } };
      await insertAndBuild(ctx, "grid-approve", { cause: "refill", token }, async () => ({ kind: "plan", step }));
      ctx.code ??= "grid-allowance";
      return;
    }
    await latestArmedPath(ctx);
    return;
  }
  // 6.6: after the arm, and after a build refused `grid-allowance`, an approve per short token, USDC first, for exactly its ceiling, never at or below the allowance.
  const lastShift = orders.filter(o => o.agentId === ctx.agentId && o.kind === "grid-shift").sort((a, b) => a.createdAt - b.createdAt).at(-1);
  const refusedAllowance = lastShift?.outcome === "rolled-back" && lastShift.cliResult === "grid-allowance";
  for (const [token, ceiling, standing] of [[GRID_USDC_TOKEN, run.ceilingUsdcRaw, run.standingUsdcRaw], [ctx.shape.stock, run.ceilingStockRaw, run.standingStockRaw]] as const) {
    if (ceiling === null || standing !== null && !refusedAllowance) continue;
    const p = await pin(ctx);
    if (p === null) { ctx.code = "grid-reorg"; return; }
    let allowance: bigint;
    try { allowance = await readGridAllowance(chain, token, ctx.W, p.latest.hash); } catch { ctx.code = "grid-reorg"; return; }
    if (allowance >= BigInt(ceiling)) continue;
    await insertAndBuild(ctx, "grid-approve", { cause: "refill", token }, async () => ({ kind: "plan", step: gridBuildApprove({ token, purpose: "refill", amount: BigInt(ceiling), pin: p }) }));
    if (ctx.code === null) ctx.code = "grid-allowance";
    return;
  }
  const seen = await observe(ctx);
  if (seen === null) return;
  const { fin, pool, snapshot, updated, now } = seen;
  // The wallet's balances at one latest block by hash.
  let latestHash: Hex;
  try { latestHash = (await chain.header("latest")).hash; } catch { ctx.code = "grid-reorg"; return; }
  const balances = await balancesAt(ctx, latestHash);
  let usage: { count: number; latestClaimedAt: number | null } | null;
  try { usage = await store.gridShiftUsage(ctx.agentId); } catch { usage = null; }
  const decision = gridDecide({ shape: ctx.shape, nowMs: now, rungs: updated, snapshot, fin: { number: fin.number, tick: pool.tick, sqrtPriceX96: pool.sqrtPriceX96 },
    railsOk: gridRails(pool, fin.number, fin.number) === undefined, balances, usage });
  if (decision.kind === "hold") { ctx.code = decision.code; return; }
  if (decision.oneSided) ctx.code = "grid-one-sided";
  await insertAndBuild(ctx, "grid-shift", decision.record, () => buildShift(ctx, decision.record));
}

async function latestArmedPath(ctx: Ctx): Promise<void> {
  const { store, gridChain: chain } = ctx.deps;
  const now = await store.now();
  let usage;
  try { usage = await store.gridShiftUsage(ctx.agentId); } catch { usage = null; }
  if (usage === null || usage.count >= ctx.shape.shiftsPerDay) {
    ctx.code = "grid-quota";
    ctx.shiftDelayMs = 60_000;
    return;
  }
  const remainingMs = (usage.latestClaimedAt ?? -Infinity) + GRID_MIN_MINUTES_BETWEEN_EXITS * 60_000 - now;
  if (remainingMs > 0) {
    ctx.code = "grid-spacing";
    ctx.shiftDelayMs = Math.max(GRID_LATEST_SAMPLE_MS, remainingMs);
    return;
  }
  const seen = await observeLatestCross(ctx);
  if (seen === null) return;
  const { fin, slot, snapshot, updated } = seen;
  const trigger = { shape: ctx.shape, nowMs: await store.now(), rungs: updated, snapshot,
    fin: { number: fin.number, tick: slot.tick, sqrtPriceX96: slot.sqrtPriceX96 }, latest: fin };
  const w = gridDecisionWitness(trigger);
  const rung = updated.find(r => r.tokenId === w?.tokenId);
  if (w === null || rung === undefined) {
    const decision = gridDecide({ ...trigger, railsOk: true, balances: null, usage });
    if (decision.kind === "hold") ctx.code = decision.code;
    return;
  }
  const sampler = startGridCrossSampler({ store, chain }, ctx.W, ctx.shape, rung, fin, () => ctx.deps.instance.canClaim);
  try {
    const canonical = await gridCrossPairCanonical(chain, w, fin, trigger.nowMs).catch(() => false);
    if (!canonical) {
      await clearGridCrossEvidence(store, ctx.agentId, updated, await store.now());
      ctx.code = "grid-reorg";
      return;
    }
    let railsOk: boolean, balances: GridBalances | null;
    try {
      const [pool, funds] = await Promise.all([readGridPool(chain, ctx.shape.pool, fin.hash, GRID_RAILS.twapWindowSeconds), balancesAt(ctx, fin.hash)]);
      if (pool.tick !== slot.tick || pool.sqrtPriceX96 !== slot.sqrtPriceX96) throw new Error("GRID_RPC_DISAGREEMENT");
      railsOk = gridRails(pool, fin.number, fin.number) === undefined;
      balances = funds;
    } catch {
      await clearGridCrossEvidence(store, ctx.agentId, updated, await store.now());
      ctx.code = "grid-reorg";
      return;
    }
    const decision = gridDecide({ ...trigger, railsOk, balances, usage });
    if (decision.kind === "hold") { ctx.code = decision.code; return; }
    const cross = { decisionAtMs: trigger.nowMs, sampler };
    const built = sampler.priceReturned() ? { kind: "refuse" as const, code: "grid-price-returned" as const } : await buildShift(ctx, decision.record, cross);
    if (built.kind === "refuse" && "refill" in built && built.refill !== undefined) {
      const refill = built.refill;
      await insertAndBuild(ctx, "grid-approve", { cause: "refill", token: refill.token, witness: decision.record.witness },
        async () => ({ kind: "plan", step: refill }), sampler);
      ctx.code ??= "grid-allowance";
      return;
    }
    if (decision.oneSided) ctx.code = "grid-one-sided";
    await insertAndBuild(ctx, "grid-shift", decision.record, async () => built, sampler);
  } finally { await sampler.stop(); }
}

/** Read only slot0 until a pair is ready to evaluate. Position reads are needed only on the paying side. */
async function observeLatestCross(ctx: Ctx): Promise<{ fin: GridLatestHead; slot: Awaited<ReturnType<typeof readGridSlot0>>; snapshot: GridRung[]; updated: GridRung[] } | null> {
  const { store, gridChain: chain } = ctx.deps;
  const snapshot = await store.gridOpenPositions(ctx.agentId);
  if (snapshot.length === 0) { ctx.code = "grid-waiting"; return null; }
  let fin, slot;
  try {
    fin = await chain.header("latest");
    slot = await readGridSlot0(chain, ctx.shape.pool, fin.hash);
  } catch {
    await clearGridCrossEvidence(store, ctx.agentId, snapshot, await store.now());
    ctx.code = "grid-reorg";
    return null;
  }
  const now = await store.now();
  if (!gridLatestFresh(Number(fin.timestamp), now)) {
    await clearGridCrossEvidence(store, ctx.agentId, snapshot, now);
    ctx.code = "grid-reorg";
    return null;
  }
  const observed = await Promise.all(snapshot.map(async row => {
    const scope = gridLatestScope(ctx.shape, row), prior = gridLatestObservation(row, scope);
    const filled = gridReading(row, slot.tick).filled;
    const priorRef = filled && row.evCross > 0 && prior !== null && prior.head.number < fin.number ? prior.head.number : null;
    try {
      const [position, prev] = await Promise.all([filled ? readGridPosition(chain, BigInt(row.tokenId), fin.hash) : null,
        priorRef === null ? null : chain.headerByNumber(priorRef)]);
      if (position !== null && !gridCrossPosition(position, ctx.W, ctx.shape, row)) return { row, patch: gridClearLatestEvidence(now) };
      const same = prior !== null && (prior.head.number === fin.number ? prior.head.hash === fin.hash.toLowerCase()
        : prev?.number === prior.head.number && prev.hash.toLowerCase() === prior.head.hash && prev.timestamp === prior.head.timestamp);
      return { row, patch: gridLatestEvidenceStep(row, fin, slot.tick, now, scope, same) };
    } catch { return { row, patch: gridClearLatestEvidence(now) }; }
  }));
  const patches = observed.flatMap(({ row, patch }) => patch === null ? [] : [{ tokenId: row.tokenId, patch }]);
  if (patches.length > 0) await store.writeGridEvidence(ctx.agentId, patches);
  return { fin, slot, snapshot, updated: observed.map(({ row, patch }) => patch === null ? row : { ...row, ...patch }) };
}

/** Legacy gate runs keep finalized observation. */
async function observe(ctx: Ctx): Promise<{ fin: GridLatestHead; pool: Awaited<ReturnType<typeof readGridPool>>; snapshot: GridRung[]; updated: GridRung[]; now: number } | null> {
  const { store, gridChain: chain } = ctx.deps;
  let fin, pool;
  try {
    fin = await chain.header("finalized");
    pool = await readGridPool(chain, ctx.shape.pool, fin.hash, GRID_RAILS.twapWindowSeconds);
  } catch { ctx.code = "grid-reorg"; return null; }
  const snapshot = (await store.gridRungs(ctx.agentId)).filter(r => r.state === "open");
  const digest = gridEvidenceDigest(ctx.shape), now = await store.now();
  const patches: { tokenId: string; patch: Partial<GridRung> }[] = [];
  for (const r of snapshot) {
    const step = gridEvidenceStep(r, { number: fin.number, timestamp: fin.timestamp }, pool.tick, now, digest);
    // FINALITY_REGRESSED: hold `grid-rails`, nothing written.
    if (step.regressed) { ctx.code = "grid-rails"; return null; }
    patches.push({ tokenId: r.tokenId, patch: step.patch });
  }
  await store.writeGridEvidence(ctx.agentId, patches);
  return { fin, pool, snapshot, updated: snapshot.map(r => ({ ...r, ...patches.find(p => p.tokenId === r.tokenId)!.patch })), now };
}

/** 6.4: the shift build at one pinned latest block by hash; every funded sighting written before a refusal returns (Y01). */
async function buildShift(ctx: Ctx, decision: GridDecisionRecord, cross?: { decisionAtMs: number; sampler: GridCrossSampler }):
  Promise<{ kind: "plan"; step: GridStep } | { kind: "refuse"; code: GridHoldCode | GridShiftSkipReason; refill?: GridApproveStep }> {
  const { store, gridChain: chain } = ctx.deps;
  const open = cross === undefined ? (await store.gridRungs(ctx.agentId)).filter(r => r.state === "open") : await store.gridOpenPositions(ctx.agentId);
  const refuse = (code: GridHoldCode, reason: GridShiftSkipReason = "grid-safety-check") =>
    ({ kind: "refuse" as const, code: cross === undefined ? code : reason });
  const p = await pin(ctx, cross !== undefined);
  if (p === null) return refuse("grid-reorg", "grid-cross-unavailable");
  let slotRead: ReturnType<typeof readGridSlot0> | undefined;
  let pool;
  try {
    if (cross !== undefined && (p.latestReadAtMs === undefined || !gridLatestFresh(Number(p.latest.timestamp), p.latestReadAtMs)
      || p.latest.number < BigInt(decision.witness.heads[1][0]))) return refuse("grid-reorg", "grid-cross-unavailable");
    if (cross !== undefined) {
      const row = open.find(r => r.tokenId === decision.witness.tokenId);
      if (row === undefined || gridLatestScope(ctx.shape, row) !== decision.witness.latest?.scope) return refuse("grid-ownership");
      slotRead = readGridSlot0(chain, ctx.shape.pool, p.latest.hash).then(slot => {
        if (!gridReading(row, slot.tick).filled) cross.sampler.recordReturn();
        return slot;
      });
    }
    pool = await readGridPool(chain, ctx.shape.pool, p.latest.hash, GRID_RAILS.twapWindowSeconds, slotRead);
  } catch {
    await slotRead?.catch(() => null);
    return refuse("grid-reorg", "grid-cross-unavailable");
  }
  if (cross?.sampler.priceReturned()) return refuse("grid-came-back", "grid-price-returned");
  const positions = new Map<string, GridPositionRead>(), sightings: { tokenId: string; block: number }[] = [];
  let failed = false;
  for (const r of open) {
    try {
      const read = await readGridPosition(chain, BigInt(r.tokenId), p.latest.hash);
      positions.set(r.tokenId, read);
      if (gridFunded(read, ctx.W)) sightings.push({ tokenId: r.tokenId, block: Number(p.latest.number) });
      if (cross !== undefined && !gridCrossPosition(read, ctx.W, ctx.shape, r)) failed = true;
    } catch { failed = true; break; }
  }
  await store.raiseGridFundedSeen(ctx.agentId, sightings);
  if (failed) return refuse("grid-ownership");
  const balances = await balancesAt(ctx, p.latest.hash);
  // Audit L5: an allowance read that fails is a read failure (`grid-reorg`, D9), never `grid-allowance`, which would order a refill
  // of every token below its ceiling although the allowance may cover the plan.
  let allowances: { usdc: bigint; stock: bigint };
  try {
    const [usdc, stock] = await Promise.all([readGridAllowance(chain, GRID_USDC_TOKEN, ctx.W, p.latest.hash), readGridAllowance(chain, ctx.shape.stock, ctx.W, p.latest.hash)]);
    allowances = { usdc, stock };
  }
  catch { return refuse("grid-reorg"); }
  const run = await store.gridRun(ctx.agentId);
  if (run === null) return refuse("grid-reorg");
  // The immutable trigger was fresh when preparation began. Only the rolling pair has to stay fresh through dispatch.
  const now = cross?.decisionAtMs ?? await store.now();
  const built = gridBuildShift({ shape: ctx.shape, run, decision, W: ctx.W, nowMs: now, pin: p, pool, open, positions, balances, allowances });
  if (built.kind === "plan") return built;
  if (built.refill === undefined) return refuse(built.code, built.code === "grid-waiting" ? "grid-cross-unavailable" : "grid-safety-check");
  const { token, ceiling, required } = built.refill;
  return { kind: "refuse", code: built.code, refill: { ...gridBuildApprove({ token, purpose: "refill", amount: ceiling, pin: p }),
    refill: { kind: "cross", witness: decision.witness, required: required.toString() } } };
}

/* ---- The close (6.5) ---- */

async function closePath(ctx: Ctx, run: GridRun, openApprove: boolean): Promise<void> {
  const { store, gridChain: chain } = ctx.deps;
  ctx.code = "closing";
  const rows = (await store.gridRungs(ctx.agentId)).filter(r => r.state === "open" || r.state === "residual");
  // Run completion (6.5): no `open` or `residual` row and no grid order but a held approve open.
  if (rows.length === 0) { if (!openApprove) await store.setGridPhase(ctx.agentId, ["closing"], "closed"); return; }
  if (openApprove) return;
  const p = await pin(ctx);
  if (p === null) { ctx.code = "grid-reorg"; return; }
  let sqrt: bigint;
  // Audit M1: the close applies no rails; it reads `slot0` alone, so a short oracle history never blocks it.
  try { sqrt = (await readGridSlot0(chain, ctx.shape.pool, p.latest.hash)).sqrtPriceX96; } catch { ctx.code = "grid-reorg"; return; }
  const reads = new Map<string, GridPositionRead>(), sightings: { tokenId: string; block: number }[] = [];
  for (const r of rows) {
    // W04: a contract revert of `ownerOf` is `absent`; a transport failure, a timeout or a disagreement refuses the build this cycle.
    try { const read = await readGridPosition(chain, BigInt(r.tokenId), p.latest.hash); reads.set(r.tokenId, read); if (gridFunded(read, ctx.W)) sightings.push({ tokenId: r.tokenId, block: Number(p.latest.number) }); }
    catch { await store.raiseGridFundedSeen(ctx.agentId, sightings); ctx.code = "grid-reorg"; return; }
  }
  await store.raiseGridFundedSeen(ctx.agentId, sightings);
  const built = gridBuildClose({ rows, reads, W: ctx.W, stock: ctx.shape.stock, pin: p, sqrtPriceX96: sqrt });
  if (built.kind === "refuse") { ctx.code = built.code; return; }
  if (built.dispositions.some(d => d.disposition === "floor-wait")) ctx.code = "grid-close-floor";
  if (built.step === null) {
    // X06, Y05: a no-call build is accepted only after the adapter's own recomputation for the lane's own hire; a disagreement holds and alerts.
    if (!await checkGridCloseDispositions({ store, chain }, ctx.agentId, built.dispositions, p.latest.hash)) {
      ctx.code = "grid-close-check"; console.error("grid_close_disagreement", ctx.agentId);
    }
    return;
  }
  const step = built.step;
  await insertAndBuild(ctx, "grid-close", { cause: run.closeCause }, async () => ({ kind: "plan", step }));
  if (ctx.code === "closing" && built.dispositions.some(d => d.disposition === "floor-wait")) ctx.code = "grid-close-floor";
}
