import { createHash, randomBytes } from "node:crypto";
import type { Address, Hex } from "viem";
import { canonicalEncode } from "../auth/canonical.js";
import { gridDeriveRanges } from "../lp/gridGeometry.js";
import { gridCrossReading, gridShiftEconomics, gridShiftFunding, gridShiftGasGate, gridShiftSideFloors, gridSideChargesQuote, gridTargetSide,
  type LpGridShiftEconomics } from "../lp/gridTriggers.js";
import { checkManipulationRails, quotePriceImpactBps, sagaDecreaseFloors, sagaSingleSidedMintFloors, spotSwapOutput, type LpRailConfig, type LpRailFailure } from "../lp/rails.js";
import { MAX_TICK, MIN_TICK, getAmountsForLiquidity, getLiquidityForAmounts, getSqrtRatioAtTick } from "../lp/tickMath.js";
import type { LpGridRange, LpGridSettings, LpGridShift } from "../lp/triggers.js";
import { lpMaxObservationAgeMs } from "../lp/triggers.js";
import { BASE_PINNED_STOCKS, baseToRaw } from "./base.js";
import { agenticAddress } from "./domain.js";
import { GRID_COLLECT_MAX, GRID_TICK_SPACING, GRID_USDC, SLIPSTREAM_NFPM, encodeGridApprove, encodeGridMulticall, gridPoolFor,
  type GridInnerCall, type GridPoolRead, type GridPositionRead } from "./slipstream.js";
import { isTradeGridSettings, type TradeSettings } from "../trade/settings.js";

/**
 * GRID-SPEC 19 item 1, `grid.ts`: the pure half of the Base LP grid, the BSC shift grid (`grid-shift-v1`) ported by reusing
 * its functions unchanged (2.2) and adding only what Base forces (2.3). Nothing here reads the chain, the store or Bankr: the
 * lane (`gridLane.ts`) gathers the reads and hands them over, so every rule below is testable offline at the boundary.
 *
 * Orientation, stated once (3.6): on every pinned pool token0 is USDC and token1 the stock, so the reused functions get
 * `wbnbIsToken0 = true` (named `quoteIsToken0` here). The BUY rung holds USDC and sits ABOVE the tick (it charges token0),
 * the SELL rung holds stock and sits BELOW it. A higher tick is a lower stock price.
 */

/* ---- Constants (section 12, GD5) ---- */

export const GRID_SHIFT_GAS_WEI = 15_000_000_000_000n;
/**
 * The per-shift cost the 4.3 economics charge, in raw USDC. Operator hotfix 2026-11-29 (amends GD5: "min vốn có thể ở 10 USDC 50% vốn,
 * ... ko có lời cũng được"): lowered from 50_000 (the measured shift gas doubled) to 3_750, the value at which the Tight preset's
 * fundable minimum at 50 % deploy is 10 USDC. It is now an admission parameter, not a cost estimate: a small grid can spend more gas
 * than it earns. The ETH gas gate (`GRID_SHIFT_GAS_WEI`) is unchanged.
 */
export const GRID_SHIFT_COST_USDC_RAW = 3_750n;
/** Operator hotfix 2026-11-29: no grid below 10 USDC of capital, whatever the preset, so the arm's half swap is at least 5 USDC. */
export const GRID_MIN_CAPITAL_USDC_RAW = 10_000_000n;
export { GRID_HIRE_MIN_ETH_WEI } from "./base.js";
export const GRID_RAILS: LpRailConfig = { maxPriceImpactBps: 0, maxSpotTwapDeviationBps: 200, minObservationCardinality: 50, minPoolLiquidity: 1_000_000_000_000n,
  twapWindowSeconds: 1800, maxSagaSlippageBps: 100 };
export const GRID_MIN_EVIDENCE_INTERVAL_S = 60;
export const GRID_MAX_EVIDENCE_GAP_S = 900;
export const GRID_MAX_HEAD_AGE_S = 900;
export const GRID_LATEST_SAMPLE_MS = 2_500;
export const GRID_LATEST_MAX_AGE_MS = GRID_LATEST_SAMPLE_MS * 5;
const GRID_LATEST_PAIR_GAP_MS = GRID_LATEST_SAMPLE_MS * 3;
export const GRID_MINT_FLOOR_BPS = 10;
export const GRID_CLOSE_SLIPPAGE_BPS = 100;
export const GRID_ARM_MAX_IMPACT_BPS = 100;
export const BANKR_SWAP_FEE_BPS = 50;
export const GRID_DEADLINE_S = 300;
export const GRID_ZERO_FLOOR_MAX_RAW = 100n;
export const GRID_SEAL_RETRY_MS = 30_000;
export const GRID_INTERVAL_MS = 60_000;
/** 6.3 (C11): a rung not polled for longer than this is stale; BSC's `lpMaxObservationAgeMs(60_000)`, 300,000 ms. */
export const GRID_OBSERVATION_MAX_AGE_MS = lpMaxObservationAgeMs(GRID_INTERVAL_MS);
/** 4.1: fixed by the plane, never signed. */
export const GRID_MIN_MINUTES_BETWEEN_EXITS = 5;
export const GRID_MAX_FLIPS_PER_DAY = 1;
export const GRID_MIN_NET_EDGE_BPS = 0;
/** 4.1: the four presets (Tight, Balanced, Wide, High Volatility), the one width, the deployment and the daily shift bounds. */
export const GRID_GAP_TICKS = [20, 30, 80, 150] as const;
export const GRID_WIDTH_TICKS = 10;
export const GRID_DEPLOY_PCT_BPS = [3000, 3500, 4000, 4500, 5000] as const;
export const GRID_SHIFTS_PER_DAY_MAX = 16;
const QUOTE_IS_TOKEN0 = true;

/** 10, GRID-INTERFACE 4: the hold codes of the `grid` block. `grid-arming` (GRID-DETAIL-HOTFIX H1) is the view's, never a lane's. */
export const GRID_HOLD_CODES = ["grid-arming", "grid-waiting", "grid-recheck", "grid-rails", "grid-reorg", "grid-gas-low", "grid-funding", "grid-one-sided", "grid-quota", "grid-spacing",
  "grid-came-back", "grid-ownership", "grid-close-floor", "grid-close-check", "grid-gate", "grid-allowance", "grid-arm-short", "grid-arm-impact", "grid-arm-quote",
  "contract-calls-off", "restricted-key", "gas-low", "daily-limit", "wallet-paused", "region-unverified", "entries-stopped", "held", "approval-unresolved", "closing", "stranded"] as const;
export type GridHoldCode = (typeof GRID_HOLD_CODES)[number];
export const GRID_SHIFT_SKIP_REASONS = ["grid-price-returned", "grid-cross-unavailable", "grid-target-moved", "grid-safety-check"] as const;
export type GridShiftSkipReason = (typeof GRID_SHIFT_SKIP_REASONS)[number];
export const isGridShiftSkipReason = (value: unknown): value is GridShiftSkipReason =>
  (GRID_SHIFT_SKIP_REASONS as readonly unknown[]).includes(value);

/* ---- The hire's shape (4.1) ---- */

export type GridRole = "buy" | "sell";
export type GridShape = { readonly stock: Address; readonly pool: Address; readonly gapTicks: number; readonly widthTicks: number; readonly deployPctBps: number;
  readonly shiftsPerDay: number; readonly capitalRaw: bigint };

