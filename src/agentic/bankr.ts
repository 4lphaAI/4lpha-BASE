import { createHash, randomUUID } from "node:crypto";
import type { Address, Hex } from "viem";
import { BawRunner, type BawResult, type PreparedBaw } from "./baw.js";
import { agenticAddress, type AgenticOrder, type AgenticSession, type AgenticWallet } from "./domain.js";
import { decryptBankrCredential, type AgenticStore } from "./store.js";
import { BANKR_API, BANKR_READ_SPACING_MS, BANKR_READ_WAIT_MS, BANKR_TIMEOUTS_MS, BANKR_WRITE_WAIT_MS, BASE_CHAIN_ID, BASE_PINNED_STOCKS, baseTokenDecimals } from "./base.js";
import { GRID_COLLECT_MAX, GRID_TICK_SPACING, GRID_USDC, SLIPSTREAM_NFPM, decodeGridApprove, decodeGridMulticall, encodeGridApprove, encodeGridMulticall, readGridPool, readGridSlot0,
  readGridPosition, type GridChain, type GridInnerCall, type GridPositionRead } from "./slipstream.js";
import { GRID_DEADLINE_S, GRID_RAILS, gridCloseDisposition, gridCloseOrder, gridExitCalls, gridCollectCall, gridExitFloors, gridMintCall, gridMintPlans, gridShapeOf, gridStepDigest,
  gridTargets, type GridCloseRowPlan, type GridRole, type GridStep } from "./grid.js";
import { buildLendingCall, type LendingRawPlan } from "./lendingProtocol.js";

/**
 * The Bankr adapter that takes the Binance CLI runner's place (CORE-SPEC 3). It answers exactly four commands over
 * `https://api.bankr.bot`, classifies every answer by the one rule of 3.4, and holds only a credential reference until the
 * moment of `fetch` (B1). Writes are spaced by the global queue (8.1, `acquireBankrWriteSlot`), reads by a per-process
 * pacer inside the runner (8.2).
 */

/**
 * CORE-SPEC 3.2: the classification the adapter adds to every result. `cls` is the class of 3.4 (`S1` to `S8` with `S4r`
 * for a swap; the quote, `/wallet/me` and job-probe outcomes for those), `reason` a closed name, `hashHint` a diagnostic
 * hash of an S5 answer only, never a witness (7.3). Kept beside `BawResult` rather than inside `baw.ts`, which this
 * package does not touch; the shape is the spec's.
 */
export type BankrResultMeta = { httpStatus: number | null; cls: string; reason: string; hashHint: Hex | null; answer?: BankrAnswerShape; bareRefusal?: true };
/** Hotfix 2026-12-03: the closed shape of an unrecognized swap answer (S7, S8), so a held order shows what Bankr answered.
 *  Never `message`, the body or anything the request carried (3.2, 11.1): `error` is kept only as letters, spaces and `_ . -`
 *  (no digits, never a `bk_` prefix, so no API key can pass), else "unrecognized"; member names only from a closed list, the
 *  rest counted. Diagnostic only, never a witness. */
export type BankrAnswerShape = { error: string | null; keys: string[] };
const ANSWER_ERROR = /^[A-Za-z][A-Za-z _.-]{0,63}$/u;
const ANSWER_MEMBERS: ReadonlySet<string> = new Set(["success", "hash", "approvalTxHash", "txHash", "transactionHash", "requestId", "error", "errors",
  "message", "code", "details", "detail", "status", "reason", "retryAfter", "amountSold", "amountReceived", "amountSoldRaw", "amountReceivedRaw"]);
export function bankrAnswerShape(value: Record<string, unknown> | null): BankrAnswerShape {
  const error = value?.["error"], names = Object.keys(value ?? {});
  const known = names.filter(name => ANSWER_MEMBERS.has(name)).sort(), other = names.length - known.length;
  return { error: typeof error !== "string" ? null : ANSWER_ERROR.test(error) && !/^bk_/iu.test(error) ? error : "unrecognized",
    keys: other === 0 ? known : [...known, `other:${other}`] };
}
/** LP-SAMPLING-SPEC 2.13, audit R5 Q01: a raw submit's 400 body that can only be a refusal before sending, judged on the values,
 *  not the names: members only `success`, `error`, `message`, `code`; `success` exactly false; every value a scalar; no 64-hex run
 *  anywhere in the text (a hash under any name or inside a sentence); no word of a send in `error` or `message`. */
const BARE_REFUSAL_MEMBERS: ReadonlySet<string> = new Set(["success", "error", "message", "code"]);
const SEND_WORDS = /pending|confirm|timed?\s*-?out|broadcast|submitted|mined|included|receipt|sent|nonce|queued|userop|bundle/iu;
export function bankrBareRefusal(text: string, value: Record<string, unknown>): boolean {
  if (/[0-9a-f]{64}/iu.test(text) || value["success"] !== false) return false;
  return Object.entries(value).every(([name, v]) => BARE_REFUSAL_MEMBERS.has(name)
    && (v === null || typeof v === "boolean" || typeof v === "number" || typeof v === "string" && !SEND_WORDS.test(v)));
}
export type BankrResult = BawResult & { meta?: BankrResultMeta };
export type PreparedBankr = Omit<PreparedBaw, "start"> & { start(): Promise<BankrResult> };

/** CORE-SPEC 3.2: what the Agentic path asks of a runner. `BawRunner` satisfies it with `AgenticSession`, `BankrRunner` with `BankrCredentialRef`. */
export type AgenticRunner<S> = {
  checkBoot(): Promise<void>;
  prepare(args: readonly string[], credential: S): Promise<PreparedBankr>;
  run(args: readonly string[], credential: S): Promise<BankrResult>;
  killChildren(): void;
};

/** CORE-SPEC 4.1: what call sites hand the runner; the second shape only inside the connect handler (4.2). Never the key itself for a row. */
export type BankrCredentialRef = { row: AgenticWallet; masterKey: Buffer } | { connectKey: string };
export function bankrCredentialRef(row: AgenticWallet, masterKey: Buffer): BankrCredentialRef {
  return { row, masterKey };
}

