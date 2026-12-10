/* GRID-SPEC Revision 9 (4.1, 9.1, 10, 11) and GRID-INTERFACE 1, 4: the web side of the Base LP grid. A copy of facts, never an
   import of the plane: `web/` reaches the plane only over HTTP. The hire body follows GRID-INTERFACE 1 key for key, the public
   `grid` block is read through `isAgenticGridDto` (never cast), and every amount the block carries in raw chain units (6-place
   USDC, 8-place stock, 18-place ETH) has its own formatter here, so no lane-unit formatter ever reads a raw amount. */
import { BASE_PINNED_STOCKS } from "./baseStocks";
import { TRADE_LLM_MODELS, type TradeSettings } from "./trade";
import { BASE_GRID_GAP_TICKS, BASE_GRID_WIDTH_TICKS, type BaseGridDeployPctBps } from "./grid/economics";
import type { GridPresetId } from "./grid/geometry";
import type { Candle } from "./market-data";

/** The Slipstream position manager (GRID-SPEC F7, FINDINGS 2.5), lowercase. */
export const BASE_GRID_NFPM = "0x4857db576ee0e45f10525ec59527bfd10beec60b";
/** The Slipstream factory every pool below belongs to (GRID-SPEC F6). */
export const BASE_GRID_FACTORY = "0x9cb220581b91b0c83223012fe69688b92ad07a76";

/**
 * The main Slipstream USDC pool of each pinned stock (FINDINGS 2.5, read on chain 2026-11-28: token0 USDC, token1 the stock,
 * tick spacing 10), lowercase. The web shows it beside the stock; the hire carries only `gridToken`, and the plane takes the pool
 * from its own `BASE_GRID_POOLS[gridToken]` and checks it at the gate (GRID-SPEC 4.4).
 */
export const BASE_GRID_POOLS: Readonly<Record<string, string>> = {
  "0xb20000000000000000000078ee7ce2fe4908108c": "0xf668e21993f0acd7ab00bb1cfbaed0df28a3c8ec",
  "0xb2000000000000000000008bc8786b856e61707c": "0xd072410fa13d242e1d53721bcf7af02e3455dc96",
  "0xb2000000000000000000002d0ba3164cc74f58b7": "0x16c70f04c3080a127486cdf5a4c33c066bbf47c3",
  "0xb200000000000000000000c2e324d24d7eecd1fb": "0xf5fcb9cdafce67d50afef298f88e709d2b946ba6",
  "0xb2000000000000000000007b9fcbd005511acbd5": "0x880db7dda4407d99508574e680d067d1164b3cfe",
  "0xb200000000000000000000ab99cfa739e253872b": "0x2740c0faab738f6e346e545fde02aef9b1a01ee7",
  "0xb200000000000000000000d9192b6b456483c2e8": "0x532e0f46d1e528507fc9454d5847c231f23bddf6",
  "0xb200000000000000000000397293cb8cda9a10c5": "0x2836e062a3fe75943a7f4a552e2365b98e414e75",
  "0xb2000000000000000000004884b426556b92883d": "0x66dcd42e6314b287110922ae36cb2a8bdeecc153",
  "0xb2000000000000000000001e800a7f5189430cd0": "0x7a33000372f3f028f074182ccb9d16cbeefbf920",
  "0xb200000000000000000000fd2f87532b90095211": "0x41e21950362b1014bc629252ecfff8fca5f1646c",
};

/** The 11 pinned stocks with their pools, in the pinned order (G7). */
export const BASE_GRID_STOCKS: readonly { readonly symbol: string; readonly address: string; readonly pool: string }[] =
  BASE_PINNED_STOCKS.map((stock) => ({ symbol: stock.symbol, address: stock.address, pool: BASE_GRID_POOLS[stock.address] ?? "" }));

/** GRID-SPEC 12, HIRE-FLOW-SPEC 2.4 (HF-D2): the hire gate's ETH floor and the amount the funding step requires, one number (0.0005 ETH). */
export const GRID_HIRE_MIN_ETH_WEI = 500_000_000_000_000n;
export const GRID_FUNDING_ETH_TEXT = "0.0005 ETH";

const LANE_PER_USDC_RAW = 10n ** 12n;

