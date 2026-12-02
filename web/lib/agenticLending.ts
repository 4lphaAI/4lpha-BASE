import { formatUnits, parseUnits } from "viem";
import { BASE_CHAIN_ID, BASE_PINNED_STOCKS } from "./baseStocks";
import type { TradeSettings } from "./trade";

export const LENDING_CHAIN = BASE_CHAIN_ID;
export const LENDING_SPOKE = "0x17905Db0e4A3514467539956c084180616AE7B8D";
export const LENDING_GIVER = "0x9E81c2fDE4E34CAB3AB1667ca3c932dBAED95F08";
export const LENDING_GRANT_ABI = [{ name: "setUserPositionManager", type: "function", stateMutability: "nonpayable",
  inputs: [{ name: "positionManager", type: "address" }, { name: "approve", type: "bool" }], outputs: [] }] as const;
export const LENDING_ACK = "I understand wallet B will permanently spend its USDC to repay wallet A's debt. Wallet A keeps its collateral and borrowed funds.";
export const LENDING_NOTE = "Aave's Giver can repay or supply using the caller's funds. Wallet B cannot borrow or withdraw from wallet A.";
const WAD = 10n ** 18n;
const UINT256 = (1n << 256n) - 1n;
const SYMBOLS = new Set(["AAPLc", "AMZNc", "GOOGLc", "METAc", "MSFTc", "NVDAc", "TSLAc", "SPCXc"]);
const phases = ["awaiting-placement", "arming", "armed", "rescuing", "held", "retiring", "partially-retired", "closed"] as const;

type Phase = typeof phases[number];
type RecordValue = Record<string, unknown>;
const record = (value: unknown): value is RecordValue => typeof value === "object" && value !== null && !Array.isArray(value);
export const lendingAddress = (value: unknown): value is `0x${string}` => typeof value === "string" && /^0x(?!0{40}$)[0-9a-f]{40}$/iu.test(value);
export const lendingUint = (value: unknown): value is string => typeof value === "string" && /^(0|[1-9][0-9]{0,77})$/u.test(value) && BigInt(value) <= UINT256;
const signed = (value: unknown): value is string => lendingUint(value) || typeof value === "string" && /^-[1-9][0-9]{0,77}$/u.test(value) && BigInt(value) >= -UINT256;
const integer = (value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const hash = (value: unknown): value is `0x${string}` => typeof value === "string" && /^0x[0-9a-f]{64}$/iu.test(value);
const reason = (value: unknown): value is string | null => value === null || typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,95}$/u.test(value);
const phase = (value: unknown): value is Phase => typeof value === "string" && phases.some(item => item === value);

export type LendingPreview = {
  borrower: `0x${string}`; observationBlock: string; observationBlockHash: `0x${string}`; observationAt: number;
  collaterals: { symbol: string; address: `0x${string}`; amountRaw: string; decimals: number }[];
  debtUsdcRaw: string; healthFactor: string | null; giverEnabled: boolean; supported: boolean; reason: string | null;
  firstRescueGasWei?: string; additionalRescueGasWei?: string;
};

function collateral(value: unknown): value is LendingPreview["collaterals"][number] {
  return record(value) && typeof value.symbol === "string" && SYMBOLS.has(value.symbol)
    && typeof value.address === "string" && lendingAddress(value.address)
    && BASE_PINNED_STOCKS.some(stock => stock.symbol === value.symbol && stock.address.toLowerCase() === String(value.address).toLowerCase())
    && lendingUint(value.amountRaw) && value.amountRaw !== "0" && integer(value.decimals, 0, 36);
}

