import type { Address, Hex } from "viem";
import type { AgenticOrder } from "./domain.js";
import { gridShiftGasGate } from "../lp/gridTriggers.js";
import { GRID_LATEST_MAX_AGE_MS, GRID_LATEST_SAMPLE_MS, GRID_RAILS, GRID_SHIFT_GAS_WEI, gridClearLatestEvidence, gridExitFloors, gridExitSettles,
  gridLatestEvidenceStep, gridLatestFresh, gridLatestObservation, gridLatestRungWitness, gridLatestScope, gridLatestWitnessFresh, gridMintPlans,
  gridRails, gridReading, gridSameCross, gridShapeOf, gridTargetAcceptsRole, type GridDispatchProof, type GridLatestHead, type GridRung, type GridRun,
  type GridShape, type GridShiftSkipReason, type GridShiftStep, type GridStep, type GridWitness } from "./grid.js";
import { GRID_TICK_SPACING, GRID_USDC, gridCanonical, readGridAllowance, readGridBalance, readGridPool, readGridPosition, readGridSlot0,
  type GridChain, type GridPositionRead } from "./slipstream.js";
import type { AgenticStore } from "./store.js";

export function gridCrossPosition(read: GridPositionRead, W: Address, shape: GridShape, r: GridRung): boolean {
  return read.kind === "owned" && read.owner === W && read.liquidity > 0n && read.token0 === GRID_USDC && read.token1 === shape.stock
    && read.tickSpacing === GRID_TICK_SPACING && read.tickLower === r.tickLower && read.tickUpper === r.tickUpper;
}

/** Both providers must still serve each witness at its canonical height. */
export async function gridCrossPairCanonical(chain: GridChain, w: GridWitness, head: GridLatestHead, nowMs: number): Promise<boolean> {
  if (w.latest === undefined || !gridLatestWitnessFresh(w, nowMs) || !gridLatestFresh(Number(head.timestamp), nowMs)
    || head.number < BigInt(w.heads[1][0]) || head.timestamp < BigInt(w.latest.timestamps[1])) return false;
  const hashes = w.latest.hashes, timestamps = w.latest.timestamps;
  const headers = await Promise.allSettled(w.heads.map(async ([block]) => BigInt(block) === head.number ? head : chain.headerByNumber(BigInt(block))));
  return headers.every((r, i) => r.status === "fulfilled" && r.value !== null && r.value.number === BigInt(w.heads[i]![0])
    && r.value.hash.toLowerCase() === hashes[i] && r.value.timestamp === BigInt(timestamps[i]!));
}

export async function clearGridCrossEvidence(store: Pick<AgenticStore, "writeGridEvidence">, agentId: string, rows: readonly GridRung[], nowMs: number): Promise<void> {
  const patch = gridClearLatestEvidence(nowMs);
  const changed = rows.filter(r => r.evBlock !== null || r.evCross !== 0);
  if (changed.length > 0) await store.writeGridEvidence(agentId, changed.map(r => ({ tokenId: r.tokenId, patch })));
}

type SendStore = Pick<AgenticStore, "byAgent" | "gridRun" | "gridOpenPositions" | "now" | "writeGridEvidence">;

export type GridCrossSampler = {
  priceReturned(): boolean;
  recordReturn(): void;
  pair(nowMs: number): GridWitness | null;
  stop(): Promise<void>;
};