/**
 * GRID-INTERFACE 1: the `settings` of a grid hire, every key the interface lists, valued as it says. The exit keys are the
 * DCA branch's (`DeployAgentScreen.tsx` Auto DCA tuple: no take profit, stop loss, hold limit or break-even, crash protection
 * off, no text), the models are the shared defaults, and nothing the plane fixes is sent (minMinutesBetweenExits,
 * maxFlipsPerDay, minNetEdgeBps, drift, stops). `termEndAction: "keep"` travels at the top level of the hire request, where
 * the plane's hire parser reads it (deviation D1 of the build note). Capital is raw USDC; the lane amounts are raw x 10^12, and
 * the entry is `floor(capitalRaw / 2)` in lane units (GRID-SPEC 4.1), the half the arm swaps.
 */
export function agenticGridSettings(input: { readonly name: string; readonly gridToken: string; readonly presetId: GridPresetId;
  readonly deployPctBps: BaseGridDeployPctBps; readonly shiftsPerDay: number; readonly capitalRaw: bigint }): TradeSettings {
  const halfLane = ((input.capitalRaw / 2n) * LANE_PER_USDC_RAW).toString(10);
  return {
    name: input.name, executionModel: "tradfi", entryWei: halfLane, maxOpenPositions: 1,
    minMarketCapUsd: null, maxMarketCapUsd: null, noReentry: false,
    takeProfitBps: null, stopLossBps: null, maxHoldSec: null, breakEvenAfterTp: false,
    slippageBps: 50, gasPriority: "standard", instructions: null, skillMarkdown: null,
    primaryModel: TRADE_LLM_MODELS[0].id, fallbackModel: TRADE_LLM_MODELS[1].id,
    crashProtection: false, settlementAsset: "USDT", minEntryWei: halfLane,
    capitalQuoteWei: (input.capitalRaw * LANE_PER_USDC_RAW).toString(10), cmcNewsEnabled: false,
    tradeMode: "grid", gridToken: input.gridToken.toLowerCase(), gridGapTicks: BASE_GRID_GAP_TICKS[input.presetId],
    gridWidthTicks: BASE_GRID_WIDTH_TICKS, gridDeployPctBps: input.deployPctBps, gridShiftsPerDay: input.shiftsPerDay,
  };
}

/* ── The public `grid` block (GRID-INTERFACE 4, GRID-SPEC 10) ─────────────────────────────────────────────────────────── */

