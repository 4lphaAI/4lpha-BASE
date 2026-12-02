import {
  decodeEventLog, decodeFunctionResult, encodeFunctionData, isAddress, parseAbi, toEventSelector, zeroAddress,
  type Address, type ContractFunctionArgs, type ContractFunctionName, type ContractFunctionReturnType, type Hex,
} from "viem";
import { BASE_PINNED_STOCKS } from "./base.js";
import { agenticAddress } from "./domain.js";
import { LENDING_MAX_HEAD_AGE_MS, lendingMin } from "./lendingMath.js";
import { GRID_USDC, wordTopic, type GridChain, type GridHeader } from "./slipstream.js";

export const LENDING_HUB = agenticAddress("0xa4d5947Eb727A052bae69C593FfC84247EC9864E");
export const LENDING_SPOKE = agenticAddress("0x17905Db0e4A3514467539956c084180616AE7B8D");
export const LENDING_GIVER = agenticAddress("0x9E81c2fDE4E34CAB3AB1667ca3c932dBAED95F08");
export const LENDING_VAULT = agenticAddress("0x7081CE7EB1282c53CF38EA9B622f6269cb8FeFDc");
export const LENDING_USDC = GRID_USDC;
export const LENDING_DEBT_RESERVE_ID = 7n;
export const LENDING_USDC_DECIMALS = 6;

// FINDINGS 2.6 pins the eight MAG7 stock reserves.
export const LENDING_COLLATERAL_PINS = ([
  [0n, "AAPLc"], [1n, "AMZNc"], [2n, "GOOGLc"], [3n, "METAc"], [4n, "MSFTc"], [5n, "NVDAc"], [6n, "TSLAc"], [8n, "SPCXc"],
] as const).map(([reserveId, symbol]) => {
  const stock = BASE_PINNED_STOCKS.find(pin => pin.symbol === symbol);
  if (stock === undefined) throw new Error("LENDING_COLLATERAL_PIN");
  return { reserveId, symbol, address: agenticAddress(stock.address), decimals: 8 } as const;
});

export const LENDING_ABI = parseAbi([
  "function asset() view returns (address)",
  "function hub() view returns (address)",
  "function assetId() view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function getAssetId(address) view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function previewDeposit(uint256) view returns (uint256)",
  "function previewWithdraw(uint256) view returns (uint256)",
  "function previewRedeem(uint256) view returns (uint256)",
  "function convertToAssets(uint256) view returns (uint256)",
  "function maxDeposit(address) view returns (uint256)",
  "function maxWithdraw(address) view returns (uint256)",
  "function maxRedeem(address) view returns (uint256)",
  "function deposit(uint256,address) returns (uint256)",
  "function redeem(uint256,address,address) returns (uint256)",
  "function isSpokeRegistered(address) view returns (bool)",
  "function getReserveCount() view returns (uint256)",
  "function getReserve(uint256) view returns (address,address,uint16,uint8,uint24,uint8,uint32)",
  "function getReserveConfig(uint256) view returns (uint24,bool,bool,bool,bool)",
  "function getDynamicReserveConfig(uint256,uint32) view returns (uint16,uint32,uint16)",
  "function isPositionManagerActive(address) view returns (bool)",
  "function isPositionManager(address,address) view returns (bool)",
  "function getUserTotalDebt(uint256,address) view returns (uint256)",
  "function getUserPremiumDebtRay(uint256,address) view returns (uint256)",
  "function getUserSuppliedAssets(uint256,address) view returns (uint256)",
  "function getUserReserveStatus(uint256,address) view returns (bool,bool)",
  "function getUserPosition(uint256,address) view returns (uint120,uint120,int200,uint120,uint32)",
  "function getUserAccountData(address) view returns (uint256,uint256,uint256,uint256,uint256,uint256,uint256)",
  "function multicall(bytes[]) returns (bytes[])",
  "function repayOnBehalfOf(address,uint256,uint256,address) returns (uint256,uint256)",
  "event Approval(address indexed owner,address indexed spender,uint256 value)",
  "event Transfer(address indexed from,address indexed to,uint256 value)",
  "event Deposit(address indexed sender,address indexed owner,uint256 assets,uint256 shares)",
  "event Withdraw(address indexed sender,address indexed receiver,address indexed owner,uint256 assets,uint256 shares)",
  "event RepayOnBehalfOf(address indexed spoke,address indexed caller,address indexed onBehalfOf,uint256 reserveId,uint256 repaidShares,uint256 repaidAmount)",
  "event Repay(uint256 indexed reserveId,address indexed caller,address indexed user,uint256 drawnShares,uint256 totalAmountRepaid,(int256 sharesDelta,int256 offsetRayDelta,uint256 restoredPremiumRay) premiumDelta)",
  "event LiquidationCall(uint256 indexed collateralReserveId,uint256 indexed debtReserveId,address indexed user,address liquidator,bool receiveShares,uint256 debtAmountRestored,uint256 drawnSharesLiquidated,(int256 sharesDelta,int256 offsetRayDelta,uint256 restoredPremiumRay) premiumDelta,uint256 collateralAmountRemoved,uint256 collateralSharesLiquidated,uint256 collateralSharesToLiquidator)",
]);

