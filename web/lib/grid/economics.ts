/**
 * The CAPITAL FLOOR a grid arm has to clear, ported from the execution plane's
 * pure economics (`src/lp/gridTriggers.ts`: `gridNetEdge`,
 * `gridPresetMinEconomicSizeWei`, `gridShiftEconomics`, `gridLadderResilience`)
 * and from `scripts/live-grid.ts`'s client-side resilience refusal.
 *
 * WHY IT LIVES IN THE UI AT ALL: the floor is not a constant. It falls out of
 * the spread the geometry actually produces, and that spread depends on the
 * PRESET, on the SPREAD FACTOR and — the part an owner cannot guess — on the
 * pool's own tick spacing, which rounds the gap and width UP and so widens the
 * grid on a 0.25% pool far past what the preset name says. A single hardcoded
 * "min 0.02 BNB" is therefore right for one pool and wrong for every other.
 * Computing it here lets the deploy screen refuse before a signature instead of
 * after the plane's refusal.
 *
 * SAME DOCTRINE AS `geometry.ts`: this MIRRORS the plane; it never decides.
 * The arm route re-derives every figure and refuses on its own numbers, so a
 * divergence here can only produce a refusal or an over-funded grid, never a
 * grant the plane would not have made.
 */
import { getSqrtRatioAtTick } from "@/lib/exec/pairs";
import { deriveGridFromPreset, FEE_TO_TICK_SPACING, GRID_PRESETS, gridQuantizeUpToSpacing, type GridPresetId, type GridRange } from "./geometry";
import { GRID_DEFAULT_MIN_NET_EDGE_BPS, GRID_SHIFT_DEPLOY_PCT_BPS } from "./settings";

/**
 * `DEFAULT_LP_RELAY_FEE_PER_SUBMIT_WEI` (src/ops/policy.ts:1138) — 0.0001 BNB.
 *
 * Measured on mainnet 2026-08-27 at 0.0000126–0.0000388 BNB per submission, so
 * the shipped constant is a ~2.6x pad over the worst sample and the floors
 * below are padded in the same direction. A deployment that sets
 * `LP_RELAY_FEE_PER_SUBMIT_WEI` moves the plane's floor and not this one, which
 * is why {@link gridCapitalFloor} takes the fee as an argument: pass the hire
 * preview's `sizing.relayFeePerSubmitWei` whenever it is already loaded.
 */
export const DEFAULT_RELAY_FEE_PER_SUBMIT_WEI = 100_000_000_000_000n;

/** Port of `src/lp/rails.ts` `priceDeviationBps`, bigint-exact. */
export function priceDeviationBps(leftSqrtPriceX96: bigint, rightSqrtPriceX96: bigint): bigint {
  if (leftSqrtPriceX96 <= 0n || rightSqrtPriceX96 <= 0n) {
    throw new Error("Price-deviation inputs must be positive.");
  }
  const left = leftSqrtPriceX96 * leftSqrtPriceX96;
  const right = rightSqrtPriceX96 * rightSqrtPriceX96;
  const denominator = left < right ? left : right;
  const difference = left > right ? left - right : right - left;
  return (difference * 10_000n) / denominator;
}

/** The geometric midpoint tick of a range. Integer, floored. */
export function gridRangeMidpointTick(range: GridRange): number {
  return Math.floor((range.tickLower + range.tickUpper) / 2);
}

/** The spread the grid earns per cycle, measured between the range midpoints. */
export function gridGrossEdgeBps(buyRange: GridRange, sellRange: GridRange): bigint {
  return priceDeviationBps(
    getSqrtRatioAtTick(gridRangeMidpointTick(buyRange)),
    getSqrtRatioAtTick(gridRangeMidpointTick(sellRange)),
  );
}

/**
 * `gridPresetMinEconomicSizeWei` — the smallest LEVEL value whose spread still
 * covers one cycle's relay gas. `null` means no size ever does: the gross edge
 * does not even reach `minNetEdgeBps`, so only the geometry can fix it.
 */
export function gridMinEconomicSizeWei(input: {
  readonly grossEdgeBps: bigint;
  readonly minNetEdgeBps: bigint;
  readonly relayFeePerSubmitWei: bigint;
  readonly submissionsPerCycle?: number;
}): bigint | null {
  const headroom = input.grossEdgeBps - input.minNetEdgeBps;
  if (headroom <= 0n) return null;
  const numerator = BigInt(input.submissionsPerCycle ?? 2) * input.relayFeePerSubmitWei * 10_000n;
  // Rounds UP: truncation understates a conservatism bound.
  return (numerator + headroom - 1n) / headroom;
}

