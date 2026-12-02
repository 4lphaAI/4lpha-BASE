import { createPublicClient, decodeAbiParameters, decodeFunctionData, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, http, parseAbi,
  type Address, type Hex } from "viem";
import { base as baseChain } from "viem/chains";
import { BASE_CHAIN_ID, BASE_PINNED_STOCKS, BASE_USDC } from "./base.js";
import { agenticAddress } from "./domain.js";

/**
 * GRID-SPEC 19 item 1: Aerodrome Slipstream on Base for the grid lane. Pinned contracts (FINDINGS 2.5), the ABI the probe of
 * FINDINGS 1.29 used live (`scripts/bankr-lp-probe.mjs`), the calldata builders and their strict decoder and rebuilder (7.1),
 * the receipt events (F8), and the chain reader whose every state read is pinned to one block BY HASH (EIP-1898,
 * `{ blockHash, requireCanonical: true }`, T07): the existing Agentic reader takes no block hash (`resolve.ts:39`), so the grid
 * has its own, over the same two receipt RPCs with the same agreement rule (both must answer the same value or the read throws).
 */

/** F6, F7: the factory, the position manager and the one spacing of every pinned pool. Lowercase, compared lowercase. */
export const SLIPSTREAM_FACTORY: Address = agenticAddress("0x9CB220581b91b0C83223012FE69688b92aD07a76");
export const SLIPSTREAM_NFPM: Address = agenticAddress("0x4857DB576eE0e45F10525eC59527BfD10beeC60b");
export const GRID_TICK_SPACING = 10;
export const GRID_USDC: Address = agenticAddress(BASE_USDC);

/** G7, FINDINGS 2.5: the main Slipstream USDC pool of each pinned stock, keyed by the stock's lowercase address. No pool is discovered. */
export const BASE_GRID_POOLS: Readonly<Record<string, Address>> = Object.fromEntries(([
  ["NVDAc", "0xF668e21993f0ACd7ab00BB1cFbAeD0df28A3C8EC"], ["METAc", "0xd072410fa13D242e1d53721Bcf7AF02e3455DC96"],
  ["GOOGLc", "0x16c70F04C3080a127486Cdf5a4C33c066bBF47C3"], ["AAPLc", "0xF5FCB9CDAFcE67d50AfEf298F88E709d2B946BA6"],
  ["SPCXc", "0x880dB7Dda4407D99508574E680d067D1164B3cFE"], ["MSFTc", "0x2740C0faAb738F6e346e545fDE02aEF9B1A01ee7"],
  ["AMZNc", "0x532e0F46d1e528507FC9454d5847C231f23bDDf6"], ["SNDKc", "0x2836e062a3fe75943a7F4A552E2365b98E414E75"],
  ["MSTRc", "0x66DCd42E6314B287110922AE36cB2a8bdEECc153"], ["TSLAc", "0x7A33000372f3F028f074182CCb9d16cBEEfBF920"],
  ["MUc", "0x41e21950362B1014bC629252ecFFF8fcA5F1646C"],
] as const).map(([symbol, pool]) => [agenticAddress(BASE_PINNED_STOCKS.find(stock => stock.symbol === symbol)!.address), agenticAddress(pool)]));

export function gridPoolFor(stock: string): Address | null {
  return BASE_GRID_POOLS[stock.toLowerCase()] ?? null;
}

/* ---- ABI (the probe's, FINDINGS 2.5: the Slipstream `mint` struct, V3-order `positions`, a six-output `slot0`) ---- */

export const NFPM_ABI = parseAbi([
  "function mint((address token0, address token1, int24 tickSpacing, int24 tickLower, int24 tickUpper, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, address recipient, uint256 deadline, uint160 sqrtPriceX96) params) payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "function decreaseLiquidity((uint256 tokenId, uint128 liquidity, uint256 amount0Min, uint256 amount1Min, uint256 deadline) params) payable returns (uint256 amount0, uint256 amount1)",
  "function increaseLiquidity((uint256 tokenId, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, uint256 deadline) params) payable returns (uint128 liquidity, uint256 amount0, uint256 amount1)",
  "function collect((uint256 tokenId, address recipient, uint128 amount0Max, uint128 amount1Max) params) payable returns (uint256 amount0, uint256 amount1)",
  "function multicall(bytes[] data) payable returns (bytes[] results)",
  "function positions(uint256 tokenId) view returns (uint96 nonce, address operator, address token0, address token1, int24 tickSpacing, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function factory() view returns (address)",
]);
export const POOL_ABI = parseAbi([
  "function factory() view returns (address)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function tickSpacing() view returns (int24)",
  "function liquidity() view returns (uint128)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, bool unlocked)",
  "function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)",
]);
export const ERC20_GRID_ABI = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address owner) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
]);