/** CORE-SPEC 3.4, the recognized refusals of S6 (closed list). `hold` is the hold code of 4.6 for the hold kind. */
export type BankrRefusal = { status: number; error: string; name: string; kind: "order" | "credential" | "hold"; hold: string | null };
const refusal = (status: number, error: string, name: string, kind: BankrRefusal["kind"], hold: string | null = null): BankrRefusal => ({ status, error, name, kind, hold });
export const BANKR_REFUSALS: readonly BankrRefusal[] = [
  refusal(400, "simulation_reverted", "BANKR_SIMULATION_REVERTED", "order"),
  // Operator ruling 2026-12-05 ("Release + S6 refusal", LP-SAMPLING-SPEC 2.10): Bankr's pre-send slippage check. An order refusal
  // (S6, nothing sent, no hold code): the order is released and retried after BANKR_HOLD_RETRY_MS, as price_impact_exceeded.
  refusal(400, "slippage_exceeded", "BANKR_SLIPPAGE_EXCEEDED", "order"),
  // Matched only with an `errors` array (`api.yaml:4725-4737`); alert `bankr_invalid_body`, a 4lpha bug.
  refusal(400, "Invalid request body", "BANKR_INVALID_BODY", "order"),
  refusal(401, "Invalid API key", "SESSION_EXPIRED", "credential"),
  refusal(401, "API key required", "BANKR_AUTH_UNEXPECTED", "order"),
  refusal(401, "Authentication required", "BANKR_AUTH_UNEXPECTED", "order"),
  refusal(401, "No wallet associated with API key", "BANKR_AUTH_UNEXPECTED", "order"),
  refusal(404, "Wallet not found", "BANKR_AUTH_UNEXPECTED", "order"),
  refusal(403, "IP address not allowed", "BANKR_IP_NOT_ALLOWED", "hold", "ip-not-allowed"),
  refusal(403, "IP address not allowed for this API key", "BANKR_IP_NOT_ALLOWED", "hold", "ip-not-allowed"),
  refusal(403, "Read-only API key", "BANKR_READ_ONLY", "hold", "read-only-key"),
  refusal(403, "Wallet API access not enabled", "BANKR_WALLET_API_OFF", "hold", "wallet-api"),
  refusal(403, "Wallet paused", "BANKR_WALLET_PAUSED", "hold", "wallet-paused"),
  refusal(403, "region_unverified", "BANKR_REGION_UNVERIFIED", "hold", "region-unverified"),
  refusal(403, "region_blocked", "BANKR_REGION_BLOCKED", "hold", "region-blocked"),
  refusal(403, "daily_limit_exceeded", "BANKR_DAILY_LIMIT", "hold", "daily-limit"),
  refusal(403, "policy_violation", "BANKR_POLICY", "hold", "bankr-refused"),
  refusal(403, "Account suspended", "BANKR_SUSPENDED", "hold", "account-suspended"),
  refusal(403, "token_blocked", "BANKR_TOKEN_BLOCKED", "order"),
  refusal(403, "price_impact_exceeded", "BANKR_PRICE_IMPACT", "order"),
  refusal(403, "fee_beneficiary_sell", "BANKR_FEE_TOKEN", "order"),
];
/** CORE-SPEC 3.4: the Bankr names; `baw.ts` `ERROR_NAMES` is untouched. */
export const BANKR_ERROR_NAMES: ReadonlySet<string> = new Set(BANKR_REFUSALS.map(row => row.name));

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** CORE-SPEC 3.2: a Bankr transaction hash, lowercased. `bawOrderId` rejects 66 characters and is not used. */
export function bankrHash(value: unknown): Hex | null {
  return typeof value === "string" && /^0x[0-9a-fA-F]{64}$/u.test(value) ? value.toLowerCase() as Hex : null;
}

/* ---- Decoding (3.4, X04): the swap answer's decision-bearing members, read from the raw text before any lossy conversion ---- */

const DECISION_MEMBERS: ReadonlySet<string> = new Set(["success", "hash", "approvalTxHash", "txHash", "transactionHash", "requestId", "error",
  "amountSold", "amountReceived", "amountSoldRaw", "amountReceivedRaw"]);

function skipString(text: string, at: number): number {
  for (let i = at + 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "\"") return i + 1;
  }
  return -1;
}
function skipValue(text: string, at: number): number {
  const first = text[at];
  if (first === "\"") return skipString(text, at);
  if (first === "{" || first === "[") {
    let depth = 0;
    for (let i = at; i < text.length; i++) {
      const c = text[i];
      if (c === "\"") { const end = skipString(text, i); if (end < 0) return -1; i = end - 1; }
      else if (c === "{" || c === "[") depth++;
      else if (c === "}" || c === "]") { depth--; if (depth === 0) return i + 1; }
    }
    return -1;
  }
  let i = at;
  while (i < text.length && !",}] \t\n\r".includes(text[i]!)) i++;
  return i === at ? -1 : i;
}
const space = (text: string, at: number): number => { let i = at; while (i < text.length && " \t\n\r".includes(text[i]!)) i++; return i; };

/**
 * Every top-level member of one JSON object, name (after unescaping, so an escaped duplicate is still a duplicate) to the
 * source text of each occurrence. `JSON.parse` keeps only the last of repeated members and turns `1e-400` into `0`, so
 * the decision is made on this, not on the parsed value alone. Null when the text is not one object.
 */
export function bankrTopLevelMembers(text: string): Map<string, string[]> | null {
  const members = new Map<string, string[]>();
  let i = space(text, 0);
  if (text[i] !== "{") return null;
  i = space(text, i + 1);
  if (text[i] === "}") return space(text, i + 1) === text.length ? members : null;
  for (;;) {
    if (text[i] !== "\"") return null;
    const end = skipString(text, i);
    if (end < 0) return null;
    let name: unknown;
    try { name = JSON.parse(text.slice(i, end)); } catch { return null; }
    if (typeof name !== "string") return null;
    i = space(text, end);
    if (text[i] !== ":") return null;
    i = space(text, i + 1);
    const valueEnd = skipValue(text, i);
    if (valueEnd < 0) return null;
    members.set(name, [...members.get(name) ?? [], text.slice(i, valueEnd)]);
    i = space(text, valueEnd);
    if (text[i] === ",") { i = space(text, i + 1); continue; }
    if (text[i] === "}") return space(text, i + 1) === text.length ? members : null;
    return null;
  }
}

/** CORE-SPEC 3.4: a human amount is zero only when its number text denotes exact zero (every mantissa digit `0`: `0`, `-0`, `0.0`, `0e3`). */
export function bankrExactZero(numberText: string): boolean {
  return /^0+$/u.test(numberText.split(/[eE]/u)[0]!.replace(/[-.]/gu, ""));
}

/** CORE-SPEC 3.4, the answer schema: every field optional, each with exactly one JSON type when present. */
function answerSchemaValid(v: Record<string, unknown>): boolean {
  const has = (key: string): boolean => Object.hasOwn(v, key);
  if (has("txHash") || has("transactionHash")) return false;
  if (has("success") && typeof v["success"] !== "boolean") return false;
  if (["hash", "approvalTxHash"].some(key => has(key) && bankrHash(v[key]) === null)) return false;
  if (has("requestId") && v["requestId"] !== null && typeof v["requestId"] !== "string") return false;
  if (has("error") && typeof v["error"] !== "string") return false;
  if (["amountSold", "amountReceived"].some(key => has(key) && !(typeof v[key] === "number" && Number.isFinite(v[key]) && Number(v[key]) >= 0))) return false;
  return !["amountSoldRaw", "amountReceivedRaw"].some(key => has(key) && !(typeof v[key] === "string" && /^\d{1,78}$/u.test(String(v[key]))));
}

export type BankrAnswerClass = { cls: "S3" | "S4" | "S4r" | "S5" | "S6" | "S7" | "S8"; reason: string; refusal: BankrRefusal | null; hashHint: Hex | null;
  value: Record<string, unknown> | null };

/**
 * CORE-SPEC 3.4, the ordered first-match classifier of an HTTP answer (S1 and S2 are decided before an answer exists).
 * `scan` is true for the swap answer (X04: duplicate decision members and exact zero from the raw text); quote answers
 * keep `JSON.parse` (section 18), since none of their classes releases a reservation.
 */
export function classifyBankrAnswer(status: number, text: string, scan: boolean): BankrAnswerClass {
  const out = (cls: BankrAnswerClass["cls"], reason: string, value: Record<string, unknown> | null, hashHint: Hex | null = null,
    found: BankrRefusal | null = null): BankrAnswerClass => ({ cls, reason, refusal: found, hashHint, value });
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return out("S3", "unparseable", null); }
  if (!record(parsed)) return out("S3", "unparseable", null);
  const v = parsed;
  let zero = (key: string): boolean => v[key] === 0;
  if (scan) {
    const members = bankrTopLevelMembers(text);
    if (members === null || [...members].some(([name, texts]) => DECISION_MEMBERS.has(name) && texts.length > 1)) return out("S5", "schema", v);
    zero = key => bankrExactZero(members.get(key)?.[0] ?? "");
  }
  if (!answerSchemaValid(v)) return out("S5", "schema", v);
  const has = (key: string): boolean => Object.hasOwn(v, key);
  const hint = bankrHash(v["hash"]) ?? bankrHash(v["approvalTxHash"]);
  if (status === 200 && v["success"] === true && has("hash")) return out("S4", "accepted", v);
  if (status === 200 && v["success"] === false && has("hash")) return out("S4r", "reverted", v);
  if (status === 200) return out("S5", "a", v, hint);
  if (has("hash") || has("approvalTxHash")) return out("S5", "b", v, hint);
  if (v["success"] === true) return out("S5", "c", v, hint);
  if (typeof v["requestId"] === "string") return out("S5", "d", v, hint);
  if (["amountSold", "amountReceived"].some(key => has(key) && !zero(key))
    || ["amountSoldRaw", "amountReceivedRaw"].some(key => has(key) && v[key] !== "0")) return out("S5", "e", v, hint);
  const found = BANKR_REFUSALS.find(row => row.status === status && row.error === v["error"]
    && (row.name !== "BANKR_INVALID_BODY" || Array.isArray(v["errors"]))) ?? null;
  if (found !== null) return out("S6", found.name, v, null, found);
  if (status === 409) return out("S7", "conflict", v);
  return out("S8", "other", v);
}

