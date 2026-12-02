import type { Address, Hex } from "viem";
import type { AgenticWallet } from "./domain.js";
import { BASE_USDC, baseLaneFactor } from "./base.js";
import type { LendingBorrowerState, LendingReserveState } from "./lendingChain.js";
import { lendingMin } from "./lendingMath.js";
import type { LendingRawPlan } from "./lendingProtocol.js";
import type { GridHeader } from "./slipstream.js";

export type LendingAccepted = {
  version: number;
  liquidBps: number;
  triggerHf: string;
  targetHf: string;
  maxRepayUsdcRaw: string;
  cooldownSeconds: number;
  rescueCount: number;
};
export type LendingHead = { number: string; hash: Hex; timestamp: string };
export type LendingPending = {
  id: string;
  kind: LendingRawPlan["kind"];
  amountRaw: string;
  maxShares?: string;
  to: Address;
  data: Hex;
  stage: "dispatched" | "broadcast" | "held";
  hash: Hex | null;
  anchor: LendingHead;
  claimant: string;
  fenceToken: string;
  reason?: string;
};
export type LendingEffect = {
  id: string;
  kind: LendingPending["kind"] | "verified-revert";
  hash: Hex;
  block: LendingHead;
  finalized: boolean;
  cashDeltaRaw: string;
  shareDeltaRaw: string;
  repaidUsdcRaw: string;
  debtSharesRepaid: string;
  gasCostWei: string | null;
};
export type LendingPreview = ReturnType<typeof lendingPreview>;
export type AgenticLendingRun = {
  version: number;
  agentId: string;
  wallet: Address;
  borrower: Address;
  budgetUsdcRaw: string;
  settings: LendingAccepted;
  phase: "awaiting-placement" | "arming" | "armed" | "rescuing" | "held" | "retiring" | "partially-retired" | "closed";
  placed: boolean;
  deposited: boolean;
  pending: LendingPending | null;
  effects: LendingEffect[];
  halt: "reorg" | null;
  reason: string | null;
  snapshot: LendingPreview | null;
  lastObservation: LendingHead | null;
  firstBreach: LendingHead | null;
  rescue: { observation: LendingHead; ceilingRaw: string; withdrawn: boolean; paid: boolean } | null;
  lastRepayAt: number | null;
  lastClearAt: number | null;
  nextWriteAt: number;
  continuationRequired: boolean;
  cashUsdcRaw: string;
  availableCashUsdcRaw: string;
  sharesRaw: string;
  suppliedPrincipalUsdcRaw: string;
  costBasisUsdcRaw: string;
  markedAssetsUsdcRaw: string | null;
  withdrawableAssetsUsdcRaw: string | null;
  redeemableSharesRaw: string | null;
  realizedYieldUsdcRaw: string;
  repaidUsdcRaw: string;
  repaySpendUsdcRaw: string;
  returnedUsdcRaw: string;
  gasSpentWei: string;
  unknownGasReceipts: number;
  earnAllowanceRaw: string;
  repayAllowanceRaw: string;
};

export const lendingHead = (head: GridHeader): LendingHead => ({ number: head.number.toString(), hash: head.hash, timestamp: head.timestamp.toString() });
export const storedLendingHead = (head: LendingHead) => ({ number: BigInt(head.number), hash: head.hash, timestamp: BigInt(head.timestamp) });

export function lendingPreview(read: LendingBorrowerState) {
  return { borrower: read.borrower, observationBlock: read.head.number.toString(), observationBlockHash: read.head.hash,
    observationAt: Number(read.head.timestamp) * 1_000, collaterals: read.collaterals.filter(c => c.enabled && c.suppliedRaw > 0n).map(c =>
      ({ symbol: c.symbol, address: c.address, amountRaw: c.suppliedRaw.toString(), decimals: c.decimals })),
    debtUsdcRaw: read.debtUsdcRaw.toString(), healthFactor: read.hfWad?.toString() ?? null, giverEnabled: read.giverEnabled,
    supported: read.guardable, reason: read.reason };
}