type LendingFn = ContractFunctionName<typeof LENDING_ABI, "view">;
type LendingRead<T> = { readonly data: Hex; readonly decode: (data: Hex) => T };

function view<F extends LendingFn>(functionName: F, ...args: readonly unknown[] & ContractFunctionArgs<typeof LENDING_ABI, "view", F>):
  LendingRead<ContractFunctionReturnType<typeof LENDING_ABI, "view", F>> {
  return {
    data: encodeFunctionData({ abi: LENDING_ABI, functionName, args } as Parameters<typeof encodeFunctionData>[0]),
    decode: data => decodeFunctionResult({ abi: LENDING_ABI, functionName, data } as Parameters<typeof decodeFunctionResult>[0]) as ContractFunctionReturnType<typeof LENDING_ABI, "view", F>,
  };
}

async function read<T>(chain: GridChain, head: GridHeader, to: Address, call: LendingRead<T>): Promise<T> {
  const result = await chain.call(to, call.data, head.hash);
  if (!result.ok) throw new Error("LENDING_READ_REVERTED");
  return call.decode(result.data);
}

// The pinned Spoke's multicall groups only view selectors. Batching keeps common-head previews within RPC limits.
function spokeBatch<T extends readonly unknown[]>(calls: { readonly [K in keyof T]: LendingRead<T[K]> }): LendingRead<T> {
  return {
    data: encodeFunctionData({ abi: LENDING_ABI, functionName: "multicall", args: [calls.map(call => call.data)] }),
    decode(data) {
      const answers = decodeFunctionResult({ abi: LENDING_ABI, functionName: "multicall", data });
      if (answers.length !== calls.length) throw new Error("LENDING_READ_BATCH");
      return calls.map((call, index) => call.decode(answers[index]!)) as unknown as T;
    },
  };
}

export function sameLendingHex(value: string | null | undefined, expected: string): boolean {
  return value?.toLowerCase() === expected.toLowerCase();
}

export function lendingAddress(value: string): Address {
  if (!isAddress(value, { strict: false }) || sameLendingHex(value, zeroAddress)) throw new Error("LENDING_ADDRESS");
  return agenticAddress(value);
}

export function lendingFreshHead(head: GridHeader, nowMs: number): boolean {
  const age = nowMs - Number(head.timestamp) * 1_000;
  return Number.isSafeInteger(nowMs) && age >= -2_000 && age <= LENDING_MAX_HEAD_AGE_MS;
}

type LendingRef = Pick<GridHeader, "number" | "hash">;
export async function lendingWitnessStatus(chain: GridChain, ref: LendingRef, knownHead?: GridHeader): Promise<"canonical" | "replaced" | "unavailable"> {
  try {
    if (knownHead !== undefined && ref.number > knownHead.number) return "unavailable";
    const canonical = await chain.headerByNumber(ref.number);
    if (canonical === null || canonical.number !== ref.number) return "unavailable";
    return sameLendingHex(canonical.hash, ref.hash) ? "canonical" : "replaced";
  } catch { return "unavailable"; }
}

async function requireCanonical(chain: GridChain, head: GridHeader): Promise<void> {
  const status = await lendingWitnessStatus(chain, head);
  if (status !== "canonical") throw new Error(status === "replaced" ? "LENDING_HEAD_REPLACED" : "LENDING_HEAD_UNAVAILABLE");
}

export type LendingCollateral = typeof LENDING_COLLATERAL_PINS[number] & {
  readonly suppliedRaw: bigint; readonly enabled: boolean; readonly collateralFactorBps: number;
};
export type LendingBorrowerState = {
  readonly head: GridHeader;
  readonly borrower: Address;
  readonly collaterals: readonly LendingCollateral[];
  readonly debtUsdcRaw: bigint;
  readonly debtAssetId: number;
  readonly drawnShares: bigint;
  readonly hfWad: bigint | null;
  readonly giverEnabled: boolean;
  readonly guardable: boolean;
  readonly reason: "giver-unavailable" | "reserve-paused" | "reserve-frozen" | "unsupported-debt" | "no-debt" | "unsupported-collateral" | null;
};