export const GRID_HOLD_CODES = [
  "grid-arming", "grid-waiting", "grid-recheck", "grid-rails", "grid-reorg", "grid-gas-low", "grid-funding", "grid-one-sided",
  "grid-quota", "grid-spacing", "grid-came-back", "grid-ownership", "grid-close-floor", "grid-close-check",
  "grid-gate", "grid-allowance", "grid-arm-short", "grid-arm-impact", "grid-arm-quote",
  "contract-calls-off", "restricted-key", "gas-low", "daily-limit", "wallet-paused", "region-unverified",
  "entries-stopped", "held", "approval-unresolved", "closing", "stranded",
] as const;
export type GridHoldCode = (typeof GRID_HOLD_CODES)[number];
export type GridPhase = "arming" | "armed" | "closing" | "closed" | "stranded";
export type GridCloseReason = "shift" | "term-end" | "owner-removed" | "revoked" | "ownership-lost" | "emptied";
export type GridRung = {
  role: "buy" | "sell"; tokenId: string; tickLower: number; tickUpper: number;
  lowerPrice: string; upperPrice: string;
  liquidity: string;
  state: "open" | "pending" | "residual" | "closed";
  closeReason: null | GridCloseReason;
  invLastBlock: string | null; invLastFunded: boolean | null;
  floorWait: boolean;
  /** GRID-DETAIL-HOTFIX H6, optional so an older plane's block still reads: the row's age and its chain amounts (raw; token0 USDC,
   *  token1 the stock) inside the range at the current price and owed, null for a closed or unread rung. */
  openedAtMs?: number;
  amount0Raw?: string | null; amount1Raw?: string | null; owed0Raw?: string | null; owed1Raw?: string | null;
};
/** GRID-DETAIL-HOTFIX H5: one order of the hire's run log, as the plane lists it (the arm swap is `arm-swap`). */
export type GridOrderKind = "grid-approve" | "grid-arm" | "grid-shift" | "grid-close" | "arm-swap";
const GRID_SKIP_TEXT = {
  "grid-price-returned": "The price left the fully crossed side before submission.",
  "grid-cross-unavailable": "A fresh price cross could not be verified before submission.",
  "grid-target-moved": "The planned replacement ranges were no longer usable at the current price.",
  "grid-safety-check": "A safety check failed before submission.",
  "grid-came-back": "The move was skipped.",
} as const;
export type GridOrderSkipReason = keyof typeof GRID_SKIP_TEXT;
export type GridOrder = {
  kind: GridOrderKind; outcome: "open" | "committed" | "rolled-back"; disposition: string | null; holdReason: string | null;
  skipReason?: GridOrderSkipReason | null;
  createdAtMs: number; updatedAtMs: number; txHash: string | null;
};
export type GridPublicView = {
  poolPriceUsdc?: string | null;
  estimatedShiftGasWei?: string;
  pool: string; token: string; symbol: string | null;
  phase: GridPhase;
  gapTicks: number; widthTicks: number; deployPctBps: number; shiftsPerDay: number;
  rungs: GridRung[];
  buffer: { usdcRaw: string | null; stockRaw: string | null; ethWei: string | null; nextShiftGasWei: string };
  lanes: { shiftsLast24h: number; shiftsPerDay: number; nextAllowedAtMs: number | null };
  /** H2: `grossUsdcRaw` is attributed to the agent (the wallet's other funds at hire set aside); `grossBps` its share of the capital. */
  pnl: { grossUsdcRaw: string | null; grossBps?: number | null; feesUsdcRaw: string | null; feeSplitComplete: boolean };
  /** H3: `gainBps`, the tile's percent. */
  hodl: null | { valueUsdcRaw: string; gainUsdcRaw: string; gainBps?: number | null };
  fills: Array<{ atMs: number; role: "buy" | "sell"; price: string; txHash: string }>;
  orders?: GridOrder[];
  ceilings: { usdcRaw: string; stockRaw: string } | null;
  holdCode: GridHoldCode | null;
  approvalUnresolved: null | { hashReturned: boolean };
  stranded: null | { revokedAtMs: number };
};

const PHASES: readonly string[] = ["arming", "armed", "closing", "closed", "stranded"];
const CLOSE_REASONS: readonly string[] = ["shift", "term-end", "owner-removed", "revoked", "ownership-lost", "emptied"];
const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const int = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);
const count = (v: unknown): v is number => int(v) && v >= 0;
const decimal = (v: unknown): v is string => typeof v === "string" && /^\d+$/u.test(v);
const signed = (v: unknown): v is string => typeof v === "string" && /^-?\d+$/u.test(v);
const price = (v: unknown): v is string => typeof v === "string" && /^\d+(?:\.\d+)?$/u.test(v);
const address = (v: unknown): v is string => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/u.test(v);
const hash = (v: unknown): v is string => typeof v === "string" && /^0x[0-9a-fA-F]{64}$/u.test(v);
const orNull = <T>(check: (v: unknown) => v is T) => (v: unknown): boolean => v === null || check(v);
const role = (v: unknown): boolean => v === "buy" || v === "sell";

function isRung(v: unknown): v is GridRung {
  return record(v) && role(v["role"]) && decimal(v["tokenId"]) && int(v["tickLower"]) && int(v["tickUpper"]) && price(v["lowerPrice"]) && price(v["upperPrice"])
    && decimal(v["liquidity"]) && (v["state"] === "open" || v["state"] === "pending" || v["state"] === "residual" || v["state"] === "closed")
    && (v["closeReason"] === null || typeof v["closeReason"] === "string" && CLOSE_REASONS.includes(v["closeReason"]))
    && orNull(decimal)(v["invLastBlock"]) && (v["invLastFunded"] === null || typeof v["invLastFunded"] === "boolean") && typeof v["floorWait"] === "boolean"
    // H6: absent (an older plane) or valid.
    && optional(v, "openedAtMs", int) && ["amount0Raw", "amount1Raw", "owed0Raw", "owed1Raw"].every((key) => optional(v, key, orNull(decimal)));
}