export function isLendingPreview(value: unknown, borrower: string): value is LendingPreview {
  return record(value) && lendingAddress(value.borrower) && value.borrower.toLowerCase() === borrower.toLowerCase()
    && lendingUint(value.observationBlock) && hash(value.observationBlockHash) && integer(value.observationAt, 1, 8_640_000_000_000_000)
    && Array.isArray(value.collaterals) && value.collaterals.length <= SYMBOLS.size && value.collaterals.every(collateral)
    && new Set(value.collaterals.map(item => item.address.toLowerCase())).size === value.collaterals.length
    && lendingUint(value.debtUsdcRaw) && (value.healthFactor === null || lendingUint(value.healthFactor))
    && typeof value.giverEnabled === "boolean" && typeof value.supported === "boolean" && reason(value.reason)
    && (value.firstRescueGasWei === undefined && value.additionalRescueGasWei === undefined
      || lendingUint(value.firstRescueGasWei) && value.firstRescueGasWei !== "0" && lendingUint(value.additionalRescueGasWei) && value.additionalRescueGasWei !== "0");
}

/** The plane quotes the first planned rescue and the increment per additional rescue at the same observed block. */
export function lendingGasMinimumWei(preview: LendingPreview | null | undefined, rescueCount: number | undefined): bigint | null {
  if (!integer(rescueCount, 1, 24) || preview?.firstRescueGasWei === undefined || preview.additionalRescueGasWei === undefined) return null;
  return BigInt(preview.firstRescueGasWei) + BigInt(rescueCount - 1) * BigInt(preview.additionalRescueGasWei);
}

export type LendingAccepted = { version: number; liquidBps: number; triggerHf: string; targetHf: string; maxRepayUsdcRaw: string; cooldownSeconds: number; rescueCount: number };

function accepted(value: unknown): value is LendingAccepted {
  return record(value) && integer(value.version, 1) && integer(value.liquidBps, 1000, 5000)
    && lendingUint(value.triggerHf) && BigInt(value.triggerHf) >= 1_050_000_000_000_000_000n && BigInt(value.triggerHf) <= 3n * WAD
    && lendingUint(value.targetHf) && BigInt(value.targetHf) - BigInt(value.triggerHf) >= 50_000_000_000_000_000n
    && lendingUint(value.maxRepayUsdcRaw) && value.maxRepayUsdcRaw !== "0" && integer(value.cooldownSeconds, 300, 86400) && integer(value.rescueCount, 1, 24);
}

export const lendingHireId = (value: unknown): value is string => typeof value === "string" && /^agentic-[0-9a-f]{20}$/u.test(value);
export type LendingPlacement = { wallet: string; borrower: string; budgetUsdcRaw: string; settings: LendingAccepted; phase: Phase; placed: boolean; snapshot: LendingPreview | null;
  hire?: string; continuationDeadlineMs?: number | null; hireEndMs?: number | null };

export function isLendingPlacement(value: unknown, wallet: string, borrower: string): value is LendingPlacement {
  return record(value) && lendingAddress(value.wallet) && value.wallet.toLowerCase() === wallet.toLowerCase()
    && lendingAddress(value.borrower) && value.borrower.toLowerCase() === borrower.toLowerCase() && value.borrower.toLowerCase() !== value.wallet.toLowerCase()
    && lendingUint(value.budgetUsdcRaw) && value.budgetUsdcRaw !== "0" && accepted(value.settings)
    && BigInt(value.settings.maxRepayUsdcRaw) <= BigInt(value.budgetUsdcRaw) && phase(value.phase) && typeof value.placed === "boolean"
    && (value.hire === undefined || lendingHireId(value.hire))
    && (value.continuationDeadlineMs == null || integer(value.continuationDeadlineMs, 1, 8_640_000_000_000_000))
    && (value.hireEndMs == null || integer(value.hireEndMs, 1, 8_640_000_000_000_000))
    && (value.snapshot === null || isLendingPreview(value.snapshot, borrower));
}

type Effect = { id: string; kind: string; hash: `0x${string}`; block: { number: string; hash: `0x${string}`; timestamp: string }; finalized: boolean;
  cashDeltaRaw: string; shareDeltaRaw: string; repaidUsdcRaw: string; debtSharesRepaid: string; gasCostWei: string | null };
