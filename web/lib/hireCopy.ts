/* HIRE-FLOW-SPEC 5.2, 5.3 (HF-D7): Hire Now. The public agent page saves the running agent's settings once in sessionStorage; the
   Deploy form of the same mode takes the record once and fills its own fields from it. Every value goes through the form's own
   validation and the hire's server-side gates afterwards: this module only pre-fills what the visitor would otherwise type. */
import { agenticAiEnabled, agenticDcaEnabled, agenticGridEnabled, agenticPortfolioEnabled } from "@/lib/agentic";
import { BASE_PINNED_STOCKS } from "@/lib/baseStocks";
import { BASE_LENDING_DEPLOY_ENABLED, BASE_LP_DEPLOY_ENABLED } from "@/lib/baseCatalogueIds";
import { tradeModelLabel, type TradeSettings } from "@/lib/trade";

export const HIRE_COPY_KEY = "4lpha:hire-copy:v1";
/** A record older than this is dropped (a stale tab must not fill a later Deploy visit). */
export const HIRE_COPY_MAX_AGE_MS = 10 * 60_000;

export type HireCopyKind = "trading" | "grid" | "lp" | "health";
export type HireCopy = { readonly v: 1; readonly kind: HireCopyKind; readonly settings: TradeSettings; readonly termDays: 7 | 30;
  readonly termEndAction: "keep" | "sell-all"; readonly from: string; readonly savedAtMs: number };
type FormValues = Record<string, unknown>;

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const digits = (value: unknown): value is string => typeof value === "string" && /^\d+$/u.test(value);
const address = (value: unknown): value is string => typeof value === "string" && /^0x[0-9a-f]{40}$/iu.test(value);

/** The Deploy route of a settings body, or null when this build does not offer that mode (its route or mode switch is off). */
export function hireCopyKind(settings: Pick<TradeSettings, "tradeMode" | "executionModel">): HireCopyKind | null {
  switch (settings.tradeMode) {
    case "grid": return agenticGridEnabled ? "grid" : null;
    case "lp": return BASE_LP_DEPLOY_ENABLED ? "lp" : null;
    case "lending": return BASE_LENDING_DEPLOY_ENABLED ? "health" : null;
    case "dca": return agenticDcaEnabled ? "trading" : null;
    case "portfolio": return agenticPortfolioEnabled ? "trading" : null;
    case "schedule": return "trading";
    case undefined: return settings.executionModel === "tradfi" && agenticAiEnabled ? "trading" : null;
    default: return null;
  }
}

/** The public view's `hireTemplate`, checked field by field; null for any other shape (an older plane, a meme hire, a malformed answer). */
export function hireCopyFromTemplate(value: unknown, wallet: string, nowMs = Date.now()): HireCopy | null {
  if (!record(value) || !record(value["settings"])) return null;
  const settings = value["settings"];
  const termDays = value["termDays"], termEndAction = value["termEndAction"];
  if ((termDays !== 7 && termDays !== 30) || (termEndAction !== "keep" && termEndAction !== "sell-all")) return null;
  if (typeof settings["name"] !== "string" || settings["executionModel"] !== "tradfi" || !digits(settings["entryWei"])) return null;
  const kind = hireCopyKind(settings as Pick<TradeSettings, "tradeMode" | "executionModel">);
  if (kind === null) return null;
  return { v: 1, kind, settings: { instructions: null, skillMarkdown: null, ...settings } as TradeSettings, termDays, termEndAction, from: wallet.toLowerCase(), savedAtMs: nowMs };
}

export function saveHireCopy(copy: HireCopy): void {
  try { window.sessionStorage.setItem(HIRE_COPY_KEY, JSON.stringify(copy)); } catch { /* Navigation still opens the empty form. */ }
}

/** The record the last take returned, so a mount effect React runs twice (development StrictMode) sees it again for two seconds. */
let lastTaken: { copy: HireCopy; atMs: number } | null = null;

/** Reads and removes the record; returns it only when it is fresh, of this version and of this Deploy kind. */
export function takeHireCopy(kind: HireCopyKind, nowMs = Date.now()): HireCopy | null {
  let raw: string | null = null;
  try { raw = window.sessionStorage.getItem(HIRE_COPY_KEY); if (raw !== null) window.sessionStorage.removeItem(HIRE_COPY_KEY); } catch { return null; }
  if (raw === null) {
    const again = lastTaken !== null && lastTaken.copy.kind === kind && nowMs - lastTaken.atMs <= 2_000 ? lastTaken.copy : null;
    lastTaken = null;
    return again;
  }
  const copy = parseHireCopy(raw, kind, nowMs);
  lastTaken = copy === null ? null : { copy, atMs: nowMs };
  return copy;
}

function parseHireCopy(raw: string, kind: HireCopyKind, nowMs: number): HireCopy | null {
  try {
    const copy = JSON.parse(raw) as unknown;
    if (!record(copy) || copy["v"] !== 1 || copy["kind"] !== kind || typeof copy["savedAtMs"] !== "number" || !record(copy["settings"])) return null;
    if (copy["savedAtMs"] > nowMs + 60_000 || nowMs - copy["savedAtMs"] > HIRE_COPY_MAX_AGE_MS) return null;
    const checked = hireCopyFromTemplate({ settings: copy["settings"], termDays: copy["termDays"], termEndAction: copy["termEndAction"] }, String(copy["from"] ?? ""), copy["savedAtMs"]);
    return checked !== null && checked.kind === kind ? checked : null;
  } catch { return null; }
}

