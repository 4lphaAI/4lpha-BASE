import { NextRequest, NextResponse } from "next/server";
import { publicOrigin } from "@/lib/exec/public-origin";
import { readAgenticWallet } from "@/lib/exec/agentic-wallet-read";
import { executionOrigin } from "@/lib/exec/execution-origin";
import { BASE_GRID_POOLS } from "@/lib/agenticGrid";
import { LP_MAX_CAPITAL_RAW, LP_MIN_CAPITAL_RAW, parseLpLiquidity, parseLpMarket } from "@/lib/agenticLp";
import { isLendingPlacement, isLendingPreview, lendingAddress, lendingHireId, lendingUint, type LendingPreview } from "@/lib/agenticLending";

const COOKIE = "4lpha_agentic_pairing";
/** CORE-SPEC 4.2: the closed connect failures the plane may answer to `POST /agentic/pairings`. */
const CONNECT_CODES = new Set(["bankr_key_invalid", "bankr_ip_not_allowed", "bankr_suspended", "agentic_not_open", "pairing_verify_failed",
  "wallet_in_use", "wallet_obligations", "pairing_slots_full", "agentic_not_ready"]);
const AGENTIC_STATES = new Set(["waiting", "verified", "paired", "cleaning", "hiring", "bound", "ending", "ended", "failed", "expired"]);
const unavailable = () => NextResponse.json({ data: null, error: { code: "execution_unavailable" } }, { status: 502 });
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/**
 * CORE-SPEC 12.2: the connect answer is rebuilt here from validated values only, so nothing else the plane might send
 * (an echoed key included) reaches the browser, and the pairing cookie is set only from a fully valid success.
 */
function connectAnswer(status: number, envelope: unknown, now: number): { kind: "ok"; pairingId: string; pairingSecret: string; walletAddress: string; state: string; continuationDeadlineMs: number }
  | { kind: "refused"; status: number; code: string } | null {
  if (!isRecord(envelope)) return null;
  if (status === 201 && isRecord(envelope["data"])) {
    const d = envelope["data"];
    const { pairingId, pairingSecret, walletAddress, state, continuationDeadlineMs } = d;
    if (typeof pairingId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(pairingId)) return null;
    if (typeof pairingSecret !== "string" || !/^[0-9a-f]{64}$/u.test(pairingSecret)) return null;
    if (typeof walletAddress !== "string" || !/^0x[0-9a-f]{40}$/u.test(walletAddress) || /^0x0{40}$/u.test(walletAddress)) return null;
    if (typeof state !== "string" || !AGENTIC_STATES.has(state)) return null;
    if (typeof continuationDeadlineMs !== "number" || !Number.isSafeInteger(continuationDeadlineMs) || continuationDeadlineMs < now || continuationDeadlineMs > now + 1_860_000) return null;
    return { kind: "ok", pairingId, pairingSecret, walletAddress, state, continuationDeadlineMs };
  }
  // A refusal is accepted only as exactly `{ data: null, error: { code } }` with a 4xx status and a code of the closed set.
  const error = envelope["error"];
  if (status >= 400 && status < 500 && Object.keys(envelope).length === 2 && envelope["data"] === null && isRecord(error) && Object.keys(error).length === 1
    && typeof error["code"] === "string" && CONNECT_CODES.has(error["code"])) return { kind: "refused", status, code: error["code"] };
  return null;
}
/**
 * OWNER-SPEC 4.2: the owner door. One cookie per wallet at the owner path; the connected wallets are the valid owner
 * cookies in ascending name order, the first 5. Every answer is rebuilt from validated values; a refusal passes only as
 * exactly the error envelope with a status and code pair the plane matrix (4.1) lists for that route; anything else is
 * 502 and changes no cookie. The plane authenticates every token (3.5); the BFF only picks the cookie of the path's W.
 */
const OWNER_PREFIX = "4lpha_base_owner_", OWNER_PATH = "/api/agentic/owner", OWNER_WALLETS_MAX = 5;
const OWNER_NAME = /^4lpha_base_owner_[0-9a-f]{40}$/u, OWNER_VALUE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.[0-9a-f]{64}$/u;
const OWNER_PAUSE = ["400 invalid_body", "401 owner_unauthorized", "409 owner_hire_changed", "409 owner_agent_not_running", "409 agentic_unavailable"];
const OWNER_REFUSALS: Readonly<Record<string, ReadonlySet<string>>> = {
  create: new Set(["400 invalid_body", "409 bankr_key_invalid", "409 bankr_ip_not_allowed", "409 bankr_suspended", "409 pairing_verify_failed", "409 agentic_not_ready", "409 owner_wallets_full", "409 agentic_unavailable"]),
  session: new Set(["401 owner_unauthorized", "409 agentic_unavailable"]), pause: new Set(OWNER_PAUSE), resume: new Set([...OWNER_PAUSE, "403 owner_proof_stale"]),
  remove: new Set([...OWNER_PAUSE, "403 owner_proof_stale", "409 owner_busy"]), "lending/continue": new Set([...OWNER_PAUSE, "403 owner_proof_stale", "409 owner_busy"]), disconnect: new Set(["400 invalid_body", "401 owner_unauthorized", "409 agentic_unavailable"]) };
