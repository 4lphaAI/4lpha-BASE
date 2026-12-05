import { BASE_GRID_POOLS } from "./agenticGrid";
import { derivedRangeTicks, formatPrice, MAX_RANGE_WIDTH_TICKS, MAX_TICK, MIN_TICK, priceFromTick } from "./lp/range";
import { TRADE_LLM_MODELS, type TradeSettings } from "./trade";

export const LP_ORIENTATION = { quoteIsToken0: true, decimals0: 6, decimals1: 8 } as const;
export const LP_SPACING = 10;
export const LP_MIN_CAPITAL_RAW = 10_000_000n;
export const LP_MAX_CAPITAL_RAW = ((1n << 256n) - 1n) / 10n ** 12n;
export const LP_MAX_HOLD_MINUTES = 525_600;
const Q96 = 2 ** 96;
const LANE_PER_USDC_RAW = 10n ** 12n;
const raw = (value: unknown): value is string => typeof value === "string" && /^(0|[1-9]\d{0,77})$/u.test(value);
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);
const hash = (value: unknown): value is string => typeof value === "string" && /^0x[0-9a-f]{64}$/iu.test(value);

export type LpMarket = {
  stock: string;
  pool: string;
  tick: number;
  sqrtPriceX96: string;
  blockTimestampMs: number;
  stockPurchaseUsdcRaw?: string;
  quotedStockOutRaw?: string;
};

export function parseLpMarket(payload: unknown, stock: string, sized: boolean): LpMarket | null {
  if (!record(payload) || !record(payload.data)) return null;
  const { stock: observedStock, pool, tick, sqrtPriceX96, blockTimestampMs, stockPurchaseUsdcRaw, quotedStockOutRaw } = payload.data;
  if (observedStock !== stock || typeof pool !== "string" || BASE_GRID_POOLS[stock] !== pool.toLowerCase() ||
    !integer(tick) || tick < MIN_TICK || tick > MAX_TICK || !raw(sqrtPriceX96) || sqrtPriceX96 === "0" || !integer(blockTimestampMs)) return null;
  const price = lpSpotPrice({ sqrtPriceX96 });
  if (!Number.isFinite(price) || price <= 0) return null;
  if (sized) {
    if (!raw(stockPurchaseUsdcRaw) || stockPurchaseUsdcRaw === "0" || !raw(quotedStockOutRaw) || quotedStockOutRaw === "0") return null;
    return { stock, pool, tick, sqrtPriceX96, blockTimestampMs, stockPurchaseUsdcRaw, quotedStockOutRaw };
  }
  return { stock, pool, tick, sqrtPriceX96, blockTimestampMs };
}

export function lpSpotPrice(market: Pick<LpMarket, "sqrtPriceX96">): number {
  return 100 / (Number(market.sqrtPriceX96) / Q96) ** 2;
}

export function lpFresh(market: LpMarket | null, now: number): boolean {
  return market !== null && market.blockTimestampMs >= now - 30_000 && market.blockTimestampMs <= now + 5_000;
}

export function lpRange(min: string, max: string, spot: number, tick: number) {
  const numeric = /^\d+(?:\.\d+)?$/u;
  if (!numeric.test(min) || !numeric.test(max)) return null;
  const minPrice = Number(min), maxPrice = Number(max);
  if (!Number.isFinite(maxPrice) || !(0 < minPrice && minPrice < spot && spot < maxPrice)) return null;
  const range = derivedRangeTicks({ ...LP_ORIENTATION, minPrice, maxPrice, tickSpacing: LP_SPACING });
  if (range === null || range.tickLower < MIN_TICK || range.tickUpper > MAX_TICK ||
    range.tickUpper - range.tickLower < 2 * LP_SPACING || range.tickUpper - range.tickLower > MAX_RANGE_WIDTH_TICKS ||
    tick <= range.tickLower || tick >= range.tickUpper) return null;
  return range;
}

export function lpPriceText(tick: number): string {
  return formatPrice(priceFromTick(tick, LP_ORIENTATION));
}

