/* The Grid Deploy form's pool facts (operator hotfix 2026-11-29, "TVL và 24h volume xem có đọc đc ko thì port vào luôn"; "tick
   spacing -> thành % đúng pool của nó"): per pinned stock, its main Slipstream pool's current fee, read on chain at the latest block,
   and its TVL and 24-hour volume in USD from DexScreener's public pair endpoint (one batched request for the 11 pools). Display
   only: nothing here sizes, gates or sends anything. A failed read is a null field, never an invented number (UI-PORT-SPEC U-D1).
   One answer is cached for two minutes and one flight runs at a time. */
import { type Address, type Hex } from "viem";
import { BASE_PINNED_STOCKS } from "./base.js";
import { BASE_GRID_POOLS, type GridChain } from "./slipstream.js";

export type GridPoolFact = {
  readonly stock: string; readonly symbol: string; readonly pool: string;
  /** The pool's current fee in pips (1e-6), as `fee()` answers it; null when unread. */
  readonly feePips: number | null;
  readonly tvlUsd: number | null; readonly volume24hUsd: number | null;
};

const CACHE_MS = 120_000;
const DEXSCREENER = "https://api.dexscreener.com/latest/dex/pairs/base/";
const FEE_SELECTOR = "0xddca3f43" as Hex; // fee()

function finite(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

async function dexFacts(pools: readonly string[], fetcher: typeof fetch): Promise<Map<string, { tvlUsd: number | null; volume24hUsd: number | null }>> {
  const out = new Map<string, { tvlUsd: number | null; volume24hUsd: number | null }>();
  try {
    const response = await fetcher(DEXSCREENER + pools.join(","), { headers: { accept: "application/json" }, signal: AbortSignal.timeout(5_000), redirect: "error" });
    if (!response.ok) return out;
    const body = await response.json() as { pairs?: unknown };
    for (const pair of Array.isArray(body.pairs) ? body.pairs : []) {
      if (pair === null || typeof pair !== "object") continue;
      const p = pair as { pairAddress?: unknown; liquidity?: { usd?: unknown }; volume?: { h24?: unknown } };
      if (typeof p.pairAddress !== "string") continue;
      out.set(p.pairAddress.toLowerCase(), { tvlUsd: finite(p.liquidity?.usd), volume24hUsd: finite(p.volume?.h24) });
    }
  } catch { /* a failed read leaves every field null */ }
  return out;
}

async function feeOf(chain: GridChain, pool: Address, blockHash: Hex): Promise<number | null> {
  try {
    const result = await chain.call(pool, FEE_SELECTOR, blockHash);
    if (!result.ok || result.data.length < 66) return null;
    const pips = Number(BigInt(result.data.slice(0, 66)));
    return Number.isSafeInteger(pips) && pips >= 0 && pips < 1_000_000 ? pips : null;
  } catch { return null; }
}

export function createGridPoolFacts(chain: GridChain | undefined, fetcher: typeof fetch = fetch, now: () => number = Date.now) {
  let cached: { at: number; facts: readonly GridPoolFact[] } | null = null;
  let flight: Promise<readonly GridPoolFact[]> | null = null;
  const stocks = BASE_PINNED_STOCKS.map(s => ({ stock: s.address.toLowerCase(), symbol: s.symbol, pool: BASE_GRID_POOLS[s.address.toLowerCase()] ?? null }))
    .filter((s): s is { stock: string; symbol: string; pool: Address } => s.pool !== null);
  async function load(): Promise<readonly GridPoolFact[]> {
    const dex = await dexFacts(stocks.map(s => s.pool), fetcher);
    let head: Hex | null = null;
    try { head = chain === undefined ? null : (await chain.header("latest")).hash; } catch { head = null; }
    return Promise.all(stocks.map(async s => ({ stock: s.stock, symbol: s.symbol, pool: s.pool.toLowerCase(),
      feePips: chain === undefined || head === null ? null : await feeOf(chain, s.pool, head),
      tvlUsd: dex.get(s.pool.toLowerCase())?.tvlUsd ?? null, volume24hUsd: dex.get(s.pool.toLowerCase())?.volume24hUsd ?? null })));
  }
  return async function gridPoolFacts(): Promise<readonly GridPoolFact[]> {
    if (cached !== null && now() - cached.at < CACHE_MS) return cached.facts;
    if (flight !== null) return flight;
    flight = load().then(facts => { cached = { at: now(), facts }; return facts; }).finally(() => { flight = null; });
    return flight;
  };
}