/** 8: the collect maxima, both legs. */
export const GRID_COLLECT_MAX = (1n << 128n) - 1n;

/* ---- Calls (8) ---- */

export type GridMintCall = { readonly fn: "mint"; readonly token0: Address; readonly token1: Address; readonly tickSpacing: number; readonly tickLower: number; readonly tickUpper: number;
  readonly amount0Desired: bigint; readonly amount1Desired: bigint; readonly amount0Min: bigint; readonly amount1Min: bigint; readonly recipient: Address; readonly deadline: bigint;
  readonly sqrtPriceX96: bigint };
export type GridDecreaseCall = { readonly fn: "decreaseLiquidity"; readonly tokenId: bigint; readonly liquidity: bigint; readonly amount0Min: bigint; readonly amount1Min: bigint; readonly deadline: bigint };
export type GridCollectCall = { readonly fn: "collect"; readonly tokenId: bigint; readonly recipient: Address; readonly amount0Max: bigint; readonly amount1Max: bigint };
export type GridInnerCall = GridMintCall | GridDecreaseCall | GridCollectCall;

export function encodeGridInner(call: GridInnerCall): Hex {
  if (call.fn === "mint") return encodeFunctionData({ abi: NFPM_ABI, functionName: "mint", args: [{ token0: call.token0, token1: call.token1, tickSpacing: call.tickSpacing,
    tickLower: call.tickLower, tickUpper: call.tickUpper, amount0Desired: call.amount0Desired, amount1Desired: call.amount1Desired, amount0Min: call.amount0Min,
    amount1Min: call.amount1Min, recipient: call.recipient, deadline: call.deadline, sqrtPriceX96: call.sqrtPriceX96 }] });
  if (call.fn === "decreaseLiquidity") return encodeFunctionData({ abi: NFPM_ABI, functionName: "decreaseLiquidity", args: [{ tokenId: call.tokenId, liquidity: call.liquidity,
    amount0Min: call.amount0Min, amount1Min: call.amount1Min, deadline: call.deadline }] });
  return encodeFunctionData({ abi: NFPM_ABI, functionName: "collect", args: [{ tokenId: call.tokenId, recipient: call.recipient, amount0Max: call.amount0Max, amount1Max: call.amount1Max }] });
}
export function encodeGridMulticall(calls: readonly GridInnerCall[]): Hex {
  return encodeFunctionData({ abi: NFPM_ABI, functionName: "multicall", args: [calls.map(encodeGridInner)] });
}
export function encodeGridApprove(spender: Address, amount: bigint): Hex {
  return encodeFunctionData({ abi: ERC20_GRID_ABI, functionName: "approve", args: [spender, amount] });
}

const lower = (value: string): string => value.toLowerCase();

/**
 * 7.1 rebuild: the inner calls of a position-manager `multicall`, decoded, or null. Every inner call is re-encoded from its
 * decoded fields and the outer `bytes[]` from the re-encoded calls; the result must equal `data` byte for byte, so trailing
 * bytes, a non-canonical encoding or an unknown selector are refused, never interpreted.
 */