/** The grid tuple of a stored body, or null for any other body (the one predicate is `isTradeGridSettings`, never a field's presence). */
export function gridShapeOf(settings: TradeSettings): GridShape | null {
  if (!isTradeGridSettings(settings) || settings.gridToken === undefined || settings.capitalQuoteWei === undefined) return null;
  const stock = agenticAddress(settings.gridToken), pool = gridPoolFor(stock);
  if (pool === null || !BASE_PINNED_STOCKS.some(s => agenticAddress(s.address) === stock)) return null;
  let capitalRaw: bigint;
  try { capitalRaw = baseToRaw(GRID_USDC, BigInt(settings.capitalQuoteWei)); } catch { return null; }
  return { stock, pool, gapTicks: settings.gridGapTicks!, widthTicks: settings.gridWidthTicks!, deployPctBps: settings.gridDeployPctBps!, shiftsPerDay: settings.gridShiftsPerDay!, capitalRaw };
}

/** 4.1: the evidence digest compared between heads (6.3 `comparable`): the pool and the settings that shape the decision. */
export function gridEvidenceDigest(shape: GridShape): string {
  return createHash("sha256").update(canonicalEncode({ pool: shape.pool, stock: shape.stock, gap: shape.gapTicks, width: shape.widthTicks, deploy: shape.deployPctBps,
    shifts: shape.shiftsPerDay })).digest("hex");
}

/** 4.3: the BSC-shaped grid and shift objects at a tick. The quote is USDC (token0); fee 0 (Slipstream keys by spacing, C4; no reused function reads it). */
export function baseGridShape(shape: GridShape, tick: number): { grid: LpGridSettings; shift: LpGridShift } {
  const ranges = gridDeriveRanges({ currentTick: tick, tickSpacing: GRID_TICK_SPACING, gapTicks: shape.gapTicks, widthTicks: shape.widthTicks,
    wbnbIsToken0: QUOTE_IS_TOKEN0, minTick: MIN_TICK, maxTick: MAX_TICK });
  const shift: LpGridShift = { gapTicks: shape.gapTicks, widthTicks: shape.widthTicks, deployPctBps: shape.deployPctBps, driftPctOfGap: 0, shiftsPerDay: shape.shiftsPerDay };
  const grid: LpGridSettings = { pool: { token0: GRID_USDC, token1: shape.stock, fee: 0 }, wbnbIsToken0: QUOTE_IS_TOKEN0, tickSpacing: GRID_TICK_SPACING,
    buyRange: ranges.buyRange, sellRange: ranges.sellRange, maxFlipsPerDay: GRID_MAX_FLIPS_PER_DAY, minNetEdgeBps: GRID_MIN_NET_EDGE_BPS, mode: "shift", shift };
  return { grid, shift };
}

/** 4.3: `gridShiftEconomics` with the capital in raw USDC and the constant shift cost in raw USDC (C3). */
export function gridEconomics(shape: GridShape, tick: number, budgetRaw: bigint = shape.capitalRaw): LpGridShiftEconomics {
  const { grid, shift } = baseGridShape(shape, tick);
  return gridShiftEconomics({ grid, shift, budgetWei: budgetRaw, relayFeePerSubmitWei: GRID_SHIFT_COST_USDC_RAW });
}

/** 4.3: the admission refusals in order, or null. The fundable minimum is the Deploy form's and the live procedure's, not a plane refusal. */
export function gridAdmission(shape: GridShape, tick: number): "grid-economics-none" | "grid-below-minimum" | "grid-edge-thin" | null {
  const econ = gridEconomics(shape, tick);
  if (econ.minBudgetWei === null) return "grid-economics-none";
  if (shape.capitalRaw < econ.minBudgetWei || shape.capitalRaw < GRID_MIN_CAPITAL_USDC_RAW) return "grid-below-minimum";
  return econ.edge.ok ? null : "grid-edge-thin";
}

/* ---- Rungs (5.2) and the run (5.3) ---- */

export type GridRungState = "open" | "residual" | "closed";
export type GridCloseReason = "shift" | "term-end" | "owner-removed" | "revoked" | "ownership-lost" | "emptied";
export type GridRung = {
  agentId: string; tokenId: string; walletAddress: Address; role: GridRole; tickLower: number; tickUpper: number; liquidity: string; openedBlock: number;
  state: GridRungState; closeReason: GridCloseReason | null; openedBy: string | null; exitedBy: string | null; exitedBlock: number | null; closedBy: string | null;
  fundedSeenBlock: number; invLastBlock: number | null; invLastFunded: boolean | null;
  evBlock: number | null; evBlockTs: number | null; evFirstSeen: number | null; evPrevBlock: number | null; evPrevBlockTs: number | null; evPrevFirstSeen: number | null;
  evSide: "above" | "below" | null; evCross: number; evRelation: "inside" | "outside" | "unknown" | null; evDigest: string | null;
  seenAt: number | null; createdAt: number; updatedAt: number;
};
export type GridPhase = "arming" | "armed" | "closing" | "closed" | "stranded";
export type GridCloseCause = "term-end" | "owner-removed" | "revoked";
export type GridRun = {
  agentId: string; walletAddress: Address; phase: GridPhase;
  armStockRaw: string | null; armQuoteRaw: string | null; armBlock: number | null; armSqrtPrice: string | null;
  mBuyRaw: string | null; mSellRaw: string | null; ceilingUsdcRaw: string | null; ceilingStockRaw: string | null;
  standingUsdcRaw: string | null; standingStockRaw: string | null;
  closeRequestedAt: number | null; closeCause: GridCloseCause | null; invBlock: number | null; invHash: string | null; revokedAt: number | null;
  createdAt: number; updatedAt: number;
};
export type GridDisposition = "broadcast" | "unknown" | "refused" | "not-sent" | "validation" | "not-started" | "committed" | "reverted" | "expired";
export type GridOrderKind = "grid-approve" | "grid-arm" | "grid-shift" | "grid-close";
export const GRID_ORDER_KINDS: readonly GridOrderKind[] = ["grid-approve", "grid-arm", "grid-shift", "grid-close"];
export const isGridKind = (kind: string): kind is GridOrderKind => (GRID_ORDER_KINDS as readonly string[]).includes(kind);
/** 5.1: the order key of the hire's n-th order of a kind. */
export const gridOrderKey = (agentId: string, kind: GridOrderKind, n: number): string => `grid:${agentId}:${kind}:${n}`;
/** 6.2 step 2 (R07): the decision id of the n-th arm swap attempt. */
export const gridArmDecisionId = (agentId: string, n: number): string => `grid-arm:${agentId}:${n}`;
/** D-8 (T15, U16): the dispositions that charge the shift lane. */
export const GRID_LANE_CHARGED: ReadonlySet<GridDisposition> = new Set(["broadcast", "unknown", "committed", "reverted", "expired"]);
/** "Funded": liquidity or owed (X01, Y06). */
export const gridFunded = (p: GridPositionRead, W: Address): boolean => p.kind === "owned" && p.owner === W && (p.liquidity > 0n || p.owed0 > 0n || p.owed1 > 0n);

/* ---- Rails (6.3, 6.4 step 1) ---- */

/** The rails at one observation. `finalizedBlockNumber` is the observation's own block at a build (6.4 step 1), the finalized head at the trigger. */
export function gridRails(pool: GridPoolRead, blockNumber: bigint, finalizedBlockNumber: bigint, priceImpactBps: bigint = 0n): LpRailFailure | undefined {
  return checkManipulationRails({ blockNumber, finalizedBlockNumber, observationCardinality: pool.observationCardinality, poolLiquidity: pool.liquidity,
    priceImpactBps, spotSqrtPriceX96: pool.sqrtPriceX96, twapSqrtPriceX96: getSqrtRatioAtTick(pool.twapTick) }, GRID_RAILS);
}

