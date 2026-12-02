"use client";

import * as React from "react";
import { lpFresh, parseLpMarket, type LpMarket } from "@/lib/agenticLp";

export function useBaseLpMarket(stock: string | null, lowerTick?: number, upperTick?: number, capitalRaw?: bigint) {
  const sized = lowerTick !== undefined && upperTick !== undefined && capitalRaw !== undefined;
  const key = stock === null ? "" : new URLSearchParams({
    stock,
    ...(sized ? { lowerTick: String(lowerTick), upperTick: String(upperTick), capitalRaw: String(capitalRaw) } : {}),
  }).toString();
  const [result, setResult] = React.useState<{ key: string; market: LpMarket | null } | null>(null);
  const [now, setNow] = React.useState(Date.now);

  React.useEffect(() => {
    if (stock === null || key === "") return;
    const controller = new AbortController();
    let inFlight = false;
    async function read() {
      if (inFlight || controller.signal.aborted) return;
      inFlight = true;
      let market = null;
      try {
        const response = await fetch(`/api/agentic/lp/market?${key}`, {
          signal: controller.signal, cache: "no-store", credentials: "omit",
        });
        if (response.ok && stock !== null) market = parseLpMarket(await response.json(), stock, sized);
      } catch {
        // The next read can recover. No old market is used when the refresh fails.
      } finally {
        inFlight = false;
      }
      if (controller.signal.aborted) return;
      setNow(Date.now());
      setResult({ key, market });
    }
    const initial = setTimeout(() => void read(), sized ? 300 : 0);
    const refresh = setInterval(() => void read(), 10_000);
    const expire = setInterval(() => setNow(Date.now()), 1_000);
    return () => { controller.abort(); clearTimeout(initial); clearInterval(refresh); clearInterval(expire); };
  }, [key, sized, stock]);
  const matching = result?.key === key ? result : null;
  return {
    market: matching !== null && lpFresh(matching.market, now) ? matching.market : null,
    loading: key !== "" && matching === null,
  };
}