export type GridCapitalFloor = {
  /** The spread this geometry produces, in bps between the range midpoints. */
  readonly grossEdgeBps: bigint;
  /** The smallest DEPLOYED rung that clears the gas floor, or `null`. */
  readonly minRungWei: bigint | null;
  /**
   * The smallest BUDGET the arm route admits. Below this the plane refuses the
   * signature, so the deploy screen refuses first. `null` ⇒ no budget works.
   */
  readonly minBudgetWei: bigint | null;
  /**
   * The smallest budget at which the ladder can fund its FIRST motion
   * (`1/(1-d)` x {@link minBudgetWei}). Between the two an arm is ACCEPTED and
   * then settles nothing, which is why `live-grid` refuses here too — the UI
   * warns rather than blocks, keeping the plane's own admission as the bound.
   */
  readonly minFundableBudgetWei: bigint | null;
  /** `1/(1-deployPctBps)` in bps — 14286 at the default 30%. */
  readonly requiredMultipleBps: number;
};

/**
 * The floor for ONE armed grid, from the geometry the owner is about to sign.
 *
 * `grid-v1` (fixed): the budget IS the level, so the floor is the minimum
 * economic size. `grid-shift-v1` (what the marketplace hires today): a shift
 * deploys `deployPctBps` of HALF the budget per rung, so the budget floor is
 * that inverted — ~6.7x the rung at the default 30% — exactly as
 * `gridShiftEconomics` computes it, both integer floors in their real order.
 */
export function gridCapitalFloor(input: {
  readonly presetId: GridPresetId;
  readonly spreadFactor: number;
  readonly currentTick: number;
  readonly tickSpacing: number;
  readonly wbnbIsToken0: boolean;
  readonly profile: "grid-v1" | "grid-shift-v1";
  readonly relayFeePerSubmitWei?: bigint;
  readonly minNetEdgeBps?: number;
  readonly deployPctBps?: number;
}): GridCapitalFloor {
  const derived = deriveGridFromPreset({
    presetId: input.presetId,
    spreadFactor: input.spreadFactor,
    currentTick: input.currentTick,
    tickSpacing: input.tickSpacing,
    wbnbIsToken0: input.wbnbIsToken0,
  });
  const grossEdgeBps = gridGrossEdgeBps(derived.buyRange, derived.sellRange);
  const relayFeePerSubmitWei = input.relayFeePerSubmitWei ?? DEFAULT_RELAY_FEE_PER_SUBMIT_WEI;
  const minNetEdgeBps = BigInt(input.minNetEdgeBps ?? GRID_DEFAULT_MIN_NET_EDGE_BPS);
  // Both a fixed flip and a shift cycle cost TWO submissions
  // (`gridCycleSubmissions`: "fixed" ⇒ 2, "shift" ⇒ 2 x
  // MAX_SUBMISSIONS_PER_GRID_SHIFT_CYCLE, which is 1).
  const minRungWei = gridMinEconomicSizeWei({
    grossEdgeBps,
    minNetEdgeBps,
    relayFeePerSubmitWei,
    submissionsPerCycle: 2,
  });
  const deployPctBps = input.deployPctBps ?? GRID_SHIFT_DEPLOY_PCT_BPS;
  const minBudgetWei =
    minRungWei === null
      ? null
      : input.profile === "grid-v1"
        ? minRungWei
        : 2n * ((minRungWei * 10_000n + BigInt(deployPctBps) - 1n) / BigInt(deployPctBps));
  const requiredMultipleBps = Math.ceil(10_000 / (1 - deployPctBps / 10_000));
  const minFundableBudgetWei =
    minBudgetWei === null
      ? null
      : input.profile === "grid-v1"
        ? minBudgetWei
        : (minBudgetWei * BigInt(requiredMultipleBps) + 9_999n) / 10_000n;
  return { grossEdgeBps, minRungWei, minBudgetWei, minFundableBudgetWei, requiredMultipleBps };
}

/* ── The SHIPPED floor table ──────────────────────────────────────────────── */

