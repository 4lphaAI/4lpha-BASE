/**
 * CORE-SPEC 11.1: the upstream the key (or the shared perimeter secret) may be forwarded to is `https:`, loopback
 * HTTP for the local gate stack, or HTTP to one service name on Railway's private network (`<service>.railway.internal`,
 * reachable only inside the project's environment; operator ruling 2026-12-02 for the deployed stack, where the plane
 * has no public domain). Shared by every hop that forwards `EXECUTION_URL` to the plane (the BFF proxy and the
 * public-read hop), so the same check and the same closed failure apply everywhere.
 */
const RAILWAY_PRIVATE_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.railway\.internal$/u;

export function executionOrigin(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.username !== "" || url.password !== "") return null;
    if (url.protocol === "https:") return raw.replace(/\/$/, "");
    if (url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost" || RAILWAY_PRIVATE_HOST.test(url.hostname))) {
      return raw.replace(/\/$/, "");
    }
    return null;
  } catch { return null; }
}