/** An attempt owns this in-memory evidence. Freeze it at send so a contrary sample cannot race the marker CAS. */
export function startGridCrossSampler({ store, chain }: { store: Pick<SendStore, "now">; chain: GridChain }, W: Address, shape: GridShape,
  initial: GridRung, head: GridLatestHead, canRead: () => boolean): GridCrossSampler {
  const scope = gridLatestScope(shape, initial);
  let rung = initial, latest = head, returned = false, inFlight: Promise<void> | undefined;
  const clear = (nowMs: number): void => { rung = { ...rung, ...gridClearLatestEvidence(nowMs) }; };
  const sample = async (): Promise<void> => {
    const head = await chain.header("latest");
    if (head.number < latest.number) { clear(0); return; }
    const repeated = head.number === latest.number;
    const comparable = !repeated || head.hash.toLowerCase() === latest.hash.toLowerCase() && head.timestamp === latest.timestamp;
    latest = head;
    if (!comparable) { clear(0); return; }
    const firstSeen = await store.now();
    if (!gridLatestFresh(Number(head.timestamp), firstSeen)) { clear(firstSeen); return; }
    const previous = gridLatestObservation(rung, scope);
    const [slot, position, canonical] = await Promise.allSettled([
      readGridSlot0(chain, shape.pool, head.hash).then(async slot => {
        if (!gridReading(rung, slot.tick).filled && gridLatestFresh(Number(head.timestamp), await store.now())) returned = true;
        return slot;
      }),
      readGridPosition(chain, BigInt(rung.tokenId), head.hash),
      previous === null || repeated ? null : chain.headerByNumber(previous.head.number),
    ]);
    const now = await store.now();
    if (returned) return;
    if (slot.status !== "fulfilled" || position.status !== "fulfilled" || !gridCrossPosition(position.value, W, shape, rung)
      || canonical.status !== "fulfilled" || !gridReading(rung, slot.value.tick).filled
      || !gridLatestFresh(Number(head.timestamp), now)) { clear(now); return; }
    // A height already read by this attempt never becomes a new observation, even after a failed read or replacement.
    if (repeated && previous === null) return;
    const prior = canonical.value;
    const priorCanonical = previous !== null && (repeated || prior?.number === previous.head.number
      && prior.hash.toLowerCase() === previous.head.hash && prior.timestamp === previous.head.timestamp);
    const patch = gridLatestEvidenceStep(rung, head, slot.value.tick, firstSeen, scope, priorCanonical);
    if (patch !== null) rung = { ...rung, ...patch };
  };
  const timer = setInterval(() => {
    if (returned || !canRead()) { clearInterval(timer); return; }
    if (inFlight !== undefined) return;
    inFlight = sample().catch(() => clear(0)).finally(() => { inFlight = undefined; });
  }, GRID_LATEST_SAMPLE_MS);
  return {
    priceReturned: () => returned,
    recordReturn: () => { returned = true; },
    pair: now => returned ? null : gridLatestRungWitness(shape, rung, now),
    async stop() {
      clearInterval(timer);
      await inFlight;
    },
  };
}

type GridShiftSendCheck = { ok: true; proof?: GridDispatchProof } | { ok: false; reason: GridShiftSkipReason };
const skip = (reason: GridShiftSkipReason): GridShiftSendCheck => ({ ok: false, reason });