/** `grid` (GRID-INTERFACE addendum A4): forwarded only when the plane sends it, as a boolean; an Entry without it stays without it. */
type OwnerEntry = { walletAddress: string; expiresAtMs: number; freshUntilMs: number; agent: null | { hire: string; name: string | null; state: string; paused: boolean; ai: boolean; grid?: boolean; lp?: boolean; lending?: boolean } };
type OwnerAnswer = { status: number; body: unknown; set?: { name: string; value: string }; expire?: readonly string[] };
type Upstream = { status: number; envelope: unknown } | null;
/** "other": a method no owner route lists (HEAD, OPTIONS, PUT, PATCH, DELETE); it reaches only the owner namespace. */
type Method = "GET" | "POST" | "PATCH" | "other";
const ownerError = (status: number, code: string): OwnerAnswer => ({ status, body: { data: null, error: { code } } });
const safeMs = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);
function ownerTimes(d: Record<string, unknown>, now: number): { expiresAtMs: number; freshUntilMs: number } | null {
  const { expiresAtMs, freshUntilMs } = d;
  return safeMs(expiresAtMs) && safeMs(freshUntilMs) && expiresAtMs - freshUntilMs === 84_600_000 && expiresAtMs > now - 60_000 ? { expiresAtMs, freshUntilMs } : null;
}
function ownerEntry(up: Upstream, wallet: string, now: number): OwnerEntry | null {
  const d = up !== null && up.status === 200 && isRecord(up.envelope) ? up.envelope["data"] : undefined;
  if (!isRecord(d) || d["walletAddress"] !== wallet || /^0x0{40}$/u.test(wallet)) return null;
  const times = ownerTimes(d, now), a = d["agent"];
  if (times === null || a !== null && !isRecord(a)) return null;
  if (a === null) return { walletAddress: wallet, ...times, agent: null };
  const { hire, name, state, paused, ai, grid, lp, lending } = a;
  if (typeof hire !== "string" || !/^agentic-[0-9a-f]{20}$/u.test(hire) || !(name === null || typeof name === "string" && name.length <= 200)
    || typeof state !== "string" || !["bound", "ending", "ended"].includes(state) || typeof paused !== "boolean" || typeof ai !== "boolean"
    || grid !== undefined && typeof grid !== "boolean" || lp !== undefined && typeof lp !== "boolean" || lending !== undefined && typeof lending !== "boolean") return null;
  return { walletAddress: wallet, ...times, agent: { hire, name, state, paused, ai, ...(typeof grid === "boolean" ? { grid } : {}), ...(typeof lp === "boolean" ? { lp } : {}), ...(typeof lending === "boolean" ? { lending } : {}) } };
}
function ownerRefusal(route: string, up: Upstream): { status: number; code: string } | null {
  if (up === null || !isRecord(up.envelope)) return null;
  const e = up.envelope, error = e["error"];
  return Object.keys(e).length === 2 && e["data"] === null && isRecord(error) && Object.keys(error).length === 1 && typeof error["code"] === "string"
    && OWNER_REFUSALS[route]?.has(up.status + " " + error["code"]) === true ? { status: up.status, code: error["code"] } : null;
}
/** One upstream call: `redirect: "error"`, only the permitted headers, never a browser cookie, `x-agentic-pairing` or an inbound owner header. */
async function ownerFetch(request: NextRequest, path: string, body: string | undefined, extra: Readonly<Record<string, string>>, method = body === undefined ? "GET" : "POST"): Promise<Upstream> {
  try {
    const configured = process.env["EXECUTION_URL"]?.trim(), token = process.env["EXECUTION_API_TOKEN"]?.trim();
    const url = configured ? executionOrigin(configured) : null;
    if (!url || !token) return null;
    const upstream = await fetch(url + "/agentic/" + path, { method, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { accept: "application/json", "x-exec-token": token, ...(body === undefined ? {} : { "content-type": "application/json", origin: publicOrigin(request) }), ...extra }, ...(body === undefined ? {} : { body }) });
    return { status: upstream.status, envelope: JSON.parse(await upstream.text()) as unknown };
  } catch { return null; }
}
async function ownerAnswer(request: NextRequest, path: string, method: Method, connected: readonly { wallet: string; name: string; token: string }[]): Promise<OwnerAnswer> {
  const create = method === "POST" && path === "owner/sessions", list = method === "GET" && path === "owner/sessions";
  const action = method === "POST" ? /^owner\/wallets\/(0x[0-9a-f]{40})\/(pause|resume|remove|disconnect|lending\/continue)$/u.exec(path) : null;
  const placement = method === "other" ? null : LENDING_OWNER_PLACEMENT_PATH.exec(path);
  if (!create && !list && action === null && placement === null) return ownerError(404, "not_found");
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
  if (create ? limited("start:" + ip, 5, 600_000) : method === "GET" ? limited("owner-read:" + ip, 60, 60_000) : limited("owner:" + ip, 10, 60_000)) return ownerError(429, "rate_limited");
  if ((method === "POST" || method === "PATCH") && (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json" || request.headers.get("origin") !== publicOrigin(request))) return ownerError(403, "forbidden");
  if (placement?.[1] !== undefined && method !== "other") {
    const wallet = placement[1];
    if (method !== "GET" && process.env.NEXT_PUBLIC_AGENTIC_LENDING_ENABLED !== "true") return ownerError(404, "not_found");
    const k = connected.find(entry => entry.wallet === wallet);
    if (k === undefined) return ownerError(401, "owner_unauthorized");
    const query = request.nextUrl.searchParams;
    let hire: unknown, body: string | undefined;
    if (method === "GET") {
      hire = query.get("hire");
      if (query.size !== 1 || !lendingHireId(hire)) return ownerError(400, "invalid_query");
    } else {
      if (query.size !== 0) return ownerError(400, "invalid_query");
      body = await request.text();
      if (Buffer.byteLength(body) > 1024) return ownerError(413, "invalid_body");
      const value = lendingMutation(body, method, true);
      if (value === null || !lendingHireId(value.hire)) return ownerError(400, "invalid_body");
      hire = value.hire;
    }
    if (!lendingHireId(hire)) return ownerError(400, "invalid_body");
    const target = method === "GET" ? `${path}?${new URLSearchParams({ hire })}` : path;
    const up = await ownerFetch(request, target, body, { "x-agentic-owner": k.token }, method);
    if (up === null || !isRecord(up.envelope)) return ownerError(502, "execution_unavailable");
    if (up.status === 200) {
      const data = lendingPlacementData(up.envelope.data, wallet, hire);
      return data === null ? ownerError(502, "execution_unavailable") : { status: 200, body: { data } };
    }
    const code = lendingError(up.envelope);
    if (code === null) return ownerError(502, "execution_unavailable");
    return { ...ownerError(up.status, code), ...(up.status === 401 && code === "owner_unauthorized" ? { expire: [k.name] } : {}) };
  }
  if (list) {
    // This row replaces the single-request 502 rule per wallet: a valid 200 is listed, a validated 401 prunes, anything else is `unavailable`.
    const reads = await Promise.all(connected.map(k => ownerFetch(request, "owner/wallets/" + k.wallet + "/session", undefined, { "x-agentic-owner": k.token })));
    const wallets: OwnerEntry[] = [], unavailable: string[] = [], expire: string[] = [];
    reads.forEach((up, i) => {
      const k = connected[i]!, entry = ownerEntry(up, k.wallet, Date.now());
      if (entry !== null) wallets.push(entry); else if (ownerRefusal("session", up)?.code === "owner_unauthorized") expire.push(k.name); else unavailable.push(k.wallet);
    });
    return { status: 200, body: { data: { wallets, unavailable } }, expire };
  }
  const body = await request.text();
  if (Buffer.byteLength(body) > 16_384) return ownerError(413, "invalid_body");
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return ownerError(400, "invalid_body"); }
  if (create) {
    if (!isRecord(parsed) || Object.keys(parsed).length !== 1 || typeof parsed["apiKey"] !== "string" || !/^bk_[\x21-\x7E]{8,512}$/u.test(parsed["apiKey"])) return ownerError(400, "invalid_body");
    // V06: only at 5 connected wallets, built here from those 5; an inbound copy is never read.
    const up = await ownerFetch(request, "owner/sessions", body, connected.length === OWNER_WALLETS_MAX ? { "x-agentic-owner-only": connected.map(k => k.wallet).join(",") } : {});
    const d = up !== null && up.status === 201 && isRecord(up.envelope) ? up.envelope["data"] : undefined;
    if (isRecord(d)) {
      const { sessionId, sessionSecret, walletAddress } = d, now = Date.now(), times = ownerTimes(d, now), value = String(sessionId) + "." + String(sessionSecret);
      if (typeof sessionId === "string" && typeof sessionSecret === "string" && OWNER_VALUE.test(value) && typeof walletAddress === "string" && /^0x[0-9a-f]{40}$/u.test(walletAddress)
        && !/^0x0{40}$/u.test(walletAddress) && times !== null && times.freshUntilMs <= now + 1_860_000) {
        return { status: 201, body: { data: { walletAddress, ...times } }, set: { name: OWNER_PREFIX + walletAddress.slice(2), value } };
      }
    }
    const refused = ownerRefusal("create", up);
    return refused === null ? ownerError(502, "execution_unavailable") : ownerError(refused.status, refused.code);
  }
  const [, wallet, verb] = action!;
  const hire = isRecord(parsed) && Object.keys(parsed).length === 1 && typeof parsed["hire"] === "string" && /^agentic-[0-9a-f]{20}$/u.test(parsed["hire"]) ? parsed["hire"] : null;
  if (verb === "disconnect" ? !isRecord(parsed) || Object.keys(parsed).length !== 0 : hire === null) return ownerError(400, "invalid_body");
  const k = connected.find(c => c.wallet === wallet);
  if (k === undefined) return ownerError(401, "owner_unauthorized");
  const up = await ownerFetch(request, path, verb === "disconnect" ? "{}" : JSON.stringify({ hire }), { "x-agentic-owner": k.token });
  if (verb === "disconnect") {
    const d = up !== null && up.status === 200 && isRecord(up.envelope) ? up.envelope["data"] : undefined;
    if (isRecord(d) && d["walletAddress"] === wallet && !/^0x0{40}$/u.test(wallet!) && d["disconnected"] === true) return { status: 200, body: { data: { walletAddress: wallet, disconnected: true } }, expire: [k.name] };
  } else {
    const entry = ownerEntry(up, wallet!, Date.now());
    if (entry !== null) return { status: 200, body: { data: entry } };
  }
  const refused = ownerRefusal(verb!, up);
  if (refused === null) return ownerError(502, "execution_unavailable");
  // Pruning: only a validated `401 owner_unauthorized` deletes the cookie of the wallet this request named.
  return { ...ownerError(refused.status, refused.code), ...(refused.code === "owner_unauthorized" ? { expire: [k.name] } : {}) };
}
async function owner(request: NextRequest, path: string, method: Method): Promise<NextResponse> {
  const named = request.cookies.getAll().filter(c => c.name.startsWith(OWNER_PREFIX)).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const connected = named.filter(c => OWNER_NAME.test(c.name) && OWNER_VALUE.test(c.value)).slice(0, OWNER_WALLETS_MAX)
    .map(c => ({ wallet: "0x" + c.name.slice(OWNER_PREFIX.length), name: c.name, token: c.value }));
  let answer: OwnerAnswer;
  try { answer = await ownerAnswer(request, path, method, connected); } catch { answer = ownerError(502, "execution_unavailable"); }
  const response = NextResponse.json(answer.body, { status: answer.status, headers: { "cache-control": "private, no-store" } });
  const expire = (name: string) => response.cookies.set(name, "", { httpOnly: true, secure: true, sameSite: "strict", path: OWNER_PATH, expires: new Date(0) });
  // Local cleanup, on every owner response: a malformed owner-named cookie and any valid one after the first 5; never the name a validated create sets.
  for (const c of named) if (!connected.some(k => k.name === c.name) && c.name !== answer.set?.name) expire(c.name);
  for (const name of answer.expire ?? []) expire(name);
  if (answer.set !== undefined) response.cookies.set(answer.set.name, answer.set.value, { httpOnly: true, secure: true, sameSite: "strict", path: OWNER_PATH });
  return response;
}
const requests = new Map<string, { start: number; count: number }>();
function limited(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  for (const [k, row] of requests) if (now - row.start >= 600_000) requests.delete(k);
  let row = requests.get(key); if (row === undefined || now - row.start >= windowMs) { row = { start: now, count: 0 }; requests.set(key, row); }
  row.count += 1; return row.count > limit;
}
/** `GET /agentic/grid/pools` upstream with only `accept` and the exec token, `redirect: "error"`; the answer is passed through. */
async function gridPools(request: NextRequest): Promise<NextResponse> {
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
  if (limited("grid-pools:" + ip, 60, 60_000)) return NextResponse.json({ data: null, error: { code: "rate_limited" } }, { status: 429 });
  try {
    const configured = process.env["EXECUTION_URL"]?.trim(), token = process.env["EXECUTION_API_TOKEN"]?.trim();
    const url = configured ? executionOrigin(configured) : null;
    if (!url || !token) throw new Error();
    const upstream = await fetch(url + "/agentic/grid/pools", { method: "GET", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { accept: "application/json", "x-exec-token": token } });
    const envelope = JSON.parse(await upstream.text()) as unknown;
    return NextResponse.json(envelope, { status: upstream.status, headers: { "cache-control": "private, no-store" } });
  } catch { return unavailable(); }
}
/** Operator hotfix 2026-12-02: the marketplace's Running tab. `GET /agentic/running` upstream as `grid/pools` is; the answer is
    rebuilt from validated rows only (wallet, name, kind, paused, start), at most 60. */
const RUNNING_KINDS = new Set(["schedule", "dca", "portfolio", "ai", "grid", "lp", "lending", "trading"]);
type RunningAgentRow = { walletAddress: string; name: string | null; kind: string; paused: boolean; startedAtMs: number | null };
function runningRows(envelope: unknown): RunningAgentRow[] | null {
  const data = isRecord(envelope) && isRecord(envelope["data"]) ? envelope["data"]["agents"] : undefined;
  if (!Array.isArray(data)) return null;
  const rows: RunningAgentRow[] = [];
  for (const row of data.slice(0, 60)) {
    if (!isRecord(row)) continue;
    const { walletAddress, name, kind, paused, startedAtMs } = row;
    if (typeof walletAddress !== "string" || !/^0x[0-9a-f]{40}$/u.test(walletAddress) || typeof kind !== "string" || !RUNNING_KINDS.has(kind) || typeof paused !== "boolean"
      || !(name === null || typeof name === "string" && name.length <= 200) || !(startedAtMs === null || safeMs(startedAtMs))) continue;
    rows.push({ walletAddress, name, kind, paused, startedAtMs });
  }
  return rows;
}
async function runningAgents(request: NextRequest): Promise<NextResponse> {
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
  if (limited("running:" + ip, 60, 60_000)) return NextResponse.json({ data: null, error: { code: "rate_limited" } }, { status: 429 });
  try {
    const configured = process.env["EXECUTION_URL"]?.trim(), token = process.env["EXECUTION_API_TOKEN"]?.trim();
    const url = configured ? executionOrigin(configured) : null;
    if (!url || !token) throw new Error();
    const upstream = await fetch(url + "/agentic/running", { method: "GET", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { accept: "application/json", "x-exec-token": token } });
    const rows = upstream.status === 200 ? runningRows(JSON.parse(await upstream.text()) as unknown) : null;
    if (rows === null) throw new Error();
    return NextResponse.json({ data: { agents: rows } }, { headers: { "cache-control": "private, no-store" } });
  } catch { return unavailable(); }
}
/** GRID-DETAIL-HOTFIX H4: `GET /agentic/grid/ohlcv` upstream as `grid/pools` is, with only the two checked query values forwarded. */
async function gridOhlcv(request: NextRequest): Promise<NextResponse> {
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
  if (limited("grid-ohlcv:" + ip, 60, 60_000)) return NextResponse.json({ data: null, error: { code: "rate_limited" } }, { status: 429 });
  const pool = request.nextUrl.searchParams.get("pool") ?? "", interval = request.nextUrl.searchParams.get("interval") ?? "";
  if (!/^0x[0-9a-fA-F]{40}$/u.test(pool) || !["1m", "5m", "15m", "1h"].includes(interval)) return NextResponse.json({ data: null, error: { code: "invalid_query" } }, { status: 400 });
  try {
    const configured = process.env["EXECUTION_URL"]?.trim(), token = process.env["EXECUTION_API_TOKEN"]?.trim();
    const url = configured ? executionOrigin(configured) : null;
    if (!url || !token) throw new Error();
    const query = new URLSearchParams({ pool: pool.toLowerCase(), interval });
    const upstream = await fetch(url + "/agentic/grid/ohlcv?" + query.toString(), { method: "GET", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { accept: "application/json", "x-exec-token": token } });
    const envelope = JSON.parse(await upstream.text()) as unknown;
    return NextResponse.json(envelope, { status: upstream.status, headers: { "cache-control": "private, no-store" } });
  } catch { return unavailable(); }
}
async function lpMarket(request: NextRequest): Promise<NextResponse> {
  const reject = (status: number, code: string) => NextResponse.json({ data: null, error: { code } }, { status, headers: { "cache-control": "private, no-store" } });
  if (process.env.NEXT_PUBLIC_AGENTIC_LP_ENABLED !== "true") return reject(404, "not_found");
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
  if (limited("lp-market:" + ip, 60, 60_000)) return reject(429, "rate_limited");
  const params = request.nextUrl.searchParams;
  const stock = params.get("stock")?.toLowerCase() ?? "";
  if (!Object.hasOwn(BASE_GRID_POOLS, stock)) return reject(400, "invalid_query");
  const query = new URLSearchParams({ stock });
  const sized = params.size !== 1;
  if (sized) {
    const lower = params.get("lowerTick") ?? "", upper = params.get("upperTick") ?? "", capital = params.get("capitalRaw") ?? "";
    if (params.size !== 4 || !/^-?\d{1,6}$/u.test(lower) || !/^-?\d{1,6}$/u.test(upper) || !/^[1-9]\d{0,65}$/u.test(capital)
      || BigInt(capital) < LP_MIN_CAPITAL_RAW || BigInt(capital) > LP_MAX_CAPITAL_RAW) return reject(400, "invalid_query");
    query.set("lowerTick", lower);
    query.set("upperTick", upper);
    query.set("capitalRaw", capital);
  }
  try {
    const configured = process.env["EXECUTION_URL"]?.trim(), token = process.env["EXECUTION_API_TOKEN"]?.trim();
    const url = configured ? executionOrigin(configured) : null;
    if (!url || !token) return unavailable();
    const upstream = await fetch(url + "/agentic/lp/market?" + query.toString(), { method: "GET", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { accept: "application/json", "x-exec-token": token } });
    if (!upstream.ok) return reject(upstream.status === 404 ? 404 : 503, "lp_market_unavailable");
    const data = parseLpMarket(await upstream.json(), stock, sized);
    return data === null ? unavailable() : NextResponse.json({ data }, { headers: { "cache-control": "private, no-store" } });
  } catch { return unavailable(); }
}
async function lpLiquidity(request: NextRequest): Promise<NextResponse> {
  const reject = (status: number, code: string) => NextResponse.json({ data: null, error: { code } }, { status, headers: { "cache-control": "private, no-store" } });
  if (process.env.NEXT_PUBLIC_AGENTIC_LP_ENABLED !== "true") return reject(404, "not_found");
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
  if (limited("lp-liquidity:" + ip, 20, 60_000)) return reject(429, "rate_limited");
  const params = request.nextUrl.searchParams;
  const address = params.get("address")?.toLowerCase() ?? "", window = params.get("window") ?? "";
  if (params.size !== 2 || !Object.values(BASE_GRID_POOLS).includes(address) || !["30", "60", "120", "250", "500", "1000"].includes(window)) return reject(400, "invalid_query");
  try {
    const configured = process.env["EXECUTION_URL"]?.trim(), token = process.env["EXECUTION_API_TOKEN"]?.trim();
    const url = configured ? executionOrigin(configured) : null;
    if (!url || !token) return unavailable();
    const query = new URLSearchParams({ address, window });
    const upstream = await fetch(url + "/agentic/lp/liquidity?" + query.toString(), { method: "GET", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { accept: "application/json", "x-exec-token": token } });
    if (!upstream.ok) return reject(upstream.status === 404 ? 404 : 503, "lp_liquidity_unavailable");
    const data = parseLpLiquidity(await upstream.json(), address, Number(window));
    return data === null ? unavailable() : NextResponse.json({ data }, { headers: { "cache-control": "private, no-store" } });
  } catch { return unavailable(); }
}
const LENDING_PLACEMENT_PATH = /^lending\/placement\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/u;
const LENDING_OWNER_PLACEMENT_PATH = /^owner\/wallets\/(0x[0-9a-f]{40})\/lending\/placement$/u;
const LENDING_ERRORS = new Set(["not_found", "invalid_body", "invalid_query", "unauthorized", "owner_unauthorized", "owner_proof_stale", "owner_hire_changed",
  "owner_agent_not_running", "agentic_unavailable", "agentic_wallet_busy", "agentic_wallet_unsettled", "lending-disabled", "lending-wallet-pair", "lending-head-unavailable",
  "lending-position-unsupported", "lending-giver-disabled", "lending-usdc-low", "lending-gas-low", "lending-existing-exposure", "lending-vault-unavailable", "lending-bankr-refused",
  "lending-placement-changed", "lending-hire-unavailable", "lending-placement-expired"]);

function lendingMutation(body: string, method: "POST" | "PATCH", owner: boolean): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(body);
    if (!isRecord(value) || Object.keys(value).length !== (owner ? 3 : 2) || typeof value.settingsVersion !== "number" || !Number.isSafeInteger(value.settingsVersion)
      || value.settingsVersion < 1 || (method === "POST" ? value.lendingRepayAcknowledged !== true : !lendingUint(value.lendingMaxRepayUsdcRaw) || value.lendingMaxRepayUsdcRaw === "0")) return null;
    return value;
  } catch { return null; }
}

