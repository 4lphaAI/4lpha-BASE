import { decodeFunctionResult, encodeFunctionData, toEventSelector, zeroAddress, type Address, type Hex } from "viem";
import {
  LENDING_ABI, LENDING_DEBT_RESERVE_ID, LENDING_GIVER, LENDING_HUB, LENDING_SPOKE, LENDING_USDC, LENDING_VAULT,
  lendingAddress, lendingWitnessStatus, readLendingAllowances, readLendingBorrowerDebt, sameLendingHex,
} from "./lendingChain.js";
import { LENDING_UINT256_MAX } from "./lendingMath.js";
import { GRID_TOPICS, gridInputCarries, gridWord, wordTopic, type GridChain, type GridHeader, type GridLog } from "./slipstream.js";

type LendingStep = "approve-earn" | "deposit" | "withdraw-rescue" | "approve-repay" | "repay" | "redeem" | "clear-earn" | "clear-repay";
// For withdraw-rescue, amount is the target shortfall and maxShares is the exact redeem input.
export type LendingRawPlan = { readonly kind: LendingStep; readonly amount: bigint; readonly maxShares?: bigint };
type LendingPair = { readonly borrower: Address; readonly wallet: Address };
type LendingCall = { readonly to: Address; readonly data: Hex; readonly value: 0n };

const isEarnApproval = (kind: LendingStep) => kind === "approve-earn" || kind === "clear-earn";
const isRepayApproval = (kind: LendingStep) => kind === "approve-repay" || kind === "clear-repay";

/** Only B's approval, its own reserve operations, or its exact USDC payment for the hire's A are valid. */
export function buildLendingCall(plan: LendingRawPlan, pair: LendingPair): LendingCall {
  const wallet = lendingAddress(pair.wallet), borrower = lendingAddress(pair.borrower);
  if (wallet === borrower || borrower === LENDING_GIVER) throw new Error("LENDING_PAIR");
  const { amount, kind } = plan;
  const clear = kind === "clear-earn" || kind === "clear-repay";
  if (amount < 0n || amount >= LENDING_UINT256_MAX || clear !== (amount === 0n)) throw new Error("LENDING_AMOUNT");
  if (isEarnApproval(kind) || isRepayApproval(kind)) {
    const spender = isEarnApproval(kind) ? LENDING_VAULT : LENDING_GIVER;
    return { to: LENDING_USDC, value: 0n, data: encodeFunctionData({ abi: LENDING_ABI, functionName: "approve", args: [spender, amount] }) };
  }
  switch (kind) {
    case "deposit": return { to: LENDING_VAULT, value: 0n, data: encodeFunctionData({ abi: LENDING_ABI, functionName: "deposit", args: [amount, wallet] }) };
    case "withdraw-rescue":
      if (plan.maxShares === undefined || plan.maxShares <= 0n || plan.maxShares >= LENDING_UINT256_MAX) throw new Error("LENDING_SHARES");
      return { to: LENDING_VAULT, value: 0n, data: encodeFunctionData({ abi: LENDING_ABI, functionName: "redeem", args: [plan.maxShares, wallet, wallet] }) };
    case "redeem":
      if (plan.maxShares !== undefined && amount > plan.maxShares) throw new Error("LENDING_SHARES");
      return { to: LENDING_VAULT, value: 0n, data: encodeFunctionData({ abi: LENDING_ABI, functionName: "redeem", args: [amount, wallet, wallet] }) };
    case "repay": return { to: LENDING_GIVER, value: 0n, data: encodeFunctionData({ abi: LENDING_ABI, functionName: "repayOnBehalfOf",
      args: [LENDING_SPOKE, LENDING_DEBT_RESERVE_ID, amount, borrower] }) };
    default: throw new Error("LENDING_CALL_KIND");
  }
}

/** Simulation proves a meaningful protocol return for the exact intended transaction at the observation hash. */
export async function simulateLendingCall(chain: GridChain, plan: LendingRawPlan, pair: LendingPair, head: GridHeader): Promise<boolean> {
  const { to, data } = buildLendingCall(plan, pair);
  const result = await chain.call(to, data, head.hash, lendingAddress(pair.wallet));
  if (!result.ok) return false;
  const returnsPair = plan.kind === "repay";
  if (result.data.length !== (returnsPair ? 130 : 66) || !/^0x[0-9a-f]+$/iu.test(result.data)) return false;
  let valid: boolean;
  if (returnsPair) {
    const [shares, restored] = decodeFunctionResult({ abi: LENDING_ABI, functionName: "repayOnBehalfOf", data: result.data });
    const { drawnShares, premiumDebtRay, debtUsdcRaw } = await readLendingBorrowerDebt(chain, pair.borrower, head);
    valid = restored > 0n && restored <= plan.amount && restored <= debtUsdcRaw && shares <= drawnShares && (shares > 0n || premiumDebtRay > 0n);
  } else {
    const value = gridWord(result.data, 0)!;
    valid = isEarnApproval(plan.kind) || isRepayApproval(plan.kind) ? value === 1n : value > 0n;
  }
  return valid && await lendingWitnessStatus(chain, head) === "canonical";
}