/** Recheck the frozen rolling pair and the immutable plan as close to the send CAS as the sender permits. */
export async function checkGridShiftSend({ store, chain }: { store: SendStore; chain: GridChain }, order: AgenticOrder,
  sampler?: GridCrossSampler): Promise<GridShiftSendCheck> {
  await sampler?.stop();
  if (sampler?.priceReturned()) return skip("grid-price-returned");
  const step = order.gridStep as GridStep;
  if (step.kind !== "grid-shift" && (step.kind !== "grid-approve" || step.purpose !== "refill")) return { ok: true };
  const refill = step.kind === "grid-approve" ? step.refill : undefined;
  if (step.kind === "grid-approve" && refill === undefined) return skip("grid-safety-check");
  const trigger = step.kind === "grid-shift" ? step.witness : refill?.kind === "cross" ? refill.witness : null;
  if (trigger !== null && sampler === undefined) return skip("grid-cross-unavailable");
  try {
    const [wallet, run, open, head] = await Promise.all([store.byAgent(order.agentId), store.gridRun(order.agentId), store.gridOpenPositions(order.agentId),
      chain.header("latest").catch(() => null)]);
    const now = await store.now(), W = order.walletAddress;
    const shape = wallet?.hireParams == null ? null : gridShapeOf(wallet.hireParams.settings);
    if (shape === null || wallet?.walletAddress !== W || wallet.state !== "bound" || wallet.entriesStopped !== null || wallet.settingsHold !== null
      || run?.phase !== "armed" || run.walletAddress !== W || run.revokedAt !== null) return skip("grid-safety-check");
    if (head === null || !gridLatestFresh(Number(head.timestamp), now)) return skip("grid-cross-unavailable");
    if (head.number < BigInt(step.anchor.block)) return skip("grid-cross-unavailable");
    const w = sampler?.pair(now) ?? null;
    const anchor = { number: BigInt(step.anchor.block), hash: step.anchor.hash as Hex };
    const checkAnchor = (): Promise<boolean> => anchor.number === head.number ? Promise.resolve(anchor.hash.toLowerCase() === head.hash.toLowerCase())
      : gridCanonical(chain, anchor);
    const checkRefill = async (): Promise<boolean> => {
      if (step.kind !== "grid-approve") return true;
      const usdc = step.token === GRID_USDC;
      const ceiling = usdc ? run.ceilingUsdcRaw : step.token === shape.stock ? run.ceilingStockRaw : null;
      const standing = usdc ? run.standingUsdcRaw : run.standingStockRaw;
      const required = refill?.kind === "cross" ? BigInt(refill.required) : BigInt(step.amount);
      return ceiling === step.amount && required > 0n && required <= BigInt(ceiling) && !(refill?.kind === "standing" && standing !== null)
        && await readGridAllowance(chain, step.token, W, head.hash) < required;
    };
    if (trigger !== null) {
      const row = open.find(r => r.tokenId === trigger.tokenId);
      if (row === undefined || row.role !== trigger.role || row.tickLower !== trigger.range.tickLower || row.tickUpper !== trigger.range.tickUpper
        || gridLatestScope(shape, row) !== trigger.latest?.scope) return skip("grid-safety-check");
      let returned = false;
      const slotRead = readGridSlot0(chain, shape.pool, head.hash).then(async slot => {
        if (!gridReading(row, slot.tick).filled && gridLatestFresh(Number(head.timestamp), await store.now())) returned = true;
        return slot;
      });
      const hasPair = w !== null && gridSameCross(w, trigger);
      const [slot, canonical, pool, positions, funds, pinned, approval] = await Promise.allSettled([
        slotRead,
        hasPair && gridCrossPairCanonical(chain, w, head, now),
        hasPair ? readGridPool(chain, shape.pool, head.hash, GRID_RAILS.twapWindowSeconds, slotRead) : null,
        hasPair ? Promise.allSettled(open.map(r => readGridPosition(chain, BigInt(r.tokenId), head.hash))) : [],
        hasPair && step.kind === "grid-shift" ? gridShiftFunds(chain, W, shape, head.hash) : null,
        hasPair && checkAnchor(),
        hasPair && checkRefill(),
      ]);
      if (returned) return skip("grid-price-returned");
      if (slot.status !== "fulfilled" || !gridReading(row, slot.value.tick).filled) return skip("grid-cross-unavailable");
      if (canonical.status !== "fulfilled" || !canonical.value) return skip("grid-cross-unavailable");
      if (pinned.status !== "fulfilled" || !pinned.value || approval.status !== "fulfilled" || !approval.value
        || pool.status !== "fulfilled" || pool.value === null || gridRails(pool.value, head.number, head.number) !== undefined
        || positions.status !== "fulfilled") return skip("grid-safety-check");
      const reads: GridPositionRead[] = [];
      for (const [i, result] of positions.value.entries()) {
        if (result.status !== "fulfilled" || !gridCrossPosition(result.value, W, shape, open[i]!)) return skip("grid-safety-check");
        reads.push(result.value);
      }
      if (step.kind === "grid-shift") {
        if (step.mints.some(mint => !gridTargetAcceptsRole(pool.value!.tick, mint, mint.role))) return skip("grid-target-moved");
        if (funds.status !== "fulfilled" || funds.value === null
          || !gridShiftAmountsMatch(run, step, open, reads, pool.value.sqrtPriceX96, funds.value)) return skip("grid-safety-check");
      }
    } else {
      const [pinned, approval] = await Promise.all([checkAnchor(), checkRefill()]);
      if (!pinned || !approval) return skip("grid-safety-check");
    }
    if (!await gridCanonical(chain, head).catch(() => false)) return skip("grid-cross-unavailable");
    const after = await store.now();
    if (!gridLatestFresh(Number(head.timestamp), after) || w !== null && !gridLatestWitnessFresh(w, after)) return skip("grid-cross-unavailable");
    if (w === null) return { ok: true };
    const validThroughMs = Math.min(w.heads[0][1], w.latest!.timestamps[0] * 1_000, Number(head.timestamp) * 1_000) + GRID_LATEST_MAX_AGE_MS;
    return { ok: true, proof: { witness: w, checkedAtMs: after, validThroughMs } };
  } catch { return skip("grid-safety-check"); }
}