/* ---- Commands (3.2, 3.3) ---- */

/** CORE-SPEC 7.1: the canonical request R, `quoteId` only when the quote returned one. */
export type BankrSwapRequest = { amount: string; fromChain: "base"; fromToken: string; idempotencyKey: string; minBuyAmount: string; quoteId?: string;
  slippageBps: number; toChain: "base"; toToken: string };
/** CORE-SPEC 7.1: R serialized with sorted keys and no spaces; `minBuyAmount` is the quote's original string, byte for byte (3.3). */
export function bankrSwapRequest(fields: BankrSwapRequest): string {
  return JSON.stringify(Object.fromEntries(Object.entries(fields).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * CORE-SPEC 7.1: the idempotency key K of an order's one swap, `uuid(sha256("4lpha-bankr-swap-v1:" + orderKey)[0..16])` with
 * the RFC 4122 version nibble 4 and variant `10`. Deterministic from the order key, so no code can build a second key for
 * an order; the executor refuses to send R when the key inside it differs from this one.
 */
export function bankrIdempotencyKey(orderKey: string): string {
  const b = createHash("sha256").update("4lpha-bankr-swap-v1:" + orderKey).digest().subarray(0, 16);
  b[6] = (b[6]! & 0x0f) | 0x40; b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** CORE-SPEC 7.1: `bankr_request_digest = sha256(R)`, hex. */
export function bankrRequestDigest(request: string): string {
  return createHash("sha256").update(request).digest("hex");
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const KEY_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
/** `api.yaml` `SwapExecuteRequest.minBuyAmount`, the pattern Bankr itself states for the value we pass back. */
const MIN_BUY = /^(\d+(\.\d*)?|\.\d+)$/u;

function refused(): never { throw new Error("AGENTIC_COMMAND_REFUSED"); }

/** A human decimal string of a positive amount with at most `places` decimals, in our own form (`agenticUiString`). */
function quantity(value: string, places: number): boolean {
  const match = /^(\d+)(?:\.(\d+))?$/u.exec(value);
  return match !== null && (match[2] ?? "").length <= places && /[1-9]/u.test(value);
}
/** The raw base units of a human decimal with at most `places` decimals, or null. */
function rawOf(value: string, places: number): bigint | null {
  if (!MIN_BUY.test(value)) return null;
  const [whole = "", fraction = ""] = value.split(".");
  return fraction.length > places ? null : BigInt((whole === "" ? "0" : whole) + fraction.padEnd(places, "0"));
}
/** CORE-SPEC 3.3, 5.2: F and T are always USDC and one pinned stock; any other token throws `AGENTIC_TOKEN_UNPINNED` first. */
function pair(from: string, to: string): { fromDecimals: number; toDecimals: number } {
  if (!/^0x[0-9a-fA-F]{40}$/u.test(from) || !/^0x[0-9a-fA-F]{40}$/u.test(to)) refused();
  const fromDecimals = baseTokenDecimals(from), toDecimals = baseTokenDecimals(to);
  if ((fromDecimals === 6) === (toDecimals === 6)) refused();
  return { fromDecimals, toDecimals };
}
function slippage(value: unknown): boolean {
  return Number.isSafeInteger(value) && Number(value) >= 10 && Number(value) <= 2000;
}

/** The validated fields of a canonical request text, or null. The adapter sends R only when re-serializing these gives R back. */
export function bankrSwapFields(text: string): BankrSwapRequest | null {
  let v: unknown;
  try { v = JSON.parse(text); } catch { return null; }
  if (!record(v)) return null;
  const keys = Object.keys(v);
  const required = ["amount", "fromChain", "fromToken", "idempotencyKey", "minBuyAmount", "slippageBps", "toChain", "toToken"];
  if (!required.every(key => keys.includes(key)) || keys.some(key => !required.includes(key) && key !== "quoteId")) return null;
  const { amount, fromChain, fromToken, idempotencyKey, minBuyAmount, quoteId, slippageBps, toChain, toToken } = v;
  if (fromChain !== "base" || toChain !== "base" || typeof fromToken !== "string" || typeof toToken !== "string" || typeof amount !== "string"
    || typeof minBuyAmount !== "string" || typeof idempotencyKey !== "string" || !KEY_UUID.test(idempotencyKey) || !slippage(slippageBps)
    || quoteId !== undefined && (typeof quoteId !== "string" || !UUID.test(quoteId))) return null;
  const { fromDecimals, toDecimals } = pair(fromToken, toToken);
  const minRaw = rawOf(minBuyAmount, toDecimals);
  if (!quantity(amount, fromDecimals) || minRaw === null || minRaw <= 0n) return null;
  return { amount, fromChain, fromToken, idempotencyKey, minBuyAmount, ...(quoteId === undefined ? {} : { quoteId }), slippageBps: Number(slippageBps), toChain, toToken };
}

type BankrCall = { command: string; method: "GET" | "POST"; path: string; body: string | null; read: boolean;
  quote: { from: string; to: string; qty: string; fromDecimals: number; toDecimals: number } | null };

/** The exact flag set of one command: each flag once, nothing else. */
function flags(rest: readonly string[], names: readonly string[]): Record<string, string> {
  if (rest.length !== names.length * 2) refused();
  const out: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 2) {
    const name = rest[i]!, value = rest[i + 1]!;
    if (!names.includes(name) || Object.hasOwn(out, name)) refused();
    out[name] = value;
  }
  return out;
}

/**
 * CORE-SPEC 3.2: the allowlist. Exactly four commands, each with the exact flag set of 3.3, `--chain 8453` wherever a
 * chain is named; anything else throws `AGENTIC_COMMAND_REFUSED` before a request is built, so an unported call site
 * that still passes `--binanceChainId 56` fails closed.
 */
function bankrCall(args: readonly string[]): BankrCall {
  const command = args.slice(0, 2).join(" "), rest = args.slice(2);
  const chain = String(BASE_CHAIN_ID);
  if (command === "wallet status" && rest.length === 0) return { command, method: "GET", path: "/wallet/me", body: null, read: true, quote: null };
  if (command === "agent job-probe" && rest.length === 0) return { command, method: "GET", path: `/agent/job/${randomUUID()}`, body: null, read: true, quote: null };
  if (command === "market-order quote") {
    const f = flags(rest, ["--fromToken", "--toToken", "--fromTokenQty", "--slippageBps", "--chain"]);
    const from = f["--fromToken"]!, to = f["--toToken"]!, qty = f["--fromTokenQty"]!, bps = f["--slippageBps"]!;
    const { fromDecimals, toDecimals } = pair(from, to);
    if (f["--chain"] !== chain || !quantity(qty, fromDecimals) || !/^[1-9]\d{1,3}$/u.test(bps) || !slippage(Number(bps))) refused();
    return { command, method: "POST", path: "/wallet/swap-quote", read: true, quote: { from, to, qty, fromDecimals, toDecimals },
      body: JSON.stringify({ fromChain: "base", fromToken: from, toChain: "base", toToken: to, amount: qty, slippageBps: Number(bps) }) };
  }
  if (command === "market-order swap") {
    const f = flags(rest, ["--request", "--chain"]);
    const request = f["--request"]!;
    const fields = bankrSwapFields(request);
    if (f["--chain"] !== chain || fields === null || bankrSwapRequest(fields) !== request) refused();
    return { command, method: "POST", path: "/wallet/swap", body: request, read: false, quote: null };
  }
  if (command === "wallet submit") {
    // GRID-SPEC 7.3: the raw call of the grid lane, only to the position manager, USDC or a pinned stock (the approves); value 0; the
    // grid adapter's confinement (`bankrGridConfine`) has already checked the target, the NFT set, the grammar and the rebuild.
    const f = flags(rest, ["--to", "--data", "--description", "--chain"]);
    const to = f["--to"]!, data = f["--data"]!, description = f["--description"]!;
    if (f["--chain"] !== chain || !gridTarget(to) || !/^0x(?:[0-9a-f]{2})+$/u.test(data) || !/^[\x20-\x7E]{1,200}$/u.test(description)) refused();
    return { command, method: "POST", path: "/wallet/submit", read: false, quote: null,
      body: JSON.stringify({ transaction: { to, chainId: BASE_CHAIN_ID, value: "0", data }, description, waitForConfirmation: false }) };
  }
  refused();
}
const gridTarget = (to: string): boolean => /^0x[0-9a-f]{40}$/u.test(to)
  && (to === SLIPSTREAM_NFPM || to === GRID_USDC || BASE_PINNED_STOCKS.some(stock => agenticAddress(stock.address) === to));

/**
 * CORE-SPEC 3.3 `market-order quote`: the `SwapQuoteResponse` of `api.yaml:5151-5185` checked against the request. Token
 * addresses compare case-insensitively (an address is one identity whatever its checksum casing). Null when it fails.
 */
function quoteData(v: unknown, q: NonNullable<BankrCall["quote"]>): { toCoinAmount: string; minBuyAmount: string; minBuyRaw: string; quoteId?: string; fromUsd?: number; toUsd?: number } | null {
  if (!record(v) || !record(v["from"]) || !record(v["to"])) return null;
  const from = v["from"], to = v["to"], min = v["minBuyAmount"], quoteId = v["quoteId"];
  if (from["chain"] !== "base" || to["chain"] !== "base" || typeof from["token"] !== "string" || typeof to["token"] !== "string"
    || from["token"].toLowerCase() !== q.from.toLowerCase() || to["token"].toLowerCase() !== q.to.toLowerCase()
    || from["amount"] !== q.qty || from["decimals"] !== q.fromDecimals || to["decimals"] !== q.toDecimals
    || typeof to["amount"] !== "string" || !/^[1-9]\d{0,77}$/u.test(to["amount"]) || typeof min !== "string"
    || quoteId !== undefined && (typeof quoteId !== "string" || !UUID.test(quoteId))) return null;
  const minRaw = rawOf(min, q.toDecimals);
  if (minRaw === null || minRaw <= 0n || minRaw > BigInt(to["amount"])) return null;
  // Phase 2 spec 3.3: the two USD prices Bankr supplied with this answer (`api.yaml:5205-5210`), kept only as a finite positive
  // number and otherwise absent. They never change the class; only the worker's decision quote reads them (age unknown, A12).
  const usd = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
  const fromUsd = usd(v["sellTokenPriceUsd"]), toUsd = usd(v["buyTokenPriceUsd"]);
  return { toCoinAmount: to["amount"], minBuyAmount: min, minBuyRaw: minRaw.toString(), ...(typeof quoteId === "string" ? { quoteId } : {}),
    ...(fromUsd === null ? {} : { fromUsd }), ...(toUsd === null ? {} : { toUsd }) };
}

/** CORE-SPEC 3.3 `wallet status` and the `/wallet/me` precedence of 3.4. */
function walletMe(status: number, text: string): { cls: "U" | "suspended" | "ip-refused" | "ok" | "unreachable"; name: string | null; address: string | null } {
  let v: unknown;
  try { v = JSON.parse(text); } catch { return { cls: "unreachable", name: null, address: null }; }
  const error = record(v) && typeof v["error"] === "string" ? v["error"] : null;
  if (status === 401 && error === "Invalid API key") return { cls: "U", name: "SESSION_EXPIRED", address: null };
  if (status === 403 && error === "Account suspended") return { cls: "suspended", name: "BANKR_SUSPENDED", address: null };
  if (status === 403 && (error === "IP address not allowed" || error === "IP address not allowed for this API key")) return { cls: "ip-refused", name: "BANKR_IP_NOT_ALLOWED", address: null };
  if (status === 200 && record(v) && v["success"] === true && Array.isArray(v["wallets"]) && v["wallets"].every(record) && record(v["ban"])) {
    // Exactly one EVM entry: a Solana wallet beside it is part of the documented shape (`WalletInfo.wallets[].chain`, `api.yaml:4941-4957`).
    const evm = (v["wallets"] as Record<string, unknown>[]).filter(w => w["chain"] === "evm");
    const address = evm.length === 1 && typeof evm[0]!["address"] === "string" ? evm[0]!["address"] : null;
    if (address !== null && /^0x[0-9a-fA-F]{40}$/u.test(address) && !/^0x0{40}$/u.test(address)) {
      if (v["ban"]["banned"] === false) return { cls: "ok", name: null, address: address.toLowerCase() };
      if (v["ban"]["banned"] === true) return { cls: "suspended", name: "BANKR_SUSPENDED", address: null };
    }
  }
  return { cls: "unreachable", name: null, address: null };
}

/** The HTTP outcome of one command, before classification. */
type Outcome = { invoked: boolean; keyPresent: boolean; aborted: boolean; paced: boolean; timedOut: boolean; status: number | null; text: string | null };

/** CORE-SPEC 3.3, 3.4: one classified result per command. Only projected fields leave this function; never a body, header or `message`. */
function bankrResult(call: BankrCall, o: Outcome): BankrResult {
  const meta = (cls: string, reason: string, hashHint: Hex | null = null): BankrResultMeta => ({ httpStatus: o.status, cls, reason, hashHint });
  const sessionPresent = o.keyPresent;
  const early = o.invoked || o.paced ? "S2" : "S1";
  const answered = o.invoked && o.status !== null && o.text !== null;
  if (call.command === "agent job-probe") {
    // 3.3: never a refusal, never a U signal (docs, not measured; L0).
    let agentApi = "unknown";
    if (answered && o.status === 404) agentApi = "on";
    if (answered && o.status === 403) {
      try { const v: unknown = JSON.parse(o.text!); if (record(v) && v["error"] === "Agent API access not enabled") agentApi = "off"; } catch { /* unknown */ }
    }
    return { kind: "ok", data: { agentApi }, sessionPresent, rwaTokens: null, meta: meta(agentApi, answered ? String(o.status) : early) };
  }
  if (call.command === "wallet submit") {
    // GRID-SPEC 7.2 step 7, 7.4: `fetch` never invoked is a proven local non-send (U13); invoked without a full answer is unknown.
    if (!o.invoked) return { kind: "not-started", sessionPresent, meta: meta("not-started", o.aborted ? "aborted" : "credential") };
    if (!answered) return { kind: "no-response", code: o.timedOut ? "timeout" : "no-response", sessionPresent, meta: meta("unknown", o.timedOut ? "timeout" : "network") };
    const g = classifyGridSubmit(o.status!, o.text!);
    if (g.cls === "broadcast") return { kind: "ok", data: { transactionHash: g.hash }, sessionPresent, rwaTokens: null, meta: meta("broadcast", "broadcast") };
    if (g.cls === "not-sent") return { kind: "cli-error", code: 429, name: "BANKR_RATE_LIMITED", orderId: null, sessionPresent, meta: meta("not-sent", "429") };
    if (g.cls === "refused") return { kind: "cli-error", code: o.status!, name: g.row.name, orderId: null, sessionPresent, meta: meta("refused", g.row.name) };
    if (g.cls === "validation") return { kind: "cli-error", code: 400, name: "BANKR_VALIDATION", orderId: null, sessionPresent, meta: meta("validation", "validation") };
    // Hotfix 2026-12-05 (LP-SAMPLING-SPEC 2.13): an unrecognized submit answer keeps its closed shape (status, `error` letters only,
    // member names from the closed list), as the swap's S7/S8 since 2026-12-03, so a held raw call shows what Bankr answered.
    let answer: BankrAnswerShape | undefined;
    let bare = false;
    try { const v: unknown = JSON.parse(o.text!); if (record(v)) { answer = bankrAnswerShape(v); bare = o.status === 400 && bankrBareRefusal(o.text!, v); } } catch { /* the reason already says scan or shape */ }
    return { kind: "no-response", code: "no-response", sessionPresent,
      meta: { ...meta("unknown", g.reason), ...(answer === undefined ? {} : { answer }), ...(bare ? { bareRefusal: true as const } : {}) } };
  }
  if (!answered) {
    const cls = call.command === "market-order swap" ? early : call.command === "wallet status" ? "unreachable" : "AGENTIC_UNREACHABLE";
    const reason = early === "S1" ? (o.aborted ? "aborted" : "credential") : o.paced ? "read-pacer" : o.timedOut ? "timeout" : "network";
    return early === "S1" ? { kind: "not-started", sessionPresent, meta: meta(cls, reason) }
      : { kind: "no-response", code: o.timedOut ? "timeout" : "no-response", sessionPresent, meta: meta(cls, reason) };
  }
  const status = o.status!, text = o.text!;
  if (call.command === "wallet status") {
    const me = walletMe(status, text);
    if (me.cls === "ok") return { kind: "ok", data: { status: "CONNECTED", address: me.address }, sessionPresent, rwaTokens: null, meta: meta("ok", "ok") };
    if (me.name !== null) return { kind: "cli-error", code: status, name: me.name, orderId: null, sessionPresent, meta: meta(me.cls, me.name) };
    return { kind: "no-response", code: "no-response", sessionPresent, meta: meta("unreachable", "unreachable") };
  }
  if (call.command === "market-order quote") {
    if (status === 200) {
      let v: unknown = null;
      try { v = JSON.parse(text); } catch { /* invalid below */ }
      const data = quoteData(v, call.quote!);
      return data === null ? { kind: "no-response", code: "unparseable", sessionPresent, meta: meta("AGENTIC_QUOTE_INVALID", "3.3") }
        : { kind: "ok", data, sessionPresent, rwaTokens: null, meta: meta("ok", "ok") };
    }
    const c = classifyBankrAnswer(status, text, false);
    return c.refusal !== null ? { kind: "cli-error", code: status, name: c.refusal.name, orderId: null, sessionPresent, meta: meta("AGENTIC_QUOTE_REFUSED", c.refusal.name) }
      : { kind: "no-response", code: c.cls === "S3" ? "unparseable" : "no-response", sessionPresent, meta: meta("AGENTIC_UNREACHABLE", c.cls) };
  }
  const c = classifyBankrAnswer(status, text, true);
  if (c.cls === "S4" || c.cls === "S4r") {
    // `kind: "ok"` is not acceptance: `meta.cls` (S4 or S4r) is the authority (3.3), and only these validated fields are kept.
    const v = c.value!;
    const data: Record<string, unknown> = { success: v["success"], hash: bankrHash(v["hash"]) };
    if (Object.hasOwn(v, "approvalTxHash")) data["approvalTxHash"] = bankrHash(v["approvalTxHash"]);
    for (const key of ["amountSoldRaw", "amountReceivedRaw"]) if (Object.hasOwn(v, key)) data[key] = v[key];
    return { kind: "ok", data, sessionPresent, rwaTokens: null, meta: meta(c.cls, c.reason) };
  }
  if (c.refusal !== null) return { kind: "cli-error", code: status, name: c.refusal.name, orderId: null, sessionPresent, meta: meta("S6", c.refusal.name) };
  return { kind: "no-response", code: c.cls === "S3" ? "unparseable" : "no-response", sessionPresent,
    meta: { ...meta(c.cls, c.reason, c.hashHint), ...(c.cls === "S7" || c.cls === "S8" ? { answer: bankrAnswerShape(c.value) } : {}) } };
}

/** The key behind a reference, or null (S1). The format check also keeps anything but a printable key out of the header. */
function bankrKey(credential: BankrCredentialRef): string | null {
  try {
    const key = "connectKey" in credential ? credential.connectKey : decryptBankrCredential(credential.row, credential.masterKey).apiKey;
    return typeof key === "string" && /^bk_[\x21-\x7E]{8,512}$/u.test(key) ? key : null;
  } catch { return null; }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (ms <= 0 || signal.aborted) { resolve(); return; }
    const done = (): void => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * CORE-SPEC 3.2. Extends `BawRunner` only as the interim seam of this package: the Agentic path's `runner: BawRunner`
 * annotations and their `decryptAgenticSession` call sites belong to work packages 4 and 7, which move them to
 * `AgenticRunner<BankrCredentialRef>` and `bankrCredentialRef`. Until then a session (anything but a reference)
 * reaching this runner is never sent: it is S1, `not-started`. Every inherited CLI path is refused.
 */
export class BankrRunner extends BawRunner implements AgenticRunner<BankrCredentialRef> {
  readonly #fetch: typeof fetch;
  readonly #inFlight = new Set<AbortController>();
  /** 8.2: the start time reserved for the next read of this process. */
  #nextReadAt = 0;

  constructor(fetchImpl: typeof fetch = fetch) {
    super("");
    this.#fetch = fetchImpl;
  }

  /** 3.1 R1, R27: configuration only, no network and no CLI. */
  override async checkBoot(): Promise<void> {
    if (typeof this.#fetch !== "function") throw new Error("AGENTIC_BANKR_BOOT");
  }

  /** 3.2: aborts every in-flight request (`instances.ts:66`), including a read still waiting for its pacer slot. */
  override killChildren(): void {
    for (const controller of this.#inFlight) controller.abort();
  }

  override async prepareInDirectory(): Promise<PreparedBaw> { throw new Error("AGENTIC_COMMAND_REFUSED"); }

  /** 3.2: validates the command and flags and holds the reference, not the key; `environment` is inert (`execute.ts:199` stays valid). */
  override async prepare(args: readonly string[], credential: BankrCredentialRef | AgenticSession | null): Promise<PreparedBankr> {
    return this.#prepare(bankrCall(args), credential);
  }

  /** LENDING-SPEC 5: encode a typed call against the immutable pair on this hire's credential. */
  prepareLendingSubmit(plan: LendingRawPlan, credential: { row: AgenticWallet; masterKey: Buffer }): PreparedBankr {
    const { row } = credential, facts = row.hireFacts?.lending;
    if (row.walletAddress === null || facts === undefined || row.hireParams?.settings.tradeMode !== "lending"
      || row.ownerAddress !== row.walletAddress || !["bound", "ending"].includes(row.state)) refused();
    const { to, data } = buildLendingCall(plan, { borrower: facts.borrower, wallet: row.walletAddress });
    return this.#prepare({ command: "wallet submit", method: "POST", path: "/wallet/submit", read: false, quote: null,
      body: JSON.stringify({ transaction: { to, chainId: BASE_CHAIN_ID, value: "0", data },
        description: `4lpha Health Guard ${plan.kind}`, waitForConfirmation: false }) }, credential);
  }

  #prepare(call: BankrCall, credential: BankrCredentialRef | AgenticSession | null): PreparedBankr {
    const controller = new AbortController();
    let started = false;
    return { directory: "", environment: {},
      start: () => {
        if (started) throw new Error("AGENTIC_COMMAND_ALREADY_STARTED");
        started = true;
        return this.#start(call, credential, controller);
      },
      close: async () => { /* nothing to remove: no directory, no child */ },
      cancel: () => { controller.abort(); } };
  }

  override async run(args: readonly string[], credential: BankrCredentialRef | AgenticSession | null): Promise<BankrResult> {
    const command = await this.prepare(args, credential);
    try { return await command.start(); } finally { await command.close(); }
  }

  /**
   * One request: the read pacer (reads only), then the key, decrypted immediately before `fetch` and dropped when the
   * request settles (B1), then `fetch` with `redirect: "error"` and the command's timeout. `fetch` not invoked is S1
   * (`not-started`), except a read the pacer cannot start within 10 s, which is S2 (8.2); invoked without a full answer is S2.
   */
  async #start(call: BankrCall, credential: BankrCredentialRef | AgenticSession | null, controller: AbortController): Promise<BankrResult> {
    const startedAt = Date.now();
    const o: Outcome = { invoked: false, keyPresent: false, aborted: false, paced: false, timedOut: false, status: null, text: null };
    let timer: ReturnType<typeof setTimeout> | undefined;
    this.#inFlight.add(controller);
    try {
      if (call.read) {
        const slot = Math.max(Date.now(), this.#nextReadAt);
        if (slot - Date.now() > BANKR_READ_WAIT_MS) o.paced = true;
        else { this.#nextReadAt = slot + BANKR_READ_SPACING_MS; await delay(slot - Date.now(), controller.signal); }
      }
      const reference = record(credential) && ("connectKey" in credential || "row" in credential) ? credential as BankrCredentialRef : null;
      let key = o.paced || controller.signal.aborted || reference === null ? null : bankrKey(reference);
      o.keyPresent = key !== null;
      if (key !== null && !controller.signal.aborted) {
        const headers: Record<string, string> = { "X-API-Key": key, ...(call.body === null ? {} : { "Content-Type": "application/json" }) };
        key = null;
        timer = setTimeout(() => { o.timedOut = true; controller.abort(); }, BANKR_TIMEOUTS_MS[call.command]);
        o.invoked = true;
        try {
          const response = await this.#fetch(BANKR_API + call.path, { method: call.method, headers, redirect: "error", signal: controller.signal,
            ...(call.body === null ? {} : { body: call.body }) });
          o.status = response.status;
          o.text = await response.text();
        } catch { o.text = null; }
        headers["X-API-Key"] = "";
      }
    } finally { clearTimeout(timer); this.#inFlight.delete(controller); }
    o.aborted = !o.invoked && controller.signal.aborted;
    const result = bankrResult(call, o);
    // 3.2: mirrors baw.ts:226-227. Never a header, body, key, URL query or Bankr `message`; the name is a closed name.
    console.info("bankr-command", call.command, Date.now() - startedAt, result.meta!.cls,
      ...(o.status === null ? [] : [o.status]), ...(result.kind === "cli-error" ? [result.name] : []),
      ...(result.meta!.answer === undefined ? [] : [`error=${JSON.stringify(result.meta!.answer.error)}`, `keys=${result.meta!.answer.keys.join(",")}`]));
    return result;
  }
}

/**
 * CORE-SPEC 8.1: wait for a grant of the global write queue, retrying every 250 ms for at most 15 s on the store's clock.
 * Returns the grant time `g` (database clock) or null, which the caller seals as `BANKR_WRITE_BUSY` (T2).
 */
export async function acquireBankrWriteSlot(store: Pick<AgenticStore, "grantBankrWriteSlot" | "now">,
  sleep: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms))): Promise<number | null> {
  const begin = await store.now();
  for (;;) {
    const granted = await store.grantBankrWriteSlot();
    if (granted !== null) return granted;
    if (await store.now() - begin >= BANKR_WRITE_WAIT_MS) return null;
    await sleep(250);
  }
}

/* ---- The grid's raw submit: the strict scanner and the answer classes (GRID-SPEC 7.4) ---- */

/** One JSON value as written: numbers keep their raw token (W11), objects their members in order. */
export type GridJson = { t: "obj"; members: [string, GridJson][] } | { t: "arr"; items: GridJson[] } | { t: "str"; v: string } | { t: "num"; raw: string } | { t: "lit"; v: boolean | null };
/**
 * 7.4 (U12, V07): the whole answer parsed by a strict scanner that rejects ANY duplicate member name in any object at any depth (names
 * compared after unescaping), before `JSON.parse`, whose last-wins rule hides duplicates. Null for a duplicate or anything not one JSON value.
 */
export function gridStrictJson(text: string): GridJson | null {
  let i = 0;
  const ws = (): void => { while (i < text.length && " \t\n\r".includes(text[i]!)) i++; };
  const str = (): string | null => {
    if (text[i] !== "\"") return null;
    const end = skipString(text, i);
    if (end < 0) return null;
    try { const v: unknown = JSON.parse(text.slice(i, end)); i = end; return typeof v === "string" ? v : null; } catch { return null; }
  };
  const value = (depth: number): GridJson | null => {
    if (depth > 32) return null;
    ws();
    const c = text[i];
    if (c === "{") {
      i++; ws();
      const members: [string, GridJson][] = [], seen = new Set<string>();
      if (text[i] === "}") { i++; return { t: "obj", members }; }
      for (;;) {
        ws();
        const name = str();
        if (name === null || seen.has(name)) return null;
        seen.add(name); ws();
        if (text[i] !== ":") return null;
        i++;
        const v = value(depth + 1);
        if (v === null) return null;
        members.push([name, v]); ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "}") { i++; return { t: "obj", members }; }
        return null;
      }
    }
    if (c === "[") {
      i++; ws();
      const items: GridJson[] = [];
      if (text[i] === "]") { i++; return { t: "arr", items }; }
      for (;;) {
        const v = value(depth + 1);
        if (v === null) return null;
        items.push(v); ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "]") { i++; return { t: "arr", items }; }
        return null;
      }
    }
    if (c === "\"") { const s = str(); return s === null ? null : { t: "str", v: s }; }
    const n = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/u.exec(text.slice(i));
    if (n !== null) { i += n[0].length; return { t: "num", raw: n[0] }; }
    for (const [lit, v] of [["true", true], ["false", false], ["null", null]] as const) if (text.startsWith(lit, i)) { i += lit.length; return { t: "lit", v }; }
    return null;
  };
  const root = value(0);
  ws();
  return root !== null && i === text.length ? root : null;
}
const member = (node: GridJson | undefined, name: string): GridJson | undefined => node?.t === "obj" ? node.members.find(([k]) => k === name)?.[1] : undefined;
const onlyMembers = (node: GridJson, allowed: readonly string[], required: readonly string[]): boolean =>
  node.t === "obj" && node.members.every(([k]) => allowed.includes(k)) && required.every(k => node.members.some(([m]) => m === k));