/* ---- Evidence (6.3, C11, C12, C16, T11, U10, V08, W08) ---- */

export type GridHead = { readonly number: bigint; readonly timestamp: bigint };
export type GridLatestHead = GridHead & { readonly hash: Hex };
type Evidence = Pick<GridRung, "openedBlock" | "evBlock" | "evBlockTs" | "evFirstSeen" | "evPrevBlock" | "evPrevBlockTs" | "evPrevFirstSeen" | "evSide" | "evCross"
  | "evRelation" | "evDigest" | "seenAt" | "tickLower" | "tickUpper" | "role">;
export type GridEvidencePatch = Pick<GridRung, "evBlock" | "evBlockTs" | "evFirstSeen" | "evPrevBlock" | "evPrevBlockTs" | "evPrevFirstSeen" | "evSide" | "evCross"
  | "evRelation" | "evDigest" | "seenAt">;

/** The cross reading of a rung at a tick (BSC `gridCrossReading`, in pool order). */
export function gridReading(rung: Pick<GridRung, "tickLower" | "tickUpper" | "role">, tick: number) {
  return gridCrossReading({ currentTick: tick, range: { tickLower: rung.tickLower, tickUpper: rung.tickUpper }, role: rung.role, wbnbIsToken0: QUOTE_IS_TOKEN0 });
}

/**
 * One rung's evidence at a distinct finalized head, by the rules of 6.3 in order. Returns `regressed` (FINALITY_REGRESSED: hold
 * `grid-rails`, nothing written) or the full evidence fields to write, `seen_at = now` included. Local times are database-clock
 * milliseconds; every constant is converted to milliseconds explicitly (U10).
 */
export function gridEvidenceStep(r: Evidence, fin: GridHead, tick: number, nowMs: number, digest: string): { regressed: true } | { regressed: false; patch: GridEvidencePatch } {
  const reading = gridReading(r, tick);
  const relation = reading.side === undefined ? "inside" as const : "outside" as const;
  const stale = r.seenAt !== null && nowMs - r.seenAt > GRID_OBSERVATION_MAX_AGE_MS;
  const keep: GridEvidencePatch = { evBlock: r.evBlock, evBlockTs: r.evBlockTs, evFirstSeen: r.evFirstSeen, evPrevBlock: r.evPrevBlock, evPrevBlockTs: r.evPrevBlockTs,
    evPrevFirstSeen: r.evPrevFirstSeen, evSide: r.evSide, evCross: r.evCross, evRelation: r.evRelation, evDigest: r.evDigest, seenAt: nowMs };
  // C12: no evidence from a finalized block below the rung's mint block.
  if (fin.number < BigInt(r.openedBlock)) return { regressed: false, patch: { ...keep, evCross: 0, evRelation: "unknown" } };
  const side = reading.side ?? null;
  if (r.evBlock === null) return { regressed: false, patch: { ...keep, evBlock: Number(fin.number), evBlockTs: Number(fin.timestamp), evFirstSeen: nowMs,
    evSide: side, evCross: reading.filled ? 1 : 0, evRelation: relation, evDigest: digest } };
  if (fin.number < BigInt(r.evBlock)) return { regressed: true };
  if (fin.number === BigInt(r.evBlock)) {
    // C16, V08: a stale repeated head can no longer confirm; the next distinct head starts the count at 1. `ev_first_seen` is not rewritten (U10).
    return { regressed: false, patch: stale ? { ...keep, evCross: 0 } : keep };
  }
  const comparable = !stale && r.evDigest === digest && r.evFirstSeen !== null && r.evBlockTs !== null
    && nowMs - r.evFirstSeen >= GRID_MIN_EVIDENCE_INTERVAL_S * 1000
    && nowMs - r.evFirstSeen <= GRID_MAX_HEAD_AGE_S * 1000
    && Number(fin.timestamp) - r.evBlockTs <= GRID_MAX_EVIDENCE_GAP_S;
  const cross = reading.filled ? (comparable && r.evSide === side ? r.evCross + 1 : 1) : 0;
  return { regressed: false, patch: { ...keep, evPrevBlock: r.evBlock, evPrevBlockTs: r.evBlockTs, evPrevFirstSeen: r.evFirstSeen, evBlock: Number(fin.number),
    evBlockTs: Number(fin.timestamp), evFirstSeen: nowMs, evSide: side, evCross: cross, evRelation: relation, evDigest: digest } };
}

/** W08: a count is usable only while both heads of its qualifying pair are fresh (the decision and the build apply this one predicate). */
export function gridUsable(r: Pick<GridRung, "evFirstSeen" | "evPrevFirstSeen">, nowMs: number): boolean {
  return r.evFirstSeen !== null && r.evPrevFirstSeen !== null && nowMs - r.evFirstSeen <= GRID_MAX_HEAD_AGE_S * 1000 && nowMs - r.evPrevFirstSeen <= GRID_MAX_HEAD_AGE_S * 1000;
}

const evidenceProcessId = randomBytes(16).toString("hex");
const latestHash = (value: unknown): value is Hex => typeof value === "string" && /^0x[0-9a-f]{64}$/.test(value);
type LatestRung = Pick<GridRung, "tokenId" | "role" | "tickLower" | "tickUpper" | "openedBlock">;

export function gridLatestScope(shape: GridShape, r: LatestRung): string {
  return createHash("sha256").update(canonicalEncode({ shape: gridEvidenceDigest(shape), tokenId: r.tokenId, openedBlock: r.openedBlock,
    role: r.role, tickLower: r.tickLower, tickUpper: r.tickUpper })).digest("hex");
}

/** Reuse the evidence column, with the scope, process session and canonical hash of each observed head. */
export function gridLatestObservation(r: GridRung, scope: string): { head: GridLatestHead; previous: Hex | null; firstSeen: number } | null {
  const [version, session, savedScope, hash, previous, extra] = (r.evDigest ?? "").split(":");
  if (version !== "latest-1" || session !== evidenceProcessId || savedScope !== scope || !latestHash(hash) || extra !== undefined
    || (previous !== "-" && !latestHash(previous)) || r.evBlock === null || r.evBlockTs === null || r.evFirstSeen === null) return null;
  return { head: { number: BigInt(r.evBlock), hash, timestamp: BigInt(r.evBlockTs) }, previous: previous === "-" ? null : previous, firstSeen: r.evFirstSeen };
}

export function gridLatestFresh(timestamp: number, nowMs: number): boolean {
  const age = nowMs - timestamp * 1_000;
  return Number.isSafeInteger(timestamp) && age >= -GRID_LATEST_SAMPLE_MS && age <= GRID_LATEST_MAX_AGE_MS;
}

const recent = (seen: number, nowMs: number): boolean => Number.isSafeInteger(seen) && nowMs >= seen && nowMs - seen <= GRID_LATEST_MAX_AGE_MS;

export function gridClearLatestEvidence(nowMs: number): GridEvidencePatch {
  return { evBlock: null, evBlockTs: null, evFirstSeen: null, evPrevBlock: null, evPrevBlockTs: null, evPrevFirstSeen: null,
    evSide: null, evCross: 0, evRelation: "unknown", evDigest: null, seenAt: nowMs };
}