export function parseLpLiquidity(payload: unknown, pool: string, window: number) {
  if (!record(payload) || !record(payload.data)) return null;
  const { pool: observedPool, currentTick, blockNumber, truncated, bins } = payload.data;
  if (observedPool !== pool || !integer(currentTick) || currentTick < MIN_TICK || currentTick > MAX_TICK ||
    !raw(blockNumber) || typeof truncated !== "boolean" || !Array.isArray(bins) || bins.length === 0 ||
    bins.length > window * 2 + 1) return null;
  const currentBin = Math.floor(currentTick / LP_SPACING) * LP_SPACING;
  const valid: { tickLower: number; liquidity: string }[] = [];
  for (const bin of bins as unknown[]) {
    if (!record(bin) || !integer(bin.tickLower) || !raw(bin.liquidity) || bin.tickLower % LP_SPACING !== 0 ||
      Math.abs(bin.tickLower - currentBin) > window * LP_SPACING ||
      (valid.length > 0 && bin.tickLower !== valid[valid.length - 1]!.tickLower + LP_SPACING)) return null;
    valid.push({ tickLower: bin.tickLower, liquidity: bin.liquidity });
  }
  if (valid[0]!.tickLower > currentBin || valid[valid.length - 1]!.tickLower < currentBin) return null;
  return { pool, currentTick, blockNumber, truncated, bins: valid };
}

export function agenticLpSettings(input: {
  name: string; stock: string; capitalRaw: bigint; tickLower: number; tickUpper: number;
  arMode: "both-ways" | "swapless"; holdMinutes: number; acEnabled: boolean; feePercent: number;
}): TradeSettings {
  const capital = (input.capitalRaw * LANE_PER_USDC_RAW).toString();
  return {
    name: input.name, executionModel: "tradfi", entryWei: capital, minEntryWei: capital, capitalQuoteWei: capital, maxOpenPositions: 1,
    minMarketCapUsd: null, maxMarketCapUsd: null, noReentry: false, takeProfitBps: null, stopLossBps: null,
    maxHoldSec: null, breakEvenAfterTp: false, slippageBps: 50, gasPriority: "standard", instructions: null, skillMarkdown: null,
    primaryModel: TRADE_LLM_MODELS[0].id, fallbackModel: TRADE_LLM_MODELS[1].id, crashProtection: false,
    settlementAsset: "USDT", cmcNewsEnabled: false, tradeMode: "lp",
    lpToken: input.stock, lpLowerTick: input.tickLower, lpUpperTick: input.tickUpper, lpArMode: input.arMode,
    lpHoldMinutes: input.holdMinutes, lpAcEnabled: input.acEnabled, lpAcFeePercent: input.feePercent,
  };
}

/** The hire's own LP settings from the public `hireTemplate` (read, never cast): the opening range BSC shows before the NFT exists. */
export type LpHireSettings = { tickLower: number; tickUpper: number; arMode: "both-ways" | "swapless"; acEnabled: boolean; holdMinutes: number | null };
export function lpHireSettings(template: unknown): LpHireSettings | null {
  if (!record(template) || !record(template.settings)) return null;
  const { lpLowerTick, lpUpperTick, lpArMode, lpAcEnabled, lpHoldMinutes } = template.settings;
  if (!integer(lpLowerTick) || !integer(lpUpperTick) || lpLowerTick >= lpUpperTick || lpLowerTick < MIN_TICK || lpUpperTick > MAX_TICK ||
    lpLowerTick % LP_SPACING !== 0 || lpUpperTick % LP_SPACING !== 0) return null;
  return { tickLower: lpLowerTick, tickUpper: lpUpperTick, arMode: lpArMode === "swapless" ? "swapless" : "both-ways",
    acEnabled: lpAcEnabled !== false, holdMinutes: integer(lpHoldMinutes) && lpHoldMinutes >= 0 ? lpHoldMinutes : null };
}

/** A position's two legs at the pool price (USDC 6, stock 8), from its liquidity and ticks: display only, never a decision input. */
export function lpPositionAmounts(liquidity: string, tickLower: number, tickUpper: number, sqrtPriceX96: string): { usdc: number; stock: number } | null {
  const l = Number(liquidity), sp = Number(sqrtPriceX96) / Q96;
  const sa = Math.sqrt(1.0001 ** tickLower), sb = Math.sqrt(1.0001 ** tickUpper);
  if (!Number.isFinite(l) || !Number.isFinite(sp) || sp <= 0) return null;
  const [raw0, raw1] = sp <= sa ? [l * (sb - sa) / (sa * sb), 0] : sp >= sb ? [0, l * (sb - sa)] : [l * (sb - sp) / (sp * sb), l * (sp - sa)];
  return { usdc: raw0 / 1e6, stock: raw1 / 1e8 };
}

