import type { Address, Hex } from "viem";
import type { LpRange } from "./lpMath.js";
import type { LpBreachObservation } from "./lpMath.js";
import type { GridHeader } from "./slipstream.js";
import type { LpRawPlan } from "./lpProtocol.js";

export type LpPair = { amount0: string; amount1: string };
export const LP_EMPTY_PAIR: LpPair = { amount0: "0", amount1: "0" };
type Wire<T> = T extends bigint ? string : T extends object ? { [K in keyof T]: Wire<T[K]> } : T;
type LpAnchor = Wire<Pick<GridHeader, "number" | "hash" | "parentHash" | "timestamp">>;
type LpSwapPlan = { kind: "swap"; tokenIn: 0 | 1; input: string; minimum: string; request: string; anchor: number };
export type LpPlan = Wire<LpRawPlan> | LpSwapPlan;
export type LpPosition = LpRange & { tokenId: string; liquidity: string; mintBlock: string; history: Hex[] };
export type LpOperation = { kind: "open" | "rotate" | "compound" | "close"; assets: LpPair; range: LpRange; swapped: boolean;
  withdrawn: boolean; collected: boolean; side: "above" | "below" | null; swapRange?: LpRange };
export type LpWitness = { number: string; hash: Hex; transactionHash: Hex; finalized: boolean };
/** atMs: the block time of the transaction, recorded since 2026-12-05 (older records have none). */
type LpTransaction = { kind: string; hash: Hex; atMs?: number; plan?: LpPlan; assetDelta?: LpPair; principal?: LpPair; userOpHash?: Hex;
  tokenIdBefore?: string | null; tokenIdAfter?: string | null; liquidityAfter?: string | null };
/** Run log (2026-12-05): a dispatch that did not land as planned. Display and debugging only; no decision reads it. */
export type LpEvent = { atMs: number; kind: string; outcome: "refused" | "send-refused" | "held"; reason: string; hash: Hex | null };
export const LP_EVENTS_KEPT = 30;
export type LpRecordedStep = { id: string; plan: LpPlan; status: "prepared" | "dispatched" | "broadcast" | "held"; hash: Hex | null;
  claimant: string | null; fenceToken: string | null; anchor: LpAnchor; rawSold?: string; rawReceived?: string;
  reason?: "split-swap" | "failed-answer" | "unknown" | "disputed"; feeProven?: boolean };
export type AgenticLpRun = {
  version: number; agentId: string; wallet: Address; stock: Address; pool: Address;
  phase: "opening" | "active" | "rotating" | "compounding" | "closing" | "closed" | "stranded" | "held";
  position: LpPosition | null; operation: LpOperation | null; step: LpRecordedStep | null;
  fees: LpPair | null; claimedFees: LpPair; compounded: LpPair; residual: LpPair;
  feeResidual?: LpPair;
  lastAction: string | null; witnesses: LpWitness[]; transactions: LpTransaction[];
  /** LP-SAMPLING-SPEC 2.7: `ready*` keep the original ready sample once a refresh has moved the breach to a newer head. */
  breach: (Wire<LpBreachObservation> & { readyAtMs?: number; readyBlock?: string; readyHash?: Hex }) | null;
  lastObservation: { number: string; hash: Hex } | null; exits: number[]; nextWriteAt: number;
  parked: "above" | "below" | null; hold: "reorg" | null;
  refusal?: string | null;
  feeCheckpoint?: { tokenId: string; block: string; hash: Hex } | null;
  feeAttributionIncomplete?: boolean;
  /** LP-SAMPLING-SPEC 2.11: the transactions after which an operator-ruled release of a held hashless swap was consumed (each once). */
  operatorReleases?: string[];
  /** Run log (2026-12-05): the last LP_EVENTS_KEPT failed dispatches, oldest first. */
  events?: LpEvent[];
  observer?: string | null;
  openedAt?: number | null;
};

export function lpWireAnchor({ number, hash, parentHash, timestamp }: GridHeader): LpAnchor {
  return { number: number.toString(), hash, parentHash, timestamp: timestamp.toString() };
}

export function lpProjection(run: AgenticLpRun) {
  const blockOf = new Map(run.witnesses.map(w => [w.transactionHash.toLowerCase(), w.number]));
  return { pool: run.pool, stock: run.stock, phase: run.hold !== null || run.step?.status === "held" ? "held" as const : run.phase,
    position: run.position === null ? null : { tokenId: run.position.tokenId, liquidity: run.position.liquidity, tickLower: run.position.tickLower, tickUpper: run.position.tickUpper },
    fees: run.fees, claimedFees: run.claimedFees, compounded: run.compounded, residual: run.residual, feeResidual: run.feeResidual ?? LP_EMPTY_PAIR,
    feeAttributionIncomplete: run.feeAttributionIncomplete ?? false,
    inWallet: run.operation?.assets ?? LP_EMPTY_PAIR, lastAction: run.lastAction, transactions: run.transactions.slice(-30).map(({ kind, hash, atMs }) => {
      const block = blockOf.get(hash.toLowerCase());
      return { kind, hash, ...(atMs === undefined ? {} : { atMs }), ...(block === undefined ? {} : { block }) };
    }),
    events: (run.events ?? []).slice(-LP_EVENTS_KEPT),
    pending: run.step === null ? null : { kind: run.step.plan.kind, status: run.step.status, hash: run.step.hash },
    pendingWitnesses: run.witnesses.filter(w => !w.finalized).length, refusal: run.refusal ?? null, hold: run.hold };
}