async function gridShiftFunds(chain: GridChain, W: Address, shape: GridShape, hash: Hex) {
  const [usdc, stock, eth, usdcAllowance, stockAllowance] = await Promise.allSettled([
    readGridBalance(chain, GRID_USDC, W, hash), readGridBalance(chain, shape.stock, W, hash), chain.balanceAt(W, hash),
    readGridAllowance(chain, GRID_USDC, W, hash), readGridAllowance(chain, shape.stock, W, hash),
  ]);
  return usdc.status === "fulfilled" && stock.status === "fulfilled" && eth.status === "fulfilled"
    && usdcAllowance.status === "fulfilled" && stockAllowance.status === "fulfilled"
    ? { usdc: usdc.value, stock: stock.value, eth: eth.value, usdcAllowance: usdcAllowance.value, stockAllowance: stockAllowance.value } : null;
}

function gridShiftAmountsMatch(run: GridRun, step: GridShiftStep, open: readonly GridRung[], positions: readonly GridPositionRead[],
  sqrtPriceX96: bigint, funds: NonNullable<Awaited<ReturnType<typeof gridShiftFunds>>>): boolean {
  if (step.exits.length !== open.length) return false;
  let freedUsdc = 0n, freedStock = 0n;
  for (const [i, row] of open.entries()) {
    const exit = step.exits.find(e => e.id === row.tokenId && e.role === row.role), read = positions[i];
    if (exit === undefined || read?.kind !== "owned" || read.liquidity.toString() !== exit.liquidity) return false;
    const floors = gridExitFloors(sqrtPriceX96, row.tickLower, row.tickUpper, read.liquidity);
    if (floors === null || !gridExitSettles({ amount0Min: BigInt(exit.amount0Min), amount1Min: BigInt(exit.amount1Min) },
      floors.leg === 0 ? { amount0: floors.expected, amount1: 0n } : { amount0: 0n, amount1: floors.expected })) return false;
    freedUsdc += BigInt(exit.amount0Min);
    freedStock += BigInt(exit.amount1Min);
  }
  const planned = { buy: BigInt(step.mints.find(mint => mint.role === "buy")?.amount ?? "0"),
    sell: BigInt(step.mints.find(mint => mint.role === "sell")?.amount ?? "0") };
  const mints = gridMintPlans({ roles: step.mints.map(mint => mint.role), planned, run,
    targets: { buyRange: step.targets.buy, sellRange: step.targets.sell }, sqrtPriceX96, sideFloors: { buy: 1n, sell: 1n } });
  if (mints === null || mints.length !== step.mints.length || mints.some((mint, i) => {
    const fixed = step.mints[i]!;
    return mint.amount !== fixed.amount || mint.role !== fixed.role || mint.tickLower !== fixed.tickLower || mint.tickUpper !== fixed.tickUpper
      || BigInt(mint.amount0Min) < BigInt(fixed.amount0Min) || BigInt(mint.amount1Min) < BigInt(fixed.amount1Min);
  })) return false;
  return planned.buy <= funds.usdc + freedUsdc && planned.sell <= funds.stock + freedStock && planned.buy <= funds.usdcAllowance && planned.sell <= funds.stockAllowance
    && !gridShiftGasGate({ nativeWei: funds.eth, relayFeePerSubmitWei: GRID_SHIFT_GAS_WEI }).hold;
}