function lendingError(envelope: Record<string, unknown>): string | null {
  const error = envelope.error;
  return envelope.data === null && isRecord(error) && typeof error.code === "string" && LENDING_ERRORS.has(error.code) ? error.code : null;
}

function lendingPreviewData({ borrower, observationBlock, observationBlockHash, observationAt, collaterals, debtUsdcRaw, healthFactor, giverEnabled, supported, reason, firstRescueGasWei, additionalRescueGasWei }: LendingPreview) {
  return { borrower, observationBlock, observationBlockHash, observationAt, collaterals: collaterals.map(({ address, symbol, amountRaw, decimals }) => ({ address, symbol, amountRaw, decimals })),
    debtUsdcRaw, healthFactor, giverEnabled, supported, reason, ...(firstRescueGasWei === undefined ? {} : { firstRescueGasWei, additionalRescueGasWei }) };
}

function lendingPlacementData(data: unknown, wallet?: string, expectedHire?: string) {
  if (!isRecord(data) || !lendingAddress(data.wallet) || !lendingAddress(data.borrower) || !isLendingPlacement(data, wallet ?? data.wallet, data.borrower)
    || expectedHire !== undefined && data.hire !== expectedHire) return null;
  const { borrower, budgetUsdcRaw, settings, phase, placed, snapshot, hire, continuationDeadlineMs, hireEndMs } = data;
  const { version, liquidBps, triggerHf, targetHf, maxRepayUsdcRaw, cooldownSeconds, rescueCount } = settings;
  return { wallet: data.wallet, borrower, budgetUsdcRaw, settings: { version, liquidBps, triggerHf, targetHf, maxRepayUsdcRaw, cooldownSeconds, rescueCount },
    phase, placed, snapshot: snapshot === null ? null : lendingPreviewData(snapshot), ...(hire === undefined ? {} : { hire }),
    ...(continuationDeadlineMs === undefined ? {} : { continuationDeadlineMs }), ...(hireEndMs === undefined ? {} : { hireEndMs }) };
}