/**
 * The capital floor as a FIXED table, keyed by execution model and pool fee
 * tier — and nothing else.
 *
 * WHY A TABLE AND NOT THE LIVE CALCULATION ABOVE: the floor turned out to
 * depend on exactly two things a screen already knows the moment a pool row
 * arrives — the preset and the fee tier (which fixes the tick spacing, and so
 * the quantization). The current tick moves the spread by at most one bps
 * through midpoint flooring, and every entry here is the WORST tick in its
 * tier, so a table lookup is never below what the live figure would have been.
 * Pricing it from a chain read made a number that arrives late, changes under
 * the owner mid-edit and is missing whenever the read fails. A constant cannot
 * do any of that.
 *
 * Generated from the plane's own `gridShiftEconomics` + `gridLadderResilience`
 * at `DEFAULT_RELAY_FEE_PER_SUBMIT_WEI`, `minNetEdgeBps: 0`, `deployPctBps:
 * 3000` (the `grid-shift-v1` hire profile), rounded UP to 4 places. Each is the
 * FUNDABLE floor — `1/(1-d)` x the plane's own admission — because a grid armed
 * between the two settles nothing. `economics.test.ts` re-derives every cell.
 *
 * A deployment that lowers `LP_RELAY_FEE_PER_SUBMIT_WEI` makes these
 * conservative, never wrong: the floor scales with the fee.
 */
export const GRID_CAPITAL_FLOOR_BNB: Record<GridPresetId, Record<number, string>> = {
  tight: { 100: "0.5953", 500: "0.3175", 2500: "0.0943", 10000: "0.0229" },
  standard: { 100: "0.3073", 500: "0.2382", 2500: "0.0943", 10000: "0.0229" },
  wide: { 100: "0.1245", 500: "0.1053", 2500: "0.0627", 10000: "0.0229" },
  "very-wide": { 100: "0.0623", 500: "0.0587", 2500: "0.0467", 10000: "0.0229" },
};

/** Fee tiers the table covers; 0.01% is also the worst case of every preset. */
export const GRID_FLOOR_FALLBACK_FEE = 100;

/**
 * The floor for one execution model, in BNB. An unknown or unlisted fee tier
 * falls back to 0.01%, which is every preset's widest floor — a pool whose
 * spacing is unknown must not be underfunded on an optimistic guess.
 */
export function gridCapitalFloorBnb(presetId: GridPresetId, fee: number | null): string {
  const row = GRID_CAPITAL_FLOOR_BNB[presetId];
  return (fee === null ? undefined : row[fee]) ?? row[GRID_FLOOR_FALLBACK_FEE] as string;
}

/** The worst fundable floor across every tick residue in a pool's fee tier. */
export function gridCapitalFloorBnbAtFee(input: {
  readonly presetId: GridPresetId;
  readonly fee: number | null;
  readonly relayFeePerSubmitWei: bigint;
  readonly deployPctBps: number;
}): string {
  const tickSpacing = (input.fee === null ? undefined : FEE_TO_TICK_SPACING[input.fee])
    ?? FEE_TO_TICK_SPACING[GRID_FLOOR_FALLBACK_FEE];
  let max: bigint | null = null;
  for (let tick = 0; tick < tickSpacing; tick += 1) {
    const floor = gridCapitalFloor({
      presetId: input.presetId,
      spreadFactor: 1,
      currentTick: tick,
      tickSpacing,
      wbnbIsToken0: true,
      profile: "grid-shift-v1",
      relayFeePerSubmitWei: input.relayFeePerSubmitWei,
      deployPctBps: input.deployPctBps,
    }).minFundableBudgetWei;
    if (floor === null) return gridCapitalFloorBnb(input.presetId, input.fee);
    if (max === null || floor > max) max = floor;
  }
  return formatFloorBnb(max ?? 0n);
}

/**
 * Which execution model a LIVE grid is running, read back from the geometry it
 * signed.
 *
 * The preset name is never signed (backend ruling Q6) — what the owner's
 * signature carries is the quantized gap and one-spacing width, so the only
 * honest way to name the model on the agent page is to re-derive it: quantize each preset at
 * this pool's spacing and see which one produces this gap. Two presets can
 * collapse onto the same geometry on a coarse pool (tight and standard are
 * identical at spacing 50), so the FIRST match wins and the ambiguity is real:
 * the agent is running that geometry whatever it was called at deploy.
 */
