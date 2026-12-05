import { adjacentRotationRange, centeredRotationRange, swaplessResidueWithinBound, swaplessRotationSide } from "../lp/fence.js";
import { MAX_RANGE_WIDTH_TICKS } from "../lp/explicitRange.js";
import { priceDeviationBps, sagaDecreaseFloors, sagaMintFloors, sagaSingleSidedMintFloors, spotSwapOutput } from "../lp/rails.js";
import { getLiquidityForAmounts, getSqrtRatioAtTick, MAX_TICK, MIN_TICK, Q96 } from "../lp/tickMath.js";
import { GRID_TICK_SPACING } from "./slipstream.js";

export type LpRange = { readonly tickLower: number; readonly tickUpper: number };
/** Raw pool units, in Slipstream order (6-decimal USDC, 8-decimal stock). */
export type LpAmounts = { readonly amount0: bigint; readonly amount1: bigint };
export type LpMode = "swapped" | "swapless";
type Side = "above" | "below";
export const LP_SLIPPAGE_BPS = 100;
export const LP_SPOT_TWAP_BPS = 200;
export const LP_PRICE_IMPACT_BPS = 100;
export const LP_TWAP_SECONDS = 1800;
export const LP_MIN_CARDINALITY = 100;
export const LP_MIN_GAS_WEI = 100_000_000_000_000n;
export const LP_MAX_HEAD_AGE_MS = 30_000;
const BANKR_FEE_BPS = 50n;
const BPS = 10_000n;

export function lpRangeValid(range: LpRange): boolean {
  const { tickLower, tickUpper } = range;
  return Number.isInteger(tickLower) && Number.isInteger(tickUpper)
    && tickLower >= MIN_TICK && tickUpper <= MAX_TICK && tickUpper > tickLower
    && tickLower % GRID_TICK_SPACING === 0 && tickUpper % GRID_TICK_SPACING === 0
    && tickUpper - tickLower >= 2 * GRID_TICK_SPACING && tickUpper - tickLower <= MAX_RANGE_WIDTH_TICKS;
}

/** Use exact rational target charges so tiny legs do not round out of the sizing calculation. */
export function lpSwapPlan(amounts: LpAmounts, range: LpRange, sqrtPriceX96: bigint):
  { readonly tokenIn: 0 | 1; readonly amountIn: bigint; readonly spotOutput: bigint } | null {
  if (!lpRangeValid(range) || amounts.amount0 < 0n || amounts.amount1 < 0n) throw new Error("LP_SWAP_RANGE");
  const lower = getSqrtRatioAtTick(range.tickLower);
  const upper = getSqrtRatioAtTick(range.tickUpper);
  if (sqrtPriceX96 <= lower || sqrtPriceX96 >= upper) throw new Error("LP_SWAP_RANGE");
  const ratio0 = (upper - sqrtPriceX96) * Q96 * Q96;
  const ratio1 = (sqrtPriceX96 - lower) * sqrtPriceX96 * upper;
  const priceNumerator = sqrtPriceX96 * sqrtPriceX96;
  const priceDenominator = Q96 * Q96;
  const excess = amounts.amount0 * ratio1 - amounts.amount1 * ratio0;
  const tokenIn = excess >= 0n ? 0 : 1;
  const net = BPS - BANKR_FEE_BPS;
  const denominator = tokenIn === 0 ? ratio1 * priceDenominator * BPS + ratio0 * priceNumerator * net
    : ratio1 * priceDenominator * net + ratio0 * priceNumerator * BPS;
  const amountIn = (tokenIn === 0 ? excess * priceDenominator : -excess * priceNumerator) * BPS / denominator;
  const spot = spotSwapOutput({ amountInAfterFee: amountIn, sqrtPriceX96, tokenInIsToken0: tokenIn === 0 });
  const spotOutput = spot * net / BPS;
  return amountIn === 0n || spotOutput === 0n ? null : { tokenIn, amountIn, spotOutput };
}

export function lpMintMinimum(amounts: LpAmounts, range: LpRange, sqrtPriceX96: bigint, side?: Side, slippageBps = LP_SLIPPAGE_BPS): LpAmounts {
  if (!lpRangeValid(range) || amounts.amount0 < 0n || amounts.amount1 < 0n) throw new Error("LP_MINT_RANGE");
  const { tickLower, tickUpper } = range;
  const liquidity = getLiquidityForAmounts(sqrtPriceX96, tickLower, tickUpper, amounts.amount0, amounts.amount1);
  const common = { sqrtPriceX96, tickLower, tickUpper, liquidity, maxSagaSlippageBps: Math.min(slippageBps, LP_SLIPPAGE_BPS) };
  const floors = side === undefined ? sagaMintFloors({
    ...common, amount0Desired: amounts.amount0, amount1Desired: amounts.amount1,
    // The BSC rounding minimum is 1e-9 whole units. Both Base tokens already have larger granularity.
    minimumCharge: 1n,
  }) : sagaSingleSidedMintFloors({ ...common, side });
  return { amount0: floors.amount0Min, amount1: floors.amount1Min };
}