export function gridLatestEvidenceStep(r: GridRung, head: GridLatestHead, tick: number, nowMs: number, scope: string, priorCanonical: boolean): GridEvidencePatch | null {
  const prior = gridLatestObservation(r, scope), hash = head.hash.toLowerCase() as Hex, timestamp = Number(head.timestamp);
  if (!gridLatestFresh(timestamp, nowMs) || head.number < BigInt(r.openedBlock) || prior !== null && head.number < prior.head.number) {
    return gridClearLatestEvidence(nowMs);
  }
  const reading = gridReading(r, tick);
  if (!reading.filled && r.evCross === 0) return null;
  const comparable = prior !== null && priorCanonical && recent(prior.firstSeen, nowMs) && nowMs - prior.firstSeen <= GRID_LATEST_PAIR_GAP_MS
    && gridLatestFresh(Number(prior.head.timestamp), nowMs) && head.timestamp >= prior.head.timestamp
    && head.timestamp - prior.head.timestamp <= BigInt(Math.floor(GRID_LATEST_PAIR_GAP_MS / 1_000));
  if (prior !== null && head.number === prior.head.number && hash === prior.head.hash) {
    // Polling the same canonical block again cannot refresh its clock or restore an expired or cleared pair.
    if (!comparable || prior.head.timestamp !== head.timestamp || reading.filled !== (r.evCross > 0) || (reading.side ?? null) !== r.evSide) return gridClearLatestEvidence(nowMs);
    return null;
  }
  const previous = prior !== null && comparable && prior.head.number < head.number && prior.head.hash !== hash
    && r.evCross > 0 && reading.filled && r.evSide === reading.side ? prior : null;
  return { evBlock: Number(head.number), evBlockTs: timestamp, evFirstSeen: nowMs, evPrevBlock: previous === null ? null : Number(previous.head.number),
    evPrevBlockTs: previous === null ? null : Number(previous.head.timestamp), evPrevFirstSeen: previous?.firstSeen ?? null,
    evSide: reading.side ?? null, evCross: reading.filled ? previous === null ? 1 : 2 : 0,
    evRelation: reading.side === undefined ? "inside" : "outside", evDigest: `latest-1:${evidenceProcessId}:${scope}:${hash}:${previous?.head.hash ?? "-"}`, seenAt: nowMs };
}

/* ---- The decision (6.3 D-1 to D-9) ---- */

export type GridWitness = { role: GridRole; tokenId: string; range: LpGridRange; heads: [[number, number], [number, number]];
  latest?: { scope: string; hashes: [Hex, Hex]; timestamps: [number, number] } };
export type GridDispatchProof = { witness: GridWitness; checkedAtMs: number; validThroughMs: number };

export function gridLatestWitnessFresh(w: GridWitness, nowMs: number): boolean {
  const proof = w.latest;
  if (proof === undefined || !Array.isArray(w.heads) || w.heads.length !== 2 || !w.heads.every(h => Array.isArray(h) && h.length === 2
    && Number.isSafeInteger(h[0]) && h[0] >= 0 && recent(h[1], nowMs)) || !Array.isArray(proof.hashes) || proof.hashes.length !== 2
    || !proof.hashes.every(latestHash) || !Array.isArray(proof.timestamps) || proof.timestamps.length !== 2
    || !proof.timestamps.every(ts => gridLatestFresh(ts, nowMs))) return false;
  const [previous, current] = w.heads;
  return previous[0] < current[0] && previous[1] <= current[1] && current[1] - previous[1] <= GRID_LATEST_PAIR_GAP_MS
    && proof.hashes[0] !== proof.hashes[1] && proof.timestamps[0] <= proof.timestamps[1]
    && (proof.timestamps[1] - proof.timestamps[0]) * 1_000 <= GRID_LATEST_PAIR_GAP_MS;
}

export function gridLatestRungWitness(shape: GridShape, r: GridRung, nowMs: number): GridWitness | null {
  const scope = gridLatestScope(shape, r), sample = gridLatestObservation(r, scope);
  if (r.evCross !== 2 || sample === null || sample.previous === null || r.evPrevBlock === null || r.evPrevBlock < r.openedBlock
    || r.evPrevBlockTs === null || r.evPrevFirstSeen === null) return null;
  const witness: GridWitness = { role: r.role, tokenId: r.tokenId, range: range(r), heads: [[r.evPrevBlock, r.evPrevFirstSeen], [Number(sample.head.number), sample.firstSeen]],
    latest: { scope, hashes: [sample.previous, sample.head.hash], timestamps: [r.evPrevBlockTs, Number(sample.head.timestamp)] } };
  return gridLatestWitnessFresh(witness, nowMs) ? witness : null;
}

export function gridLatestCrossMatches(shape: GridShape, r: GridRung, expected: GridWitness, nowMs: number): boolean {
  const current = gridLatestRungWitness(shape, r, nowMs);
  return current !== null && gridSameCross(current, expected) && current.heads.every(([block, firstSeen], i) => block === expected.heads[i]?.[0] && firstSeen === expected.heads[i]?.[1]
      && current.latest!.hashes[i] === expected.latest!.hashes[i] && current.latest!.timestamps[i] === expected.latest!.timestamps[i]);
}

export function gridSameCross(a: GridWitness, b: GridWitness): boolean {
  return a.latest !== undefined && b.latest !== undefined && a.latest.scope === b.latest.scope && a.tokenId === b.tokenId
    && a.role === b.role && a.range.tickLower === b.range.tickLower && a.range.tickUpper === b.range.tickUpper;
}
export type GridDecisionRecord = { cause: "cross"; witness: GridWitness; triggerTick: number; exits: string[] };
export type GridBalances = { usdc: bigint; stock: bigint; eth: bigint };
export type GridUsage = { count: number; latestClaimedAt: number | null };
export type GridDecideInput = {
  shape: GridShape; nowMs: number;
  /** The `open` rows after this cycle's evidence update, and the same rows before it (the snapshot chooses only the hold reason, D-2). */
  rungs: readonly GridRung[]; snapshot: readonly GridRung[];
  fin: { number: bigint; tick: number; sqrtPriceX96: bigint }; railsOk: boolean;
  latest?: GridLatestHead;
  /** Null when either token (or ETH) was unread: both are then unread and funding fails closed (6.3 Reads). */
  balances: GridBalances | null;
  /** Null when the lane count is unreadable: fail closed at the limit (D-8). */
  usage: GridUsage | null;
};
export type GridDecision = { kind: "hold"; code: GridHoldCode } | { kind: "shift"; record: GridDecisionRecord; oneSided: boolean };

const roleOrder = (a: GridRung, b: GridRung): number => a.role === b.role ? 0 : a.role === "sell" ? -1 : 1;
const range = (r: Pick<GridRung, "tickLower" | "tickUpper">): LpGridRange => ({ tickLower: r.tickLower, tickUpper: r.tickUpper });

export function gridTargetAcceptsRole(tick: number, target: LpGridRange, role: GridRole): boolean {
  const side = gridTargetSide(tick, target);
  return side !== undefined && gridSideChargesQuote(side, QUOTE_IS_TOKEN0) === (role === "buy");
}

/** The two targets at a tick and the G-gate (BSC R9, seam (a) and (b)): every targeted range strictly excludes the tick on the side its role charges. */
export function gridTargets(shape: GridShape, tick: number): { buyRange: LpGridRange; sellRange: LpGridRange } | null {
  let targets: { buyRange: LpGridRange; sellRange: LpGridRange };
  try { targets = baseGridShape(shape, tick).grid; } catch { return null; }
  for (const role of ["sell", "buy"] as const) {
    if (!gridTargetAcceptsRole(tick, role === "buy" ? targets.buyRange : targets.sellRange, role)) return null;
  }
  return { buyRange: targets.buyRange, sellRange: targets.sellRange };
}