/** 7.4, the refusal rows: each a 403 with exactly that `error` or `errorCode`, or as stated; `hold` the hold of the row (null: none). */
export type GridRefusal = { status: number; names: readonly string[]; name: string; hold: string | null };
export const GRID_REFUSALS: readonly GridRefusal[] = [
  { status: 401, names: ["Invalid API key"], name: "SESSION_EXPIRED", hold: null },
  { status: 403, names: ["Read-only API key"], name: "BANKR_READ_ONLY", hold: "read-only-key" },
  { status: 403, names: ["Restricted API key"], name: "BANKR_RESTRICTED_KEY", hold: "restricted-key" },
  { status: 403, names: ["Wallet paused"], name: "BANKR_WALLET_PAUSED", hold: "wallet-paused" },
  { status: 403, names: ["region_unverified"], name: "BANKR_REGION_UNVERIFIED", hold: "region-unverified" },
  { status: 403, names: ["region_blocked"], name: "BANKR_REGION_BLOCKED", hold: "region-blocked" },
  // The one documented pair, `error: "MFA required"` with `code: "MFA_REQUIRED"` (`api.yaml:1161-1170`), is this one row.
  { status: 403, names: ["MFA required", "Arbitrary contract calls disabled", "MFA_REQUIRED"], name: "BANKR_CONTRACT_CALLS_OFF", hold: "contract-calls-off" },
  { status: 403, names: ["Wallet API access not enabled"], name: "BANKR_WALLET_API_OFF", hold: "wallet-api" },
  { status: 403, names: ["PER_TX_LIMIT_EXCEEDED", "DAILY_LIMIT_EXCEEDED"], name: "BANKR_DAILY_LIMIT", hold: "daily-limit" },
  { status: 403, names: ["RECIPIENT_NOT_PERMITTED", "RECIPIENT_COOLDOWN"], name: "BANKR_RECIPIENT_REFUSED", hold: "bankr-refused" },
  { status: 403, names: ["PRICING_UNAVAILABLE"], name: "BANKR_PRICING_UNAVAILABLE", hold: null },
  { status: 400, names: ["insufficient_funds_for_gas"], name: "BANKR_GAS_LOW", hold: "gas-low" },
];
export type GridSubmitClass = { cls: "broadcast"; hash: Hex } | { cls: "not-sent" } | { cls: "refused"; row: GridRefusal } | { cls: "validation" } | { cls: "unknown"; reason: string };