async function lendingRequest(request: NextRequest, path: string, method: "GET" | "POST" | "PATCH", pairingId?: string): Promise<NextResponse> {
  const json = (status: number, data: unknown, code?: string) => NextResponse.json({ data, ...(code === undefined ? {} : { error: { code } }) },
    { status, headers: { "cache-control": "private, no-store" } });
  if (process.env.NEXT_PUBLIC_AGENTIC_LENDING_ENABLED !== "true" && (pairingId === undefined || method !== "GET")) return json(404, null, "not_found");
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
  if (limited(`lending-${pairingId === undefined ? "preview" : method}:${ip}`, method === "GET" ? 60 : 10, 60_000)) return json(429, null, "rate_limited");
  const params = request.nextUrl.searchParams;
  const borrower = params.get("borrower");
  const credential = pairingId === undefined ? undefined : request.cookies.get(COOKIE)?.value;
  if (pairingId === undefined ? params.size !== 1 || !lendingAddress(borrower) : params.size !== 0) return json(400, null, "invalid_query");
  if (pairingId !== undefined && (credential === undefined || !/^[0-9a-f-]{36}\.[0-9a-f]{64}$/u.test(credential) || !credential.startsWith(pairingId + "."))) return json(401, null, "unauthorized");
  let body: string | undefined;
  if (method !== "GET") {
    if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json" || request.headers.get("origin") !== publicOrigin(request)) return json(403, null, "forbidden");
    try {
      body = await request.text();
      if (Buffer.byteLength(body) > 1024) return json(413, null, "invalid_body");
      if (lendingMutation(body, method, false) === null) return json(400, null, "invalid_body");
    } catch { return json(400, null, "invalid_body"); }
  }
  try {
    const configured = process.env["EXECUTION_URL"]?.trim(), token = process.env["EXECUTION_API_TOKEN"]?.trim();
    const url = configured ? executionOrigin(configured) : null;
    if (!url || !token) return unavailable();
    const query = borrower === null ? "" : "?" + new URLSearchParams({ borrower: borrower.toLowerCase() });
    const upstream = await fetch(url + "/agentic/" + path + query, { method, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { accept: "application/json", "x-exec-token": token, ...(credential === undefined ? {} : { "x-agentic-pairing": credential }),
        ...(body === undefined ? {} : { "content-type": "application/json", origin: publicOrigin(request) }) }, ...(body === undefined ? {} : { body }) });
    const envelope: unknown = await upstream.json();
    if (!isRecord(envelope)) return unavailable();
    if (!upstream.ok) {
      const code = lendingError(envelope);
      return code === null ? unavailable() : json(upstream.status, null, code);
    }
    const data = envelope.data;
    if (borrower !== null && isLendingPreview(data, borrower)) return json(upstream.status, lendingPreviewData(data));
    const saved = pairingId === undefined ? null : lendingPlacementData(data);
    return saved === null ? unavailable() : json(upstream.status, saved);
  } catch { return unavailable(); }
}
async function proxy(request: NextRequest, segments: readonly string[], method: Method) {
  if (process.env.NEXT_PUBLIC_AGENTIC_WALLET_ENABLED !== "true") return NextResponse.json({ data: null, error: { code: "not_found" } }, { status: 404 });
  const path = segments.join("/");
  // OWNER-SPEC 4.2: the owner namespace is decided here, before the inner allow-list; it never reaches the pairing cookie.
  if (path === "owner" || path.startsWith("owner/")) return owner(request, path, method);
  // Operator hotfix 2026-11-29: the Grid Deploy form's pool facts (fee, TVL, 24 h volume), display only and public. Exactly this
  // GET; no cookie or pairing header goes upstream, and it is rate limited as the public wallet read is.
  if (method === "GET" && path === "grid/pools") return gridPools(request);
  if (method === "GET" && path === "running") return runningAgents(request);
  // GRID-DETAIL-HOTFIX H4: the Grid agent page's pool chart, public and display only, the same way.
  if (method === "GET" && path === "grid/ohlcv") return gridOhlcv(request);
  if (method === "GET" && path === "lp/market") return lpMarket(request);
  if (method === "GET" && path === "lp/liquidity") return lpLiquidity(request);
  if (method === "GET" && path === "lending/preview") return lendingRequest(request, path, method);
  const placement = LENDING_PLACEMENT_PATH.exec(path);
  if (placement?.[1] !== undefined && method !== "other") return lendingRequest(request, path, method, placement[1]);
  // CORE-SPEC 12.2: the inner allow-list without `code` (there is no pairing code on Base).
  const pairing = /^pairings\/[0-9a-f-]{36}(\/finalize)?$/.test(path);
  const publicRead = method === "GET" && /^wallets\/0x[0-9a-f]{40}$/i.test(path);
  if (!publicRead && !(method === "POST" && (path === "pairings" || path === "hire" || pairing && /\/finalize$/.test(path))) && !(method === "GET" && pairing && !/\/finalize$/.test(path))) return NextResponse.json({ data: null, error: { code: "not_found" } }, { status: 404 });
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
  if (publicRead && limited("read:" + ip, 60, 60_000) || method === "POST" && path === "pairings" && limited("start:" + ip, 5, 600_000)) return NextResponse.json({ data: null, error: { code: "rate_limited" } }, { status: 429 });
  if (method === "POST" && (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json" || request.headers.get("origin") !== publicOrigin(request))) return NextResponse.json({ data: null, error: { code: "forbidden" } }, { status: 403 });
  const cookie = request.cookies.get(COOKIE)?.value;
  if (!publicRead && path !== "pairings" && (cookie === undefined || !/^[0-9a-f-]{36}\.[0-9a-f]{64}$/.test(cookie))) return NextResponse.json({ data: null, error: { code: "unauthorized" } }, { status: 401 });
  try {
    // The public wallet read is shared with the MCP `agent_status` tool: one 15 s cache, one flight per wallet.
    if (publicRead) {
      const read = await readAgenticWallet(path);
      return new NextResponse(read.body, { status: read.status, headers: { "content-type": "application/json", "cache-control": "private, no-store" } });
    }
    const configured = process.env["EXECUTION_URL"]?.trim(), token = process.env["EXECUTION_API_TOKEN"]?.trim();
    // Checked on every request, failing closed: an `EXECUTION_URL` that is not `https:` or loopback is never sent a body.
    const url = configured ? executionOrigin(configured) : null;
    if (!url || !token) throw new Error();
    const body = method === "POST" ? await request.text() : undefined;
    if (body !== undefined && Buffer.byteLength(body) > 16_384) return NextResponse.json({ data: null, error: { code: "invalid_body" } }, { status: 413 });
    if (path === "hire" && body !== undefined && process.env.NEXT_PUBLIC_AGENTIC_LENDING_ENABLED !== "true") {
      let value: unknown;
      try { value = JSON.parse(body); } catch { value = null; }
      if (isRecord(value) && isRecord(value.settings) && value.settings.tradeMode === "lending") return NextResponse.json({ data: null, error: { code: "not_found" } }, { status: 404 });
    }
    // A hire runs the gated checks: measured ~40 s locally, so it gets 120 s; every other call keeps 30 s.
    // CORE-SPEC 11.1: `redirect: "error"`, so the key-bearing connect body is never replayed to another host.
    const upstream = await fetch(url + "/agentic/" + path, { method, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(method === "POST" && path === "hire" ? 120_000 : 30_000),
      headers: { accept: "application/json", "x-exec-token": token, ...(body === undefined ? {} : { "content-type": "application/json", origin: publicOrigin(request) }),
        ...(!publicRead && path !== "pairings" && cookie !== undefined ? { "x-agentic-pairing": cookie } : {}) }, ...(body === undefined ? {} : { body }) });
    const raw = await upstream.text();
    if (method === "POST" && path === "pairings") {
      const answer = connectAnswer(upstream.status, JSON.parse(raw), Date.now());
      if (answer === null) return unavailable();
      if (answer.kind === "refused") return NextResponse.json({ data: null, error: { code: answer.code } }, { status: answer.status, headers: { "cache-control": "private, no-store" } });
      const response = NextResponse.json({ data: { pairingId: answer.pairingId, walletAddress: answer.walletAddress, state: answer.state, continuationDeadlineMs: answer.continuationDeadlineMs } },
        { status: 201, headers: { "cache-control": "private, no-store" } });
      response.cookies.set(COOKIE, answer.pairingId + "." + answer.pairingSecret, { httpOnly: true, secure: true, sameSite: "strict", path: "/api/agentic",
        maxAge: Math.max(60, Math.ceil((answer.continuationDeadlineMs - Date.now()) / 1_000) + 300) });
      return response;
    }
    const envelope = JSON.parse(raw) as { data?: Record<string, unknown>; error?: unknown };
    const credential = cookie;
    const response = NextResponse.json(envelope, { status: upstream.status, headers: { "cache-control": "private, no-store" } });
    if (!publicRead && credential !== undefined && pairing) {
      const deadline = envelope.data?.["continuationDeadlineMs"];
      response.cookies.set(COOKIE, credential, { httpOnly: true, secure: true, sameSite: "strict", path: "/api/agentic",
        maxAge: typeof deadline === "number" ? Math.max(60, Math.ceil((deadline - Date.now()) / 1_000) + 300) : 2_400 });
    }
    return response;
  } catch { return NextResponse.json({ data: null, error: { code: "execution_unavailable" } }, { status: 502 }); }
}
export async function GET(request: NextRequest, context: { params: Promise<{ path: string[] }> }) { return proxy(request, (await context.params).path, "GET"); }
export async function POST(request: NextRequest, context: { params: Promise<{ path: string[] }> }) { return proxy(request, (await context.params).path, "POST"); }
type Context = { params: Promise<{ path: string[] }> };
/**
 * OWNER-SPEC 4.2 (audit A11): every method not listed under `owner/` answers the owner 404, with no upstream call. Outside
 * `owner/` these five answer what Next's `autoImplementMethods` gives a module that exports only GET and POST: HEAD is
 * GET, OPTIONS is 204 with `Allow`, the rest are 405, whatever the flag.
 */
async function unlisted(request: NextRequest, context: Context, outside: () => Response | Promise<Response>): Promise<Response> {
  const segments = (await context.params).path, path = segments.join("/");
  return path === "owner" || path.startsWith("owner/") ? proxy(request, segments, "other") : outside();
}
const notAllowed = () => new Response(null, { status: 405 });
export async function HEAD(request: NextRequest, context: Context) { return unlisted(request, context, () => GET(request, context)); }
export async function OPTIONS(request: NextRequest, context: Context) { return unlisted(request, context, () => new Response(null, { status: 204, headers: { Allow: "GET, HEAD, OPTIONS, POST" } })); }
export async function PUT(request: NextRequest, context: Context) { return unlisted(request, context, notAllowed); }
export async function PATCH(request: NextRequest, context: Context) {
  const segments = (await context.params).path;
  const path = segments.join("/");
  return LENDING_PLACEMENT_PATH.test(path) || LENDING_OWNER_PLACEMENT_PATH.test(path) ? proxy(request, segments, "PATCH") : unlisted(request, context, notAllowed);
}
export async function DELETE(request: NextRequest, context: Context) { return unlisted(request, context, notAllowed); }