export function gridDecisionWitness(input: Pick<GridDecideInput, "shape" | "nowMs" | "rungs" | "fin" | "latest">): GridWitness | null {
  const { shape, nowMs, fin } = input;
  // D-1: the buy rung dispatches while it is live, else the sell rung; never both.
  const dispatcher = input.rungs.find(r => r.role === "buy") ?? input.rungs.find(r => r.role === "sell");
  if (dispatcher === undefined) return null;
  const sibling = input.rungs.find(r => r.role !== dispatcher.role);
  // D-2 (T11): the own cross from this cycle's reading; the sibling's from its post-update evidence, re-read at this tick against its id-bound range.
  const ownFilled = gridReading(dispatcher, fin.tick).filled;
  const witnessFor = (r: GridRung): GridWitness | null => {
    if (input.latest !== undefined) {
      const w = gridLatestRungWitness(shape, r, nowMs);
      return w !== null && fin.number === BigInt(w.heads[1][0]) && w.latest?.hashes[1] === input.latest.hash.toLowerCase() ? w : null;
    }
    return r.evCross >= 2 && gridUsable(r, nowMs) ? { role: r.role, tokenId: r.tokenId, range: range(r),
      heads: [[r.evPrevBlock!, r.evPrevFirstSeen!], [r.evBlock!, r.evFirstSeen!]] } : null;
  };
  const own = ownFilled ? witnessFor(dispatcher) : null;
  const siblingReady = sibling !== undefined && (input.latest !== undefined || sibling.evDigest === dispatcher.evDigest)
    && fin.number >= BigInt(sibling.openedBlock) && gridReading(sibling, fin.tick).filled ? witnessFor(sibling) : null;
  return own ?? siblingReady;
}

/** 6.3: the trigger. Holds are free: nothing is reserved and nothing is charged. */
export function gridDecide(input: GridDecideInput): GridDecision {
  const hold = (code: GridHoldCode): GridDecision => ({ kind: "hold", code });
  const { shape, nowMs, fin } = input;
  // Rails at the trigger hold first (BSC: the shift branch needs `railsPassed`); the evidence was already updated by the caller.
  if (!input.railsOk) return hold("grid-rails");
  const live = [...input.rungs].sort(roleOrder);
  const dispatcher = live.find(r => r.role === "buy") ?? live.find(r => r.role === "sell");
  if (dispatcher === undefined) return hold("grid-waiting");
  const sibling = live.find(r => r.role !== dispatcher.role);
  const snapshotSibling = sibling === undefined ? undefined : input.snapshot.find(r => r.tokenId === sibling.tokenId);
  const witness = gridDecisionWitness(input);
  // D-3 (U03): only without a ready cross is a hold reason chosen; the pre-update snapshot of the sibling chooses between the two.
  if (witness === null) {
    if (snapshotSibling !== undefined && snapshotSibling.evCross >= 2 && !gridReading(snapshotSibling, fin.tick).filled) return hold("grid-recheck");
    return hold("grid-waiting");
  }
  // D-5: targets and the G-gate at the finalized tick.
  if (gridTargets(shape, fin.tick) === null) return hold("grid-gate");
  // D-6 (G2): the ETH gas gate before funding (GRID-GAS-RESERVE P2), four times the shift's gas.
  const gas = gridShiftGasGate({ nativeWei: input.balances?.eth, relayFeePerSubmitWei: GRID_SHIFT_GAS_WEI });
  if (gas.hold) return hold("grid-gas-low");
  // D-7: funding at `fin`, the freed term zero at the trigger (BSC: the conservative direction).
  const econ = gridEconomics(shape, fin.tick, 0n);
  const floors = gridShiftSideFloors({ minRungWei: econ.minRungWei, spotSqrtPriceX96: fin.sqrtPriceX96, wbnbIsToken0: QUOTE_IS_TOKEN0 });
  const funding = gridShiftFunding({ deployPctBps: shape.deployPctBps, idleQuoteWei: input.balances?.usdc, idleBaseWei: input.balances?.stock, freedQuoteWei: 0n, freedBaseWei: 0n,
    quoteFloorWei: floors.quoteFloorWei, baseFloorWei: floors.baseFloorWei, targetRoles: ["sell", "buy"] });
  if (funding.hold) return hold("grid-funding");
  // D-8 (T15, U16): the lane count and the spacing anchor, both on `claimed_at`; an unreadable count holds at the limit.
  if (input.usage === null || input.usage.count >= shape.shiftsPerDay) return hold("grid-quota");
  if (input.usage.latestClaimedAt !== null && nowMs - input.usage.latestClaimedAt < GRID_MIN_MINUTES_BETWEEN_EXITS * 60_000) return hold("grid-spacing");
  // D-9: the decision record, with the exact qualifying head pair of the witness.
  return { kind: "shift", oneSided: funding.oneSided, record: { cause: "cross", triggerTick: fin.tick, exits: live.map(r => r.tokenId), witness } };
}

/* ---- Plans (7.1) ---- */

export type GridAnchor = { block: number; hash: Hex; timestamp: number };
export type GridFinAnchor = { block: number; hash: Hex; nonce: string };
export type GridMintPlan = { role: GridRole; tickLower: number; tickUpper: number; amount: string; liquidity: string; amount0Min: string; amount1Min: string };
export type GridExitPlan = { id: string; role: GridRole; liquidity: string; amount0Min: string; amount1Min: string };
export type GridCloseKind = "decrease+collect" | "collect" | "floor-wait" | "empty" | "absent";
export type GridCloseRowPlan = { id: string; disposition: GridCloseKind; liquidity: string | null; amount0Min: string | null; amount1Min: string | null };
type StepBase = { v: 1; to: Address; data: Hex; anchor: GridAnchor; fin: GridFinAnchor; nonceLatest: string };
export type GridRefill = { kind: "standing" } | { kind: "cross"; witness: GridWitness; required: string };
export type GridApproveStep = StepBase & { kind: "grid-approve"; deadline: null; token: Address; purpose: "arm" | "refill"; amount: string; refill?: GridRefill };
export type GridArmStep = StepBase & { kind: "grid-arm"; deadline: number; mints: GridMintPlan[] };
export type GridShiftStep = StepBase & { kind: "grid-shift"; deadline: number; witness: GridWitness; exits: GridExitPlan[]; targets: { buy: LpGridRange; sell: LpGridRange };
  mints: GridMintPlan[] };
export type GridCloseStep = StepBase & { kind: "grid-close"; deadline: number | null; rows: GridCloseRowPlan[] };
export type GridStep = GridApproveStep | GridArmStep | GridShiftStep | GridCloseStep;

/** 7.1 (T13): the digest is computed only here, in TypeScript, over the repository's canonical encoding; SQL compares the stored text. */
export function gridStepDigest(step: GridStep): string {
  return createHash("sha256").update(canonicalEncode(step)).digest("hex");
}
/** U17: the one deadline integer of every deadline-bearing inner call and of the expiry proof. */
export const gridDeadline = (latestTimestamp: bigint | number): number => Number(latestTimestamp) + GRID_DEADLINE_S;