/** A key the hotfix added: absent, or present and valid (an older plane's block keeps rendering). */
function optional(v: Record<string, unknown>, key: string, check: (value: unknown) => boolean): boolean {
  return !Object.hasOwn(v, key) || check(v[key]);
}
const ORDER_KINDS: readonly string[] = ["grid-approve", "grid-arm", "grid-shift", "grid-close", "arm-swap"];
const CODE = /^[a-z][a-z0-9-]{0,40}$/u;
function isOrder(v: unknown): v is GridOrder {
  return record(v) && typeof v["kind"] === "string" && ORDER_KINDS.includes(v["kind"]) && (v["outcome"] === "open" || v["outcome"] === "committed" || v["outcome"] === "rolled-back")
    && (v["disposition"] === null || typeof v["disposition"] === "string" && CODE.test(v["disposition"])) && (v["holdReason"] === null || typeof v["holdReason"] === "string" && CODE.test(v["holdReason"]))
    && optional(v, "skipReason", (reason) => reason === null || typeof reason === "string" && Object.hasOwn(GRID_SKIP_TEXT, reason))
    && int(v["createdAtMs"]) && int(v["updatedAtMs"]) && orNull(hash)(v["txHash"]);
}

/** The `grid` block as GRID-INTERFACE 4 pins it, every member checked; anything else is "unavailable" on the page, never rendered. */
export function isAgenticGridDto(value: unknown): value is GridPublicView {
  if (!record(value)) return false;
  const v = value, buffer = v["buffer"], lanes = v["lanes"], pnl = v["pnl"], hodl = v["hodl"], ceilings = v["ceilings"], approval = v["approvalUnresolved"], stranded = v["stranded"];
  return address(v["pool"]) && address(v["token"]) && (v["symbol"] === null || typeof v["symbol"] === "string")
    && optional(v, "poolPriceUsdc", orNull(price)) && optional(v, "estimatedShiftGasWei", decimal)
    && typeof v["phase"] === "string" && PHASES.includes(v["phase"])
    && count(v["gapTicks"]) && count(v["widthTicks"]) && count(v["deployPctBps"]) && count(v["shiftsPerDay"])
    && Array.isArray(v["rungs"]) && v["rungs"].every(isRung)
    && record(buffer) && orNull(decimal)(buffer["usdcRaw"]) && orNull(decimal)(buffer["stockRaw"]) && orNull(decimal)(buffer["ethWei"]) && decimal(buffer["nextShiftGasWei"])
    && record(lanes) && count(lanes["shiftsLast24h"]) && count(lanes["shiftsPerDay"]) && orNull(int)(lanes["nextAllowedAtMs"])
    && record(pnl) && orNull(signed)(pnl["grossUsdcRaw"]) && orNull(signed)(pnl["feesUsdcRaw"]) && typeof pnl["feeSplitComplete"] === "boolean" && optional(pnl, "grossBps", orNull(int))
    && (hodl === null || record(hodl) && decimal(hodl["valueUsdcRaw"]) && signed(hodl["gainUsdcRaw"]) && optional(hodl, "gainBps", orNull(int)))
    && Array.isArray(v["fills"]) && v["fills"].every((f: unknown) => record(f) && int(f["atMs"]) && role(f["role"]) && price(f["price"]) && hash(f["txHash"]))
    && optional(v, "orders", (orders) => Array.isArray(orders) && orders.every(isOrder))
    && (ceilings === null || record(ceilings) && decimal(ceilings["usdcRaw"]) && decimal(ceilings["stockRaw"]))
    && (v["holdCode"] === null || typeof v["holdCode"] === "string" && (GRID_HOLD_CODES as readonly string[]).includes(v["holdCode"]))
    && (approval === null || record(approval) && typeof approval["hashReturned"] === "boolean")
    && (stranded === null || record(stranded) && int(stranded["revokedAtMs"]));
}

/* ── Formatters for raw chain units (never the lane formatters) ──────────────────────────────────────────────────────── */

