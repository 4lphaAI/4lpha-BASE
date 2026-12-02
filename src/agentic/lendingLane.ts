import { randomUUID } from "node:crypto";
import type { AgenticFence, AgenticWallet } from "./domain.js";
import { bankrCredentialRef, bankrHash, GRID_REFUSALS, type BankrRunner } from "./bankr.js";
import { BANKR_HOLD_RETRY_MS, BANKR_WRITE_GRANT_EXPIRY_MS, BANKR_WRITE_SPACING_MS, type BaseAgenticConfig } from "./base.js";
import { recordAgenticConnection } from "./execute.js";
import type { AgenticInstanceManager } from "./instances.js";
import { hasLendingLiquidation, lendingFreshHead, lendingWitnessStatus, previewLendingDeposit, previewLendingRedeem, previewLendingWithdraw,
  readLendingBorrower, readLendingReserve, readLendingSnapshot, type LendingBorrowerState, type LendingReserveState } from "./lendingChain.js";
import { LENDING_OBSERVATION_INTERVAL_MS, LENDING_WAD, lendingMin, lendingMinGasForWrite, sizeLendingRepay, splitLendingReserve } from "./lendingMath.js";
import { buildLendingCall, simulateLendingCall, verifyLendingReceipt, type LendingRawPlan, type LendingReceiptVerdict } from "./lendingProtocol.js";
import { lendingHead, lendingObligates, lendingPreview, markLendingReserve, newLendingRun, storedLendingHead, type AgenticLendingRun,
  type LendingHead, type LendingPending } from "./lendingRun.js";
import type { GridChain, GridHeader } from "./slipstream.js";
import type { AgenticStore } from "./store.js";

type LendingDeps = { store: AgenticStore; chain: GridChain; runner: BankrRunner; instance: AgenticInstanceManager;
  base: BaseAgenticConfig; masterKey: Buffer; enabled: boolean };
type PlanContext = { deps: LendingDeps; row: AgenticWallet; run: AgenticLendingRun; head: GridHeader; now: number;
  borrower: LendingBorrowerState | null; reserve: LendingReserveState; mayRescue: boolean };
const rawPlan = (step: LendingPending): LendingRawPlan => ({ kind: step.kind, amount: BigInt(step.amountRaw),
  ...(step.maxShares === undefined ? {} : { maxShares: BigInt(step.maxShares) }) });
const isClear = (plan: LendingRawPlan): boolean => plan.kind === "clear-earn" || plan.kind === "clear-repay";
const hold = (run: AgenticLendingRun, reason: string) => { run.phase = "held"; run.reason = reason; };

async function checkWitnesses(chain: GridChain, run: AgenticLendingRun, latest: GridHeader): Promise<"ok" | "wait" | "reorg"> {
  const effects = run.effects.filter(effect => !effect.finalized), pending = run.pending;
  if (effects.length === 0 && pending === null) return "ok";
  for (const block of [...effects.map(effect => effect.block), ...(pending === null ? [] : [pending.anchor])]) {
    const status = await lendingWitnessStatus(chain, storedLendingHead(block), latest);
    if (status !== "canonical") return status === "replaced" ? "reorg" : "wait";
  }
  const finalized = await chain.header("finalized");
  const status = await lendingWitnessStatus(chain, finalized, latest);
  if (status !== "canonical") return "wait";
  for (const effect of effects) if (BigInt(effect.block.number) <= finalized.number) effect.finalized = true;
  return "ok";
}