/* ── Amount texts, the inverse of the form's parsers ─────────────────────────────────────────────────────────────────────── */

/** Lane units (18 places) to the form's decimal text, exact (the form's `weiToBnb`). */
export function laneText(value: string | undefined | null): string | undefined {
  if (!digits(value)) return undefined;
  const wei = BigInt(value), whole = wei / 10n ** 18n;
  const fraction = (wei % 10n ** 18n).toString(10).padStart(18, "0").replace(/0+$/u, "");
  return fraction ? `${whole}.${fraction}` : String(whole);
}
/** A raw amount of `decimals` places to its exact decimal text. */
export function unitsText(value: string | bigint | undefined | null, decimals: number): string | undefined {
  if (value === undefined || value === null || (typeof value === "string" && !digits(value))) return undefined;
  const raw = BigInt(value), scale = 10n ** BigInt(decimals), whole = raw / scale;
  const fraction = (raw % scale).toString(10).padStart(decimals, "0").replace(/0+$/u, "");
  return fraction ? `${whole}.${fraction}` : String(whole);
}
const percent = (bps: number | null | undefined): string | undefined => typeof bps === "number" && Number.isFinite(bps) ? String(bps / 100) : undefined;
const symbolOf = (token: string | undefined): string | undefined => token === undefined ? undefined : BASE_PINNED_STOCKS.find((stock) => stock.address === token.toLowerCase())?.symbol;
const defined = (values: FormValues): FormValues => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));

/* ── One mapper per mode (HIRE-FLOW-SPEC 5.3) ───────────────────────────────────────────────────────────────────────────── */

const SCHED_FREQ: Readonly<Record<number, string>> = { 3600: "1 hour", 14400: "4 hours", 28800: "8 hours", 43200: "12 hours", 86400: "Daily" };
const PORTFOLIO_EVERY: Readonly<Record<number, string>> = { 14400: "4h", 28800: "8h", 43200: "12h", 86400: "Daily" };

