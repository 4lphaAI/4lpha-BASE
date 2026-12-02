/**
 * AI-TRADE-SPEC 3.1 to 3.2, 5.2 to 5.3 and 6.1: what the Base AI Trade lanes read beside the BSC ones. Nothing here writes: the
 * checks stop work before it starts, the executor and the claim stay the authority (5.2 check 7).
 */
import type { Address } from "viem";
import type { FetchLike } from "../clients/dataPlane.js";
import type { AgentRecord } from "../store/agents.js";
import { createTradeLlm, type TradeLlm } from "../trade/llm.js";
import { HttpTradeDataPlaneReads, type TradeDataPlaneReads } from "../trade/dataPlaneReads.js";
import type { TradeWorkerDeps } from "../trade/worker.js";
import { BASE_LLM_BASE_URL, BASE_NO_DATA_PLANE } from "./base.js";
import { committedSwapBlock, type AgenticChain } from "./resolve.js";
import type { AgenticStore } from "./store.js";

type SixReads = Required<Pick<TradeDataPlaneReads, "universe" | "featurePools" | "featuresBatch" | "underlyingFeatureIndex" | "underlyingFeaturesBatch" | "usEquityRegime">>;
/** AI-TRADE-SPEC 3.2: the six reads of the AI lanes, and the three required ones of `TradeDataPlaneReads` that reject. No Flash, simulate or meme method exists on it. */
export type BaseAiReads = SixReads & Pick<TradeDataPlaneReads, "security" | "tokensBatch" | "eligibilityBatch">;

/** A wrapper object and not the reader narrowed by a type: a type does not stop a call at run time, and `enrichFeatures` takes the whole reader (3.2). */
export function createBaseAiReads(dataPlane: SixReads): BaseAiReads {
  return {
    universe: (lane, signal) => lane === "bstocks" ? dataPlane.universe(lane, signal) : BASE_NO_DATA_PLANE.universe(lane, signal),
    featurePools: signal => dataPlane.featurePools(signal),
    featuresBatch: (pools, interval, signal) => dataPlane.featuresBatch(pools, interval, signal),
    underlyingFeatureIndex: signal => dataPlane.underlyingFeatureIndex(signal),
    underlyingFeaturesBatch: (tokens, interval, signal) => dataPlane.underlyingFeaturesBatch(tokens, interval, signal),
    usEquityRegime: signal => dataPlane.usEquityRegime(signal),
    security: BASE_NO_DATA_PLANE.security, tokensBatch: BASE_NO_DATA_PLANE.tokensBatch, eligibilityBatch: BASE_NO_DATA_PLANE.eligibilityBatch,
  };
}

/**
 * AI-TRADE-SPEC 3.1: every model client of Base, primary and fallback, worker and gate tool. The endpoint is the constant and
 * a redirect is an error, so no prompt and no key reaches another host. With no key (a daemon with the flag off) it is a local
 * client whose `complete` throws without a request: a model exit is then `unavailable-hold` and everything else runs.
 */
export function createBaseLlm(modelId: string, key: string, fetchFn: FetchLike = (url, init) => fetch(url, init)): TradeLlm {
  if (key === "") return { complete: async () => { throw new Error("AGENTIC_AI_LLM_MISSING"); } };
  return createTradeLlm({ readKey: () => key, model: modelId, baseUrl: BASE_LLM_BASE_URL, fetch: (url, init) => fetchFn(url, { ...init, redirect: "error" }) });
}

/** What `createAgenticWorkerDeps` takes on Base to compose the AI lane (3.1). */
export type BaseAiInput = { readonly entries: boolean; readonly reads: BaseAiReads };

/**
 * AI-TRADE-SPEC 3.1: the one builder of the Base AI set from the environment, used by the daemon and by the gate tool's cycle.
 * With entries on, a missing key or another endpoint refuses. The key is read once here and never logged. `DATA_PLANE_URL` is
 * required by the caller, which also resolves the two mode variables as the BSC `main` does.
 */
export function resolveBaseAi(env: NodeJS.ProcessEnv, entries: boolean, modes: Required<Pick<TradeWorkerDeps, "entryTimingMode" | "tradfiExitRulesMode">>, fetchFn?: FetchLike): {
  readonly ai: BaseAiInput; readonly bootLine: string; readonly shared: Pick<TradeWorkerDeps, "llmFor" | "modelOverride" | "entryTimingMode" | "tradfiExitRulesMode"> } {
  const key = env["TRADE_LLM_API_KEY"]?.trim() ?? "", endpoint = env["TRADE_LLM_BASE_URL"]?.trim() ?? "";
  if (entries && key === "") throw new Error("AGENTIC_AI_LLM_REQUIRED");
  if (entries && endpoint !== "" && endpoint.replace(/\/$/u, "") !== BASE_LLM_BASE_URL) throw new Error("AGENTIC_AI_LLM_ENDPOINT");
  const model = env["TRADE_LLM_MODEL"]?.trim() ?? "", fallback = env["TRADE_LLM_FALLBACK_MODEL"]?.trim() ?? "";
  const url = env["DATA_PLANE_URL"]?.trim() ?? "", token = env["DATA_PLANE_TOKEN"]?.trim() ?? "";
  const clients = new Map<string, TradeLlm>();
  return {
    ai: { entries, reads: createBaseAiReads(new HttpTradeDataPlaneReads({ baseUrl: url, ...(token === "" ? {} : { token }), ...(fetchFn === undefined ? {} : { fetch: fetchFn }) })) },
    shared: { ...modes, ...(model === "" ? {} : { modelOverride: { primary: model, ...(fallback === "" ? {} : { fallback }) } }),
      llmFor(modelId) {
        const client = clients.get(modelId) ?? createBaseLlm(modelId, key, fetchFn);
        clients.set(modelId, client);
        return client;
      } },
    bootLine: `base-ai entries=${entries} llm=${new URL(BASE_LLM_BASE_URL).host} data-plane=${url === "" ? "missing" : "configured"} timing=${modes.entryTimingMode} exit-rules=${modes.tradfiExitRulesMode}`,
  };
}