/** 7.4 validation (U12, V07, W11): HTTP 400 and exactly `{ error: { type: "VALIDATION_ERROR", message, errors?, details? } }`, typed issues, raw-token integers. */
function gridValidationBody(root: GridJson): boolean {
  if (!onlyMembers(root, ["error"], ["error"])) return false;
  const error = member(root, "error")!;
  if (!onlyMembers(error, ["type", "message", "errors", "details"], ["type", "message"])) return false;
  const type = member(error, "type"), message = member(error, "message");
  if (type?.t !== "str" || type.v !== "VALIDATION_ERROR" || message?.t !== "str") return false;
  for (const key of ["errors", "details"]) {
    const list = member(error, key);
    if (list === undefined) continue;
    if (list.t !== "arr") return false;
    for (const issue of list.items) {
      if (!onlyMembers(issue, ["code", "message", "path"], ["code", "message", "path"])) return false;
      const code = member(issue, "code"), text = member(issue, "message"), path = member(issue, "path");
      if (code?.t !== "str" || text?.t !== "str" || path?.t !== "arr") return false;
      if (!path.items.every(p => p.t === "str" || p.t === "num" && /^-?(?:0|[1-9]\d*)$/u.test(p.raw) && p.raw.replace("-", "").length <= 15)) return false;
    }
  }
  return true;
}
/** 7.4: the one classifier of a `POST /wallet/submit` answer. Every body that matches no class exactly is unknown (held, never resent). */
export function classifyGridSubmit(status: number, text: string): GridSubmitClass {
  const root = gridStrictJson(text);
  if (root === null) return { cls: "unknown", reason: "scan" };
  if (root.t !== "obj") return { cls: "unknown", reason: "shape" };
  const hash = member(root, "transactionHash");
  if (hash !== undefined) return hash.t === "str" && /^0x[0-9a-fA-F]{64}$/u.test(hash.v) ? { cls: "broadcast", hash: hash.v.toLowerCase() as Hex } : { cls: "unknown", reason: "hash" };
  if (status === 429) return { cls: "not-sent" };
  if (status === 400 && gridValidationBody(root)) return { cls: "validation" };
  const discriminators = ["error", "errorCode", "code"].map(k => member(root, k)).filter((v): v is { t: "str"; v: string } => v?.t === "str").map(v => v.v);
  const rows = new Set(GRID_REFUSALS.filter(row => row.status === status && discriminators.some(d => row.names.includes(d))));
  if (rows.size === 1) return { cls: "refused", row: [...rows][0]! };
  return { cls: "unknown", reason: rows.size > 1 ? "two-rows" : "other" };
}