export function decodeGridMulticall(data: Hex): GridInnerCall[] | null {
  try {
    const outer = decodeFunctionData({ abi: NFPM_ABI, data });
    if (outer.functionName !== "multicall") return null;
    const calls: GridInnerCall[] = [];
    for (const inner of outer.args[0]) {
      const d = decodeFunctionData({ abi: NFPM_ABI, data: inner });
      if (d.functionName === "mint") {
        const p = d.args[0];
        calls.push({ fn: "mint", token0: agenticAddress(p.token0), token1: agenticAddress(p.token1), tickSpacing: p.tickSpacing, tickLower: p.tickLower, tickUpper: p.tickUpper,
          amount0Desired: p.amount0Desired, amount1Desired: p.amount1Desired, amount0Min: p.amount0Min, amount1Min: p.amount1Min, recipient: agenticAddress(p.recipient),
          deadline: p.deadline, sqrtPriceX96: p.sqrtPriceX96 });
      } else if (d.functionName === "decreaseLiquidity") {
        const p = d.args[0];
        calls.push({ fn: "decreaseLiquidity", tokenId: p.tokenId, liquidity: p.liquidity, amount0Min: p.amount0Min, amount1Min: p.amount1Min, deadline: p.deadline });
      } else if (d.functionName === "collect") {
        const p = d.args[0];
        calls.push({ fn: "collect", tokenId: p.tokenId, recipient: agenticAddress(p.recipient), amount0Max: p.amount0Max, amount1Max: p.amount1Max });
      } else return null;
      if (lower(encodeGridInner(calls.at(-1)!)) !== lower(inner)) return null;
    }
    return lower(encodeGridMulticall(calls)) === lower(data) ? calls : null;
  } catch { return null; }
}
/** 7.1: an ERC-20 `approve` decoded and re-encoded byte for byte, or null. */
export function decodeGridApprove(data: Hex): { spender: Address; amount: bigint } | null {
  try {
    const d = decodeFunctionData({ abi: ERC20_GRID_ABI, data });
    if (d.functionName !== "approve") return null;
    const out = { spender: agenticAddress(d.args[0]), amount: d.args[1] };
    return lower(encodeGridApprove(out.spender, out.amount)) === lower(data) ? out : null;
  } catch { return null; }
}

const ERC8021_MARKER = "80218021802180218021802180218021";
/**
 * 7.6 item 2: the input of a transaction is our calldata exactly, or our calldata followed by one ERC-8021 schema 0 suffix
 * (`codes, codesLength (1 byte), schemaId 0 (1 byte), marker (16 bytes)`, FINDINGS 2): Bankr appends its own (F3).
 */
export function gridInputCarries(input: Hex, calldata: Hex): boolean {
  const a = lower(input), c = lower(calldata);
  if (a === c) return true;
  if (!a.startsWith(c)) return false;
  const tail = a.slice(c.length);
  if (tail.length % 2 !== 0 || !tail.endsWith(ERC8021_MARKER) || tail.length < 2 * 18 + 2) return false;
  const schema = tail.slice(tail.length - 34, tail.length - 32), length = parseInt(tail.slice(tail.length - 36, tail.length - 34), 16);
  return schema === "00" && Number.isInteger(length) && tail.length === 2 * (length + 18) && /^[0-9a-f]*$/u.test(tail);
}

/* ---- Receipt events (F8) ---- */

export const GRID_TOPICS = {
  transfer: "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
  approval: "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925",
  poolMint: "0x7a53080ba414158be7ec69b987b5fb7d07dee101fe85488f0853ae16239d0bde",
  poolBurn: "0x0c396cd989a39f4459b5fa1aed6a9a8dcdbc45908acfd67e028cd568da98982c",
  poolCollect: "0x70935338e69775456a85ddef226c395fb668b63fa0115f5f20610b388e6ca9c0",
  nfpmDecrease: "0x26f6a048ee9138f2c0ce266f322cb99228e8d619ae2bff30c67f8dcf9d2377b4",
  nfpmCollect: "0x40d0efd1a53d60ecbf40971b9daf7dc90178c3aadc7aab1765632738fa8b8f01",
  /** The position manager's own event of a mint (F8, `0x0f8712c4...`), recorded in the receipt of FINDINGS 1.29: topic 1 the id, five data words. */
  nfpmMinted: "0x0f8712c47eb813e705bf827a60bdd551e6f2e055b4a1c2004304d52208a5a513",
  metadataUpdate: "0xf8e1a15aba9398e019f0b49df1a4fde98ee17ae345cb5f6b5e2c27f5033e8ce7",
} as const;
export const ZERO_WORD: Hex = `0x${"0".repeat(64)}`;

export type GridLog = { readonly address: Address; readonly topics: readonly Hex[]; readonly data: Hex; readonly logIndex: number;
  readonly blockNumber?: bigint; readonly blockHash?: Hex; readonly transactionHash?: Hex; readonly transactionIndex?: number };