export function lpDecreaseMinimum(range: LpRange, liquidity: bigint, sqrtPriceX96: bigint, slippageBps = LP_SLIPPAGE_BPS): LpAmounts {
  if (!lpRangeValid(range)) throw new Error("LP_WITHDRAW_RANGE");
  const result = sagaDecreaseFloors({ ...range, sqrtPriceX96, liquidity, maxSagaSlippageBps: Math.min(slippageBps, LP_SLIPPAGE_BPS) });
  return { amount0: result.amount0Min, amount1: result.amount1Min };
}

export function lpRotateRange(prior: LpRange, tick: number, sqrtPriceX96: bigint, amounts: LpAmounts, mode: LpMode):
  { readonly range: LpRange; readonly side?: Side } {
  const priorWidthTicks = prior.tickUpper - prior.tickLower;
  const common = { currentTick: tick, priorWidthTicks, tickSpacing: GRID_TICK_SPACING };
  if (mode === "swapless") {
    const side = swaplessRotationSide({ currentTick: tick, priorTickLower: prior.tickLower, priorTickUpper: prior.tickUpper });
    if (side !== undefined && swaplessResidueWithinBound({ ...amounts, side, spotSqrtPriceX96: sqrtPriceX96 }).within) {
      return { range: adjacentRotationRange({ ...common, side, maxTickWidth: MAX_RANGE_WIDTH_TICKS }), side };
    }
  }
  const range = centeredRotationRange(common);
  if (!lpRangeValid(range) || tick <= range.tickLower || tick >= range.tickUpper) throw new Error("LP_ROTATE_RANGE");
  return { range };
}

/**
 * LP-SAMPLING-SPEC 2.12, ported from BSC `runLpRotate`/`chooseRange` (Custom, no brain): the rotate's mint range is not kept
 * from the swap; it is re-chosen against the fresh tick, centered, with the planned width. BSC: "a resume re-chooses it against
 * fresh evidence ... the cost of the re-choice is dust left in the wallet, never an unbounded execution."
 */
export function lpRotateMintRange(planned: LpRange, tick: number): LpRange {
  const range = centeredRotationRange({ currentTick: tick, priorWidthTicks: planned.tickUpper - planned.tickLower, tickSpacing: GRID_TICK_SPACING });
  if (!lpRangeValid(range) || tick <= range.tickLower || tick >= range.tickUpper) throw new Error("LP_ROTATE_RANGE");
  return range;
}

export function lpCompoundEligible(range: LpRange, tick: number, fees: LpAmounts, sqrtPriceX96: bigint, budgetRaw: bigint, percent: number): boolean {
  if (tick <= range.tickLower || tick >= range.tickUpper || fees.amount0 <= 0n || fees.amount1 <= 0n
    || budgetRaw <= 0n || !Number.isInteger(percent) || percent < 1 || percent > 100) return false;
  const feeValue = fees.amount0 + spotSwapOutput({ amountInAfterFee: fees.amount1, sqrtPriceX96, tokenInIsToken0: false });
  return feeValue * 100n >= budgetRaw * BigInt(percent);
}

export function lpBreachSide(range: LpRange, tick: number, mode: LpMode): Side | null {
  const side = swaplessRotationSide({ currentTick: tick, priorTickLower: range.tickLower, priorTickUpper: range.tickUpper });
  if (side === undefined) return null;
  if (mode === "swapped") return side;
  const low = getSqrtRatioAtTick(range.tickLower);
  const high = getSqrtRatioAtTick(range.tickUpper);
  const width = priceDeviationBps(high, low);
  return priceDeviationBps(getSqrtRatioAtTick(tick), side === "above" ? low : high) >= width ? side : null;
}

export type LpBreachSample = LpRange & {
  readonly tokenId: bigint;
  readonly block: bigint;
  readonly hash: `0x${string}`;
  readonly timeMs: number;
  readonly side: Side | null;
};
export type LpBreachObservation = LpBreachSample & { readonly sinceMs: number; readonly count: number; readonly ready: boolean };

/** The caller independently rechecks the previous block at dispatch. An unreadable poll clears its observation. */
export function lpObserveBreach(prior: LpBreachObservation | null, sample: LpBreachSample, holdMs: number): LpBreachObservation {
  const comparable = sample.side !== null && prior !== null && prior.side === sample.side && prior.tokenId === sample.tokenId
    && prior.tickLower === sample.tickLower && prior.tickUpper === sample.tickUpper;
  if (comparable && sample.block === prior.block && sample.hash === prior.hash) return prior;
  const continuous = comparable && sample.block > prior.block && sample.timeMs > prior.timeMs
    && sample.timeMs - prior.timeMs <= LP_MAX_HEAD_AGE_MS;
  const sinceMs = continuous ? prior.sinceMs : sample.timeMs;
  const count = sample.side === null ? 0 : continuous ? Math.min(prior.count + 1, 2) : 1;
  return { ...sample, sinceMs, count, ready: count >= 2 && sample.timeMs - sinceMs >= holdMs };
}

export function lpExitAllowed(exitTimes: readonly number[], nowMs: number, holdMs: number): boolean {
  const daily = exitTimes.filter(t => t > nowMs - 86_400_000);
  const spacingMs = Math.min(86_400_000, Math.max(300_000, holdMs));
  return daily.length < 4 && daily.every(t => nowMs - t >= spacingMs);
}