export function newLendingRun(row: AgenticWallet): AgenticLendingRun {
  const s = row.hireParams!.settings;
  const facts = row.hireFacts!.lending!;
  return { version: 0, agentId: row.agentId!, wallet: row.walletAddress!, borrower: facts.borrower,
    budgetUsdcRaw: (BigInt(s.capitalQuoteWei!) / baseLaneFactor(BASE_USDC)).toString(),
    settings: { version: 1, liquidBps: s.lendingLiquidBps!, triggerHf: s.lendingTriggerHf!, targetHf: s.lendingTargetHf!,
      maxRepayUsdcRaw: s.lendingMaxRepayUsdcRaw!, cooldownSeconds: s.lendingCooldownSeconds!, rescueCount: s.lendingRescueCount! },
    phase: "awaiting-placement", placed: false, deposited: false, pending: null, effects: [], halt: null, reason: null,
    snapshot: facts.preview, lastObservation: null, firstBreach: null, rescue: null, lastRepayAt: null, lastClearAt: null,
    nextWriteAt: 0, continuationRequired: false, cashUsdcRaw: "0", availableCashUsdcRaw: "0", sharesRaw: "0", suppliedPrincipalUsdcRaw: "0",
    costBasisUsdcRaw: "0", markedAssetsUsdcRaw: null, withdrawableAssetsUsdcRaw: null, redeemableSharesRaw: null, realizedYieldUsdcRaw: "0",
    repaidUsdcRaw: "0", repaySpendUsdcRaw: "0", returnedUsdcRaw: "0", gasSpentWei: "0", unknownGasReceipts: 0, earnAllowanceRaw: "0", repayAllowanceRaw: "0" };
}

export function lendingObligates(run: AgenticLendingRun): boolean {
  return run.phase !== "closed" || run.halt !== null || run.pending !== null || run.sharesRaw !== "0"
    || run.earnAllowanceRaw !== "0" || run.repayAllowanceRaw !== "0" || run.effects.some(effect => !effect.finalized);
}

export function markLendingReserve(run: AgenticLendingRun, reserve: LendingReserveState): void {
  run.availableCashUsdcRaw = lendingMin(BigInt(run.cashUsdcRaw), reserve.cashUsdcRaw).toString();
  run.markedAssetsUsdcRaw = reserve.markedAssets.toString();
  run.withdrawableAssetsUsdcRaw = reserve.availableVaultAssets.toString();
  run.redeemableSharesRaw = reserve.redeemableShares.toString();
}

export function lendingProjection(run: AgenticLendingRun) {
  const { wallet, borrower, phase, settings, reason, budgetUsdcRaw, cashUsdcRaw, availableCashUsdcRaw, sharesRaw, suppliedPrincipalUsdcRaw,
    costBasisUsdcRaw, markedAssetsUsdcRaw, withdrawableAssetsUsdcRaw, redeemableSharesRaw, realizedYieldUsdcRaw, repaidUsdcRaw,
    repaySpendUsdcRaw, returnedUsdcRaw, gasSpentWei, unknownGasReceipts, earnAllowanceRaw, repayAllowanceRaw, continuationRequired } = run;
  const netYieldUsdcRaw = markedAssetsUsdcRaw === null ? null
    : (BigInt(realizedYieldUsdcRaw) + BigInt(markedAssetsUsdcRaw) - BigInt(costBasisUsdcRaw)).toString();
  return { ...run.snapshot, wallet, borrower, phase, settings, reason, budgetUsdcRaw, cashUsdcRaw, availableCashUsdcRaw, sharesRaw,
    suppliedPrincipalUsdcRaw, costBasisUsdcRaw, markedAssetsUsdcRaw, withdrawableAssetsUsdcRaw, redeemableSharesRaw, netYieldUsdcRaw,
    realizedYieldUsdcRaw, repaidUsdcRaw, repaySpendUsdcRaw, returnedUsdcRaw, gasSpentWei, unknownGasReceipts, earnAllowanceRaw,
    repayAllowanceRaw, continuationRequired, pendingWitnesses: run.effects.filter(effect => !effect.finalized).length,
    history: run.effects.slice(-30), pending: run.pending === null ? null : { kind: run.pending.kind, stage: run.pending.stage, hash: run.pending.hash,
      amountRaw: run.pending.amountRaw } };
}
