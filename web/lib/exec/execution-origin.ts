/**
 * CORE-SPEC 11.1: the upstream the key (or the shared perimeter secret) may be forwarded to is `https:`, or
 * loopback HTTP for the local gate stack. Shared by every hop that forwards `EXECUTION_URL` to the plane
 * (the BFF proxy and the public-read hop), so the same check and the same closed failure apply everywhere.
 */
export function executionOrigin(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.username !== "" || url.password !== "") return null;
    if (url.protocol === "https:" || url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost")) return raw.replace(/\/$/, "");
    return null;
  } catch { return null; }
}