export function gridModelLabel(input: {
  readonly gapTicks: number | null;
  readonly tickSpacing: number;
}): string | null {
  const { gapTicks, tickSpacing } = input;
  if (gapTicks === null || !Number.isInteger(tickSpacing) || tickSpacing <= 0) return null;
  for (const [presetId, preset] of Object.entries(GRID_PRESETS)) {
    const gap = gridQuantizeUpToSpacing(preset.gapBps, tickSpacing).ticks;
    if (gap === gapTicks) return GRID_PRESETS[presetId as GridPresetId].label;
  }
  return "Custom";
}

/**
 * The floor as a BNB decimal string, rounded UP to `decimals` places so the
 * displayed number is never below the floor it reports (a rounded-DOWN figure
 * typed back into the stepper would be refused by the plane).
 */
export function formatFloorBnb(wei: bigint, decimals = 4): string {
  const scale = 10n ** BigInt(18 - decimals);
  const units = (wei + scale - 1n) / scale;
  const whole = units / 10n ** BigInt(decimals);
  const fraction = (units % 10n ** BigInt(decimals)).toString(10).padStart(decimals, "0");
  return `${whole}.${fraction}`;
}

/* ── Base: the LP grid on Aerodrome Slipstream (GRID-SPEC Revision 9, 4.3; GRID-INTERFACE 2) ──
 *
 * The same functions as above, fed what Base forces (GRID-SPEC 2.3 C3, C10): the
 * pools' tick spacing 10 (F6), raw 6-place USDC in place of 18-place BNB, and the
 * constant shift cost `GRID_SHIFT_COST_USDC_RAW` in place of the relay fee. The
 * plane computes the same two minimums with `gridShiftEconomics`; it refuses below
 * the admission minimum or 10 USDC, and the Deploy form refuses below the larger of
 * the fundable one and 10 USDC (`baseGridFormMinimumRaw`). Every
 * BSC export above is unchanged: the dormant BSC grid form still reads them. */

/** Every pinned stock's main Slipstream pool has tick spacing 10 (FINDINGS 2.5, GRID-SPEC F6). */
export const BASE_GRID_TICK_SPACING = 10;
/** A rung is one spacing wide (GRID-SPEC 4.1, `gridWidthTicks: 10`). */
export const BASE_GRID_WIDTH_TICKS = 10;
/**
 * The per-shift cost the 4.3 economics charge, raw USDC (6 places), as the plane's `GRID_SHIFT_COST_USDC_RAW`. Operator hotfix
 * 2026-11-29 (amends GD5): lowered from 50_000 (the measured shift gas doubled) to 3_750, the value at which Tight at 50 % has a
 * fundable minimum of exactly 10 USDC. It is an admission parameter now, not a gas estimate.
 */
export const GRID_SHIFT_COST_USDC_RAW = 3_750n;
/** Operator hotfix 2026-11-29: no grid below 10 USDC of capital, whatever the preset (the plane's `GRID_MIN_CAPITAL_USDC_RAW`). */
export const GRID_MIN_CAPITAL_USDC_RAW = 10_000_000n;
/** The utilization steps of GRID-SPEC 4.1 (30 to 50 % by 5). */
export const BASE_GRID_DEPLOY_PCT_BPS = [3000, 3500, 4000, 4500, 5000] as const;
export type BaseGridDeployPctBps = (typeof BASE_GRID_DEPLOY_PCT_BPS)[number];
/** The four presets' gaps at spacing 10: the BSC table (15, 30, 75, 150 bps) quantized up to the Base spacing (GRID-SPEC 4.1). */
export const BASE_GRID_GAP_TICKS = { tight: 20, standard: 30, wide: 80, "very-wide": 150 } as const satisfies Record<GridPresetId, number>;
export type BaseGridGapTicks = (typeof BASE_GRID_GAP_TICKS)[GridPresetId];

export type BaseGridFloors = {
  /** The spread the two rungs quote, in bps between the range midpoints (GRID-SPEC 4.3 "Gross edge"). */
  readonly grossEdgeBps: bigint;
  /** The smallest rung, raw USDC, whose spread covers one shift's cost; `null` when none does. */
  readonly minRungRaw: bigint | null;
  /** The plane's admission minimum, raw USDC (`econ.minBudgetWei`); `null` when no capital works (`grid-economics-none`). */
  readonly admissionRaw: bigint | null;
  /** The fundable minimum, raw USDC (`econ.resilience.minFundableBudgetWei`), which the Deploy form enforces. */
  readonly fundableRaw: bigint | null;
};