/** 8: the mint call of one plan entry. */
export function gridMintCall(m: Pick<GridMintPlan, "role" | "tickLower" | "tickUpper" | "amount" | "amount0Min" | "amount1Min">, stock: Address, W: Address, deadline: number): GridInnerCall {
  const amount = BigInt(m.amount);
  return { fn: "mint", token0: GRID_USDC, token1: stock, tickSpacing: GRID_TICK_SPACING, tickLower: m.tickLower, tickUpper: m.tickUpper,
    amount0Desired: m.role === "buy" ? amount : 0n, amount1Desired: m.role === "sell" ? amount : 0n, amount0Min: BigInt(m.amount0Min), amount1Min: BigInt(m.amount1Min),
    recipient: W, deadline: BigInt(deadline), sqrtPriceX96: 0n };
}
export function gridExitCalls(id: string, liquidity: bigint, amount0Min: bigint, amount1Min: bigint, W: Address, deadline: number): GridInnerCall[] {
  return [{ fn: "decreaseLiquidity", tokenId: BigInt(id), liquidity, amount0Min, amount1Min, deadline: BigInt(deadline) }, gridCollectCall(id, W)];
}
export const gridCollectCall = (id: string, W: Address): GridInnerCall => ({ fn: "collect", tokenId: BigInt(id), recipient: W, amount0Max: GRID_COLLECT_MAX, amount1Max: GRID_COLLECT_MAX });

/** The calls a step's plan encodes, in the grammar's order (8, 7.1). The approve has none (it is not a multicall). */
export function gridStepCalls(step: Exclude<GridStep, GridApproveStep>, stock: Address, W: Address): GridInnerCall[] {
  if (step.kind === "grid-arm") return step.mints.map(m => gridMintCall(m, stock, W, step.deadline));
  if (step.kind === "grid-shift") return [...step.exits.flatMap(e => gridExitCalls(e.id, BigInt(e.liquidity), BigInt(e.amount0Min), BigInt(e.amount1Min), W, step.deadline)),
    ...step.mints.map(m => gridMintCall(m, stock, W, step.deadline))];
  return step.rows.flatMap(r => r.disposition === "decrease+collect" ? gridExitCalls(r.id, BigInt(r.liquidity!), BigInt(r.amount0Min!), BigInt(r.amount1Min!), W, step.deadline!)
    : r.disposition === "collect" ? [gridCollectCall(r.id, W)] : []);
}
export function gridStepData(step: GridStep, stock: Address, W: Address): Hex {
  return step.kind === "grid-approve" ? encodeGridApprove(SLIPSTREAM_NFPM, BigInt(step.amount)) : encodeGridMulticall(gridStepCalls(step, stock, W));
}

/* ---- Exit floors (6.4 step 5, C6, T17) ---- */

/**
 * The exact exit floors of one position at the pinned price: `getAmountsForLiquidity` must give exactly one positive leg `e`;
 * its floor is `e - min(2, e - 1)`, the other leg's 0. A settled exit then returns at least its expected output asset minus
 * 2 raw units of it; the rest, if the price sits just inside the range, comes back in the other asset. Null when both legs are
 * positive (the price is inside the range) or both zero.
 */
export function gridExitFloors(sqrtPriceX96: bigint, tickLower: number, tickUpper: number, liquidity: bigint): { amount0Min: bigint; amount1Min: bigint; leg: 0 | 1; expected: bigint } | null {
  if (liquidity <= 0n) return null;
  const a = getAmountsForLiquidity(sqrtPriceX96, tickLower, tickUpper, liquidity);
  if ((a.amount0 > 0n) === (a.amount1 > 0n)) return null;
  const e = a.amount0 > 0n ? a.amount0 : a.amount1, floor = e - (e - 1n < 2n ? e - 1n : 2n);
  return a.amount0 > 0n ? { amount0Min: floor, amount1Min: 0n, leg: 0, expected: e } : { amount0Min: 0n, amount1Min: floor, leg: 1, expected: e };
}
/** The pool's own `"PS"` check on a settlement (F14): what a decrease returned against its minimums. */
export const gridExitSettles = (floors: { amount0Min: bigint; amount1Min: bigint }, out: { amount0: bigint; amount1: bigint }): boolean =>
  out.amount0 >= floors.amount0Min && out.amount1 >= floors.amount1Min;

/* ---- The shift build (6.4) ---- */

export type GridPin = { latest: { number: bigint; hash: Hex; timestamp: bigint }; fin: { number: bigint; hash: Hex }; nonceLatest: bigint; nonceFin: bigint };
export type GridBuildResult<S> = { kind: "plan"; step: S } | { kind: "refuse"; code: GridHoldCode };
const anchors = (pin: GridPin): Pick<StepBase, "anchor" | "fin" | "nonceLatest"> => ({ anchor: { block: Number(pin.latest.number), hash: pin.latest.hash, timestamp: Number(pin.latest.timestamp) },
  fin: { block: Number(pin.fin.number), hash: pin.fin.hash, nonce: pin.nonceFin.toString() }, nonceLatest: pin.nonceLatest.toString() });

/**
 * 6.4, steps 1 to 10 in order, on reads all taken at the pinned latest block by hash. The position reads of step 3 arrive in
 * `positions` (a failed read is absent from the map and refuses `grid-ownership`; the caller has already written every funded
 * sighting it made, Y01). Returns the plan or the refusal code.
 */
type GridShiftBuildResult = { kind: "plan"; step: GridShiftStep } | { kind: "refuse"; code: GridHoldCode; refill?: { token: Address; ceiling: bigint; required: bigint } };