/* ---- The grid adapter's confinement (GRID-SPEC 7.1, T08, U08, V06, W05, X07, Y04, Y05) ---- */

type ConfineDeps = { store: Pick<AgenticStore, "byAgent" | "gridRun" | "gridRungs">; chain: GridChain };
export type GridConfined = { ok: true; to: Address; data: Hex; description: string } | { ok: false; reason: string };
const eq = (a: GridInnerCall, b: GridInnerCall): boolean => encodeGridMulticall([a]) === encodeGridMulticall([b]);

/** The hire's own facts the adapter reads itself: its wallet, its shape and its `open` and `residual` rows (never from the plan). */
async function hireOf(deps: ConfineDeps, agentId: string) {
  const wallet = await deps.store.byAgent(agentId);
  const shape = wallet?.hireParams === null || wallet?.hireParams === undefined ? null : gridShapeOf(wallet.hireParams.settings);
  if (wallet === null || wallet.walletAddress === null || shape === null) return null;
  const rows = (await deps.store.gridRungs(agentId)).filter(r => r.state === "open" || r.state === "residual");
  return { W: wallet.walletAddress, shape, rows, run: await deps.store.gridRun(agentId) };
}

/**
 * 7.1, X06, Y05: the pre-insertion check of a no-call close, and the same comparison an inserted close's preparation makes. `agentId` is the
 * lane's own hire, never taken from the proposal; the hire's `open` and `residual` rows are loaded here and the proposal's id set must equal
 * them exactly (an empty proposal included); every disposition is recomputed from this function's own reads at the pinned hash. Any read
 * failure or disagreement answers false.
 */