/** Raw USDC (6 places) at most two decimals, half up, as `usdt2` prints lane amounts; a hyphen when absent. */
export function gridUsdcText(raw: string | null, withSign = false): string {
  if (raw === null || !/^-?\d+$/u.test(raw)) return "-";
  const amount = BigInt(raw), magnitude = amount < 0n ? -amount : amount;
  const cents = (magnitude + 5_000n) / 10_000n;
  const fraction = (cents % 100n).toString(10).padStart(2, "0").replace(/0+$/u, "");
  const value = fraction === "" ? (cents / 100n).toString(10) : `${cents / 100n}.${fraction}`;
  const sign = amount < 0n && cents > 0n ? "-" : withSign && amount > 0n && cents > 0n ? "+" : "";
  return `${sign}${value} USDC`;
}

function trimmed(raw: string, places: number): string {
  const value = BigInt(raw), unit = 10n ** BigInt(places);
  const fraction = (value % unit).toString(10).padStart(places, "0").replace(/0+$/u, "");
  return fraction === "" ? (value / unit).toString(10) : `${value / unit}.${fraction}`;
}

/** Raw stock (8 places, B20) exactly, trailing zeros dropped, with its symbol; a hyphen when absent. */
export function gridStockText(raw: string | null, symbol: string | null): string {
  if (raw === null || !/^\d+$/u.test(raw)) return "-";
  return `${trimmed(raw, 8)} ${symbol ?? "stock"}`;
}

/** ETH in wei, at most 8 places (rounded down: a balance is never overstated); a hyphen when absent. */
export function gridEthText(wei: string | null): string {
  if (wei === null || !/^\d+$/u.test(wei)) return "-";
  const value = (BigInt(wei) / 10n ** 10n).toString(10);
  return `${trimmed(value, 8)} ETH`;
}

/** Signed raw USDC as a percent of the lane capital, two decimals; a hyphen when either is absent or the capital is zero. */
export function gridPercentText(deltaRaw: string | null, capitalLane: string | null): string {
  if (deltaRaw === null || capitalLane === null || !/^-?\d+$/u.test(deltaRaw) || !/^\d+$/u.test(capitalLane)) return "-";
  const capitalRaw = BigInt(capitalLane) / LANE_PER_USDC_RAW;
  if (capitalRaw <= 0n) return "-";
  const delta = BigInt(deltaRaw), magnitude = delta < 0n ? -delta : delta;
  const hundredths = (magnitude * 10_000n + capitalRaw / 2n) / capitalRaw;
  const sign = delta < 0n && hundredths > 0n ? "-" : delta > 0n && hundredths > 0n ? "+" : "";
  return `${sign}${hundredths / 100n}.${(hundredths % 100n).toString(10).padStart(2, "0")}%`;
}

/** A lane capital (18 places) as raw USDC text, for the Delegated tile. */
export function gridLaneUsdcText(lane: string | null): string {
  return lane === null || !/^\d+$/u.test(lane) ? "-" : gridUsdcText((BigInt(lane) / LANE_PER_USDC_RAW).toString(10));
}

/** The price a rung completes at, as the BSC page shows it: a buy rung (USDC waiting to buy) at the bottom of its band, a sell
 *  rung (stock waiting to sell) at the top. Read from the two edge prices whatever order the plane sends them in. */
export function gridFillPrice(rung: Pick<GridRung, "role" | "lowerPrice" | "upperPrice">): string {
  const a = Number(rung.lowerPrice), b = Number(rung.upperPrice);
  return rung.role === "buy" ? (a <= b ? rung.lowerPrice : rung.upperPrice) : (a >= b ? rung.lowerPrice : rung.upperPrice);
}
export function gridBand(rung: Pick<GridRung, "lowerPrice" | "upperPrice">): string {
  const ordered = Number(rung.lowerPrice) <= Number(rung.upperPrice) ? [rung.lowerPrice, rung.upperPrice] : [rung.upperPrice, rung.lowerPrice];
  return `${ordered[0]} - ${ordered[1]}`;
}

/** GRID-DETAIL-HOTFIX H2, H3: basis points of the capital as the BSC tiles print a percent (two decimals); a hyphen when absent. */
export function gridBpsText(bps: number | null | undefined): string {
  if (bps === null || bps === undefined || !Number.isSafeInteger(bps)) return "-";
  const magnitude = Math.abs(bps);
  return `${bps < 0 ? "-" : bps > 0 ? "+" : ""}${Math.floor(magnitude / 100)}.${String(magnitude % 100).padStart(2, "0")}%`;
}