export const LENDING_TOPICS = {
  deposit: toEventSelector("Deposit(address,address,uint256,uint256)"),
  withdraw: toEventSelector("Withdraw(address,address,address,uint256,uint256)"),
  giverRepay: toEventSelector("RepayOnBehalfOf(address,address,address,uint256,uint256,uint256)"),
  spokeRepay: toEventSelector("Repay(uint256,address,address,uint256,uint256,(int256,int256,uint256))"),
} as const;

type EconomicEffect = { readonly cashDelta: bigint; readonly shareDelta: bigint; readonly repaidUsdcRaw: bigint; readonly debtSharesRepaid: bigint };
const noMovement = { cashDelta: 0n, shareDelta: 0n, repaidUsdcRaw: 0n, debtSharesRepaid: 0n };
export type LendingReceiptVerdict =
  | { readonly status: "pending" | "disputed" | "replaced" }
  | { readonly status: "reverted"; readonly head: GridHeader; readonly gasCostWei: bigint | null }
  | (EconomicEffect & { readonly status: "verified"; readonly head: GridHeader; readonly gasCostWei: bigint | null;
      readonly earnAllowance: bigint; readonly repayAllowance: bigint; readonly debtAfter?: bigint; readonly hfAfter?: bigint | null });

type VerifyLendingInput = LendingPair & { readonly hash: Hex; readonly plan: LendingRawPlan;
  readonly head: "latest" | "finalized"; readonly anchor?: Pick<GridHeader, "number" | "hash"> };

/** Prove the original canonical transaction and its money movements before recording an effect. */
export async function verifyLendingReceipt(chain: GridChain, input: VerifyLendingInput): Promise<LendingReceiptVerdict> {
  const { plan, wallet, borrower, hash, head, anchor } = input;
  let intended: LendingCall;
  try { intended = buildLendingCall(plan, input); } catch { return { status: "disputed" }; }
  if (!/^0x[0-9a-f]{64}$/iu.test(hash)) return { status: "disputed" };
  try {
    const [tx, receipt, accepted] = await Promise.all([chain.transaction(hash), chain.receipt(hash), chain.header(head)]);
    if (anchor !== undefined) {
      const anchorStatus = await lendingWitnessStatus(chain, anchor);
      if (anchorStatus !== "canonical") return { status: anchorStatus === "replaced" ? "replaced" : "pending" };
    }
    if (tx === null || receipt === null || receipt.blockNumber > accepted.number) return { status: "pending" };
    if (!sameLendingHex(tx.hash, hash) || !sameLendingHex(receipt.transactionHash, hash) || tx.blockNumber !== receipt.blockNumber
      || !sameLendingHex(tx.blockHash, receipt.blockHash) || tx.transactionIndex !== receipt.transactionIndex
      || !sameLendingHex(tx.from, wallet) || !sameLendingHex(receipt.from, wallet) || !sameLendingHex(tx.to, intended.to)
      || !sameLendingHex(receipt.to, intended.to) || tx.value !== intended.value || !gridInputCarries(tx.input, intended.data)
      || anchor !== undefined && receipt.blockNumber <= anchor.number) return { status: "disputed" };
    const witness = await chain.headerByNumber(receipt.blockNumber);
    if (witness === null || witness.number !== receipt.blockNumber) return { status: "pending" };
    if (!sameLendingHex(witness.hash, receipt.blockHash)) return { status: "replaced" };
    if (witness.number === accepted.number && !sameLendingHex(witness.hash, accepted.hash)) return { status: "pending" };
    const gasCostWei = chain.receiptGas === undefined ? null : await chain.receiptGas(hash, witness);
    if (chain.receiptGas !== undefined && (gasCostWei === null || gasCostWei < 0n)) return { status: "pending" };
    if (receipt.status === "reverted") {
      // Wait for the canonical failure to finalize before releasing authorization for a new intent.
      if (head === "latest") return { status: "pending" };
      const status = await lendingWitnessStatus(chain, witness, accepted);
      return status === "canonical" ? { status: "reverted", head: witness, gasCostWei }
        : { status: status === "replaced" ? "replaced" : "pending" };
    }
    const logs = [...receipt.logs].sort((a, b) => a.logIndex - b.logIndex);
    if (logs.some((log, i) => log.blockNumber !== witness.number || !sameLendingHex(log.blockHash, witness.hash)
      || !sameLendingHex(log.transactionHash, hash) || log.transactionIndex !== tx.transactionIndex
      || !Number.isSafeInteger(log.logIndex) || log.logIndex < 0 || i > 0 && log.logIndex === logs[i - 1]!.logIndex
      || log.topics.some(topic => !/^0x[0-9a-f]{64}$/iu.test(topic)))) return { status: "disputed" };
    const effect = proveLendingEffects(plan, input, logs);
    if (effect === null) return { status: "disputed" };
    const [allowances, debt] = await Promise.all([
      readLendingAllowances(chain, wallet, witness), plan.kind === "repay" ? readLendingBorrowerDebt(chain, borrower, witness) : null,
    ]);
    const status = await lendingWitnessStatus(chain, witness, accepted);
    if (status !== "canonical") return { status: status === "replaced" ? "replaced" : "pending" };
    return { status: "verified", head: witness, ...effect, ...allowances, gasCostWei,
      ...(debt === null ? {} : { debtAfter: debt.debtUsdcRaw, hfAfter: debt.hfWad }) };
  } catch { return { status: "pending" }; }
}