/** A local calendar date (the form's end date is read as local 23:59:59). */
function localDate(sec: number): string {
  const date = new Date(sec * 1_000);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** The Trading form's values for AI Trade, Schedule buy, Auto DCA or Smart Portfolio. */
export function tradingFormValues(s: TradeSettings): FormValues {
  const common = { agentName: s.name, slippage: percent(s.slippageBps),
    gas: typeof s.gasPriority === "string" && s.gasPriority.length > 0 ? s.gasPriority[0]!.toUpperCase() + s.gasPriority.slice(1) : undefined };
  if (s.tradeMode === "schedule") {
    const symbol = symbolOf(s.scheduleToken);
    return defined({ ...common, tradfiMode: "sched", capital: laneText(s.capitalQuoteWei), schedAmount: laneText(s.entryWei),
      schedAsset: s.scheduleToken !== undefined && symbol !== undefined ? { address: s.scheduleToken.toLowerCase(), symbol } : null,
      schedFreq: SCHED_FREQ[s.scheduleIntervalSec ?? 86400] ?? "Daily", schedFirst: "Now",
      endRule: s.scheduleEndKind ?? "budget", ...(typeof s.scheduleEndAtSec === "number" ? { endDate: localDate(s.scheduleEndAtSec) } : {}),
      ...(typeof s.scheduleEndRuns === "number" ? { endRuns: String(s.scheduleEndRuns) } : {}),
      sessionGuard: s.scheduleMarketHoursOnly === true, navGuard: true, navPremium: percent(s.scheduleMaxPremiumBps ?? 150) });
  }
  if (s.tradeMode === "dca") {
    const e8 = (value: string | null | undefined) => unitsText(value ?? undefined, 8);
    return defined({ ...common, tradfiMode: "dca", dcaAsset: symbolOf(s.dcaToken), dcaStep: percent(s.dcaStepBps), dcaTp: percent(s.dcaTakeProfitBps),
      dcaBase: laneText(s.entryWei), dcaOrder: laneText(s.dcaOrderWei), dcaMaxOrders: typeof s.dcaMaxOrders === "number" ? String(s.dcaMaxOrders) : undefined,
      dcaTriggerOn: s.dcaTriggerPriceE8 != null, ...(s.dcaTriggerPriceE8 != null ? { dcaTrigger: e8(s.dcaTriggerPriceE8) } : {}),
      dcaRangeOn: s.dcaRangeMinE8 != null && s.dcaRangeMaxE8 != null, ...(s.dcaRangeMinE8 != null ? { dcaRangeMin: e8(s.dcaRangeMinE8) } : {}),
      ...(s.dcaRangeMaxE8 != null ? { dcaRangeMax: e8(s.dcaRangeMaxE8) } : {}),
      dcaSlOn: s.dcaStopLossBps != null, ...(s.dcaStopLossBps != null ? { dcaSl: percent(s.dcaStopLossBps) } : {}) });
  }
  if (s.tradeMode === "portfolio") {
    const tokens = s.portfolioTokens ?? [], weights = s.portfolioWeightsBps ?? [];
    return defined({ ...common, tradfiMode: "smart", capital: laneText(s.capitalQuoteWei), weighting: null,
      weights: tokens.map((token, index) => ({ sym: symbolOf(token) ?? String(token), w: String((weights[index] ?? 0) / 100) })),
      drift: percent(s.portfolioDriftBps), rebalanceEvery: PORTFOLIO_EVERY[s.portfolioIntervalSec ?? 86400] ?? "Daily" });
  }
  return defined({ ...common, tradfiMode: "ai", capital: laneText(s.capitalQuoteWei), perTrade: laneText(s.entryWei), minEntry: laneText(s.minEntryWei),
    maxPositions: String(s.maxOpenPositions), noReentry: s.noReentry, crashProtection: s.crashProtection !== false,
    tp1On: s.takeProfitBps !== null, ...(s.takeProfitBps !== null ? { tp1: percent(s.takeProfitBps) } : {}),
    stopLossOn: s.stopLossBps !== null, ...(s.stopLossBps !== null ? { stopLoss: String(Math.abs(s.stopLossBps) / 100) } : {}),
    holdTimeOn: s.maxHoldSec !== null, ...(s.maxHoldSec !== null ? { holdTime: String(s.maxHoldSec / 60) } : {}),
    primary: tradeModelLabel(s.primaryModel), fallback: tradeModelLabel(s.fallbackModel),
    cmcHub: s.cmcNewsEnabled === true, ...(s.cmcTotalBudgetWei !== undefined ? { cmcTotalBudget: laneText(s.cmcTotalBudgetWei) } : {}) });
}

/** The Base Grid form's preset (by the signed gap), values and stock. */
const GRID_PRESET_BY_GAP: Readonly<Record<number, string>> = { 20: "tight", 30: "balanced", 80: "wide", 150: "volatile" };
export function gridFormValues(s: TradeSettings): { preset: string; stock: string | null; values: FormValues } {
  const capital = digits(s.capitalQuoteWei) ? unitsText(BigInt(s.capitalQuoteWei) / 10n ** 12n, 6) : undefined;
  return { preset: GRID_PRESET_BY_GAP[s.gridGapTicks ?? 30] ?? "balanced", stock: address(s.gridToken) ? s.gridToken.toLowerCase() : null,
    values: defined({ agentName: s.name, capital, utilizationPct: percent(s.gridDeployPctBps),
      maxRequotesDaily: typeof s.gridShiftsPerDay === "number" ? String(s.gridShiftsPerDay) : undefined, tpOn: false, slOn: false }) };
}

/** The Base LP form's values, stock and signed range (re-centred later if it no longer straddles the price). */
export function lpFormValues(s: TradeSettings): { stock: string | null; range: { tickLower: number; tickUpper: number } | null; values: FormValues } {
  const capital = digits(s.capitalQuoteWei) ? unitsText(BigInt(s.capitalQuoteWei) / 10n ** 12n, 6) : undefined;
  const hold = typeof s.lpHoldMinutes === "number" ? s.lpHoldMinutes : undefined;
  const hours = hold !== undefined && hold >= 60 && hold % 60 === 0;
  const range = Number.isSafeInteger(s.lpLowerTick) && Number.isSafeInteger(s.lpUpperTick) && s.lpLowerTick! < s.lpUpperTick!
    ? { tickLower: s.lpLowerTick!, tickUpper: s.lpUpperTick! } : null;
  return { stock: address(s.lpToken) ? s.lpToken.toLowerCase() : null, range,
    values: defined({ agentName: s.name, capital, rebalanceMode: s.lpArMode === "swapless" ? "Swapless" : "Both ways",
      ...(hold === undefined ? {} : { rebalanceCooldown: String(hours ? hold / 60 : hold), rebalanceCooldownUnit: hours ? "hours" : "mins" }),
      compoundOn: s.lpAcEnabled !== false, ...(typeof s.lpAcFeePercent === "number" ? { minFees: String(s.lpAcFeePercent) } : {}) }) };
}

/** The Base Health Guard form's values; wallet A is never copied (HIRE-FLOW-SPEC 5.1). */
export function healthFormValues(s: TradeSettings): FormValues {
  const capital = digits(s.capitalQuoteWei) ? unitsText(BigInt(s.capitalQuoteWei) / 10n ** 12n, 6) : undefined;
  return defined({ agentName: s.name, capital, trigger: unitsText(s.lendingTriggerHf, 18), target: unitsText(s.lendingTargetHf, 18),
    reservePct: percent(s.lendingLiquidBps), maxRepay: unitsText(s.lendingMaxRepayUsdcRaw, 6),
    cooldown: typeof s.lendingCooldownSeconds === "number" ? String(s.lendingCooldownSeconds) : undefined,
    rescueCount: typeof s.lendingRescueCount === "number" ? String(s.lendingRescueCount) : undefined });
}