export async function checkGridCloseDispositions(deps: ConfineDeps, agentId: string, dispositions: readonly GridCloseRowPlan[], pinnedHash: Hex): Promise<boolean> {
  const hire = await hireOf(deps, agentId);
  if (hire === null) return false;
  const ids = hire.rows.map(r => r.tokenId).sort(), proposed = dispositions.map(d => d.id);
  if (proposed.length !== new Set(proposed).size || ids.length !== proposed.length || [...proposed].sort().some((id, k) => id !== ids[k])) return false;
  if (dispositions.length === 0) return true;
  try {
    const sqrt = (await readGridSlot0(deps.chain, hire.shape.pool, pinnedHash)).sqrtPriceX96;
    for (const d of dispositions) {
      const read = await readGridPosition(deps.chain, BigInt(d.id), pinnedHash);
      const own = gridCloseDisposition(read, hire.W, sqrt);
      if (own.kind !== d.disposition || (own.liquidity?.toString() ?? null) !== d.liquidity || (own.amount0Min?.toString() ?? null) !== d.amount0Min
        || (own.amount1Min?.toString() ?? null) !== d.amount1Min) return false;
    }
    return true;
  } catch { return false; }
}

/**
 * 7.1, 7.2 step 3: what the adapter accepts for `wallet submit`, checked before the claim: the plan's digest, the target, the spender and
 * the authorized amount of an approve, the NFT set read by the adapter itself (a shift's exits are the hire's `open` rows in order, sell
 * first; a close lists every `open` and `residual` row once with the disposition the adapter recomputes from its own reads at the plan's
 * pinned hash), the whole call tuple of every called row derived from those reads (W05), the deadline D derived from the `anchor_hash`
 * header (X07) and required by the decoded grammar only (Y04), the grammar, and the rebuilt encoding byte for byte. Any read failing or any
 * mismatch refuses, and nothing is sent.
 */