const effect = (value: unknown): value is Effect => record(value) && typeof value.id === "string" && value.id.length <= 196
  && typeof value.kind === "string" && reason(value.kind) && hash(value.hash) && record(value.block) && lendingUint(value.block.number)
  && hash(value.block.hash) && lendingUint(value.block.timestamp) && typeof value.finalized === "boolean" && signed(value.cashDeltaRaw)
  && signed(value.shareDeltaRaw) && lendingUint(value.repaidUsdcRaw) && lendingUint(value.debtSharesRepaid)
  && (value.gasCostWei === null || lendingUint(value.gasCostWei));
type Pending = { kind: string; stage: "dispatched" | "broadcast" | "held"; hash: `0x${string}` | null; amountRaw: string };
const pending = (value: unknown): value is Pending => record(value) && typeof value.kind === "string" && reason(value.kind)
  && (value.stage === "dispatched" || value.stage === "broadcast" || value.stage === "held")
  && (value.hash === null || hash(value.hash)) && lendingUint(value.amountRaw);

const totals = ["budgetUsdcRaw", "cashUsdcRaw", "availableCashUsdcRaw", "sharesRaw", "suppliedPrincipalUsdcRaw", "costBasisUsdcRaw", "repaidUsdcRaw",
  "repaySpendUsdcRaw", "returnedUsdcRaw", "gasSpentWei", "earnAllowanceRaw", "repayAllowanceRaw"] as const;
const optionalTotals = ["markedAssetsUsdcRaw", "withdrawableAssetsUsdcRaw", "redeemableSharesRaw"] as const;
export type LendingPublicView = Partial<LendingPreview> & Record<typeof totals[number], string> & Record<typeof optionalTotals[number], string | null> & {
  wallet: string; borrower: `0x${string}`; phase: Phase; settings: LendingAccepted; reason: string | null; netYieldUsdcRaw: string | null;
  realizedYieldUsdcRaw: string; unknownGasReceipts: number; continuationRequired: boolean; pendingWitnesses: number; pending: Pending | null; history: Effect[];
};

export function isLendingPublicView(value: unknown, wallet: string): value is LendingPublicView {
  return record(value) && lendingAddress(value.wallet) && value.wallet.toLowerCase() === wallet.toLowerCase()
    && lendingAddress(value.borrower) && value.borrower.toLowerCase() !== value.wallet.toLowerCase() && phase(value.phase) && accepted(value.settings) && reason(value.reason)
    && totals.every(key => lendingUint(value[key])) && optionalTotals.every(key => value[key] === null || lendingUint(value[key]))
    && (value.netYieldUsdcRaw === null || signed(value.netYieldUsdcRaw)) && signed(value.realizedYieldUsdcRaw) && integer(value.unknownGasReceipts)
    && typeof value.continuationRequired === "boolean" && integer(value.pendingWitnesses) && (value.pending === null || pending(value.pending))
    && Array.isArray(value.history) && value.history.length <= 30 && value.history.every(effect)
    && (value.observationBlock === undefined || isLendingPreview(value, value.borrower));
}

export function lendingUnits(input: string, decimals: number): bigint | null {
  const text = input.trim();
  if (!/^\d{1,12}(?:\.\d{1,18})?$/u.test(text) || (text.split(".")[1]?.length ?? 0) > decimals) return null;
  return parseUnits(text, decimals);
}

export function suggestBaseLendingRepay(preview: LendingPreview | null, budget: string): string | null {
  const capital = lendingUnits(budget.replace(/,/gu, ""), 6);
  if (preview?.supported !== true || capital === null) return null;
  const debt = BigInt(preview.debtUsdcRaw), minimum = capital < debt ? capital : debt;
  const cents = minimum / 10_000n;
  return cents === 0n ? null : formatUnits(cents, 2);
}

