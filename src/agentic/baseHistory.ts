import type { Hex, PublicClient } from "viem";
import { BASE_CHAIN_ID, BASE_ENTRYPOINT_07 } from "./base.js";

export type ReceiptHead = "finalized" | "safe" | "latest";
type BaseHeadTag = ReceiptHead;
export type AgreedHeader = { number: bigint; hash: Hex; parentHash: Hex };

export function canonicalBlock(blockHash: Hex) {
  return { blockHash, requireCanonical: true } as const;
}

async function header(client: PublicClient, at: { blockTag: BaseHeadTag } | { blockNumber: bigint }): Promise<AgreedHeader> {
  const { number, hash, parentHash } = await client.getBlock(at);
  if (typeof number !== "bigint" || number < 0n || hash === null || !/^0x[\da-f]{64}$/i.test(hash) || !/^0x[\da-f]{64}$/i.test(parentHash)) {
    throw new Error("AGENTIC_RPC_DISAGREEMENT");
  }
  return { number, hash: hash.toLowerCase() as Hex, parentHash: parentHash.toLowerCase() as Hex };
}

export async function numberedBaseHeader(clients: readonly PublicClient[], number: bigint): Promise<AgreedHeader> {
  const headers = await Promise.all(clients.map(client => header(client, { blockNumber: number })));
  const [first] = headers;
  if (first === undefined || headers.some(h => h.number !== number || h.hash !== first.hash || h.parentHash !== first.parentHash)) {
    throw new Error("AGENTIC_RPC_DISAGREEMENT");
  }
  return first;
}

/** TRADING-INSTANT-SPEC 4.1: two RPCs must confirm the observation against the same history. */
export async function inBaseHistory(clients: readonly PublicClient[], block: { number: bigint; hash: Hex }, head: AgreedHeader,
  numbered?: AgreedHeader): Promise<boolean> {
  const { number } = block, hash = block.hash.toLowerCase();
  if (number > head.number) return false;
  if (number === head.number && hash !== head.hash) return false;
  if (number === head.number - 1n && hash !== head.parentHash) return false;
  if (number < head.number - 1n) {
    if ((numbered ?? await numberedBaseHeader(clients, number)).hash !== hash) return false;
    await Promise.all(clients.map(client => client.getBalance({ address: BASE_ENTRYPOINT_07, ...canonicalBlock(block.hash) })));
  }
  return (await numberedBaseHeader(clients, head.number)).hash === head.hash;
}

/** TRADING-INSTANT-SPEC 4.1 (N02): keep both tagged headers when choosing their common head. */
export async function agreedBaseHead(clients: readonly PublicClient[], blockTag: BaseHeadTag, checkChain = true): Promise<AgreedHeader> {
  if (checkChain && (await Promise.all(clients.map(client => client.getChainId()))).some(id => id !== BASE_CHAIN_ID)) {
    throw new Error("AGENTIC_RPC_DISAGREEMENT");
  }
  const heads = await Promise.all(clients.map(client => header(client, { blockTag })));
  const number = heads.reduce((min, h) => h.number < min ? h.number : min, heads[0]!.number);
  const common = await numberedBaseHeader(clients, number);
  for (const head of heads) {
    if (head.number === number ? head.hash !== common.hash || head.parentHash !== common.parentHash
      : head.number === number + 1n ? head.parentHash !== common.hash : !await inBaseHistory(clients, common, head, common)) {
      throw new Error("AGENTIC_RPC_DISAGREEMENT");
    }
  }
  return common;
}
