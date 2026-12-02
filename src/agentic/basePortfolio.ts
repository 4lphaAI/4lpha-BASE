/**
 * PORTFOLIO-SPEC 3.1, 4.1 to 4.4, 10.2: what a Base Smart Portfolio cycle reads beside the BSC one. The snapshot writes nothing:
 * the agent's own quantity of each stock comes from its committed orders less its recorded shortfalls (4.1), and every balance of
 * one valuation is read at one block (4.3). The only writes are `raiseOut` and `setMark`, which the worker calls after its commit
 * point (section 5).
 */
import type { Address } from "viem";
import type { AgentRecord } from "../store/agents.js";
import type { TradeIntentStore } from "../store/tradeIntents.js";
import { BASE_PINNED_STOCKS, BASE_USDC, baseLaneFactor } from "./base.js";
import { entryStop, walletBusyCauses } from "./baseAi.js";
import type { AgenticOrder } from "./domain.js";
import { committedSwapBlock, portfolioDependencies, type AgenticChain } from "./resolve.js";
import type { AgenticStore } from "./store.js";

/** 4.1 to 4.4: one valuation's facts, every balance at `block`; `stocks` in the order of the tokens asked. */
export type BasePortfolioSnapshot = {
  readonly block: bigint;
  /** The wallet's USDC at `block`, lane units. */
  readonly usdc: bigint;
  readonly stocks: readonly { readonly token: Address; readonly F: bigint; readonly out: bigint; readonly Q: bigint; readonly b: bigint; readonly h: bigint }[];
  /** 4.4: the stocks Bankr refused for the agent, with the slot of the refused leg's intent. */
  readonly refused: readonly { readonly token: Address; readonly slot: number }[];
  /** 4.1, 5 (the commit point): W's swap orders read again are the same rows in the same states (key, outcome, fill check, `updatedAt`). */
  unchanged(): Promise<boolean>;
};

/** 10.2: the agent's last complete valuation, display only (no decision reads it). Amounts are lane units. */
export type BasePortfolioMark = {
  readonly atMs: number;
  readonly block: bigint;
  readonly quoted: boolean;
  readonly stocks: readonly { readonly token: Address; readonly h: bigint; readonly value: bigint }[];
  readonly usdc: bigint;
  readonly cash: bigint;
  readonly cashCap: bigint;
  readonly netInvested: bigint;
};

type Execution = { readonly store: AgenticStore; readonly chain: AgenticChain; readonly intents: { readonly get?: TradeIntentStore["get"] } };
const walletOf = (agent: AgentRecord): Address => agent.walletAddress.toLowerCase() as Address;
const pinned = (token: string): boolean => BASE_PINNED_STOCKS.some(stock => stock.address.toLowerCase() === token.toLowerCase());
/** 4.4: the three refusal names that concern the stock itself; every other name concerns the wallet, the key, the moment or the request. */
const STOCK_REFUSAL = /:(BANKR_TOKEN_BLOCKED|BANKR_PRICE_IMPACT|BANKR_FEE_TOKEN)$/u;

/**
 * 4.1: the flows of a committed order by the DCA rule (`dcaLane.ts` `committedFlows`), with the stock taken from the order's own
 * side: all four members `bigint`, both lane amounts positive, each lane amount exactly its raw amount times its token's factor.
 * Null otherwise, also for a token outside the pinned list.
 */
export function portfolioFlows(order: AgenticOrder): { readonly stock: Address; readonly inputLane: bigint; readonly outputLane: bigint } | null {
  const flows = (order.evidence as { flows?: Record<string, unknown> } | null)?.flows;
  const stock = order.side === "buy" ? order.toToken : order.side === "sell" ? order.fromToken : null;
  if (stock === null || !pinned(stock) || flows === undefined || typeof flows.inputLane !== "bigint" || typeof flows.outputLane !== "bigint"
    || typeof flows.inputRaw !== "bigint" || typeof flows.outputRaw !== "bigint" || flows.inputLane <= 0n || flows.outputLane <= 0n) return null;
  const buy = order.side === "buy";
  if (flows.inputLane !== flows.inputRaw * baseLaneFactor(buy ? BASE_USDC : stock) || flows.outputLane !== flows.outputRaw * baseLaneFactor(buy ? stock : BASE_USDC)) return null;
  return { stock: stock.toLowerCase() as Address, inputLane: flows.inputLane, outputLane: flows.outputLane };
}