export function gridBuildShift(input: { shape: GridShape; run: GridRun; decision: GridDecisionRecord; W: Address; nowMs: number; pin: GridPin; pool: GridPoolRead;
  open: readonly GridRung[]; positions: ReadonlyMap<string, GridPositionRead>; balances: GridBalances | null; allowances: { usdc: bigint; stock: bigint } | null }): GridShiftBuildResult {
  const { shape, W, pin, pool } = input;
  const refuse = (code: GridHoldCode): GridShiftBuildResult => ({ kind: "refuse", code });
  // 1. Rails at the pinned block (`finalizedBlockNumber` set to it).
  if (gridRails(pool, pin.latest.number, pin.latest.number) !== undefined) return refuse("grid-rails");
  // 2. The witness: still open, same id and range, still filled, `cause` cross; and its count still usable (V08, W08).
  const w = input.decision.witness, witness = input.open.find(r => r.tokenId === w.tokenId);
  if (input.decision.cause !== "cross" || witness === undefined || witness.role !== w.role || witness.tickLower !== w.range.tickLower || witness.tickUpper !== w.range.tickUpper
    || !gridReading(witness, pool.tick).filled) return refuse("grid-came-back");
  if (w.latest === undefined ? witness.evCross < 2 || witness.evBlock === null || witness.evBlock < w.heads[1][0] || !gridUsable(witness, input.nowMs)
    : !gridLatestCrossMatches(shape, witness, w, input.nowMs)) return refuse("grid-waiting");
  // 3. Exits: every open rung, sell first; owner W and liquidity read at the pin, else `grid-ownership` (no lifecycle change, 7.9 reconciles).
  const exits = [...input.open].sort(roleOrder);
  const exitPlans: GridExitPlan[] = [];
  let freedQuote = 0n, freedBase = 0n;
  for (const r of exits) {
    const p = input.positions.get(r.tokenId);
    if (p === undefined || p.kind !== "owned" || p.owner !== W || p.liquidity <= 0n || p.tickLower !== r.tickLower || p.tickUpper !== r.tickUpper) return refuse("grid-ownership");
    // 5. Exact exit floors at the pinned price (C6, T17): the witness fully converted, the sibling fully unconverted.
    const floors = gridExitFloors(pool.sqrtPriceX96, r.tickLower, r.tickUpper, p.liquidity);
    if (floors === null) return refuse("grid-came-back");
    exitPlans.push({ id: r.tokenId, role: r.role, liquidity: p.liquidity.toString(), amount0Min: floors.amount0Min.toString(), amount1Min: floors.amount1Min.toString() });
    freedQuote += floors.amount0Min; freedBase += floors.amount1Min;
  }
  // 4. Targets and the G-gate at the pinned tick.
  const targets = gridTargets(shape, pool.tick);
  if (targets === null) return refuse("grid-gate");
  // 6. Funding with `freed` = the exit floors.
  const econ = gridEconomics(shape, pool.tick, 0n);
  const floors = gridShiftSideFloors({ minRungWei: econ.minRungWei, spotSqrtPriceX96: pool.sqrtPriceX96, wbnbIsToken0: QUOTE_IS_TOKEN0 });
  const funding = gridShiftFunding({ deployPctBps: shape.deployPctBps, idleQuoteWei: input.balances?.usdc, idleBaseWei: input.balances?.stock, freedQuoteWei: freedQuote,
    freedBaseWei: freedBase, quoteFloorWei: floors.quoteFloorWei, baseFloorWei: floors.baseFloorWei, targetRoles: ["sell", "buy"] });
  if (funding.hold) return refuse("grid-funding");
  // 7. Mints, in this order (U09): clamp to the ceiling, the side floor, liquidity, the mint floors, at least one left.
  const mints = gridMintPlans({ roles: funding.mintRoles, planned: { buy: funding.buy.plannedMintWei, sell: funding.sell.plannedMintWei }, run: input.run, targets,
    sqrtPriceX96: pool.sqrtPriceX96, sideFloors: { buy: floors.quoteFloorWei, sell: floors.baseFloorWei } });
  if (mints === null || mints.length === 0) return refuse("grid-funding");
  // 8. The allowance covers the clamped amounts, else a refill (6.6).
  const need = { buy: BigInt(mints.find(m => m.role === "buy")?.amount ?? "0"), sell: BigInt(mints.find(m => m.role === "sell")?.amount ?? "0") };
  const shortRole = input.allowances === null ? null : input.allowances.usdc < need.buy ? "buy" : input.allowances.stock < need.sell ? "sell" : null;
  if (input.allowances === null || w.latest === undefined && shortRole !== null) return refuse("grid-allowance");
  // 9. Gas: the ETH at the pin covers four times the shift's gas (G2).
  if (gridShiftGasGate({ nativeWei: input.balances?.eth, relayFeePerSubmitWei: GRID_SHIFT_GAS_WEI }).hold) return refuse("grid-gas-low");
  // 10. Paired balances: what the wallet holds plus what the exits free covers each mint.
  if (input.balances === null || need.buy > input.balances.usdc + freedQuote || need.sell > input.balances.stock + freedBase) return refuse("grid-funding");
  if (shortRole !== null) {
    const buy = shortRole === "buy", ceiling = buy ? input.run.ceilingUsdcRaw : input.run.ceilingStockRaw;
    if (ceiling === null) return refuse("grid-allowance");
    return { kind: "refuse", code: "grid-allowance", refill: { token: buy ? GRID_USDC : shape.stock, ceiling: BigInt(ceiling), required: need[shortRole] } };
  }
  const deadline = gridDeadline(pin.latest.timestamp);
  const step: GridShiftStep = { v: 1, kind: "grid-shift", to: SLIPSTREAM_NFPM, data: "0x", ...anchors(pin), deadline, witness: input.decision.witness, exits: exitPlans,
    targets: { buy: targets.buyRange, sell: targets.sellRange }, mints };
  return { kind: "plan", step: { ...step, data: gridStepData(step, shape.stock, W) } };
}

/** 6.4 step 7 (U09, T12), also the arm's mint (6.2 step 5, no clamp below the arm amounts): null when a mint floor cannot be expressed. */
export function gridMintPlans(input: { roles: readonly GridRole[]; planned: { buy: bigint; sell: bigint }; run: GridRun; targets: { buyRange: LpGridRange; sellRange: LpGridRange };
  sqrtPriceX96: bigint; sideFloors: { buy: bigint; sell: bigint } }): GridMintPlan[] | null {
  const out: GridMintPlan[] = [];
  for (const role of (["sell", "buy"] as const).filter(r => input.roles.includes(r))) {
    const ceiling = role === "buy" ? input.run.ceilingUsdcRaw : input.run.ceilingStockRaw;
    if (ceiling === null) return null;
    // (a) clamp first to the run's ceiling for the token; (b) below the side floor drops the role.
    const planned = input.planned[role], amount = planned < BigInt(ceiling) ? planned : BigInt(ceiling);
    if (amount < input.sideFloors[role] || amount <= 0n) continue;
    const r = role === "buy" ? input.targets.buyRange : input.targets.sellRange;
    // (c) liquidity from the clamped amount, integer ticks; zero drops the role.
    const liquidity = getLiquidityForAmounts(input.sqrtPriceX96, r.tickLower, r.tickUpper, role === "buy" ? amount : 0n, role === "sell" ? amount : 0n);
    if (liquidity <= 0n) continue;
    // (d) floors from `sagaSingleSidedMintFloors` on that liquidity (the buy rung charges token0, "above").
    let floors: { amount0Min: bigint; amount1Min: bigint };
    try { floors = sagaSingleSidedMintFloors({ sqrtPriceX96: input.sqrtPriceX96, tickLower: r.tickLower, tickUpper: r.tickUpper, liquidity, maxSagaSlippageBps: GRID_MINT_FLOOR_BPS,
      side: role === "buy" ? "above" : "below" }); } catch { return null; }
    out.push({ role, tickLower: r.tickLower, tickUpper: r.tickUpper, amount: amount.toString(), liquidity: liquidity.toString(),
      amount0Min: floors.amount0Min.toString(), amount1Min: floors.amount1Min.toString() });
  }
  return out;
}

/* ---- The arm (6.2) ---- */