type LendingReservePin = ReturnType<ReturnType<typeof reservePinRead>["decode"]>;
function reservePinRead(reserveId: bigint) {
  return spokeBatch([view("getReserve", reserveId), view("getReserveConfig", reserveId)]);
}

function verifyReservePin(pin: LendingReservePin, token: Address, decimals: number): void {
  const [[underlying, hub, , reserveDecimals, collateralRisk, flags], config] = pin;
  if (!sameLendingHex(underlying, token) || !sameLendingHex(hub, LENDING_HUB) || reserveDecimals !== decimals
    || config[0] !== collateralRisk || config[1] !== ((flags & 1) !== 0) || config[2] !== ((flags & 2) !== 0)
    || config[3] !== ((flags & 4) !== 0) || config[4] !== ((flags & 8) !== 0)) throw new Error("LENDING_RESERVE_PIN");
}

export async function readLendingBorrowerDebt(chain: GridChain, borrower: Address, head: GridHeader):
  Promise<{ debtUsdcRaw: bigint; hfWad: bigint | null; drawnShares: bigint; premiumDebtRay: bigint }> {
  const [debtUsdcRaw, account, [drawnShares], premiumDebtRay] = await read(chain, head, LENDING_SPOKE, spokeBatch([
    view("getUserTotalDebt", LENDING_DEBT_RESERVE_ID, borrower), view("getUserAccountData", borrower),
    view("getUserPosition", LENDING_DEBT_RESERVE_ID, borrower), view("getUserPremiumDebtRay", LENDING_DEBT_RESERVE_ID, borrower),
  ]));
  return { debtUsdcRaw, hfWad: account[4] > 0n ? account[2] : null, drawnShares, premiumDebtRay };
}

function collateralRead(borrower: Address, reserveId: bigint) {
  return spokeBatch([
    view("getReserve", reserveId), view("getReserveConfig", reserveId), view("getUserReserveStatus", reserveId, borrower),
    view("getUserSuppliedAssets", reserveId, borrower), view("getUserPosition", reserveId, borrower),
  ]);
}

/** Public, borrower-only preview. Each read uses the common hash, independent of B or its key. */
export async function readLendingBorrower(chain: GridChain, address: Address, at?: GridHeader): Promise<LendingBorrowerState> {
  const borrower = lendingAddress(address);
  if (borrower === LENDING_GIVER) throw new Error("LENDING_ADDRESS");
  const head = at ?? await chain.header("latest");
  const [[usdcPin, reserveCount, debtUsdcRaw, account, [, usdcBorrowing], [drawnShares], giverActive, permitted, collateralState], registered] = await Promise.all([
    read(chain, head, LENDING_SPOKE, spokeBatch([reservePinRead(LENDING_DEBT_RESERVE_ID), view("getReserveCount"),
      view("getUserTotalDebt", LENDING_DEBT_RESERVE_ID, borrower), view("getUserAccountData", borrower), view("getUserReserveStatus", LENDING_DEBT_RESERVE_ID, borrower),
      view("getUserPosition", LENDING_DEBT_RESERVE_ID, borrower), view("isPositionManagerActive", LENDING_GIVER), view("isPositionManager", borrower, LENDING_GIVER),
      spokeBatch(LENDING_COLLATERAL_PINS.map(pin => collateralRead(borrower, pin.reserveId))),
    ])),
    read(chain, head, LENDING_GIVER, view("isSpokeRegistered", LENDING_SPOKE)),
  ]);
  verifyReservePin(usdcPin, LENDING_USDC, LENDING_USDC_DECIMALS);
  const [, , hfWad, , totalDebtValueRay, collateralCount, borrowCount] = account;
  if (reserveCount < 9n) throw new Error("LENDING_RESERVE_PIN");
  const held = LENDING_COLLATERAL_PINS.map((pin, index) => {
    const [reserve, config, [enabled, borrowing], suppliedRaw, position] = collateralState[index]!;
    verifyReservePin([reserve, config], pin.address, pin.decimals);
    return { ...pin, enabled, borrowing, suppliedRaw, paused: config[1], configKey: position[4] };
  });
  const enabled = held.filter(stock => stock.enabled && stock.suppliedRaw > 0n);
  const configs = enabled.length === 0 ? [] : await read(chain, head, LENDING_SPOKE,
    spokeBatch(enabled.map(stock => view("getDynamicReserveConfig", stock.reserveId, stock.configKey))));
  const factors = new Map(enabled.map((stock, index) => [stock.reserveId, configs[index]![0]]));
  const collaterals = held.map(({ borrowing: _borrowed, paused: _paused, configKey: _configKey, ...collateral }) => ({
    ...collateral, collateralFactorBps: factors.get(collateral.reserveId) ?? 0,
  }));
  const active = enabled.filter(stock => (factors.get(stock.reserveId) ?? 0) > 0);
  const [, paused, frozen, borrowable] = usdcPin[1];
  const giverEnabled = giverActive && registered && permitted;
  let reason: LendingBorrowerState["reason"] = null;
  if (!giverActive || !registered) reason = "giver-unavailable";
  else if (paused || active.some(stock => stock.paused)) reason = "reserve-paused";
  else if (frozen) reason = "reserve-frozen";
  else if (held.some(stock => stock.borrowing) || borrowCount > 1n || borrowCount === 1n && !usdcBorrowing || !borrowable) reason = "unsupported-debt";
  else if (debtUsdcRaw === 0n || totalDebtValueRay === 0n) reason = "no-debt";
  else if (!usdcBorrowing || borrowCount !== 1n || drawnShares === 0n) reason = "unsupported-debt";
  else if (active.length === 0 || BigInt(active.length) !== collateralCount) reason = "unsupported-collateral";
  await requireCanonical(chain, head);
  return { head, borrower, collaterals, debtUsdcRaw, debtAssetId: usdcPin[0][2], drawnShares, hfWad: totalDebtValueRay > 0n ? hfWad : null,
    giverEnabled, guardable: reason === null, reason };
}

