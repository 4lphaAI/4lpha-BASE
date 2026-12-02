import type { GridHeader } from "./slipstream.js";

export const LENDING_WAD = 10n ** 18n;
export const LENDING_UINT256_MAX = (1n << 256n) - 1n;
export const LENDING_OBSERVATION_INTERVAL_MS = 30_000;
export const LENDING_MAX_HEAD_AGE_MS = 2 * LENDING_OBSERVATION_INTERVAL_MS;

export function lendingMin(first: bigint, ...amounts: readonly bigint[]): bigint {
  return amounts.reduce((least, amount) => amount < least ? amount : least, first);
}

export function splitLendingReserve(budget: bigint, liquidBps: number): { cash: bigint; supplied: bigint } {
  if (budget <= 0n || budget >= LENDING_UINT256_MAX || !Number.isSafeInteger(liquidBps) || liquidBps < 1_000 || liquidBps > 5_000) {
    throw new Error("LENDING_RESERVE_SPLIT");
  }
  const cash = (budget * BigInt(liquidBps) + 9_999n) / 10_000n;
  return { cash, supplied: budget - cash };
}

type LendingRepayInputs = {
  readonly debtUsdcRaw: bigint;
  readonly hfWad: bigint | null;
  readonly triggerHfWad: bigint;
  readonly targetHfWad: bigint;
  readonly maxRepayUsdcRaw: bigint;
  readonly remainingUsdcRaw: bigint;
  readonly cashUsdcRaw: bigint;
  readonly vaultUsdcRaw: bigint;
};

/** Estimate from on-chain liquidation HF. The exact USDC call is simulated and bounded again before dispatch. */
export function sizeLendingRepay(input: LendingRepayInputs): { targetRepay: bigint; repay: bigint; withdraw: bigint } {
  const { debtUsdcRaw, hfWad, triggerHfWad, targetHfWad, maxRepayUsdcRaw, remainingUsdcRaw, cashUsdcRaw, vaultUsdcRaw } = input;
  if (hfWad === null || hfWad < 0n || triggerHfWad <= 0n || hfWad >= triggerHfWad || targetHfWad <= triggerHfWad
    || debtUsdcRaw <= 0n || lendingMin(maxRepayUsdcRaw, remainingUsdcRaw, cashUsdcRaw, vaultUsdcRaw) < 0n) {
    return { targetRepay: 0n, repay: 0n, withdraw: 0n };
  }
  const targetRepay = (debtUsdcRaw * (targetHfWad - hfWad) + targetHfWad - 1n) / targetHfWad;
  const repay = lendingMin(targetRepay, debtUsdcRaw, maxRepayUsdcRaw, remainingUsdcRaw, cashUsdcRaw + vaultUsdcRaw);
  return { targetRepay, repay, withdraw: repay - lendingMin(repay, cashUsdcRaw) };
}

const BASE_GAS_FLOOR_WEI = 100_000_000_000_000n;
const BASE_OBSERVED_GAS_PRICE_WEI = 6_000_000n;
const MAX_EXECUTION_GAS_PER_WRITE = 1_000_000n;
const BASE_DATA_FEE_PAD_WEI = 4_000_000_000n;

/** FINDINGS 1.30 measured 0.006 gwei and up to 0.88 × 10⁹ wei in Base data fees for a raw write. */
function estimateLendingWriteFee(head?: GridHeader): bigint {
  const pinnedFee = head?.baseFeePerGas ?? 0n;
  const price = pinnedFee > BASE_OBSERVED_GAS_PRICE_WEI ? pinnedFee : BASE_OBSERVED_GAS_PRICE_WEI;
  return price * MAX_EXECUTION_GAS_PER_WRITE * 2n + BASE_DATA_FEE_PAD_WEI;
}

export function lendingMinGasForWrite(head?: GridHeader): bigint {
  const estimatedFee = estimateLendingWriteFee(head);
  return estimatedFee > BASE_GAS_FLOOR_WEI ? estimatedFee : BASE_GAS_FLOOR_WEI;
}

/** Estimate two placement, four writes per planned rescue, and three exit writes above the Base wallet floor. */
export function lendingGasRequired(rescueCount: number, head?: GridHeader): bigint {
  if (!Number.isSafeInteger(rescueCount) || rescueCount < 1 || rescueCount > 24) throw new Error("LENDING_GAS_COUNT");
  return BASE_GAS_FLOOR_WEI + estimateLendingWriteFee(head) * BigInt(5 + 4 * rescueCount);
}

export function lendingGasProjection(head: GridHeader): { firstRescueGasWei: string; additionalRescueGasWei: string } {
  const first = lendingGasRequired(1, head);
  return { firstRescueGasWei: first.toString(), additionalRescueGasWei: (lendingGasRequired(2, head) - first).toString() };
}