export const wordTopic = (address: string): Hex => `0x${address.slice(2).toLowerCase().padStart(64, "0")}`;
/** A 32-byte word of `data` at index `k`, or null when the data is not a whole number of words. */
export function gridWord(data: Hex, k: number): bigint | null {
  const body = data.slice(2);
  if (body.length % 64 !== 0 || (k + 1) * 64 > body.length) return null;
  return BigInt(`0x${body.slice(64 * k, 64 * (k + 1))}`);
}
/** An `int24` topic, sign-extended from its 256-bit word, or null when the word is not a canonical `int24`. */
export function gridTickTopic(topic: Hex): number | null {
  try { const [value] = decodeAbiParameters([{ type: "int24" }], topic); return lower(encodeAbiParameters([{ type: "int24" }], [value])) === lower(topic) ? value : null; } catch { return null; }
}

/* ---- The chain reader, every read by hash (T07) ---- */

export type GridHeader = { readonly number: bigint; readonly hash: Hex; readonly parentHash: Hex; readonly timestamp: bigint;
  readonly baseFeePerGas?: bigint };
export type GridTransaction = { readonly hash: Hex; readonly from: Address; readonly to: Address | null; readonly nonce: bigint; readonly value: bigint; readonly input: Hex;
  readonly blockNumber: bigint; readonly blockHash: Hex; readonly transactionIndex: number };
export type GridReceipt = { readonly transactionHash: Hex; readonly status: "success" | "reverted"; readonly blockNumber: bigint; readonly blockHash: Hex;
  readonly transactionIndex: number; readonly from: Address; readonly to: Address | null; readonly logs: readonly GridLog[] };
/** One contract read's answer: its return data, or a contract revert (both RPCs reverted). A transport failure or disagreement throws. */
export type GridCallResult = { readonly ok: true; readonly data: Hex } | { readonly ok: false; readonly revert: true };

export interface GridChain {
  /** The `latest` or `finalized` header, at the lower of the two RPCs' heads, both agreeing on its hash. */
  header(tag: "latest" | "finalized"): Promise<GridHeader>;
  headerByNumber(number: bigint): Promise<GridHeader | null>;
  headerByHash(hash: Hex): Promise<GridHeader | null>;
  call(to: Address, data: Hex, blockHash: Hex, from?: Address): Promise<GridCallResult>;
  nonceAt(W: Address, blockHash: Hex): Promise<bigint>;
  balanceAt(W: Address, blockHash: Hex): Promise<bigint>;
  transaction(hash: Hex): Promise<GridTransaction | null>;
  receipt(hash: Hex): Promise<GridReceipt | null>;
  /** Optional Base fee evidence for lanes that account for wallet-paid execution, L1 data and operator fees. */
  receiptGas?(hash: Hex, block: GridHeader): Promise<bigint | null>;
  /** Logs of one address and topic filter in `[fromBlock, toBlock]`, both RPCs agreeing; throws otherwise. */
  logs(filter: { address: Address; topics: readonly (Hex | null)[]; fromBlock: bigint; toBlock: bigint }): Promise<readonly GridLog[]>;
  /** Every transaction of one block, in order; null when unreadable. */
  blockTransactions(number: bigint): Promise<readonly GridTransaction[] | null>;
}

/** A header pinned by hash is canonical when the canonical header at its number has the same hash. */
export async function gridCanonical(chain: GridChain, ref: { number: bigint; hash: Hex }): Promise<boolean> {
  const header = await chain.headerByNumber(ref.number);
  return header?.number === ref.number && lower(header.hash) === lower(ref.hash);
}

