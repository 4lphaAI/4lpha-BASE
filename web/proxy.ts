import { NextRequest, NextResponse } from "next/server";
import { BASE_AGENT_IDS, BASE_GRID_DEPLOY_ENABLED, BASE_LP_DEPLOY_ENABLED, BASE_LENDING_DEPLOY_ENABLED } from "@/lib/baseCatalogueIds";

/**
 * THE CLOSED SURFACE OF THE BASE WEB APP (CORE-SPEC 12.1, condition X07).
 *
 * Next 16 names this file `proxy.ts` (it was `middleware.ts`, the convention Next 16 deprecates; UI-PORT-SPEC Revision 2,
 * operator 2026-11-28). The rule is unchanged by the rename: the Base fork serves exactly the paths below; every other
 * request path answers 404 here, before any page or BFF handler runs, so a dormant BSC screen or route handler copied with
 * the fork can never be reached. The decision ignores the host on purpose: a denial takes precedence over everything, and
 * nothing here ever redirects (the BSC 308 to `4lpha.tech` is gone).
 *
 * Pages: `/`, `/deploy/trading`, `/account`, `/agentic/<W>` (12.1). BFF: the one handler under `/api/agentic/`, whose own
 * inner allow-list decides the rest. Static: Next's `/_next/`, `/design/`, the app icons, and exactly the local assets the
 * retained layout loads, `/fonts/` and `/pets/sigma/spritesheet.webp` (X09).
 *
 * UI-PORT-SPEC 7.1 adds two page rows: `/agent/<id>` for exactly the ids of the Base catalogue (the one list in
 * `lib/baseCatalogueIds.ts`; since Revision 2 every BSC card), and `/account/<W>` with the address pattern of `/agentic/`.
 * The logo files sit under `/design/`, already allowed.
 *
 * GRID-SPEC 4.5 adds `/deploy/grid`, only while NEXT_PUBLIC_AGENTIC_GRID_ENABLED is on (off, it answers 404 as before).
 */
const PAGES = new Set(["/", "/deploy/trading", "/account", ...BASE_AGENT_IDS.map((id) => `/agent/${id}`), ...(BASE_GRID_DEPLOY_ENABLED ? ["/deploy/grid"] : []), ...(BASE_LP_DEPLOY_ENABLED ? ["/deploy/lp"] : []), ...(BASE_LENDING_DEPLOY_ENABLED ? ["/deploy/lending", "/deploy/health"] : [])]);
const STATIC_FILES = new Set(["/icon.png", "/apple-icon.png", "/pets/sigma/spritesheet.webp"]);
const PREFIXES = ["/_next/", "/design/", "/fonts/", "/api/agentic/"] as const;

export function baseAllowed(pathname: string): boolean {
  if (PAGES.has(pathname) || STATIC_FILES.has(pathname)) return true;
  if (/^\/(?:agentic|account)\/0x[0-9a-fA-F]{40}$/u.test(pathname)) return true;
  return PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

/**
 * SECURITY HEADERS (operator 2026-12-02, before the public launch). Every response leaves through this file, so they are set
 * here once, on a pass-through and on the 404 alike.
 *
 * Enforced: the page can never be framed (`frame-ancestors 'none'` and its older twin `X-Frame-Options`), `<base>` and form
 * targets stay on this origin, no plugin content, no MIME sniffing, and https only (HSTS, never sent for a loopback host, so a
 * local run cannot pin https on other local servers of the same machine).
 *
 * Report only, for now: the full source policy. A violation is logged in the browser console and nothing is blocked. It
 * becomes enforced by moving `SOURCE_POLICY` into `ENFORCED_POLICY` once a full pass through the UI shows no report.
 * `script-src` keeps `'unsafe-inline'` because Next's own bootstrap scripts are inline and the pages carry no nonce; the
 * part of this policy that bounds a leak is `connect-src`, the closed list of hosts the page may send anything to.
 */
const DEV = process.env.NODE_ENV !== "production";
const ENFORCED_POLICY = "frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'";
const SOURCE_POLICY = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${DEV ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  // Images cannot run code; the stock icons are hotlinked from Coinbase and wallet icons arrive as data URLs.
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  // The Base RPC of the wagmi transport and WalletConnect's relay and API hosts. Everything else goes through `/api/agentic/`.
  `connect-src 'self' https://mainnet.base.org https://*.walletconnect.com wss://*.walletconnect.com https://*.walletconnect.org wss://*.walletconnect.org https://*.web3modal.org https://*.reown.com${DEV ? " ws: wss:" : ""}`,
  "frame-src 'self' https://verify.walletconnect.com https://verify.walletconnect.org",
  "worker-src 'self' blob:",
  ENFORCED_POLICY,
].join("; ");

export function secured(request: NextRequest, response: NextResponse): NextResponse {
  const h = response.headers;
  h.set("content-security-policy", ENFORCED_POLICY);
  h.set("content-security-policy-report-only", SOURCE_POLICY);
  h.set("x-frame-options", "DENY");
  h.set("x-content-type-options", "nosniff");
  h.set("referrer-policy", "strict-origin-when-cross-origin");
  h.set("permissions-policy", "camera=(), microphone=(), geolocation=()");
  const host = request.nextUrl.hostname;
  if (host !== "localhost" && host !== "127.0.0.1" && host !== "[::1]") h.set("strict-transport-security", "max-age=31536000");
  return response;
}

export function proxy(request: NextRequest): NextResponse {
  if (baseAllowed(request.nextUrl.pathname)) return secured(request, NextResponse.next());
  return secured(request, new NextResponse("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } }));
}

/** Every request path, `/_next/` included, is decided in code above. */
export const config = {
  matcher: ["/:path*"],
};
