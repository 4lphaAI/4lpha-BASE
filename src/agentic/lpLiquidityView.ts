import { decodeAbiParameters, decodeFunctionResult, encodeFunctionData, parseAbi, sliceHex, type Address, type Hex } from "viem";
import { base } from "viem/chains";
import { liquidityBins } from "../lp/tickLiquidity.js";
import { MAX_TICK, MIN_TICK } from "../lp/tickMath.js";
import { BASE_GRID_POOLS, GRID_TICK_SPACING, gridCanonical, readGridPoolPins, readGridSlot0, type GridChain } from "./slipstream.js";

const ABI = parseAbi([
  "function liquidity() view returns (uint128)",
  "function tickBitmap(int16) view returns (uint256)",
  "function ticks(int24) view",
]);
const TICK_LIQUIDITY = [{ type: "uint128" }, { type: "int128" }] as const;
const AGGREGATE_ABI = parseAbi(["function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)"]);
const TICK_LIMIT = 256;
const TTL_MS = 15_000;
const WINDOW_BINS = new Set([30, 60, 120, 250, 500, 1000]);
export const lpLiquidityWindow = (value: string | undefined): number | null => value !== undefined && WINDOW_BINS.has(Number(value)) && value === String(Number(value)) ? Number(value) : null;

async function batch(chain: GridChain, pool: Address, blockHash: Hex, reads: readonly Hex[]): Promise<Hex[]> {
  if (reads.length === 0) return [];
  const data = encodeFunctionData({ abi: AGGREGATE_ABI, functionName: "aggregate3",
    args: [reads.map(callData => ({ target: pool, allowFailure: false, callData }))] });
  const result = await chain.call(base.contracts.multicall3.address, data, blockHash);
  if (!result.ok) throw new Error("LP_PROFILE_UNAVAILABLE");
  const decoded = decodeFunctionResult({ abi: AGGREGATE_ABI, functionName: "aggregate3", data: result.data });
  if (decoded.length !== reads.length || decoded.some(row => !row.success)) throw new Error("LP_PROFILE_UNAVAILABLE");
  return decoded.map(row => row.returnData);
}

export async function readLpLiquidity(chain: GridChain, pool: Address, window: number) {
  const stock = Object.keys(BASE_GRID_POOLS).find(token => BASE_GRID_POOLS[token] === pool) as Address | undefined;
  if (stock === undefined || !WINDOW_BINS.has(window)) throw new Error("LP_PROFILE_QUERY");
  const head = await chain.header("latest");
  if (!(await readGridPoolPins(chain, pool, stock, head.hash, null)).ok) throw new Error("LP_PROFILE_UNAVAILABLE");
  const { tick } = await readGridSlot0(chain, pool, head.hash);
  const spacing = GRID_TICK_SPACING;
  if (tick < MIN_TICK || tick > MAX_TICK) throw new Error("LP_PROFILE_UNAVAILABLE");
  const currentBin = Math.floor(tick / spacing) * spacing;
  const low = Math.max(currentBin - window * spacing, Math.floor(MIN_TICK / spacing) * spacing);
  const high = Math.min(currentBin + window * spacing, Math.floor(MAX_TICK / spacing) * spacing);
  const words: number[] = [];
  for (let word = Math.floor(low / spacing / 256); word <= Math.floor(high / spacing / 256); word += 1) words.push(word);
  const [liquidity, ...bitmaps] = await batch(chain, pool, head.hash, [
    encodeFunctionData({ abi: ABI, functionName: "liquidity" }),
    ...words.map(word => encodeFunctionData({ abi: ABI, functionName: "tickBitmap", args: [word] })),
  ]);
  if (liquidity === undefined) throw new Error("LP_PROFILE_UNAVAILABLE");
  const active = decodeFunctionResult({ abi: ABI, functionName: "liquidity", data: liquidity });
  const initialized = bitmaps.flatMap((data, index) => {
    const bitmap = decodeFunctionResult({ abi: ABI, functionName: "tickBitmap", data });
    const ticks = [];
    for (let bit = 0; bit < 256; bit += 1) {
      const edge = (words[index]! * 256 + bit) * spacing;
      if (edge > low && edge <= high && (bitmap & (1n << BigInt(bit))) !== 0n) ticks.push(edge);
    }
    return ticks;
  });
  const nearest = [...initialized].sort((a, b) => Math.abs(a - currentBin) - Math.abs(b - currentBin));
  const kept = nearest.slice(0, TICK_LIMIT), omitted = nearest.slice(TICK_LIMIT);
  const results = await batch(chain, pool, head.hash, kept.map(edge => encodeFunctionData({ abi: ABI, functionName: "ticks", args: [edge] })));
  const netAt = new Map(kept.map((edge, index) => {
    // The bitmap identifies initialized edges. Only the leading liquidity
    // words matter; later tick fields describe fee and incentive accounting.
    const [gross, net] = decodeAbiParameters(TICK_LIQUIDITY, sliceHex(results[index]!, 0, 64));
    if (gross === 0n || net > gross || net < -gross) throw new Error("LP_PROFILE_UNAVAILABLE");
    return [edge, net] as const;
  }));
  const keptLow = Math.max(low, ...omitted.filter(edge => edge <= currentBin));
  const keptHigh = Math.min(high, ...omitted.filter(edge => edge > currentBin).map(edge => edge - spacing));
  if (!await gridCanonical(chain, head)) throw new Error("LP_PROFILE_UNAVAILABLE");
  return { pool, currentTick: tick, blockNumber: head.number.toString(), truncated: omitted.length > 0,
    bins: liquidityBins({ active, currentBin, spacing, low: keptLow, high: keptHigh, netAt }).map(bin => ({ tickLower: bin.tickLower, liquidity: bin.liquidity.toString() })) };
}

export function createLpLiquidityView() {
  const cache = new Map<string, { read: ReturnType<typeof readLpLiquidity>; expiresAt: number }>();
  return async (chain: GridChain, pool: Address, window: number) => {
    const key = `${pool}:${window}`, cached = cache.get(key);
    if (cached !== undefined && cached.expiresAt > Date.now()) return cached.read;
    const entry = { read: readLpLiquidity(chain, pool, window), expiresAt: Infinity };
    cache.set(key, entry);
    try {
      const answer = await entry.read;
      entry.expiresAt = Date.now() + TTL_MS;
      return answer;
    } catch (error) {
      cache.delete(key);
      throw error;
    }
  };
}