export type LendingReserveState = {
  readonly head: GridHeader; readonly wallet: Address; readonly assetId: bigint;
  readonly cashUsdcRaw: bigint; readonly gasWei: bigint; readonly shares: bigint;
  readonly earnAllowance: bigint; readonly repayAllowance: bigint;
  readonly maxDeposit: bigint; readonly maxWithdraw: bigint; readonly maxRedeem: bigint;
  readonly markedAssets: bigint; readonly availableVaultAssets: bigint; readonly redeemableShares: bigint;
};

export async function readLendingAllowances(chain: GridChain, wallet: Address, head: GridHeader): Promise<{ earnAllowance: bigint; repayAllowance: bigint }> {
  const [earnAllowance, repayAllowance] = await Promise.all([
    read(chain, head, LENDING_USDC, view("allowance", wallet, LENDING_VAULT)),
    read(chain, head, LENDING_USDC, view("allowance", wallet, LENDING_GIVER)),
  ]);
  return { earnAllowance, repayAllowance };
}

/** B can price and unwind its own vault position with no A status, Spoke oracle, or Giver permission. */
export async function readLendingReserve(chain: GridChain, address: Address, trackedShares = 0n, at?: GridHeader): Promise<LendingReserveState> {
  const wallet = lendingAddress(address);
  if (trackedShares < 0n) throw new Error("LENDING_SHARES");
  const head = at ?? await chain.header("latest");
  const [asset, hub, assetId, hubAssetId, decimals, cashUsdcRaw, gasWei, shares, allowance, maxDeposit, maxWithdraw, maxRedeem] = await Promise.all([
    read(chain, head, LENDING_VAULT, view("asset")), read(chain, head, LENDING_VAULT, view("hub")),
    read(chain, head, LENDING_VAULT, view("assetId")), read(chain, head, LENDING_HUB, view("getAssetId", LENDING_USDC)),
    read(chain, head, LENDING_VAULT, view("decimals")), read(chain, head, LENDING_USDC, view("balanceOf", wallet)),
    chain.balanceAt(wallet, head.hash), read(chain, head, LENDING_VAULT, view("balanceOf", wallet)), readLendingAllowances(chain, wallet, head),
    read(chain, head, LENDING_VAULT, view("maxDeposit", wallet)), read(chain, head, LENDING_VAULT, view("maxWithdraw", wallet)),
    read(chain, head, LENDING_VAULT, view("maxRedeem", wallet)),
  ]);
  if (!sameLendingHex(asset, LENDING_USDC) || !sameLendingHex(hub, LENDING_HUB) || assetId !== hubAssetId || decimals !== LENDING_USDC_DECIMALS) {
    throw new Error("LENDING_VAULT_PIN");
  }
  const attributableShares = lendingMin(shares, trackedShares);
  const redeemableShares = lendingMin(attributableShares, maxRedeem);
  const [markedAssets, redeemableAssets] = await Promise.all([
    attributableShares === 0n ? 0n : read(chain, head, LENDING_VAULT, view("convertToAssets", attributableShares)),
    redeemableShares === 0n ? 0n : previewLendingRedeem(chain, head, redeemableShares),
  ]);
  await requireCanonical(chain, head);
  return { head, wallet, assetId, cashUsdcRaw, gasWei, shares, ...allowance, maxDeposit, maxWithdraw, maxRedeem, markedAssets,
    availableVaultAssets: lendingMin(maxWithdraw, redeemableAssets), redeemableShares };
}

