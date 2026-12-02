import * as React from "react";
import type { Candle } from "@/lib/market-data";
import { parseGridCandles, type GridChartInterval } from "@/lib/agenticGrid";

/** H4: the pool's candles while the charts are shown, refreshed every minute (the plane caches 60 s); none on any failure. */
export function useGridCandles(pool: string, interval: GridChartInterval, shown: boolean): Candle[] {
  const [result, setResult] = React.useState<{ pool: string; interval: GridChartInterval; candles: Candle[] } | null>(null);
  const [version, setVersion] = React.useState(0);
  React.useEffect(() => {
    if (!shown) return;
    const timer = window.setInterval(() => setVersion((value) => value + 1), 60_000);
    return () => window.clearInterval(timer);
  }, [shown]);
  React.useEffect(() => {
    if (!shown) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ pool, interval });
    void fetch(`/api/agentic/grid/ohlcv?${query.toString()}`, { signal: controller.signal, cache: "no-store" })
      .then(async (response) => response.ok ? parseGridCandles(await response.json() as unknown) : [])
      .catch(() => [])
      .then((next) => { if (!controller.signal.aborted) setResult({ pool, interval, candles: next }); });
    return () => controller.abort();
  }, [pool, interval, shown, version]);
  return result?.pool === pool && result.interval === interval ? result.candles : [];
}