/** Raw units at most `maxFraction` places, truncated (BSC `formatAtomic`); null for a malformed amount. */
export function atomicText(raw: string, decimals: number, maxFraction: number): string | null {
  if (!/^(?:0|[1-9][0-9]*)$/u.test(raw)) return null;
  const value = BigInt(raw), scale = 10n ** BigInt(decimals);
  const fraction = (value % scale).toString(10).padStart(decimals, "0").slice(0, maxFraction).replace(/0+$/u, "");
  return fraction.length === 0 ? (value / scale).toString(10) : `${value / scale}.${fraction}`;
}

/**
 * H6, BSC `heldLegText`: the leg a rung holds, in its own asset ("2.5 USDC" for a buy rung, "0.0167 NVDAc" for a sell rung); a hyphen when unread or closed.
 * On Base a crossed rung can wait unshifted (the daily quota, the gas gate), so it shows what it really holds: a filled buy rung its stock, a filled sell
 * rung its USDC, and a rung the price sits inside both legs.
 */
export function gridHeldLegText(rung: Pick<GridRung, "role" | "state" | "amount0Raw" | "amount1Raw">, symbol: string | null): string {
  if (rung.state === "closed") return "-";
  const usdc = rung.amount0Raw === null || rung.amount0Raw === undefined ? null : atomicText(rung.amount0Raw, 6, 3);
  const stock = rung.amount1Raw === null || rung.amount1Raw === undefined ? null : atomicText(rung.amount1Raw, 8, 6);
  const usdcText = usdc === null ? null : `${usdc} USDC`, stockText = stock === null ? null : `${stock} ${symbol ?? "stock"}`;
  const [own, other, ownAmount, otherAmount] = rung.role === "buy" ? [usdcText, stockText, usdc, stock] : [stockText, usdcText, stock, usdc];
  if (own === null) return "-";
  if (other === null || otherAmount === "0") return own;
  return ownAmount === "0" ? other : `${own} + ${other}`;
}

/* ── The run log (GRID-DETAIL-HOTFIX H5, BSC `sequenceOutcome`) ─────────────────────────────────────────────────────── */

export type GridOrderOutcome = "succeeded" | "failed" | "in-flight";
export function gridOrderOutcome(order: Pick<GridOrder, "outcome" | "holdReason">): GridOrderOutcome {
  if (order.outcome === "committed") return "succeeded";
  if (order.outcome === "open") return order.holdReason === null ? "in-flight" : "failed";
  return "failed";
}
/** The row's outcome and disposition, with the public reason for a skipped move when recorded. */
export function gridOrderDetail(order: Pick<GridOrder, "outcome" | "disposition" | "holdReason" | "skipReason">): string {
  if (order.outcome === "open") return order.holdReason === null ? "open" : "held";
  if (order.outcome === "committed") return "committed";
  const state = order.disposition === null ? "rolled-back" : `rolled-back · ${order.disposition}`;
  return order.skipReason == null ? state : `${state} · ${GRID_SKIP_TEXT[order.skipReason]}`;
}

/* ── The pool chart (GRID-DETAIL-HOTFIX H4) ──────────────────────────────────────────────────────────────────────────── */

export const GRID_CHART_INTERVALS = ["1m", "5m", "15m", "1h"] as const;
export type GridChartInterval = (typeof GRID_CHART_INTERVALS)[number];
export const GRID_CHART_INTERVAL_MS: Readonly<Record<GridChartInterval, number>> = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "1h": 3_600_000 };
/** BSC `RUNG_LINE`: the colour of both rung lines. */
export const GRID_RUNG_LINE = "#2cd391";