const reported = new Set<string>();
/** 4.1: one console line per order and process, as the DCA lane's `agentic_dca_flows_missing`. */
function reportFlowsMissing(order: AgenticOrder): void {
  if (reported.has(order.idempotencyKey)) return;
  reported.add(order.idempotencyKey);
  console.error("agentic_portfolio_flows_missing", order.idempotencyKey);
}

/** 4.1, 5: the state of W's swap orders that the commit point compares, keyed by order and independent of row order. */
const ordersState = (orders: readonly AgenticOrder[]): string => orders.filter(o => o.kind === "swap")
  .map(o => `${o.idempotencyKey}|${o.outcome}|${o.fillCheck}|${o.updatedAt}`).sort().join(",");


/** 4.1 to 4.4. Reads `orders(W)` once; a defect or an unreadable store is `ledger-unavailable`, no balance at an eligible block `balance-unavailable`. */
export async function basePortfolioSnapshot(execution: Execution, agent: AgentRecord, tokens: readonly Address[]): Promise<BasePortfolioSnapshot | "ledger-unavailable" | "balance-unavailable"> {
  const { store } = execution, W = walletOf(agent), chain = execution.chain.at?.("latest") ?? execution.chain;
  let orders: AgenticOrder[], out: ReadonlyMap<string, bigint>;
  try { orders = await store.orders(W); out = await store.portfolioOut(agent.id); } catch { return "ledger-unavailable"; }
  // F = outputs of committed buys - inputs of committed sells, over this agent's own swap orders only; open rows are not counted.
  const F = new Map<string, bigint>();
  let defect = false;
  for (const order of orders.filter(o => o.kind === "swap" && o.agentId === agent.id && o.outcome === "committed")) {
    const flows = portfolioFlows(order);
    if (flows === null) { reportFlowsMissing(order); defect = true; continue; }
    F.set(flows.stock, (F.get(flows.stock) ?? 0n) + (order.side === "buy" ? flows.outputLane : -flows.inputLane));
  }
  if (defect || [...F.values()].some(value => value < 0n)) return "ledger-unavailable";
  const rows: { token: Address; F: bigint; out: bigint; Q: bigint }[] = [];
  for (const token of tokens) {
    const key = token.toLowerCase(), own = F.get(key) ?? 0n, short = out.get(key) ?? 0n;
    if (!pinned(token) || own < short) return "ledger-unavailable";
    rows.push({ token: key as Address, F: own, out: short, Q: own - short });
  }
  // 4.4: refused legs, attributed by their intent's slot and never by the order's time.
  const refused: { token: Address; slot: number }[] = [];
  try {
    for (const order of orders.filter(o => o.kind === "swap" && o.agentId === agent.id && o.outcome === "rolled-back" && o.decisionId !== null && STOCK_REFUSAL.test(o.cliResult ?? ""))) {
      const stock = (order.side === "buy" ? order.toToken : order.fromToken)?.toLowerCase();
      if (stock === undefined || !rows.some(row => row.token === stock)) continue;
      if (execution.intents.get === undefined) return "ledger-unavailable";
      const intent = await execution.intents.get(agent.ownerAddress, agent.id, order.decisionId!);
      if (intent?.portfolioSlot !== undefined && intent.portfolioSlot !== null) refused.push({ token: stock as Address, slot: intent.portfolioSlot });
    }
  } catch { return "ledger-unavailable"; }
  // 4.3: the cash and every stock at one block, at or past every committed order of the wallet (all of W's rows, not only this agent's).
  const after = committedSwapBlock(orders);
  const read = after === null || chain.balancesFrom === undefined ? null : await chain.balancesFrom(W, [BASE_USDC, ...rows.map(row => row.token)], after, portfolioDependencies(orders));
  if (read === null || read.balances.length !== rows.length + 1) return "balance-unavailable";
  const state = ordersState(orders);
  return { block: read.block, usdc: read.balances[0]!,
    stocks: rows.map((row, index) => { const b = read.balances[index + 1]!; return { ...row, b, h: row.Q < b ? row.Q : b }; }),
    refused,
    async unchanged() {
      try {
        if (read.blockHash !== undefined) {
          const current = await chain.blockHashAt?.(read.block);
          if (current?.kind !== "hash" || current.hash !== read.blockHash) return false;
        }
        return ordersState(await store.orders(W)) === state;
      } catch { return false; }
    } };
}