export async function readLendingSnapshot(chain: GridChain, input: { borrower: Address; wallet: Address; trackedShares?: bigint }, at?: GridHeader) {
  if (sameLendingHex(input.borrower, input.wallet)) throw new Error("LENDING_PAIR");
  const head = at ?? await chain.header("latest");
  const [borrower, reserve] = await Promise.all([
    readLendingBorrower(chain, input.borrower, head), readLendingReserve(chain, input.wallet, input.trackedShares, head),
  ]);
  if (BigInt(borrower.debtAssetId) !== reserve.assetId) throw new Error("LENDING_VAULT_PIN");
  return { head, borrower, reserve };
}

export function previewLendingDeposit(chain: GridChain, head: GridHeader, assets: bigint): Promise<bigint> {
  return read(chain, head, LENDING_VAULT, view("previewDeposit", assets));
}
export function previewLendingWithdraw(chain: GridChain, head: GridHeader, assets: bigint): Promise<bigint> {
  return read(chain, head, LENDING_VAULT, view("previewWithdraw", assets));
}
export function previewLendingRedeem(chain: GridChain, head: GridHeader, shares: bigint): Promise<bigint> {
  return read(chain, head, LENDING_VAULT, view("previewRedeem", shares));
}

export const LENDING_LIQUIDATION_TOPIC = toEventSelector(
  "LiquidationCall(uint256,uint256,address,address,bool,uint256,uint256,(int256,int256,uint256),uint256,uint256,uint256)",
);

/** The first observation covers its own block. Subsequent ones prove every block after the previous observation. */
export async function hasLendingLiquidation(chain: GridChain, borrower: Address, previous: LendingRef | null, head: GridHeader): Promise<boolean> {
  const user = lendingAddress(borrower);
  if (previous !== null && (previous.number > head.number || await lendingWitnessStatus(chain, previous, head) !== "canonical")) {
    throw new Error("LENDING_LIQUIDATION_RANGE");
  }
  let start = previous === null ? head.number : previous.number + 1n;
  while (start <= head.number) {
    const end = lendingMin(start + 499n, head.number);
    const tail = end === head.number ? head : await chain.headerByNumber(end);
    if (tail === null || tail.number !== end) throw new Error("LENDING_LIQUIDATION_RANGE");
    const logs = await chain.logs({ address: LENDING_SPOKE, topics: [LENDING_LIQUIDATION_TOPIC, null, null, wordTopic(user)], fromBlock: start, toBlock: end });
    for (const log of logs) {
      if (!sameLendingHex(log.address, LENDING_SPOKE) || log.topics.length !== 4 || log.data.length !== 642
        || !sameLendingHex(log.topics[0], LENDING_LIQUIDATION_TOPIC) || log.blockNumber === undefined || log.blockHash === undefined
        || log.transactionHash === undefined || log.transactionIndex === undefined || log.blockNumber < start || log.blockNumber > end) {
        throw new Error("LENDING_LIQUIDATION_LOG");
      }
      const event = decodeEventLog({ abi: LENDING_ABI, eventName: "LiquidationCall", data: log.data,
        topics: [log.topics[0]!, log.topics[1]!, log.topics[2]!, log.topics[3]!], strict: true });
      if (!sameLendingHex(event.args.user, user) || await lendingWitnessStatus(chain, { number: log.blockNumber, hash: log.blockHash }, head) !== "canonical") {
        throw new Error("LENDING_LIQUIDATION_LOG");
      }
    }
    await requireCanonical(chain, tail);
    if (logs.length > 0) {
      await requireCanonical(chain, head);
      return true;
    }
    start = end + 1n;
  }
  await requireCanonical(chain, head);
  return false;
}