export function baseLendingSettings(input: { name: string; capital: string; preview: LendingPreview | null; trigger: string; target: string;
  liquidPercent: string; maxRepay: string; cooldown: string; rescueCount: string }): { settings: TradeSettings | null; reason: string | null } {
  const fail = (reason: string) => ({ settings: null, reason });
  const borrower = input.preview?.borrower;
  if (borrower === undefined || !input.preview?.supported) return fail("Check an address with a supported USDC loan in Aave's Equities market.");
  if (!input.preview.giverEnabled) return fail("Enable Aave Giver from the protected wallet before continuing.");
  const name = input.name.trim();
  if (!name || name.length > 64) return fail("Enter an agent name of up to 64 characters.");
  const capital = lendingUnits(input.capital, 6);
  if (capital === null || capital <= 0n) return fail("Enter a positive USDC budget with up to six decimal places.");
  const trigger = lendingUnits(input.trigger, 18), target = lendingUnits(input.target, 18);
  if (trigger === null || trigger < 1_050_000_000_000_000_000n || trigger > 3n * WAD) return fail("Act below health factor must be between 1.05 and 3.");
  if (target === null || target < trigger + 50_000_000_000_000_000n) return fail("Target health factor must be at least 0.05 above the trigger.");
  const split = lendingUnits(input.liquidPercent, 2);
  if (split === null || split < 1000n || split > 5000n) return fail("Keep between 10% and 50% of the reserve liquid.");
  const maxRepay = lendingUnits(input.maxRepay, 6);
  if (maxRepay === null || maxRepay <= 0n || maxRepay > capital) return fail("Enter a positive maximum repayment within the USDC budget.");
  const cooldown = Number(input.cooldown), rescueCount = Number(input.rescueCount);
  if (!integer(cooldown, 300, 86400)) return fail("Cooldown must be a whole number between 300 and 86400 seconds.");
  if (!integer(rescueCount, 1, 24)) return fail("Gas reserve must cover 1 to 24 rescues.");
  const budget = (capital * 10n ** 12n).toString();
  return { reason: null, settings: { name, executionModel: "tradfi", entryWei: budget, minEntryWei: budget, capitalQuoteWei: budget, settlementAsset: "USDT",
    maxOpenPositions: 1, minMarketCapUsd: null, maxMarketCapUsd: null, noReentry: false, takeProfitBps: null, stopLossBps: null,
    maxHoldSec: null, breakEvenAfterTp: false, slippageBps: 300, gasPriority: "standard", instructions: null, skillMarkdown: null,
    primaryModel: "qwen3.8-flash", fallbackModel: "glm-5.3-flash", crashProtection: false, cmcNewsEnabled: false, tradeMode: "lending",
    lendingBorrower: borrower.toLowerCase(), lendingLiquidBps: Number(split), lendingTriggerHf: trigger.toString(), lendingTargetHf: target.toString(),
    lendingMaxRepayUsdcRaw: maxRepay.toString(), lendingCooldownSeconds: cooldown, lendingRescueCount: rescueCount } };
}

export function lendingReason(code: string | null | undefined): string | null {
  switch (code) {
    case null: case undefined: return null;
    case "giver-disabled": case "giver-revoked": case "permission-revoked": return "Wallet A must enable Aave Giver before the guard can repay.";
    case "giver-unavailable": return "Aave Giver is unavailable for this market at the verified block.";
    case "missing-debt": case "no-debt": return "Wallet A has no outstanding supported USDC debt.";
    case "unsupported-debt": case "unsupported-collateral": return "Wallet A holds debt or collateral outside this guard's supported market.";
    case "reorg": return "A previously verified Base block was replaced. The guard is held pending recovery.";
    case "position-liquidated": return "Aave reported an intervening liquidation. The guard skipped this cycle.";
    case "rescue-limited": return "This rescue is limited by the reserve or the agreed repayment cap.";
    case "submission-unknown": return "Bankr did not return a transaction hash. This action is held pending reconciliation.";
    case "withdrawal-unavailable": return "The vault currently has no redeemable reserve for wallet B.";
    case "withdrawal-partial": return "Part of the reserve has returned to wallet B. Some shares remain in the vault.";
    case "key-revoked": return "4lpha's Bankr key cannot authorize recovery. The owner can use wallet B to recover remaining vault shares after checking pending actions.";
    case "gas-low": return "Add ETH on Base to wallet B so the guard can pay for contract calls.";
    case "observation-unavailable": case "stale-head": case "common-head-unavailable": return "The guard is waiting for a fresh agreed Base block.";
    default: return `Guard status: ${code.replace(/[-_]/gu, " ")}.`;
  }
}