export async function bankrGridConfine(deps: ConfineDeps, order: AgenticOrder): Promise<GridConfined> {
  const no = (reason: string): GridConfined => ({ ok: false, reason });
  const step = order.gridStep as GridStep | null | undefined;
  if (step === null || step === undefined || typeof step !== "object" || step.kind !== order.kind || order.gridDigest !== gridStepDigest(step)) return no("plan");
  const hire = await hireOf(deps, order.agentId);
  if (hire === null || hire.W !== order.walletAddress || hire.run === null) return no("hire");
  const { W, shape, run } = hire, description = `4lpha grid ${order.kind} ${order.idempotencyKey}`.slice(0, 200);
  if (step.kind === "grid-approve") {
    const decoded = decodeGridApprove(step.data);
    const authorized = step.purpose === "arm" ? (step.to === GRID_USDC ? run.mBuyRaw : step.to === shape.stock ? run.mSellRaw : null)
      : step.to === GRID_USDC ? run.ceilingUsdcRaw : step.to === shape.stock ? run.ceilingStockRaw : null;
    if (decoded === null || decoded.spender !== SLIPSTREAM_NFPM || step.token !== step.to || authorized === null || decoded.amount.toString() !== authorized
      || step.amount !== authorized || step.deadline !== null || encodeGridApprove(SLIPSTREAM_NFPM, decoded.amount) !== step.data) return no("approve");
    return { ok: true, to: step.to, data: step.data, description };
  }
  if (step.to !== SLIPSTREAM_NFPM) return no("target");
  const calls = decodeGridMulticall(step.data);
  if (calls === null) return no("decode");
  try {
    const header = await deps.chain.headerByHash(step.anchor.hash);
    if (header === null || header.number !== BigInt(step.anchor.block)) return no("anchor");
    const D = Number(header.timestamp) + GRID_DEADLINE_S;
    const bearing = calls.some(c => c.fn === "mint" || c.fn === "decreaseLiquidity");
    if (bearing ? step.deadline !== D || calls.some(c => c.fn !== "collect" && c.deadline !== BigInt(D)) : step.deadline !== null) return no("deadline");
    // Audit M1: a close needs the price only (`slot0`); a mint plan keeps the full read of its build.
    const pool: { sqrtPriceX96: bigint; tick: number } = step.kind === "grid-close" ? await readGridSlot0(deps.chain, shape.pool, step.anchor.hash)
      : await readGridPool(deps.chain, shape.pool, step.anchor.hash, GRID_RAILS.twapWindowSeconds);
    const expected: GridInnerCall[] = [];
    // The mints the plan carries, rebuilt by the one mint planner on the adapter's own pool read: the targets at the pinned tick, the
    // amounts within the run's ceilings (an amount above one is clamped and then differs), the floors from the liquidity of that amount.
    const mintsOf = (mints: readonly { role: GridRole; amount: string }[]): GridInnerCall[] | null => {
      const targets = gridTargets(shape, pool.tick);
      if (targets === null) return null;
      const roles = mints.map(m => m.role);
      if (roles.join() !== ["sell", "buy"].filter(r => roles.includes(r as GridRole)).join() || new Set(roles).size !== roles.length) return null;
      const planned = { buy: BigInt(mints.find(m => m.role === "buy")?.amount ?? "0"), sell: BigInt(mints.find(m => m.role === "sell")?.amount ?? "0") };
      const plans = gridMintPlans({ roles, planned, run, targets, sqrtPriceX96: pool.sqrtPriceX96, sideFloors: { buy: 1n, sell: 1n } });
      if (plans === null || plans.length !== mints.length || plans.some(p => p.amount !== mints.find(m => m.role === p.role)!.amount)) return null;
      return plans.map(p => gridMintCall(p, shape.stock, W, D));
    };
    if (step.kind === "grid-arm") {
      if (run.mBuyRaw === null || run.mSellRaw === null || step.mints.length !== 2 || step.mints[0]!.amount !== run.mSellRaw || step.mints[1]!.amount !== run.mBuyRaw) return no("arm-amounts");
      const mints = mintsOf(step.mints);
      if (mints === null) return no("arm-mints");
      expected.push(...mints);
    } else if (step.kind === "grid-shift") {
      const open = hire.rows.filter(r => r.state === "open").sort((a, b) => a.role === b.role ? 0 : a.role === "sell" ? -1 : 1);
      if (step.exits.length !== open.length || step.exits.some((e, k) => e.id !== open[k]!.tokenId || e.role !== open[k]!.role)) return no("exits");
      for (const r of open) {
        const read = await readGridPosition(deps.chain, BigInt(r.tokenId), step.anchor.hash);
        if (read.kind !== "owned" || read.owner !== W || read.liquidity <= 0n || read.tickLower !== r.tickLower || read.tickUpper !== r.tickUpper) return no("exit-read");
        const floors = gridExitFloors(pool.sqrtPriceX96, r.tickLower, r.tickUpper, read.liquidity);
        if (floors === null) return no("exit-floors");
        expected.push(...gridExitCalls(r.tokenId, read.liquidity, floors.amount0Min, floors.amount1Min, W, D));
      }
      if (step.mints.length === 0) return no("no-mint");
      const mints = mintsOf(step.mints);
      if (mints === null) return no("shift-mints");
      expected.push(...mints);
    } else {
      const ordered = gridCloseOrder(hire.rows);
      if (step.rows.length !== ordered.length || step.rows.some((p, k) => p.id !== ordered[k]!.tokenId)) return no("close-set");
      for (const [k, r] of ordered.entries()) {
        const read: GridPositionRead = await readGridPosition(deps.chain, BigInt(r.tokenId), step.anchor.hash);
        const own = gridCloseDisposition(read, W, pool.sqrtPriceX96), plan = step.rows[k]!;
        if (own.kind !== plan.disposition || (own.liquidity?.toString() ?? null) !== plan.liquidity || (own.amount0Min?.toString() ?? null) !== plan.amount0Min
          || (own.amount1Min?.toString() ?? null) !== plan.amount1Min) return no("close-disposition");
        if (own.kind === "decrease+collect") expected.push(...gridExitCalls(r.tokenId, own.liquidity!, own.amount0Min!, own.amount1Min!, W, D));
        else if (own.kind === "collect") expected.push(gridCollectCall(r.tokenId, W));
      }
      if (expected.length === 0) return no("close-empty");
    }
    // Grammar, by construction of `expected`, and the pairing rule: every decrease is immediately followed by the collect of its id.
    if (calls.length !== expected.length || calls.some((c, k) => !eq(c, expected[k]!))) return no("tuple");
    for (const [k, c] of calls.entries()) {
      if (c.fn === "decreaseLiquidity" && !(calls[k + 1]?.fn === "collect" && (calls[k + 1] as { tokenId: bigint }).tokenId === c.tokenId)) return no("pairing");
      if (c.fn === "collect" && (c.recipient !== W || c.amount0Max !== GRID_COLLECT_MAX || c.amount1Max !== GRID_COLLECT_MAX)) return no("collect");
      if (c.fn === "mint" && (c.token0 !== GRID_USDC || c.token1 !== shape.stock || c.tickSpacing !== GRID_TICK_SPACING || c.recipient !== W || c.sqrtPriceX96 !== 0n)) return no("mint");
    }
    if (encodeGridMulticall(expected) !== step.data) return no("rebuild");
    return { ok: true, to: SLIPSTREAM_NFPM, data: step.data, description };
  } catch { return no("read"); }
}