/** Only an observed economic debit/credit changes the tracked budget. */
function applyEffect(run: AgenticLendingRun, step: LendingPending, verdict: Extract<LendingReceiptVerdict, { status: "verified" | "reverted" }>): boolean {
  const reverted = verdict.status === "reverted";
  const cashDelta = reverted ? 0n : verdict.cashDelta, shareDelta = reverted ? 0n : verdict.shareDelta;
  const spent = BigInt(run.repaySpendUsdcRaw), cash = BigInt(run.cashUsdcRaw), shares = BigInt(run.sharesRaw);
  const costBasis = BigInt(run.costBasisUsdcRaw), amount = BigInt(step.amountRaw);
  let earnAllowance = BigInt(run.earnAllowanceRaw), repayAllowance = BigInt(run.repayAllowanceRaw);
  const repaid = reverted ? 0n : verdict.repaidUsdcRaw, drawn = reverted ? 0n : verdict.debtSharesRepaid;
  if (!reverted) {
    if (cash + cashDelta < 0n || shares + shareDelta < 0n) return false;
    if (step.kind === "approve-earn") { if (verdict.earnAllowance !== amount) return false; earnAllowance = amount; }
    if (step.kind === "approve-repay") { if (verdict.repayAllowance !== amount) return false; repayAllowance = amount; }
    if (step.kind === "clear-earn") { if (verdict.earnAllowance !== 0n) return false; earnAllowance = 0n; }
    if (step.kind === "clear-repay") { if (verdict.repayAllowance !== 0n) return false; repayAllowance = 0n; }
    if (step.kind === "deposit") {
      if (run.deposited || cashDelta !== -amount || shareDelta <= 0n || -cashDelta > earnAllowance
        || verdict.earnAllowance !== earnAllowance + cashDelta) return false;
      earnAllowance = verdict.earnAllowance;
      run.deposited = true;
      run.phase = "armed";
      run.suppliedPrincipalUsdcRaw = (-cashDelta).toString();
      run.costBasisUsdcRaw = (-cashDelta).toString();
    }
    if (step.kind === "repay") {
      if (run.rescue === null || run.rescue.paid || cashDelta >= 0n || -cashDelta > amount || -cashDelta > repayAllowance
        || spent - cashDelta > BigInt(run.budgetUsdcRaw) || repaid <= 0n || verdict.repayAllowance !== repayAllowance + cashDelta) return false;
      repayAllowance = verdict.repayAllowance;
      run.repaySpendUsdcRaw = (spent - cashDelta).toString();
      run.repaidUsdcRaw = (BigInt(run.repaidUsdcRaw) + repaid).toString();
      run.rescue.paid = true;
      run.lastRepayAt = Number(verdict.head.timestamp) * 1_000;
      run.firstBreach = null;
    }
    if (step.kind === "withdraw-rescue" || step.kind === "redeem") {
      if (cashDelta <= 0n || shareDelta >= 0n || step.kind === "withdraw-rescue"
        && (run.rescue === null || run.rescue.withdrawn || step.maxShares === undefined || shareDelta !== -BigInt(step.maxShares))) return false;
      const costReleased = (-shareDelta * costBasis) / shares;
      run.costBasisUsdcRaw = (costBasis - costReleased).toString();
      run.realizedYieldUsdcRaw = (BigInt(run.realizedYieldUsdcRaw) + cashDelta - costReleased).toString();
      if (step.kind === "withdraw-rescue") run.rescue!.withdrawn = true;
      else if (shares + shareDelta > 0n) run.continuationRequired = true;
    }
    run.earnAllowanceRaw = earnAllowance.toString(); run.repayAllowanceRaw = repayAllowance.toString();
    run.cashUsdcRaw = (cash + cashDelta).toString();
    run.availableCashUsdcRaw = (cash + cashDelta).toString();
    run.sharesRaw = (shares + shareDelta).toString();
    if (shareDelta !== 0n) {
      run.markedAssetsUsdcRaw = shareDelta === -shares ? "0" : null;
      run.withdrawableAssetsUsdcRaw = shareDelta === -shares ? "0" : null;
      run.redeemableSharesRaw = shareDelta === -shares ? "0" : null;
    }
    if (step.kind === "clear-repay") run.lastClearAt = Number(verdict.head.timestamp) * 1_000;
  }
  run.effects.push({ id: step.id, kind: reverted ? "verified-revert" : step.kind, hash: step.hash!, block: lendingHead(verdict.head),
    finalized: reverted, cashDeltaRaw: cashDelta.toString(), shareDeltaRaw: shareDelta.toString(), repaidUsdcRaw: repaid.toString(),
    debtSharesRepaid: drawn.toString(), gasCostWei: verdict.gasCostWei?.toString() ?? null });
  if (verdict.gasCostWei === null) run.unknownGasReceipts += 1;
  else run.gasSpentWei = (BigInt(run.gasSpentWei) + verdict.gasCostWei).toString();
  run.pending = null;
  if (reverted) {
    // A finalized failure is evidence, but an owner must decide whether the run should continue.
    run.rescue = null; run.continuationRequired = true; hold(run, "verified-revert");
  }
  return true;
}

