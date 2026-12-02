import type { Hex } from "viem";
import type { AgenticOrder } from "./domain.js";
import type { AgenticStore } from "./store.js";
import type { GridChain } from "./slipstream.js";

export type GridShiftLatestScope = "shift" | "refill";
// The opening format has no scope. New scopes are accepted only on their matching order kind and plan.
export type GridArmLatestWitness = { state: "pending" | "final" | "orphaned"; block: number; blockHash: Hex; txHash: Hex; scope?: GridShiftLatestScope };
export type GridArmLatestStatus = "clear" | "canonical-pending" | "wait" | "orphaned";

const hash = (value: unknown): value is Hex => typeof value === "string" && /^0x[0-9a-fA-F]{64}$/u.test(value);
const sameHash = (a: Hex, b: Hex): boolean => a.toLowerCase() === b.toLowerCase();

export function isGridArmSwap(order: AgenticOrder): boolean {
  const prefix = `grid-arm:${order.agentId}:`;
  return order.kind === "swap" && order.side === "buy" && order.decisionId?.startsWith(prefix) === true
    && /^[1-9]\d*$/u.test(order.decisionId.slice(prefix.length));
}

export function isGridArmOrder(order: AgenticOrder): boolean {
  const step = order.gridStep as { kind?: unknown; purpose?: unknown } | null | undefined;
  return isGridArmSwap(order) || order.kind === "grid-arm" && step?.kind === "grid-arm"
    || order.kind === "grid-approve" && step?.kind === "grid-approve" && step.purpose === "arm";
}

export function gridShiftLatestScope(order: AgenticOrder): GridShiftLatestScope | undefined {
  const step = order.gridStep as { kind?: unknown; purpose?: unknown } | null | undefined;
  if (order.kind === "grid-shift" && step?.kind === "grid-shift") return "shift";
  if (order.kind === "grid-approve" && step?.kind === "grid-approve" && step.purpose === "refill") return "refill";
  return undefined;
}

/** Latest receipts need the hash bound to this successful Bankr response, including on restart. */
export function isGridAcceptedBroadcast(order: AgenticOrder): boolean {
  return order.outcome === "open" && hash(order.txHash) && hash(order.returnedOrderId) && sameHash(order.txHash, order.returnedOrderId)
    && order.response === "accepted" && order.gridDisposition === "broadcast" && order.holdReason === null && order.requestStartedAt != null;
}

export function gridArmLatestWitness(evidence: unknown): GridArmLatestWitness | null {
  const witness = (evidence as { gridArmLatest?: Partial<GridArmLatestWitness> } | null | undefined)?.gridArmLatest;
  if (witness == null || typeof witness !== "object" || !["pending", "final", "orphaned"].includes(witness.state ?? "") || typeof witness.block !== "number"
    || Object.hasOwn(witness, "scope") && witness.scope !== "shift" && witness.scope !== "refill"
    || !Number.isSafeInteger(witness.block) || witness.block < 0 || !hash(witness.blockHash) || !hash(witness.txHash)) return null;
  return witness as GridArmLatestWitness;
}

export function gridArmLatestState(evidence: unknown): GridArmLatestWitness["state"] | "invalid" | null {
  if (evidence === null || typeof evidence !== "object" || !Object.hasOwn(evidence, "gridArmLatest")) return null;
  return gridArmLatestWitness(evidence)?.state ?? "invalid";
}

export function gridArmLatestOrderState(order: AgenticOrder): ReturnType<typeof gridArmLatestState> {
  const state = gridArmLatestState(order.evidence);
  if (state === null || state === "invalid") return state;
  const witness = gridArmLatestWitness(order.evidence)!;
  const matchesScope = witness.scope === undefined ? isGridArmOrder(order) : witness.scope === gridShiftLatestScope(order);
  return matchesScope && order.outcome === "committed" && hash(order.txHash) && sameHash(witness.txHash, order.txHash) ? state : "invalid";
}

/**
 * Hotfix 2026-12-02 (operator: "sửa luôn phần plane cho residual tự đóng"): the witnesses that suspend the finalized inventory pass
 * (GRID-SPEC 7.9). GRID-OPEN-LATEST-SPEC suspends it until every opening witness is final; GRID-SHIFT-LATEST-SPEC only lets residual
 * bookkeeping wait for finality, so a valid pending shift or refill witness no longer suspends it (a grid that shifted about every
 * 20 minutes never closed its old rungs). An orphaned or invalid witness of any scope still suspends it.
 */
export function gridInventoryBlockedBy(order: AgenticOrder): boolean {
  const state = gridArmLatestOrderState(order);
  return state !== null && state !== "final" && !(state === "pending" && gridArmLatestWitness(order.evidence)?.scope !== undefined);
}

/** Pending receipts permit dependent writes only after an agreed canonical read. Orphans remain latched. */
export async function checkGridArmLatest(store: AgenticStore, chain: GridChain, agentId: string): Promise<GridArmLatestStatus> {
  const orders = await store.gridArmLatestOrders(agentId, true);
  const pending: { order: AgenticOrder; witness: GridArmLatestWitness }[] = [];
  let orphaned = false, wait = false, canonicallyPending = false;
  for (const order of orders) {
    const state = gridArmLatestOrderState(order);
    if (state === "invalid" || state === "orphaned") orphaned = true;
    else if (state === "pending") pending.push({ order, witness: gridArmLatestWitness(order.evidence)! });
  }
  if (pending.length > 0) {
    const [latest, finalized] = await Promise.allSettled([chain.header("latest"), chain.header("finalized")]);
    if (latest.status === "fulfilled" && finalized.status === "fulfilled" && (finalized.value.number > latest.value.number
      || finalized.value.number === latest.value.number && !sameHash(finalized.value.hash, latest.value.hash))) return orphaned ? "orphaned" : "wait";
    const canonical = await Promise.allSettled(pending.map(({ witness }) => latest.status === "fulfilled" && latest.value.number >= BigInt(witness.block)
      ? chain.headerByNumber(BigInt(witness.block)) : Promise.resolve(null)));
    for (const [i, { order, witness }] of pending.entries()) {
      const read = canonical[i]!;
      if (read.status !== "fulfilled" || read.value === null || read.value.number !== BigInt(witness.block) || !hash(read.value.hash)
        || latest.status === "fulfilled" && latest.value.number === read.value.number && !sameHash(latest.value.hash, read.value.hash)
        || finalized.status === "fulfilled" && finalized.value.number === read.value.number && !sameHash(finalized.value.hash, read.value.hash)) { wait = true; continue; }
      if (!sameHash(read.value.hash, witness.blockHash)) {
        await store.transitionGridArmLatest(order, witness, "orphaned");
        orphaned = true;
      } else if (finalized.status !== "fulfilled") wait = true;
      else if (finalized.value.number < read.value.number) canonicallyPending = true;
      else if (!await store.transitionGridArmLatest(order, witness, "final")) wait = true;
    }
  }
  return orphaned ? "orphaned" : wait ? "wait" : canonicallyPending ? "canonical-pending" : "clear";
}