/**
 * Both minimums of one Base grid, the worst over every tick residue of the spacing, as the BSC
 * `gridCapitalFloorBnbAtFee` takes them. At spacing 10 and width 10 the two range midpoints are
 * whole ticks, so the residue changes nothing (tested); taking the worst keeps that a property
 * of the arithmetic rather than an assumption. `quoteIsToken0` is true on every Base pool (USDC
 * is token0, F6), passed to the reused functions as their `wbnbIsToken0` (GRID-SPEC 3.6).
 */
export function baseGridFloors(input: { readonly presetId: GridPresetId; readonly deployPctBps: number; readonly baseTick?: number }): BaseGridFloors {
  const base = input.baseTick ?? 0;
  let worst: BaseGridFloors | null = null;
  for (let residue = 0; residue < BASE_GRID_TICK_SPACING; residue += 1) {
    const floor = gridCapitalFloor({
      presetId: input.presetId,
      spreadFactor: 1,
      currentTick: base - (((base % BASE_GRID_TICK_SPACING) + BASE_GRID_TICK_SPACING) % BASE_GRID_TICK_SPACING) + residue,
      tickSpacing: BASE_GRID_TICK_SPACING,
      wbnbIsToken0: true,
      profile: "grid-shift-v1",
      relayFeePerSubmitWei: GRID_SHIFT_COST_USDC_RAW,
      minNetEdgeBps: 0,
      deployPctBps: input.deployPctBps,
    });
    const next: BaseGridFloors = { grossEdgeBps: floor.grossEdgeBps, minRungRaw: floor.minRungWei, admissionRaw: floor.minBudgetWei, fundableRaw: floor.minFundableBudgetWei };
    if (worst === null) { worst = next; continue; }
    // A residue whose spread covers nothing makes the whole preset unusable: no capital is admitted on that tick.
    if (next.admissionRaw === null || worst.admissionRaw === null) { worst = { ...next, admissionRaw: null, fundableRaw: null, minRungRaw: null }; continue; }
    worst = {
      grossEdgeBps: next.grossEdgeBps < worst.grossEdgeBps ? next.grossEdgeBps : worst.grossEdgeBps,
      minRungRaw: next.minRungRaw !== null && worst.minRungRaw !== null && next.minRungRaw > worst.minRungRaw ? next.minRungRaw : worst.minRungRaw,
      admissionRaw: next.admissionRaw > worst.admissionRaw ? next.admissionRaw : worst.admissionRaw,
      fundableRaw: next.fundableRaw !== null && worst.fundableRaw !== null && next.fundableRaw > worst.fundableRaw ? next.fundableRaw : worst.fundableRaw,
    };
  }
  return worst!;
}

/**
 * The capital the Deploy form enforces, raw USDC: the fundable minimum, raised to the 10 USDC floor the plane refuses below
 * (operator hotfix 2026-11-29). `null` stays `null`: a preset whose spread covers nothing has no minimum at any capital.
 */
export function baseGridFormMinimumRaw(floors: Pick<BaseGridFloors, "fundableRaw">): bigint | null {
  if (floors.fundableRaw === null) return null;
  return floors.fundableRaw > GRID_MIN_CAPITAL_USDC_RAW ? floors.fundableRaw : GRID_MIN_CAPITAL_USDC_RAW;
}

/**
 * A raw USDC amount (6 places) rounded UP to the cent, the way `formatFloorBnb` rounds a floor: the
 * figure the form shows and fills in is never below the minimum it enforces (11.905001 shows as 11.91).
 */
export function formatUsdcFloor(raw: bigint): string {
  const cents = (raw + 9_999n) / 10_000n;
  return `${cents / 100n}.${(cents % 100n).toString(10).padStart(2, "0")}`;
}

/** A raw USDC amount rounded to the nearest cent, half up: how GRID-SPEC 4.3 prints its table (8.928750 is 8.93). */
export function formatUsdcCents(raw: bigint): string {
  const cents = (raw + 5_000n) / 10_000n;
  return `${cents / 100n}.${(cents % 100n).toString(10).padStart(2, "0")}`;
}

/**
 * A typed USDC amount as raw units: a plain decimal of at most 6 places (the USDC grid), else `null`.
 * Exact, no float: the hire carries a whole raw unit (GRID-SPEC 4.1).
 */
export function parseUsdcRaw(value: string): bigint | null {
  const trimmed = value.replace(/,/gu, "").trim();
  if (!/^\d+(?:\.\d{1,6})?$/u.test(trimmed)) return null;
  const [whole = "0", fraction = ""] = trimmed.split(".");
  return BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, "0"));
}