async function settle(deps: LendingDeps, run: AgenticLendingRun): Promise<void> {
  const step = run.pending!;
  if (step.hash === null) { step.stage = "held"; step.reason = "submission-unknown"; hold(run, step.reason); return; }
  const plan = rawPlan(step), anchor = storedLendingHead(step.anchor), expectation = buildLendingCall(plan, run);
  if (expectation.to !== step.to || expectation.data !== step.data) { step.stage = "held"; hold(run, "intent-conflict"); return; }
  const input = { plan, wallet: run.wallet, borrower: run.borrower, hash: step.hash, anchor };
  let verdict = await verifyLendingReceipt(deps.chain, { ...input, head: step.stage === "held" ? "finalized" : "latest" });
  if (verdict.status === "pending" && step.stage !== "held") {
    const finalized = await deps.chain.header("finalized");
    if (finalized.number > anchor.number) verdict = await verifyLendingReceipt(deps.chain, { ...input, head: "finalized" });
  }
  if (verdict.status === "pending") return;
  if (verdict.status === "replaced") { run.halt = "reorg"; step.stage = "held"; hold(run, "reorg"); return; }
  if (verdict.status === "verified" || verdict.status === "reverted") {
    // Apply to a working copy. If an attribution invariant fails the original pending claim stays held.
    const applied = structuredClone(run);
    if (applyEffect(applied, step, verdict)) {
      if (verdict.status === "verified" && plan.kind === "repay" && verdict.debtAfter !== undefined && applied.snapshot !== null) {
        applied.snapshot = { ...applied.snapshot, healthFactor: verdict.hfAfter?.toString() ?? null, debtUsdcRaw: verdict.debtAfter.toString(),
          observationBlock: verdict.head.number.toString(), observationBlockHash: verdict.head.hash, observationAt: Number(verdict.head.timestamp) * 1_000 };
      }
      Object.assign(run, applied);
      return;
    }
  }
  step.stage = "held"; step.reason = "receipt-disputed"; hold(run, step.reason);
}

async function observe({ deps, run, now, borrower, head }: PlanContext): Promise<boolean> {
  const previous = run.lastObservation;
  if (previous !== null && BigInt(previous.number) > head.number) { hold(run, "observation-unavailable"); return false; }
  if (previous !== null) {
    const canonical = await lendingWitnessStatus(deps.chain, storedLendingHead(previous), head);
    if (canonical === "unavailable") { hold(run, "observation-unavailable"); return false; }
    if (canonical === "replaced") {
      run.firstBreach = null; run.lastObservation = lendingHead(head); run.rescue = null;
      hold(run, "observation-replaced"); return false;
    }
  }
  try {
    if (await hasLendingLiquidation(deps.chain, run.borrower, previous === null ? null : storedLendingHead(previous), head)) {
      run.lastObservation = lendingHead(head); run.firstBreach = null; run.rescue = null;
      hold(run, "position-liquidated"); return false;
    }
  } catch { hold(run, "liquidation-range-unavailable"); return false; }
  const increasing = previous === null || BigInt(previous.number) < head.number;
  if (increasing) run.lastObservation = lendingHead(head);
  if (borrower === null || !borrower.guardable || !borrower.giverEnabled || borrower.hfWad === null || borrower.debtUsdcRaw <= 0n) {
    run.firstBreach = null; run.rescue = null;
    hold(run, borrower !== null && !borrower.giverEnabled ? "giver-disabled" : borrower?.reason ?? "position-unsupported"); return false;
  }
  if (borrower.hfWad >= BigInt(run.settings.triggerHf)) {
    run.firstBreach = null; run.rescue = null; run.phase = "armed"; run.reason = null; return false;
  }
  if (run.rescue !== null) {
    const authorized = await lendingWitnessStatus(deps.chain, storedLendingHead(run.rescue.observation), head);
    if (authorized !== "canonical") {
      if (authorized === "replaced") { run.rescue = null; run.firstBreach = null; }
      hold(run, authorized === "replaced" ? "observation-replaced" : "observation-unavailable"); return false;
    }
    return true;
  }
  if (run.lastRepayAt !== null && now < run.lastRepayAt + run.settings.cooldownSeconds * 1_000) {
    run.firstBreach = null; run.phase = "armed"; run.reason = "cooldown"; return false;
  }
  if (!increasing) return false;
  if (borrower.hfWad < LENDING_WAD) return true;
  const first = run.firstBreach;
  if (first !== null && await maturedBreach(deps.chain, first, head, now)) return true;
  if (first === null || !lendingFreshHead(headForFreshness(head, first), now)) run.firstBreach = lendingHead(head);
  run.phase = "armed"; run.reason = "observing-breach";
  return false;
}