/** 10.2: a stored mark parses exactly (decimal strings in lane units, lowercase addresses, nothing more) or reads as null. */
export function parseBasePortfolioMark(row: { readonly mark: unknown; readonly atMs: number } | null): BasePortfolioMark | null {
  if (row === null || !Number.isSafeInteger(row.atMs) || typeof row.mark !== "object" || row.mark === null || Array.isArray(row.mark)) return null;
  const m = row.mark as Record<string, unknown>, digits = (value: unknown, signed = false): value is string => typeof value === "string" && (signed ? /^-?(0|[1-9]\d*)$/u : /^(0|[1-9]\d*)$/u).test(value);
  if (Object.keys(m).sort().join(",") !== "block,cash,cashCap,netInvested,quoted,stocks,usdc" || !digits(m["block"]) || typeof m["quoted"] !== "boolean"
    || !digits(m["usdc"]) || !digits(m["cash"]) || !digits(m["cashCap"]) || !digits(m["netInvested"], true) || !Array.isArray(m["stocks"])) return null;
  const stocks: { token: Address; h: bigint; value: bigint }[] = [];
  for (const item of m["stocks"] as unknown[]) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const s = item as Record<string, unknown>;
    if (Object.keys(s).sort().join(",") !== "h,token,value" || typeof s["token"] !== "string" || !/^0x[0-9a-f]{40}$/u.test(s["token"]) || !digits(s["h"]) || !digits(s["value"])) return null;
    stocks.push({ token: s["token"] as Address, h: BigInt(s["h"]), value: BigInt(s["value"]) });
  }
  return { atMs: row.atMs, block: BigInt(m["block"]), quoted: m["quoted"], stocks, usdc: BigInt(m["usdc"]), cash: BigInt(m["cash"]), cashCap: BigInt(m["cashCap"]), netInvested: BigInt(m["netInvested"]) };
}

/** 3.1: the dependency `createAgenticWorkerDeps` sets whenever the Base configuration is present, whatever `ai` is. */
export function createBasePortfolio(execution: Execution) {
  const reads = { store: execution.store, chain: execution.chain };
  return {
    walletBusy: async (agent: AgentRecord): Promise<boolean> => (await walletBusyCauses(reads, agent)).length > 0,
    entryStop: (agent: AgentRecord) => entryStop(reads, agent),
    snapshot: (agent: AgentRecord, tokens: readonly Address[]) => basePortfolioSnapshot(execution, agent, tokens),
    raiseOut: (agent: AgentRecord, token: Address, outLane: bigint) => execution.store.raiseOut(agent.id, token, outLane),
    mark: async (agentId: string): Promise<BasePortfolioMark | null> => parseBasePortfolioMark(await execution.store.portfolioMark(agentId)),
    setMark: (agentId: string, mark: BasePortfolioMark): Promise<void> => execution.store.putPortfolioMark(agentId, { block: mark.block.toString(), quoted: mark.quoted,
      stocks: mark.stocks.map(stock => ({ token: stock.token.toLowerCase(), h: stock.h.toString(), value: stock.value.toString() })),
      usdc: mark.usdc.toString(), cash: mark.cash.toString(), cashCap: mark.cashCap.toString(), netInvested: mark.netInvested.toString() }, mark.atMs),
  };
}