/** 6.2 step 1 (T06): the market and quote check, raw stock against raw stock, Bankr's fee deducted once. */
export function gridArmQuoteCheck(input: { swapInRaw: bigint; quotedRaw: bigint; sqrtPriceX96: bigint }): { impactBps: bigint; ok: boolean } {
  const expected = spotSwapOutput({ amountInAfterFee: input.swapInRaw * BigInt(10_000 - BANKR_SWAP_FEE_BPS) / 10_000n, sqrtPriceX96: input.sqrtPriceX96, tokenInIsToken0: true });
  const impactBps = quotePriceImpactBps(expected, input.quotedRaw);
  return { impactBps, ok: input.quotedRaw > 0n && impactBps <= BigInt(GRID_ARM_MAX_IMPACT_BPS) };
}
/** 6.2 step 3: the exact amounts and the authorized ceilings, written once after the arm swap. */
export function gridArmAmounts(shape: GridShape, armStockRaw: bigint, armQuoteRaw: bigint): { mBuy: bigint; mSell: bigint; ceilingUsdc: bigint; ceilingStock: bigint } {
  const swapInRaw = shape.capitalRaw / 2n;
  return { mBuy: armQuoteRaw * BigInt(shape.deployPctBps) / 10_000n, mSell: armStockRaw * BigInt(shape.deployPctBps) / 10_000n, ceilingUsdc: shape.capitalRaw,
    ceilingStock: swapInRaw === 0n ? 0n : (armStockRaw * shape.capitalRaw + swapInRaw - 1n) / swapInRaw };
}
/** 6.2 step 5: `multicall([mint(sell), mint(buy)])` with exactly `m_sell`, `m_buy` at the pinned tick, rails passing; `grid-arm-short` when either cannot mint. */
export function gridBuildArm(input: { shape: GridShape; run: GridRun; W: Address; pin: GridPin; pool: GridPoolRead }): GridBuildResult<GridArmStep> {
  const { shape, run, pool } = input;
  if (gridRails(pool, input.pin.latest.number, input.pin.latest.number) !== undefined) return { kind: "refuse", code: "grid-rails" };
  const targets = gridTargets(shape, pool.tick);
  if (targets === null) return { kind: "refuse", code: "grid-gate" };
  if (run.mBuyRaw === null || run.mSellRaw === null) return { kind: "refuse", code: "grid-arm-short" };
  const econ = gridEconomics(shape, pool.tick, 0n);
  const side = gridShiftSideFloors({ minRungWei: econ.minRungWei, spotSqrtPriceX96: pool.sqrtPriceX96, wbnbIsToken0: QUOTE_IS_TOKEN0 });
  const mBuy = BigInt(run.mBuyRaw), mSell = BigInt(run.mSellRaw);
  if (mBuy < side.quoteFloorWei || mSell < side.baseFloorWei) return { kind: "refuse", code: "grid-arm-short" };
  // The arm mints exactly the persisted amounts: the ceilings are the capital and the arm fill, at or above both (no clamp applies).
  const mints = gridMintPlans({ roles: ["sell", "buy"], planned: { buy: mBuy, sell: mSell }, run, targets, sqrtPriceX96: pool.sqrtPriceX96, sideFloors: { buy: side.quoteFloorWei, sell: side.baseFloorWei } });
  if (mints === null || mints.length !== 2 || mints[0]!.amount !== mSell.toString() || mints[1]!.amount !== mBuy.toString()) return { kind: "refuse", code: "grid-arm-short" };
  const step: GridArmStep = { v: 1, kind: "grid-arm", to: SLIPSTREAM_NFPM, data: "0x", ...anchors(input.pin), deadline: gridDeadline(input.pin.latest.timestamp), mints };
  return { kind: "plan", step: { ...step, data: gridStepData(step, shape.stock, input.W) } };
}
export function gridBuildApprove(input: { token: Address; purpose: "arm" | "refill"; amount: bigint; pin: GridPin }): GridApproveStep {
  return { v: 1, kind: "grid-approve", to: input.token, data: encodeGridApprove(SLIPSTREAM_NFPM, input.amount), ...anchors(input.pin), deadline: null, token: input.token,
    purpose: input.purpose, amount: input.amount.toString() };
}

/* ---- The close (6.5, C15, W12, W13) ---- */

/** W13: the two endpoint amounts of a position, computed exactly (`amount0` at `tickLower`, `amount1` at `tickUpper`). */
export function gridEndpointAmounts(tickLower: number, tickUpper: number, liquidity: bigint): { amount0AtLower: bigint; amount1AtUpper: bigint } {
  return { amount0AtLower: getAmountsForLiquidity(getSqrtRatioAtTick(tickLower), tickLower, tickUpper, liquidity).amount0,
    amount1AtUpper: getAmountsForLiquidity(getSqrtRatioAtTick(tickUpper), tickLower, tickUpper, liquidity).amount1 };
}
export type GridCloseDisposition = { kind: GridCloseKind; liquidity: bigint | null; amount0Min: bigint | null; amount1Min: bigint | null };
/**
 * V06: the ONE disposition function, used by the lane's build and recomputed by the adapter from its own reads (7.1). A
 * transport failure is never an input here: the caller refuses the build (W04).
 */
export function gridCloseDisposition(read: GridPositionRead, W: Address, sqrtPriceX96: bigint): GridCloseDisposition {
  const none = (kind: GridCloseKind): GridCloseDisposition => ({ kind, liquidity: null, amount0Min: null, amount1Min: null });
  if (read.kind === "absent" || read.owner !== W) return none("absent");
  if (read.liquidity === 0n) return read.owed0 > 0n || read.owed1 > 0n ? none("collect") : none("empty");
  const at = getAmountsForLiquidity(sqrtPriceX96, read.tickLower, read.tickUpper, read.liquidity);
  if (at.amount0 > 0n || at.amount1 > 0n) {
    const f = sagaDecreaseFloors({ sqrtPriceX96, tickLower: read.tickLower, tickUpper: read.tickUpper, liquidity: read.liquidity, maxSagaSlippageBps: GRID_CLOSE_SLIPPAGE_BPS });
    return { kind: "decrease+collect", liquidity: read.liquidity, amount0Min: f.amount0Min, amount1Min: f.amount1Min };
  }
  // C15: both legs zero at the pinned price; minimums (0, 0) only when what it can forgo is at most the cap on each leg.
  const e = gridEndpointAmounts(read.tickLower, read.tickUpper, read.liquidity);
  return e.amount0AtLower <= GRID_ZERO_FLOOR_MAX_RAW && e.amount1AtUpper <= GRID_ZERO_FLOOR_MAX_RAW
    ? { kind: "decrease+collect", liquidity: read.liquidity, amount0Min: 0n, amount1Min: 0n } : none("floor-wait");
}
/** 8: the close's row order, sell, buy, then residuals by id. */
export function gridCloseOrder(rows: readonly GridRung[]): GridRung[] {
  const open = rows.filter(r => r.state === "open").sort(roleOrder), residual = rows.filter(r => r.state === "residual").sort((a, b) => BigInt(a.tokenId) < BigInt(b.tokenId) ? -1 : BigInt(a.tokenId) > BigInt(b.tokenId) ? 1 : 0);
  return [...open, ...residual];
}
/** 6.5: the close plan over every `open` and `residual` row; null `step` when no row is a call (the pre-insertion check then decides, X06). */
export function gridBuildClose(input: { rows: readonly GridRung[]; reads: ReadonlyMap<string, GridPositionRead>; W: Address; stock: Address; pin: GridPin; sqrtPriceX96: bigint }):
  { kind: "refuse"; code: GridHoldCode } | { kind: "plan"; step: GridCloseStep | null; dispositions: GridCloseRowPlan[] } {
  const plans: GridCloseRowPlan[] = [];
  for (const r of gridCloseOrder(input.rows)) {
    const read = input.reads.get(r.tokenId);
    if (read === undefined) return { kind: "refuse", code: "grid-close-check" };
    const d = gridCloseDisposition(read, input.W, input.sqrtPriceX96);
    plans.push({ id: r.tokenId, disposition: d.kind, liquidity: d.liquidity?.toString() ?? null, amount0Min: d.amount0Min?.toString() ?? null, amount1Min: d.amount1Min?.toString() ?? null });
  }
  const calls = plans.filter(p => p.disposition === "decrease+collect" || p.disposition === "collect");
  if (calls.length === 0) return { kind: "plan", step: null, dispositions: plans };
  const decreases = plans.some(p => p.disposition === "decrease+collect");
  const step: GridCloseStep = { v: 1, kind: "grid-close", to: SLIPSTREAM_NFPM, data: "0x", ...anchors(input.pin), deadline: decreases ? gridDeadline(input.pin.latest.timestamp) : null, rows: plans };
  return { kind: "plan", step: { ...step, data: gridStepData(step, input.stock, input.W) }, dispositions: plans };
}