type RpcRequest = (args: { method: string; params: readonly unknown[] }) => Promise<unknown>;
function record(value: unknown): Record<string, unknown> | null { return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null; }
const hexOf = (value: unknown): Hex | null => typeof value === "string" && /^0x[0-9a-fA-F]*$/u.test(value) ? lower(value) as Hex : null;
const qty = (value: unknown): bigint | null => { const h = hexOf(value); return h === null || h === "0x" ? null : BigInt(h); };
function header(value: unknown): GridHeader | null {
  const v = record(value), number = qty(v?.["number"]), hash = hexOf(v?.["hash"]), parentHash = hexOf(v?.["parentHash"]), timestamp = qty(v?.["timestamp"]);
  const baseFeePerGas = qty(v?.["baseFeePerGas"]);
  return number === null || hash === null || parentHash === null || timestamp === null || hash.length !== 66 ? null
    : { number, hash, parentHash, timestamp, ...(baseFeePerGas === null ? {} : { baseFeePerGas }) };
}
function transaction(value: unknown): GridTransaction | null {
  const v = record(value);
  const hash = hexOf(v?.["hash"]), from = hexOf(v?.["from"]), to = v?.["to"] === null ? null : hexOf(v?.["to"]), nonce = qty(v?.["nonce"]), val = qty(v?.["value"]) ?? (v?.["value"] === "0x0" ? 0n : null),
    input = hexOf(v?.["input"]), blockNumber = qty(v?.["blockNumber"]), blockHash = hexOf(v?.["blockHash"]), index = qty(v?.["transactionIndex"]) ?? (v?.["transactionIndex"] === "0x0" ? 0n : null);
  if (hash === null || from === null || to === undefined || nonce === null && v?.["nonce"] !== "0x0" || val === null || input === null || blockNumber === null || blockHash === null || index === null) return null;
  return { hash, from: from as Address, to: to as Address | null, nonce: nonce ?? 0n, value: val, input, blockNumber, blockHash, transactionIndex: Number(index) };
}
function logOf(value: unknown): GridLog | null {
  const v = record(value), address = hexOf(v?.["address"]), data = hexOf(v?.["data"]), index = qty(v?.["logIndex"]) ?? (v?.["logIndex"] === "0x0" ? 0n : null);
  const topics = Array.isArray(v?.["topics"]) ? (v["topics"] as unknown[]).map(hexOf) : null;
  if (address === null || data === null || index === null || topics === null || topics.some(t => t === null) || v?.["removed"] === true) return null;
  const blockNumber = qty(v?.["blockNumber"]), blockHash = hexOf(v?.["blockHash"]), transactionHash = hexOf(v?.["transactionHash"]), txIndex = qty(v?.["transactionIndex"]) ?? (v?.["transactionIndex"] === "0x0" ? 0n : null);
  return { address: address as Address, topics: topics as Hex[], data, logIndex: Number(index), ...(blockNumber === null ? {} : { blockNumber }),
    ...(blockHash === null ? {} : { blockHash }), ...(transactionHash === null ? {} : { transactionHash }), ...(txIndex === null ? {} : { transactionIndex: Number(txIndex) }) };
}
function receipt(value: unknown): GridReceipt | null {
  const v = record(value), hash = hexOf(v?.["transactionHash"]), status = v?.["status"], blockNumber = qty(v?.["blockNumber"]), blockHash = hexOf(v?.["blockHash"]),
    index = qty(v?.["transactionIndex"]) ?? (v?.["transactionIndex"] === "0x0" ? 0n : null), from = hexOf(v?.["from"]), to = v?.["to"] === null ? null : hexOf(v?.["to"]);
  const logs = Array.isArray(v?.["logs"]) ? (v["logs"] as unknown[]).map(logOf) : null;
  if (hash === null || (status !== "0x1" && status !== "0x0") || blockNumber === null || blockHash === null || index === null || from === null || logs === null || logs.some(l => l === null)) return null;
  return { transactionHash: hash, status: status === "0x1" ? "success" : "reverted", blockNumber, blockHash, transactionIndex: Number(index), from: from as Address, to: to as Address | null, logs: logs as GridLog[] };
}
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a, (_k, v: unknown) => typeof v === "bigint" ? v.toString() : v) === JSON.stringify(b, (_k, v: unknown) => typeof v === "bigint" ? v.toString() : v);
/** An RPC error that is a contract revert (JSON-RPC code 3, or a message naming a revert), never a transport failure. */
function isRevert(error: unknown): boolean {
  const e = record(error);
  const code = e?.["code"], message = typeof e?.["message"] === "string" ? e["message"] : "", details = typeof e?.["details"] === "string" ? e["details"] : "";
  const cause = record(e?.["cause"]);
  return code === 3 || /execution reverted|revert/iu.test(message + " " + details) || cause !== null && isRevert(cause);
}

const blockTxs = (value: unknown): GridTransaction[] | null => {
  const v = record(value);
  if (v === null || !Array.isArray(v["transactions"])) return null;
  const txs = (v["transactions"] as unknown[]).map(transaction);
  return txs.some(t => t === null) ? null : txs as GridTransaction[];
};
const logList = (value: unknown): GridLog[] | null => {
  if (!Array.isArray(value)) return null;
  const logs = value.map(logOf);
  return logs.some(l => l === null) ? null : logs as GridLog[];
};