/** The plane's `{ data: candles }`, every candle checked; anything else is no candle (the chart's empty state). */
export function parseGridCandles(payload: unknown): Candle[] {
  if (!record(payload) || !Array.isArray(payload["data"])) return [];
  const out: Candle[] = [];
  for (const c of payload["data"]) {
    if (!record(c)) continue;
    const [timestamp, open, high, low, close, volume] = ["timestamp", "open", "high", "low", "close", "volume"].map((key) => c[key]);
    if (![timestamp, open, high, low, close, volume].every((n) => typeof n === "number" && Number.isFinite(n))) continue;
    const t = timestamp as number, o = open as number, h = high as number, l = low as number, cl = close as number, v = volume as number;
    if (t <= 0 || o <= 0 || cl <= 0 || l <= 0 || h < Math.max(o, cl, l) || l > Math.min(o, cl, h) || v < 0) continue;
    out.push({ timestamp: t, open: o, high: h, low: l, close: cl, volume: v });
  }
  return out.sort((a, b) => a.timestamp - b.timestamp);
}

/** BSC's BID and ASK lines: the open buy rung's fill price (its lower edge) and the open sell rung's (its upper edge). */
export function gridChartLines(grid: Pick<GridPublicView, "rungs">): { price: number; color: string; title: string }[] {
  return (["buy", "sell"] as const).flatMap((side) => {
    const rung = grid.rungs.find((r) => r.role === side && r.state === "open");
    const price = rung === undefined ? NaN : Number(gridFillPrice(rung));
    return Number.isFinite(price) && price > 0 ? [{ price, color: GRID_RUNG_LINE, title: side === "buy" ? "BID" : "ASK" }] : [];
  });
}

/**
 * BSC `chartMarkers`: each fill on the candle that contains it; a fill outside the loaded window is not drawn (never snapped to an edge).
 * HIRE-FLOW-SPEC 3 item 2: with `hireAtMs`, a `hire` marker on the candle that contains the hire, by the same rule.
 */
export function gridChartMarkers(rows: readonly Candle[], fills: GridPublicView["fills"], hireAtMs: number | null = null): { timestamp: number; side: "buy" | "sell" | "hire" }[] {
  if (rows.length === 0) return [];
  const first = rows[0]!.timestamp, last = rows[rows.length - 1]!.timestamp, step = rows.length > 1 ? (last - first) / (rows.length - 1) : 1;
  const bucketOf = (atMs: number): number | null => {
    if (atMs < first || atMs >= last + step) return null;
    let bucket = rows[0]!;
    for (const row of rows) { if (row.timestamp <= atMs) bucket = row; else break; }
    return bucket.timestamp;
  };
  const events: { atMs: number; side: "buy" | "sell" | "hire" }[] = [...fills.map((fill) => ({ atMs: fill.atMs, side: fill.role })),
    ...(hireAtMs === null ? [] : [{ atMs: hireAtMs, side: "hire" as const }])];
  return events.flatMap((event) => { const timestamp = bucketOf(event.atMs); return timestamp === null ? [] : [{ timestamp, side: event.side }]; })
    .sort((a, b) => a.timestamp - b.timestamp);
}

/* ── Texts (GRID-SPEC 9.1, 10; GRID-INTERFACE 4, 6) ─────────────────────────────────────────────────────────────────────── */

/** One line per grid hold code (GRID-INTERFACE 4); the codes the agent also carries keep the shared texts of `lib/agentic.ts`. */
export const GRID_HOLD_TEXT: Readonly<Partial<Record<GridHoldCode, string>>> = {
  // GRID-DETAIL-HOTFIX H1: the arm runs on the agent page on Base (on BSC it runs on the Deploy screen), so it has its own line.
  "grid-arming": "Opening the grid. The half swap, two approvals and the mint that opens both positions are checked once mined on Base.",
  "grid-waiting": "Waiting for the price to cross a grid position.",
  "grid-recheck": "Rechecking a position that was crossed and is no longer filled.",
  "grid-rails": "Held: the pool failed a price safety check. The agent waits for it to pass.",
  "grid-reorg": "Held: the chain's latest blocks changed while a move was prepared. It is prepared again.",
  "grid-gas-low": "Held: the wallet holds too little ETH for the next move's gas. Send about 0.0005 ETH on Base to this wallet.",
  "grid-funding": "Held: the wallet cannot fund a new position at this price yet.",
  "grid-one-sided": "Held: only one side of the grid can be placed right now.",
  "grid-quota": "Held: today's moves are used up. The next one waits.",
  "grid-spacing": "Held: waiting the minimum time between two moves.",
  "grid-came-back": GRID_SKIP_TEXT["grid-came-back"],
  "grid-ownership": "Held: a position could not be read or is no longer in this wallet. It is checked again.",
  "grid-close-floor": "Closing: a position waits for the price to move before it can be closed without loss.",
  "grid-close-check": "Held: the close did not match a fresh read of the positions. It is checked again.",
  "grid-gate": "Held: the pool check for this stock did not pass.",
  "grid-allowance": "Held: the position manager's allowance is being refilled.",
  "grid-arm-short": "Held: the first positions would be too small to place.",
  "grid-arm-impact": "Held: the opening swap's quote is more than 1 % worse than the pool price.",
  "grid-arm-quote": "Held: no usable quote for the opening swap yet.",
  "entries-stopped": "Stopped: the opening swap filled below its minimum, so the agent places nothing new until it is removed.",
  held: "An order is held for review.",
  "approval-unresolved": "An approval to the position manager is held without a clear answer.",
  closing: "Closing the grid positions.",
  stranded: "The key was revoked. 4lpha can no longer close the grid positions.",
};