/** Run log (operator 2026-12-05, "sửa lại cái run log cho dễ nhìn"): each recorded transaction in plain words. */
const LP_STEP_TEXT: Readonly<Record<string, { title: string; detail: string }>> = {
  withdraw: { title: "Withdraw position", detail: "Removed the liquidity and collected its fees to the wallet" },
  swap: { title: "Swap to balance", detail: "Swapped part of one token so both sides fit the range" },
  approve: { title: "Approve token", detail: "Allowed the position manager to use the amount" },
  mint: { title: "Mint position", detail: "Opened the range with both tokens" },
  collect: { title: "Collect fees", detail: "Claimed the fees the position earned" },
  increase: { title: "Add fees to position", detail: "Put the collected fees back into the same position" },
};
const LP_GROUP_NAME: Readonly<Record<string, string>> = { open: "Opening", rotate: "Rebalance", compound: "Compound", close: "Close", verified: "Recovery" };

/** A recorded step `<operation>-<plan>` (for example `rotate-mint`) in plain words. */
export function lpStepText(kind: string): { title: string; detail: string } {
  if (kind === "verified-revert") return { title: "Reverted transaction", detail: "A recorded transaction reverted on chain" };
  const dash = kind.indexOf("-"), op = dash < 0 ? kind : kind.slice(0, dash), plan = dash < 0 ? "" : kind.slice(dash + 1);
  if (op === "rotate" && plan === "mint") return { title: "Mint new position", detail: "Opened the new range around the price with both tokens" };
  return LP_STEP_TEXT[plan] ?? { title: kind.replaceAll("-", " "), detail: "Recorded on Base" };
}

export type LpRunLogStep = { kind: string; hash: string; title: string; detail: string; atMs?: number };
export type LpRunLogGroup = { name: string; steps: LpRunLogStep[] };

/** Groups the recorded transactions into runs (Opening, Rebalance n, Compound n, Close), newest run first, steps in order. */
export function lpRunLogGroups(transactions: readonly { kind: string; hash: string; atMs?: number }[]): LpRunLogGroup[] {
  const groups: (LpRunLogGroup & { op: string })[] = [];
  const counts: Record<string, number> = {};
  for (const { kind, hash, atMs } of transactions) {
    const dash = kind.indexOf("-");
    const op = dash < 0 ? kind : kind.slice(0, dash), plan = dash < 0 ? "" : kind.slice(dash + 1);
    const text = lpStepText(kind);
    const current = groups.at(-1);
    // A new run starts with a new operation, or with the first step of a repeated one (a second rebalance, compound or close).
    const restarts = op === "rotate" && plan === "withdraw" || op === "compound" && plan === "collect" || op === "close" && plan === "withdraw";
    if (current === undefined || current.op !== op || restarts && current.steps.length > 0) {
      counts[op] = (counts[op] ?? 0) + 1;
      const base = LP_GROUP_NAME[op] ?? op;
      groups.push({ op, name: op === "rotate" || op === "compound" ? `${base} ${counts[op]}` : base, steps: [] });
    }
    groups.at(-1)!.steps.push({ kind, hash, ...text, ...(atMs === undefined ? {} : { atMs }) });
  }
  return groups.reverse().map(({ name, steps }) => ({ name, steps }));
}

/** Run log (2026-12-05): a dispatch that did not land as planned, from the plane's bounded `events`. */
export type LpRunEvent = { atMs: number; kind: string; outcome: "refused" | "send-refused" | "held"; reason: string; hash: string | null };
export type LpRunLogFilter = "All" | "Success" | "Failed";
export type LpRunLogRow = { key: string; title: string; detail: string; atMs: number | null; hash: string | null; tone: "danger" | "warning" | null };

/** A failed dispatch in plain words. */
export function lpFailureText(event: Pick<LpRunEvent, "outcome" | "reason">): { label: string; detail: string; tone: "danger" | "warning" } {
  const code = event.reason;
  if (event.outcome === "send-refused") return { label: "not sent", tone: "danger", detail: "The checks just before sending failed (price, range or balance moved). Nothing was sent." };
  if (event.outcome === "refused") {
    if (code === "BANKR_SLIPPAGE_EXCEEDED") return { label: "refused", tone: "danger", detail: "Bankr refused: the price moved past the slippage tolerance. Nothing was sent; retried after 5 minutes." };
    const words = code.replace(/^BANKR_/u, "").toLowerCase().replaceAll("_", " ");
    return { label: "refused", tone: "danger", detail: `Bankr refused (${words}). Nothing was sent.` };
  }
  const held: Readonly<Record<string, string>> = {
    "no-clear-answer": "Held for review: Bankr gave no clear answer.",
    "no-answer-recorded": "Held for review: the worker stopped before recording the answer.",
    disputed: "Held for review: the receipt did not match the plan.",
    reverted: "The transaction reverted on chain.",
    "swap-not-filled": "Held for review: the swap did not fill as planned.",
    "duplicate-operation": "Held for review: this operation was already recorded.",
  };
  return { label: code === "reverted" ? "reverted" : "held", tone: code === "reverted" ? "danger" : "warning", detail: held[code] ?? `Held for review (${code}).` };
}

