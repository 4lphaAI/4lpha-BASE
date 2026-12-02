/* GRID-DETAIL-HOTFIX H4: the Grid agent page's price chart. Per pinned pool, GeckoTerminal's public pool OHLCV with the stock priced in
   USDC (pool prices, before the B20 multiplier), mapped to `{ timestamp ms, open, high, low, close, volume }` in ascending order.
   Display only: nothing here sizes, gates or sends anything. This reverses CORE-SPEC 12.1's "no OHLCV request" for the Grid page only.
   Only the 11 pinned pools are served, and the URL is built from the pinned table alone, never from the request. The answer must name
   the pool's own stock as its base and USDC as its quote, else it is refused (an empty list). One answer is cached 60 s per pool and
   interval, one flight runs per key, and any failure is an empty list, never an invented candle (UI-PORT-SPEC U-D1). */
import { BASE_PINNED_STOCKS } from "./base.js";
import { BASE_GRID_POOLS, GRID_USDC } from "./slipstream.js";

export const GRID_OHLCV_INTERVALS = ["1m", "5m", "15m", "1h"] as const;
export type GridOhlcvInterval = (typeof GRID_OHLCV_INTERVALS)[number];
export type GridCandle = { readonly timestamp: number; readonly open: number; readonly high: number; readonly low: number; readonly close: number; readonly volume: number };

const CACHE_MS = 60_000;
const LIMIT = 500;
const GECKO = "https://api.geckoterminal.com/api/v2/networks/base/pools/";
const FRAME: Readonly<Record<GridOhlcvInterval, { timeframe: "minute" | "hour"; aggregate: number }>> = {
  "1m": { timeframe: "minute", aggregate: 1 }, "5m": { timeframe: "minute", aggregate: 5 }, "15m": { timeframe: "minute", aggregate: 15 }, "1h": { timeframe: "hour", aggregate: 1 },
};

export const isGridOhlcvInterval = (value: string): value is GridOhlcvInterval => (GRID_OHLCV_INTERVALS as readonly string[]).includes(value);

/** The pinned pools, lowercase pool to lowercase stock. */
const PINNED: ReadonlyMap<string, string> = new Map(BASE_PINNED_STOCKS.flatMap(s => {
  const pool = BASE_GRID_POOLS[s.address.toLowerCase()];
  return pool === undefined ? [] : [[pool.toLowerCase(), s.address.toLowerCase()] as const];
}));

const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const finite = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};

/** One `[unixSec, open, high, low, close, volume]` row as a candle, or null when any field is not a sane number. */
function candle(row: unknown): GridCandle | null {
  if (!Array.isArray(row) || row.length < 6) return null;
  const [t, open, high, low, close, volume] = row.slice(0, 6).map(finite);
  if (t == null || open == null || high == null || low == null || close == null || volume == null) return null;
  if (!Number.isSafeInteger(t) || t <= 0 || open <= 0 || close <= 0 || low <= 0 || high < Math.max(open, close, low) || low > Math.min(open, close, high) || volume < 0) return null;
  return { timestamp: t * 1_000, open, high, low, close, volume };
}

/** GeckoTerminal's answer for one pool: candles only when `meta.base` is the pool's stock and `meta.quote` is USDC. */
export function gridOhlcvCandles(body: unknown, stock: string): GridCandle[] {
  if (!record(body)) return [];
  const meta = body["meta"], data = body["data"];
  if (!record(meta) || !record(data)) return [];
  const base = meta["base"], quote = meta["quote"], attributes = data["attributes"];
  if (!record(base) || !record(quote) || typeof base["address"] !== "string" || typeof quote["address"] !== "string"
    || base["address"].toLowerCase() !== stock.toLowerCase() || quote["address"].toLowerCase() !== GRID_USDC.toLowerCase()) return [];
  if (!record(attributes) || !Array.isArray(attributes["ohlcv_list"])) return [];
  const unique = new Map<number, GridCandle>();
  for (const row of attributes["ohlcv_list"]) { const c = candle(row); if (c !== null) unique.set(c.timestamp, c); }
  return [...unique.values()].sort((a, b) => a.timestamp - b.timestamp);
}

/** The route's reader: null for a pool outside the pinned table or an interval outside the set (refused), else the candles (empty on failure). */
export function createGridOhlcv(fetcher?: typeof fetch, now: () => number = Date.now) {
  const cache = new Map<string, { at: number; candles: readonly GridCandle[] }>();
  const flights = new Map<string, Promise<readonly GridCandle[]>>();
  async function load(pool: string, stock: string, interval: GridOhlcvInterval): Promise<readonly GridCandle[]> {
    const frame = FRAME[interval];
    const url = `${GECKO}${pool}/ohlcv/${frame.timeframe}?aggregate=${frame.aggregate}&limit=${LIMIT}&currency=token&token=${stock}`;
    try {
      // Bound at call time, so a stubbed global in a test is the one used.
      const response = await (fetcher ?? globalThis.fetch)(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(5_000), redirect: "error" });
      if (!response.ok) return [];
      return gridOhlcvCandles(await response.json() as unknown, stock);
    } catch { return []; }
  }
  return async function gridOhlcv(poolInput: string, intervalInput: string): Promise<readonly GridCandle[] | null> {
    const pool = poolInput.toLowerCase(), stock = PINNED.get(pool);
    if (stock === undefined || !/^0x[0-9a-f]{40}$/u.test(pool) || !isGridOhlcvInterval(intervalInput)) return null;
    const key = `${pool}:${intervalInput}`, hit = cache.get(key);
    if (hit !== undefined && now() - hit.at < CACHE_MS) return hit.candles;
    const running = flights.get(key);
    if (running !== undefined) return running;
    const flight = load(pool, stock, intervalInput).then(candles => { cache.set(key, { at: now(), candles }); return candles; }).finally(() => { flights.delete(key); });
    flights.set(key, flight);
    return flight;
  };
}