function headForFreshness(head: GridHeader, stored: LendingHead): GridHeader {
  return { ...head, ...storedLendingHead(stored) };
}

async function maturedBreach(chain: GridChain, first: LendingHead, head: GridHeader, now: number): Promise<boolean> {
  const elapsed = (head.timestamp - BigInt(first.timestamp)) * 1_000n;
  return elapsed >= BigInt(LENDING_OBSERVATION_INTERVAL_MS) && head.number > BigInt(first.number)
    && lendingFreshHead(headForFreshness(head, first), now) && await lendingWitnessStatus(chain, storedLendingHead(first), head) === "canonical";
}

async function planNext(ctx: PlanContext): Promise<LendingRawPlan | null> {
  const { deps, row, run, head, reserve, borrower, mayRescue } = ctx, ending = row.state === "ending";
  const earn = BigInt(run.earnAllowanceRaw), repay = BigInt(run.repayAllowanceRaw), shares = BigInt(run.sharesRaw);
  if (reserve.earnAllowance > earn || reserve.repayAllowance > repay) { hold(run, "unexpected-allowance"); return null; }
  const clear = (kind: "clear-earn" | "clear-repay"): LendingRawPlan => ({ kind, amount: 0n });
  if (ending) {
    run.rescue = null; run.firstBreach = null; run.returnedUsdcRaw = run.availableCashUsdcRaw;
    if (row.endReason === "owner-signed-out" || row.sessionCiphertext === null) {
      if (shares > 0n || earn > 0n || repay > 0n) { hold(run, "key-revoked"); return null; }
    }
    if (run.continuationRequired) {
      run.phase = "partially-retired"; run.reason ??= "withdrawal-partial"; return null;
    }
    run.phase = "retiring"; run.reason = null;
    if (repay > 0n) return clear("clear-repay");
    if (earn > 0n) return clear("clear-earn");
    if (shares === 0n) {
      if (run.effects.every(effect => effect.finalized)) run.phase = "closed";
      else run.reason = "awaiting-finality";
      return null;
    }
    if (reserve.shares < shares) { hold(run, "attributable-shares-missing"); return null; }
    if (reserve.redeemableShares <= 0n || await previewLendingRedeem(deps.chain, head, reserve.redeemableShares) <= 0n) {
      run.phase = "partially-retired"; run.reason = "withdrawal-unavailable"; run.continuationRequired = true; return null;
    }
    return { kind: "redeem", amount: reserve.redeemableShares, maxShares: shares };
  }
  if (!mayRescue || run.continuationRequired) {
    run.rescue = null; run.firstBreach = null;
    hold(run, run.continuationRequired ? "verified-revert" : row.probe?.firstUAtMs != null || row.sessionCiphertext === null ? "key-revoked"
      : !deps.enabled ? "lending-disabled" : row.settingsHold !== null ? "bankr-refused" : "paused");
    return repay > 0n ? clear("clear-repay") : earn > 0n ? clear("clear-earn") : null;
  }
  if (run.rescue?.paid) {
    if (repay > 0n) return clear("clear-repay");
    run.rescue = null; run.firstBreach = null; run.phase = "armed"; run.reason = "cooldown";
    return null;
  }
  if (reserve.shares < shares || BigInt(run.cashUsdcRaw) > reserve.cashUsdcRaw) {
    run.rescue = null; run.firstBreach = null;
    hold(run, reserve.shares < shares ? "attributable-shares-missing" : "attributable-cash-missing");
    return repay > 0n ? clear("clear-repay") : earn > 0n ? clear("clear-earn") : null;
  }
  if (!run.deposited) {
    const { supplied } = splitLendingReserve(BigInt(run.budgetUsdcRaw), run.settings.liquidBps);
    const reason = borrower === null || !borrower.guardable ? "position-unsupported" : !borrower.giverEnabled ? "giver-disabled"
      : reserve.shares > 0n ? "unexpected-shares" : supplied > reserve.maxDeposit || await previewLendingDeposit(deps.chain, head, supplied) <= 0n ? "vault-deposit-unavailable" : null;
    if (reason !== null) { hold(run, reason); return earn > 0n ? clear("clear-earn") : null; }
    run.phase = "arming"; run.reason = null;
    if (earn !== 0n && reserve.earnAllowance !== supplied) return clear("clear-earn");
    return { kind: earn === 0n ? "approve-earn" : "deposit", amount: supplied };
  }
  if (earn > 0n) return clear("clear-earn");
  if (!await observe(ctx)) return repay > 0n ? clear("clear-repay") : null;
  const available = lendingMin(reserve.cashUsdcRaw, BigInt(run.cashUsdcRaw));
  const desired = (vaultUsdcRaw: bigint) => sizeLendingRepay({ debtUsdcRaw: borrower!.debtUsdcRaw, hfWad: borrower!.hfWad,
    triggerHfWad: BigInt(run.settings.triggerHf), targetHfWad: BigInt(run.settings.targetHf), remainingUsdcRaw: BigInt(run.budgetUsdcRaw) - BigInt(run.repaySpendUsdcRaw),
    maxRepayUsdcRaw: BigInt(run.rescue?.ceilingRaw ?? run.settings.maxRepayUsdcRaw), cashUsdcRaw: available, vaultUsdcRaw });
  let size = desired(run.rescue?.withdrawn ? 0n : reserve.availableVaultAssets);
  if (size.withdraw > 0n) {
    const exactShares = await previewLendingWithdraw(deps.chain, head, size.withdraw);
    if (exactShares > 0n && exactShares <= reserve.redeemableShares && await previewLendingRedeem(deps.chain, head, exactShares) > 0n) {
      if (repay > 0n) return clear("clear-repay");
      run.rescue ??= { observation: lendingHead(head), ceilingRaw: size.repay.toString(), withdrawn: false, paid: false };
      run.phase = "rescuing"; run.reason = size.repay < size.targetRepay ? "rescue-limited" : null;
      return { kind: "withdraw-rescue", amount: size.withdraw, maxShares: exactShares };
    }
    size = desired(0n);
  }
  if (size.repay === 0n) {
    run.rescue = null; hold(run, "rescue-unfunded"); return repay > 0n ? clear("clear-repay") : null;
  }
  run.rescue ??= { observation: lendingHead(head), ceilingRaw: size.repay.toString(), withdrawn: false, paid: false };
  run.phase = "rescuing"; run.reason = size.repay < size.targetRepay ? "rescue-limited" : null;
  if (repay > 0n && reserve.repayAllowance !== size.repay) return clear("clear-repay");
  return { kind: repay === 0n ? "approve-repay" : "repay", amount: size.repay };
}