type BaseAiExecution = { readonly store: AgenticStore; readonly chain: AgenticChain };
const walletOf = (agent: AgentRecord): Address => agent.walletAddress.toLowerCase() as Address;

/**
 * AI-TRADE-SPEC 5.2, `walletBusy`: every cause that stops buys, sells, quotes, model calls and paid calls of W; a read that
 * fails is a cause. The gate tool's `status` prints this list, so it is the function the listing uses. `open-order` names the
 * part of `walletObligations` that is an order not final yet.
 */
export async function walletBusyCauses(deps: BaseAiExecution, agent: AgentRecord): Promise<readonly string[]> {
  const causes: string[] = [];
  try {
    const { store } = deps, W = walletOf(agent), row = await store.byAgent(agent.id), now = await store.now();
    if (row === null || row.state !== "bound") causes.push("not-bound");
    else if (row.hireEndMs === null || now + 5_000 >= row.hireEndMs) causes.push("term-end");
    if (await store.walletObligations(W)) causes.push((await store.orders(W)).some(o => o.outcome === "open" || o.fillCheck === "pending") ? "open-order" : "obligation");
    if ((await store.wallets()).some(w => w.walletAddress === W && (w.nextWriteAt ?? 0) > now)) causes.push("cooling-down");
    if (row !== null && row.settingsHold !== null) causes.push("settings-hold");
    if (await store.agentBlocked(agent.id, W)) causes.push("blocked");
  } catch { causes.push("unreadable"); }
  return causes;
}

/** AI-TRADE-SPEC 5.2, `entryStop`: entries only. The claim's own cutoff bound, in front of the quotes. */
export async function entryStop(deps: BaseAiExecution, agent: AgentRecord): Promise<"entries-stopped" | "entry-cutoff" | null> {
  const row = await deps.store.byAgent(agent.id);
  if (row === null || row.entriesStopped !== null || row.drainRequestedAt !== null) return "entries-stopped";
  return row.entryCutoffMs === null || await deps.store.now() + 5_000 >= row.entryCutoffMs ? "entry-cutoff" : null;
}

/** AI-TRADE-SPEC 6.1: a claim is the one write that authorizes a send, so a row that cannot be read counts as claimed. */
export async function claimMade(deps: BaseAiExecution, idempotencyKey: string): Promise<boolean> {
  try { return (await deps.store.getOrder(idempotencyKey))?.claimedAt != null; } catch { return true; }
}

/** TRADING-INSTANT-SPEC 4.5: lane units at a safe block that has seen every committed swap of W. */
export async function baseAiBalance(deps: BaseAiExecution, agent: AgentRecord, token: Address): Promise<bigint | null> {
  try {
    const W = walletOf(agent), after = committedSwapBlock(await deps.store.orders(W));
    const chain = deps.chain.at?.("safe") ?? deps.chain;
    return after === null ? null : await chain.balanceFrom?.(W, token, after) ?? null;
  } catch { return null; }
}

/** AI-TRADE-SPEC 3.1: the dependency `createAgenticWorkerDeps` sets. `cmc` and `paidData` belong to the paid half: false, and nothing (19). */
export function createBaseAi(execution: BaseAiExecution, input: BaseAiInput): NonNullable<TradeWorkerDeps["baseAi"]> {
  return {
    entries: input.entries, cmc: false, reads: input.reads,
    walletBusy: async agent => (await walletBusyCauses(execution, agent)).length > 0,
    entryStop: agent => entryStop(execution, agent),
    claimMade: key => claimMade(execution, key),
    unfinalBuys: (agent, token) => execution.store.unfinalBuys(walletOf(agent), token),
    balance: (agent, token) => baseAiBalance(execution, agent, token),
    paidData: async () => undefined,
  };
}

/**
 * AI-TRADE-SPEC 5.2, the two guards: the copy of the deps the AI lanes of Base get. Every diagnostic quote and every model
 * attempt reads the cycle's mark, then `walletBusy`, before its own request, and sets the mark when either says stop.
 */
export function baseAiLaneDeps(deps: TradeWorkerDeps, agent: AgentRecord, counts: { stopped?: boolean }): TradeWorkerDeps {
  const stopped = async (): Promise<boolean> => {
    if (counts.stopped !== true && await deps.baseAi!.walletBusy(agent)) counts.stopped = true;
    return counts.stopped === true;
  };
  return {
    ...deps,
    ...(deps.rfqStocks === undefined ? {} : { rfqStocks: { active: deps.rfqStocks.active,
      quote: async request => await stopped() ? { ok: false as const, code: "wallet-busy" } : deps.rfqStocks!.quote(request) } }),
    llmFor: modelId => ({ async complete(messages, signal) {
      if (await stopped()) throw new Error("wallet-busy");
      return deps.llmFor(modelId).complete(messages, signal);
    } }),
  };
}