function matchingEvents(logs: readonly GridLog[], token: Address, topic: Hex): readonly GridLog[] {
  return logs.filter(log => sameLendingHex(log.address, token) && sameLendingHex(log.topics[0], topic));
}

function eventWords(log: GridLog | undefined, indexed: readonly Hex[], count: number): readonly bigint[] | null {
  if (log === undefined || log.topics.length !== indexed.length + 1 || log.data.length !== 2 + 64 * count || !/^0x[0-9a-f]*$/iu.test(log.data)
    || !indexed.every((value, i) => sameLendingHex(log.topics[i + 1], value))) return null;
  return Array.from({ length: count }, (_, i) => gridWord(log.data, i)!);
}

function oneEvent(logs: readonly GridLog[]): GridLog | undefined {
  return logs.length === 1 ? logs[0] : undefined;
}

function addressFlow(log: GridLog | undefined, from: Address, to: Address): bigint | undefined {
  return eventWords(log, [wordTopic(from), wordTopic(to)], 1)?.[0];
}

function proveLendingEffects(plan: LendingRawPlan, { wallet, borrower }: LendingPair, logs: readonly GridLog[]): EconomicEffect | null {
  const transfers = matchingEvents(logs, LENDING_USDC, GRID_TOPICS.transfer);
  const shareTransfers = matchingEvents(logs, LENDING_VAULT, GRID_TOPICS.transfer);
  const approvals = matchingEvents(logs, LENDING_USDC, GRID_TOPICS.approval).filter(log => sameLendingHex(log.topics[1], wordTopic(wallet)));
  if (isEarnApproval(plan.kind) || isRepayApproval(plan.kind)) {
    const spender = isEarnApproval(plan.kind) ? LENDING_VAULT : LENDING_GIVER;
    return transfers.length === 0 && shareTransfers.length === 0 && addressFlow(oneEvent(approvals), wallet, spender) === plan.amount
      ? noMovement : null;
  }
  if (plan.kind === "repay") {
    const giver = eventWords(oneEvent(matchingEvents(logs, LENDING_GIVER, LENDING_TOPICS.giverRepay)),
      [wordTopic(LENDING_SPOKE), wordTopic(wallet), wordTopic(borrower)], 3);
    const reserve = `0x${LENDING_DEBT_RESERVE_ID.toString(16).padStart(64, "0")}` as Hex;
    const spoke = eventWords(oneEvent(matchingEvents(logs, LENDING_SPOKE, LENDING_TOPICS.spokeRepay)),
      [reserve, wordTopic(LENDING_GIVER), wordTopic(borrower)], 5);
    if (giver === null || spoke === null || giver[0] !== LENDING_DEBT_RESERVE_ID || giver[1] !== spoke[0]
      || giver[2] !== spoke[1] || giver[2]! <= 0n || giver[2]! > plan.amount || giver[1] === 0n && spoke[4] === 0n
      || transfers.length !== 2 || shareTransfers.length !== 0) return null;
    // Giver can collect slightly more from B than the Spoke restores after protocol rounding.
    const debit = addressFlow(transfers[0], wallet, LENDING_GIVER);
    const credit = addressFlow(transfers[1], LENDING_GIVER, LENDING_HUB);
    if (debit === undefined || credit === undefined || credit !== giver[2] || debit < credit || debit > plan.amount) return null;
    return { ...noMovement, cashDelta: -debit, repaidUsdcRaw: credit, debtSharesRepaid: giver[1]! };
  }
  const depositing = plan.kind === "deposit";
  const recipient = wordTopic(wallet);
  const vaultEvent = oneEvent(matchingEvents(logs, LENDING_VAULT, depositing ? LENDING_TOPICS.deposit : LENDING_TOPICS.withdraw));
  const funds = eventWords(vaultEvent, depositing ? [recipient, recipient] : [recipient, recipient, recipient], 2);
  if (funds === null) return null;
  const [assets, shares] = funds as [bigint, bigint];
  if (assets <= 0n || shares <= 0n || depositing && assets !== plan.amount
    || !depositing && shares !== (plan.kind === "withdraw-rescue" ? plan.maxShares : plan.amount)
    || addressFlow(oneEvent(shareTransfers), depositing ? zeroAddress : wallet, depositing ? wallet : zeroAddress) !== shares
    || addressFlow(oneEvent(transfers), depositing ? wallet : LENDING_HUB, depositing ? LENDING_HUB : wallet) !== assets) return null;
  return { ...noMovement, cashDelta: depositing ? -assets : assets, shareDelta: depositing ? shares : -shares };
}