async function nextPlan(deps: LendingDeps, row: AgenticWallet, run: AgenticLendingRun, head: GridHeader): Promise<LendingRawPlan | null> {
  const now = await deps.store.now();
  if (!lendingFreshHead(head, now)) { run.firstBreach = null; hold(run, "stale-head"); return null; }
  const ending = row.state === "ending", trackedShares = BigInt(run.sharesRaw);
  let borrower: LendingBorrowerState | null = null, reserve: LendingReserveState;
  const mayRescue = !ending && deps.enabled && row.sessionCiphertext !== null && row.probe?.firstUAtMs == null && row.settingsHold === null
    && row.hireEndMs !== null && now < row.hireEndMs && !await deps.store.agentBlocked(run.agentId, run.wallet);
  if (mayRescue) ({ borrower, reserve } = await readLendingSnapshot(deps.chain, { borrower: run.borrower, wallet: run.wallet, trackedShares }, head));
  else {
    reserve = await readLendingReserve(deps.chain, run.wallet, trackedShares, head);
    // B's ability to unwind cannot depend on A's loan or a borrower read succeeding.
    try { borrower = await readLendingBorrower(deps.chain, run.borrower, head); } catch { /* Keep last proven observation. */ }
  }
  if (borrower !== null) run.snapshot = lendingPreview(borrower);
  markLendingReserve(run, reserve);
  if (now < run.nextWriteAt) return null;
  if (!run.placed || !mayRescue && !ending && run.earnAllowanceRaw === "0" && run.repayAllowanceRaw === "0" && run.phase === "awaiting-placement") return null;
  const plan = await planNext({ deps, row, run, head, now, borrower, reserve, mayRescue });
  if (plan === null) return null;
  if (reserve.gasWei < lendingMinGasForWrite(head)) { hold(run, "gas-low"); return null; }
  return plan;
}