/**
 * The run log: runs newest first (Opening, Rebalance n, Compound n, Close, Recovery); inside a run, its steps and the failed
 * dispatches that happened during it, in time order. `Success` keeps only recorded steps, `Failed` only failures and reverts.
 */
export function lpRunLog(transactions: readonly { kind: string; hash: string; atMs?: number }[], events: readonly LpRunEvent[],
  filter: LpRunLogFilter): { name: string; rows: LpRunLogRow[] }[] {
  const groups = lpRunLogGroups(transactions).reverse(); // oldest run first while placing failures
  const rows = groups.map(group => group.steps.map((step, index): LpRunLogRow & { order: number } => ({
    key: `${step.hash}-${index}`, title: step.title, detail: step.detail, atMs: step.atMs ?? null, hash: step.hash,
    tone: step.kind === "verified-revert" ? "danger" : null, order: index })));
  const startOf = (i: number) => rows[i]?.find(row => row.atMs !== null)?.atMs ?? null;
  for (const [n, event] of events.entries()) {
    // The latest run that started at or before the failure; a failure before every run goes to the first one.
    let at = 0;
    for (let i = 0; i < groups.length; i++) { const start = startOf(i); if (start !== null && start <= event.atMs) at = i; }
    const text = lpFailureText(event);
    if (rows[at] === undefined) { rows[at] = []; groups[at] = { name: "Run", steps: [] }; }
    rows[at]!.push({ key: `event-${n}-${event.atMs}`, title: `${lpStepText(event.kind).title} · ${text.label}`, detail: text.detail,
      atMs: event.atMs, hash: event.hash, tone: text.tone, order: Number.MAX_SAFE_INTEGER });
  }
  return groups.map((group, i) => ({
    name: group.name,
    rows: [...(rows[i] ?? [])]
      .filter(row => filter === "All" || (filter === "Success" ? row.tone === null : row.tone !== null))
      .sort((a, b) => a.atMs !== null && b.atMs !== null && a.atMs !== b.atMs ? a.atMs - b.atMs : a.order - b.order)
      .map(({ order: _order, ...row }) => row),
  })).filter(group => group.rows.length > 0).reverse();
}

export type LpAmounts = { amount0: string; amount1: string };
export type LpPublicView = {
  pool: string; stock: string; phase: string;
  position: { tokenId: string; tickLower: number; tickUpper: number; liquidity: string } | null;
  fees: LpAmounts | null; claimedFees: LpAmounts; compounded: LpAmounts; residual: LpAmounts; inWallet: LpAmounts;
  feeResidual?: LpAmounts;
  feeAttributionIncomplete?: boolean;
  refusal?: string | null;
  hold?: "reorg" | null;
  lastAction: string | null;
  transactions: { kind: string; hash: string; atMs?: number; block?: string }[];
  /** Run log (2026-12-05): failed dispatches; read through lpRunEvents, never trusted as is. */
  events?: unknown;
  pending?: { kind: string; status: "prepared" | "dispatched" | "broadcast" | "held"; hash: string | null } | null;
  pendingWitnesses?: number;
};

const amounts = (value: unknown): value is LpAmounts => record(value) && raw(value.amount0) && raw(value.amount1);
const code = (value: unknown): value is string => typeof value === "string" && /^[a-z][a-z0-9-]{0,59}$/u.test(value);