// Finish both requests even on a transport failure so a released sampling attempt owns no outstanding read.
async function gridRpcAnswers<T>(reads: readonly Promise<T>[]): Promise<T[]> {
  return (await Promise.allSettled(reads)).map(result => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

/**
 * The real reader: two RPCs (the first two Base URLs, the receipt RPCs of CORE-SPEC 9.2), each answer required from both and
 * equal, or the read throws `GRID_RPC_DISAGREEMENT`. Equal means equal once decoded (audit H1): each answer goes through the
 * same typed decoder (`header`, `transaction`, `receipt`, `logOf`, quantities) and the decoded values are compared, never the raw
 * JSON, so key order and provider-only fields (`totalDifficulty`, `l1Fee`, ...) do not count; every field the grid reads does.
 * A non-null answer that does not decode on one side only is a disagreement. A contract read names its block by hash with
 * `requireCanonical: true`.
 */
export function createGridChain(rpcUrls: readonly string[]): GridChain {
  const urls = rpcUrls.slice(0, 2);
  if (new Set(urls).size !== 2) throw new Error("GRID_RPC_REQUIREMENTS");
  const clients = urls.map(url => createPublicClient({ chain: baseChain, transport: http(url, { timeout: 15_000, retryCount: 0 }) }));
  const requests = clients.map(client => client.request as unknown as RpcRequest);
  async function both<T>(method: string, params: readonly unknown[], decode: (value: unknown) => T | null): Promise<T | null> {
    const answers = await gridRpcAnswers(requests.map(request => request({ method, params })));
    const decoded = answers.map(answer => answer === null || answer === undefined ? null : decode(answer));
    if (!same(decoded[0], decoded[1])) throw new Error("GRID_RPC_DISAGREEMENT");
    return decoded[0] ?? null;
  }
  async function chainId(): Promise<void> {
    const ids = await gridRpcAnswers(requests.map(request => request({ method: "eth_chainId", params: [] })));
    if (ids.some(id => qty(id) !== BigInt(BASE_CHAIN_ID))) throw new Error("GRID_RPC_DISAGREEMENT");
  }
  const byNumber = async (n: bigint): Promise<GridHeader | null> => both("eth_getBlockByNumber", [`0x${n.toString(16)}`, false], header);
  return {
    async header(tag) {
      await chainId();
      const answers = await gridRpcAnswers(requests.map(request => request({ method: "eth_getBlockByNumber", params: [tag, false] })));
      const heads = answers.map(header);
      if (heads.some(h => h === null)) throw new Error("GRID_RPC_DISAGREEMENT");
      const n = heads[0]!.number < heads[1]!.number ? heads[0]!.number : heads[1]!.number;
      const common = await byNumber(n);
      if (common === null || common.number !== n || heads.some(h => h!.number === n && h!.hash !== common.hash)) throw new Error("GRID_RPC_DISAGREEMENT");
      return common;
    },
    headerByNumber: byNumber,
    async headerByHash(hash) { const h = await both("eth_getBlockByHash", [hash, false], header); return h !== null && lower(h.hash) === lower(hash) ? h : null; },
    async call(to, data, blockHash, from) {
      const answers = await gridRpcAnswers(requests.map(async request => {
        try { return { ok: true as const, data: hexOf(await request({ method: "eth_call", params: [{ to, data, ...(from === undefined ? {} : { from }) }, { blockHash, requireCanonical: true }] })) }; }
        catch (error) { if (isRevert(error)) return { ok: false as const, revert: true as const }; throw error; }
      }));
      const [a, b] = answers;
      if (a === undefined || b === undefined || a.ok !== b.ok || a.ok && b.ok && (a.data === null || a.data !== b.data)) throw new Error("GRID_RPC_DISAGREEMENT");
      return a.ok ? { ok: true, data: a.data! } : { ok: false, revert: true };
    },
    async nonceAt(W, blockHash) { return await both("eth_getTransactionCount", [W, { blockHash, requireCanonical: true }], qty) ?? 0n; },
    async balanceAt(W, blockHash) { return await both("eth_getBalance", [W, { blockHash, requireCanonical: true }], qty) ?? 0n; },
    async transaction(hash) { return both("eth_getTransactionByHash", [hash], transaction); },
    async receipt(hash) { return both("eth_getTransactionReceipt", [hash], receipt); },
    async receiptGas(hash, block) {
      const gas = await both("eth_getTransactionReceipt", [hash], value => {
        const v = record(value);
        if (hexOf(v?.["transactionHash"]) !== lower(hash) || hexOf(v?.["blockHash"]) !== lower(block.hash) || qty(v?.["blockNumber"]) !== block.number) return null;
        const used = qty(v?.["gasUsed"]), price = qty(v?.["effectiveGasPrice"]), dataFee = qty(v?.["l1Fee"]);
        const scalar = v?.["operatorFeeScalar"] === undefined ? 0n : qty(v["operatorFeeScalar"]);
        const constant = v?.["operatorFeeConstant"] === undefined ? 0n : qty(v["operatorFeeConstant"]);
        return used === null || used === 0n || price === null || dataFee === null || scalar === null || constant === null
          ? null : { used, price, dataFee, scalar, constant };
      });
      // All Lending transactions land on Base after Jovian. Zero operator fees can be omitted from the RPC fields.
      return gas === null ? null : gas.used * (gas.price + gas.scalar * 100n) + gas.dataFee + gas.constant;
    },
    async logs(filter) {
      const logs = await both("eth_getLogs", [{ address: filter.address, topics: filter.topics, fromBlock: `0x${filter.fromBlock.toString(16)}`, toBlock: `0x${filter.toBlock.toString(16)}` }], logList);
      if (logs === null) throw new Error("GRID_RPC_DISAGREEMENT");
      return logs;
    },
    async blockTransactions(n) { return both("eth_getBlockByNumber", [`0x${n.toString(16)}`, true], blockTxs); },
  };
}

/* ---- Typed reads over the reader, each at one block hash ---- */

async function read<T>(chain: GridChain, to: Address, abi: typeof NFPM_ABI | typeof POOL_ABI | typeof ERC20_GRID_ABI, functionName: string, args: readonly unknown[], blockHash: Hex): Promise<T> {
  const data = encodeFunctionData({ abi, functionName, args } as Parameters<typeof encodeFunctionData>[0]);
  const result = await chain.call(to, data, blockHash);
  if (!result.ok) throw new Error("GRID_READ_REVERTED");
  return decodeFunctionResult({ abi, functionName, data: result.data } as Parameters<typeof decodeFunctionResult>[0]) as T;
}

export type GridPoolRead = { readonly sqrtPriceX96: bigint; readonly tick: number; readonly observationCardinality: number; readonly unlocked: boolean;
  readonly liquidity: bigint; readonly twapTick: number; readonly tickCumulatives: readonly [bigint, bigint] };
type GridSlot0 = Pick<GridPoolRead, "sqrtPriceX96" | "tick" | "observationCardinality" | "unlocked">;
/** 6.3: `slot0` (six outputs), `liquidity()` and `observe([1800, 0])` with both cumulatives, at one hash. */
export async function readGridPool(chain: GridChain, pool: Address, blockHash: Hex, twapSeconds: number,
  slotRead: Promise<GridSlot0> = readGridSlot0(chain, pool, blockHash)): Promise<GridPoolRead> {
  const [slot, liquidity, observed] = await Promise.allSettled([
    slotRead,
    read<bigint>(chain, pool, POOL_ABI, "liquidity", [], blockHash),
    read<readonly [readonly bigint[], readonly bigint[]]>(chain, pool, POOL_ABI, "observe", [[twapSeconds, 0]], blockHash),
  ]);
  if (slot.status === "rejected") throw slot.reason;
  if (liquidity.status === "rejected") throw liquidity.reason;
  if (observed.status === "rejected") throw observed.reason;
  const c = observed.value[0];
  if (c.length !== 2) throw new Error("GRID_READ_SHAPE");
  const delta = c[1]! - c[0]!, seconds = BigInt(twapSeconds);
  let mean = delta / seconds;
  if (delta < 0n && delta % seconds !== 0n) mean -= 1n;
  return { ...slot.value, liquidity: liquidity.value, twapTick: Number(mean), tickCumulatives: [c[0]!, c[1]!] };
}
/**
 * Audit M1: the close applies no rails, so it reads `slot0` alone (the price its floors and dispositions need), never `observe`; a pool
 * whose oracle history is too short at that moment still lets the positions close. The trigger and the arm keep `readGridPool`.
 */
export async function readGridSlot0(chain: GridChain, pool: Address, blockHash: Hex): Promise<GridSlot0> {
  const slot = await read<readonly [bigint, number, number, number, number, boolean]>(chain, pool, POOL_ABI, "slot0", [], blockHash);
  return { sqrtPriceX96: slot[0], tick: slot[1], observationCardinality: slot[3], unlocked: slot[5] };
}

/** 4.4 (U15): the six pin checks of a pool, in order; the first failing check is the reason. `liquidity` is checked only when asked. */
export async function readGridPoolPins(chain: GridChain, pool: Address, stock: Address, blockHash: Hex, minLiquidity: bigint | null): Promise<{ ok: boolean; reason: string | null; liquidity: bigint | null }> {
  const fail = (reason: string) => ({ ok: false, reason, liquidity: null });
  try {
    if (agenticAddress(await read<Address>(chain, pool, POOL_ABI, "factory", [], blockHash)) !== SLIPSTREAM_FACTORY) return fail("pool-factory");
    if (agenticAddress(await read<Address>(chain, pool, POOL_ABI, "token0", [], blockHash)) !== GRID_USDC) return fail("pool-token0");
    if (agenticAddress(await read<Address>(chain, pool, POOL_ABI, "token1", [], blockHash)) !== agenticAddress(stock)) return fail("pool-token1");
    if (await read<number>(chain, pool, POOL_ABI, "tickSpacing", [], blockHash) !== GRID_TICK_SPACING) return fail("pool-tick-spacing");
    if (agenticAddress(await read<Address>(chain, SLIPSTREAM_NFPM, NFPM_ABI, "factory", [], blockHash)) !== SLIPSTREAM_FACTORY) return fail("nfpm-factory");
    if (minLiquidity === null) return { ok: true, reason: null, liquidity: null };
    const liquidity = await read<bigint>(chain, pool, POOL_ABI, "liquidity", [], blockHash);
    return liquidity >= minLiquidity ? { ok: true, reason: null, liquidity } : { ok: false, reason: "pool-liquidity", liquidity };
  } catch { return fail("pool-unreadable"); }
}

export type GridPositionRead =
  | { readonly kind: "absent" }
  | { readonly kind: "owned"; readonly owner: Address; readonly token0: Address; readonly token1: Address; readonly tickSpacing: number; readonly tickLower: number;
      readonly tickUpper: number; readonly liquidity: bigint; readonly owed0: bigint; readonly owed1: bigint };
/**
 * 6.5, 7.9: `ownerOf`, then `positions()` at one hash. A contract revert of `ownerOf` (the id does not exist there) is `absent`
 * and `positions()` is not read; any transport failure or disagreement throws, which every caller treats as a failed read (W04).
 */
export async function readGridPosition(chain: GridChain, tokenId: bigint, blockHash: Hex): Promise<GridPositionRead> {
  const owner = await chain.call(SLIPSTREAM_NFPM, encodeFunctionData({ abi: NFPM_ABI, functionName: "ownerOf", args: [tokenId] }), blockHash);
  if (!owner.ok) return { kind: "absent" };
  const ownerAddress = agenticAddress(decodeFunctionResult({ abi: NFPM_ABI, functionName: "ownerOf", data: owner.data }));
  const p = await read<readonly [bigint, Address, Address, Address, number, number, number, bigint, bigint, bigint, bigint, bigint]>(chain, SLIPSTREAM_NFPM, NFPM_ABI, "positions", [tokenId], blockHash);
  return { kind: "owned", owner: ownerAddress, token0: agenticAddress(p[2]), token1: agenticAddress(p[3]), tickSpacing: p[4], tickLower: p[5], tickUpper: p[6], liquidity: p[7], owed0: p[10], owed1: p[11] };
}
export async function readGridAllowance(chain: GridChain, token: Address, W: Address, blockHash: Hex): Promise<bigint> {
  return read<bigint>(chain, token, ERC20_GRID_ABI, "allowance", [W, SLIPSTREAM_NFPM], blockHash);
}
export async function readGridBalance(chain: GridChain, token: Address, W: Address, blockHash: Hex): Promise<bigint> {
  return read<bigint>(chain, token, ERC20_GRID_ABI, "balanceOf", [W], blockHash);
}