export async function runAgenticLendingStep(deps: LendingDeps, input: AgenticWallet, reconcileOnly = false): Promise<void> {
  if (input.walletAddress === null || input.agentId === null || input.hireFacts?.lending === undefined || !["bound", "ending"].includes(input.state)) return;
  const fence = await deps.store.acquireFence(input.walletAddress, deps.instance.row.instanceId);
  if (fence === null) return;
  try {
    const row = await deps.store.getWallet(input.pairingId);
    if (row === null || row.agentId !== input.agentId || !["bound", "ending"].includes(row.state)) return;
    let previous = await deps.store.lendingRun(input.agentId);
    let run = previous === null ? newLendingRun(row) : structuredClone(previous);
    const save = async (opts: Parameters<AgenticStore["putLendingRun"]>[4] = {}): Promise<boolean> => {
      if (JSON.stringify(run) === JSON.stringify(previous)) return true;
      run.version = (previous?.version ?? -1) + 1;
      if (!await deps.store.putLendingRun(row, fence, previous, run, opts)) return false;
      previous = structuredClone(run);
      return true;
    };
    if (run.halt !== null) return;
    if (run.phase === "closed") {
      if (row.state === "ending" && !reconcileOnly) await deps.store.endLendingHire(row, fence);
      return;
    }
    if (row.state === "ending" && !run.placed && run.pending === null && run.effects.length === 0) {
      run.phase = "closed"; run.reason = null;
      if (!reconcileOnly && await save()) await deps.store.endLendingHire(row, fence);
      return;
    }
    let latest: GridHeader, plan: LendingRawPlan | null;
    try {
      latest = await deps.chain.header("latest");
      const witness = await checkWitnesses(deps.chain, run, latest);
      if (witness === "reorg") {
        run.halt = "reorg";
        if (run.pending !== null) run.pending.stage = "held";
        hold(run, "reorg"); await save(); return;
      }
      if (witness === "wait") { hold(run, "common-head-unavailable"); await save(); return; }
      if (run.pending !== null) {
        await settle(deps, run); await save(); return;
      }
      if (reconcileOnly) { await save(); return; }
      plan = await nextPlan(deps, row, run, latest);
    } catch {
      run.firstBreach = null;
      if (run.pending === null && run.phase !== "awaiting-placement") hold(run, "common-head-unavailable");
      await save(); return;
    }
    if (!lendingObligates(run)) { if (await save()) await deps.store.endLendingHire(row, fence); return; }
    if (plan === null || await deps.store.now() < run.nextWriteAt || !deps.instance.canClaim || row.sessionCiphertext === null
      || row.endReason === "owner-signed-out") { await save(); return; }
    // Every actual raw submission first proves the stored key still authenticates to B.
    const credential = bankrCredentialRef(row, deps.masterKey);
    const proof = await deps.runner.run(["wallet", "status"], credential);
    if (proof.kind !== "ok" || proof.meta?.cls !== "ok" || (proof.data as { address?: unknown }).address !== run.wallet) {
      hold(run, proof.meta?.cls === "U" ? "key-revoked" : proof.kind === "ok" && proof.meta?.cls === "ok" ? "bankr-wallet-mismatch" : "bankr-unavailable");
      run.rescue = null; run.firstBreach = null;
      run.nextWriteAt = await deps.store.now() + BANKR_HOLD_RETRY_MS;
      await save(); await recordAgenticConnection(deps.store, run.agentId, proof, deps.base); return;
    }
    if (await deps.store.renewFence(fence) === null) return;
    try {
      // The diagnostic decision can be stale after authentication. Recompute from the durable state and a new common head.
      run = previous === null ? newLendingRun(row) : structuredClone(previous);
      latest = await deps.chain.header("latest");
      const witness = await checkWitnesses(deps.chain, run, latest);
      if (witness === "reorg") { run.halt = "reorg"; hold(run, "reorg"); await save(); return; }
      if (witness === "wait") { hold(run, "common-head-unavailable"); await save(); return; }
      plan = await nextPlan(deps, row, run, latest);
      if (plan === null) { await save(); return; }
      // A withdrawal can be unavailable even when it had a positive ERC-4626 preview. Continue with cash if it is still safe.
      let simulated = await simulateLendingCall(deps.chain, plan, run, latest);
      if (!simulated && plan.kind === "withdraw-rescue") {
        const borrower = await readLendingBorrower(deps.chain, run.borrower, latest), reserve = await readLendingReserve(deps.chain, run.wallet, BigInt(run.sharesRaw), latest);
        plan = await planNext({ deps, row, run, head: latest, now: await deps.store.now(), borrower, reserve: { ...reserve, availableVaultAssets: 0n }, mayRescue: deps.enabled });
        simulated = plan !== null && await simulateLendingCall(deps.chain, plan, run, latest);
      }
      if (!simulated || plan === null) { hold(run, "simulation-refused"); await save(); return; }
    } catch { hold(run, "common-head-unavailable"); run.firstBreach = null; await save(); return; }
    if (previous === null || !run.placed || !deps.instance.canClaim || !lendingFreshHead(latest, await deps.store.now())) return;
    if (await lendingWitnessStatus(deps.chain, latest) !== "canonical") return;
    await dispatch(deps, row, fence, run, plan, latest, save);
  } finally { await deps.store.releaseFence(fence); }
}