export function isAgenticLpDto(value: unknown): value is LpPublicView {
  if (!record(value)) return false;
  const { pool, stock, phase, position, fees, claimedFees, compounded, residual, inWallet, lastAction, transactions, pending, pendingWitnesses,
    feeResidual, feeAttributionIncomplete, refusal, hold } = value;
  return typeof stock === "string" && typeof pool === "string" && BASE_GRID_POOLS[stock.toLowerCase()] === pool.toLowerCase() &&
    code(phase) && (position === null || record(position) && raw(position.tokenId) && raw(position.liquidity) &&
      integer(position.tickLower) && integer(position.tickUpper) && position.tickLower >= MIN_TICK && position.tickUpper <= MAX_TICK &&
      position.tickLower < position.tickUpper && position.tickLower % LP_SPACING === 0 && position.tickUpper % LP_SPACING === 0) &&
    (fees === null || amounts(fees)) && amounts(claimedFees) && amounts(compounded) && amounts(residual) && amounts(inWallet) &&
    (feeResidual === undefined || amounts(feeResidual) && BigInt(feeResidual.amount0) <= BigInt(residual.amount0) && BigInt(feeResidual.amount1) <= BigInt(residual.amount1)) &&
    (feeAttributionIncomplete === undefined || typeof feeAttributionIncomplete === "boolean") &&
    (refusal == null || code(refusal)) && (hold == null || hold === "reorg") &&
    (pending == null || record(pending) && code(pending.kind) && typeof pending.status === "string" &&
      ["prepared", "dispatched", "broadcast", "held"].includes(pending.status) && (pending.hash === null || hash(pending.hash))) &&
    (pendingWitnesses === undefined || integer(pendingWitnesses) && pendingWitnesses >= 0) &&
    (lastAction === null || code(lastAction)) && Array.isArray(transactions) &&
    transactions.every((tx: unknown) => record(tx) && code(tx.kind) && hash(tx.hash) && (tx.atMs === undefined || integer(tx.atMs) && tx.atMs > 0));
}

/** The valid run log events of a view (a malformed one is dropped, never shown). */
export function lpRunEvents(view: Pick<LpPublicView, "events">): LpRunEvent[] {
  if (!Array.isArray(view.events)) return [];
  return view.events.filter((e: unknown): e is LpRunEvent => record(e) && integer(e.atMs) && e.atMs > 0 && code(e.kind)
    && (e.outcome === "refused" || e.outcome === "send-refused" || e.outcome === "held")
    && typeof e.reason === "string" && /^[A-Za-z0-9_.-]{1,60}$/u.test(e.reason) && (e.hash === null || hash(e.hash)));
}

const LP_REFUSAL_TEXT: Readonly<Record<string, string>> = {
  "region-unverified": "Bankr requires a location check. Verify your location at bankr.bot before resuming.",
  "region-blocked": "Bankr has restricted stock transactions in this region. Contact Bankr about the restriction.",
  "wallet-paused": "The Bankr Wallet is paused. Unpause it at bankr.bot before resuming.",
  "wallet-api": "Wallet API access is off. Check the agent's key settings at bankr.bot.",
  "read-only-key": "Bankr refused a write from this read-only key. Check the agent's key settings at bankr.bot.",
  "restricted-key": "Bankr refused a contract call from the restricted key. Check its Trusted Addresses setting at bankr.bot.",
  "ip-not-allowed": "Bankr refused the agent's connection because the key restricts IP addresses. Check the key settings at bankr.bot.",
  "contract-calls-off": "Bankr refused the contract call. Check MFA and the arbitrary contract calls setting at bankr.bot.",
  "daily-limit": "Bankr refused a transaction because of a spending limit. Check the daily and per-transaction limits at bankr.bot.",
  "gas-low": "The Bankr Wallet needs more ETH on Base for gas.",
  "account-suspended": "Bankr has suspended the account. Contact Bankr to resolve it.",
  "bankr-refused": "Bankr refused the transaction under its account policy. Check the wallet settings at bankr.bot.",
  "key-revoked": "Bankr reported that the agent's API key is no longer valid.",
  "quote-refused": "Bankr returned no usable swap quote for this step.",
};

export function lpStatusNote(lp: Pick<LpPublicView, "hold" | "phase" | "refusal">): string | null {
  if (lp.hold === "reorg") return "Held for review. A Base block used to verify an LP transaction was replaced. Further LP transactions are blocked.";
  if (lp.phase === "stranded") return null; // The public frame shows the owner recovery instructions.
  if (lp.refusal != null) return Object.hasOwn(LP_REFUSAL_TEXT, lp.refusal)
    ? LP_REFUSAL_TEXT[lp.refusal]! : "Bankr refused the LP operation. Check the wallet at bankr.bot.";
  if (lp.phase === "held") return "An LP transaction is held for review. Check the current step and any recorded transaction below.";
  return null;
}