/** GRID-SPEC 9.1, Y07: the held-approval note. With no hash from Bankr the hold is for good (D20), and the page gives no
 *  resolution instruction; with one, an operator resolves it from that transaction. */
export function gridApprovalNote(approval: { hashReturned: boolean }): string {
  return approval.hashReturned
    ? "An approval to the position manager is held for review. An operator resolves it from the transaction Bankr returned. Until then a new hire on this wallet is not possible."
    : "An approval to the position manager is held: Bankr returned no transaction for it. A new hire on this wallet is not possible.";
}

/** GRID-SPEC 9.1, 9.3 (V04, W10, X08, Y06): the stranded text, shown instead of the ordinary ended copy. The positions are the run's
 *  `open` and `residual` rows as last recorded; a `closed` row was proven empty by a finalized read and is not listed. */
export function gridStrandedLines(grid: Pick<GridPublicView, "rungs" | "symbol">): { lead: string; positions: string[]; tail: string | null } {
  const rows = grid.rungs.filter((rung) => rung.state === "open" || rung.state === "residual");
  if (rows.length === 0) return { lead: "Ended: you revoked 4lpha's API key at bankr.bot. Your USDC and stock stay in your Bankr Wallet.", positions: [], tail: null };
  return {
    lead: "You revoked 4lpha's API key at bankr.bot, so 4lpha can no longer close this grid's positions. These positions, as last recorded, may still be in the pool:",
    positions: rows.map((rung) => {
      const name = `Position ${rung.tokenId} (${rung.role} ${grid.symbol ?? "stock"} / USDC)`;
      if (rung.invLastBlock === null || rung.invLastFunded === null) return `${name}: mint recorded, inventory unverified.`;
      return `${name}: ${rung.invLastFunded ? "held liquidity or fees" : "was empty"} at block ${rung.invLastBlock}, its last finalized read.`;
    }),
    tail: "Withdraw any that are still in the pool yourself. Your USDC and stock outside them stay in your Bankr Wallet.",
  };
}

/** Hotfix 2026-12-02 (operator: "Hotfix ẩn trên UI"): a `residual` rung of an armed grid whose amounts at the view's block are all
 *  read as zero (inside the range and owed) was emptied by its shift; the position table hides it. The plane still marks it `closed`
 *  only by its finalized inventory pass (GRID-SPEC 7.9), which waits while any shift awaits finality. An unread amount, or a grid
 *  that is closing, closed or stranded, keeps the row shown, and `gridStrandedLines` is unchanged. */
export function gridResidualEmptied(rung: GridRung, phase: GridPublicView["phase"]): boolean {
  if (rung.state !== "residual" || phase !== "armed") return false;
  return [rung.amount0Raw, rung.amount1Raw, rung.owed0Raw, rung.owed1Raw].every((v) => v === "0");
}

export const GRID_CLOSE_REASON_TEXT: Readonly<Record<GridCloseReason, string>> = {
  shift: "moved by a shift", "term-end": "closed at term end", "owner-removed": "closed on Remove", revoked: "closed after the key was revoked",
  "ownership-lost": "no longer in this wallet", emptied: "emptied",
};