async function dispatch(deps: LendingDeps, row: AgenticWallet, fence: AgenticFence, run: AgenticLendingRun, plan: LendingRawPlan, latest: GridHeader,
  save: (opts?: Parameters<AgenticStore["putLendingRun"]>[4]) => Promise<boolean>): Promise<void> {
  const { to, data } = buildLendingCall(plan, run);
  const prepared = deps.runner.prepareLendingSubmit(plan, { row, masterKey: deps.masterKey });
  let began = false;
  try {
    const startedAt = performance.now(), grant = await deps.store.grantBankrWriteSlot();
    if (grant === null || !deps.instance.canClaim) { await save(); return; }
    const step: LendingPending = { id: randomUUID(), kind: plan.kind, amountRaw: plan.amount.toString(),
      ...(plan.maxShares === undefined ? {} : { maxShares: plan.maxShares.toString() }), to, data, stage: "dispatched", hash: null,
      anchor: lendingHead(latest), claimant: fence.holder, fenceToken: fence.token };
    run.pending = step;
    deps.instance.beginDispatch(); began = true;
    if (!await save({ grant })) return;
    if (!deps.instance.canClaim || performance.now() - startedAt > BANKR_WRITE_GRANT_EXPIRY_MS) {
      run.pending = null; await save({ notSent: true }); return;
    }
    const result = await prepared.start(), cls = result.meta?.cls;
    const hash = result.kind === "ok" && cls === "broadcast" ? bankrHash((result.data as { transactionHash?: unknown }).transactionHash) : null;
    if (hash !== null && !run.effects.some(effect => effect.hash === hash)) { step.stage = "broadcast"; step.hash = hash; await save(); return; }
    if (result.kind === "not-started" || cls === "not-sent" || cls === "refused" || cls === "validation") {
      const reason = result.kind === "not-started" && result.meta?.reason === "credential" || result.kind === "cli-error" && result.name === "SESSION_EXPIRED"
        ? "key-revoked" : result.kind !== "cli-error" ? "bankr-unavailable" : GRID_REFUSALS.find(r => r.name === result.name)?.hold ?? "bankr-refused";
      run.pending = null;
      run.nextWriteAt = await deps.store.now() + (cls === "refused" || cls === "validation" ? BANKR_HOLD_RETRY_MS : BANKR_WRITE_SPACING_MS);
      if (row.state === "ending" && !isClear(plan) && cls !== "not-sent") run.continuationRequired = true;
      hold(run, reason);
      await save({ notSent: true });
      await recordAgenticConnection(deps.store, run.agentId, result, deps.base);
      return;
    }
    step.stage = "held"; step.reason = "submission-unknown"; hold(run, step.reason); await save();
  } finally {
    if (began) deps.instance.endDispatch();
    await prepared.close();
  }
}
