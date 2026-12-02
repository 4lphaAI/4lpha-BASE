"use client";

/**
 * GRID-SPEC 11, G7: the Pool section of the Base Deploy Grid form, ported from the BSC `LivePoolSection`
 * (`components/deploy/GridLiveDeploy.tsx`), markup and copy kept, with what Base forces:
 *  - the list is the 11 pinned stocks, each on its main Aerodrome Slipstream USDC pool (FINDINGS 2.5), fixed in
 *    `lib/agenticGrid.ts`: no `/api/pools` read, and no pasted contract resolved by a request (G7: no stock outside the list);
 *  - operator hotfix 2026-11-29: a pool row reads "Concentrated | <fee> %" where BSC prints its fee tier, the fee being the
 *    pool's current one read on chain by the plane, and the TVL and 24h volume are the plane's DexScreener figures, written as
 *    BSC writes them. All three come from one display-only read of `GET /api/agentic/grid/pools` on mount; a failed read, or
 *    a value the plane did not get, keeps the hyphen and "NOT TRACKED" (U-D1: no number is invented);
 *  - the token badges are the pinned stocks' fixed logos and the local USDC mark (operator hotfix 2026-11-29), never an
 *    `/api/token-icons` lookup (CORE-SPEC 12.1); a logo that fails to load falls back to the letter badge.
 * The value is the selected stock's address (lowercase), which the hire carries as `gridToken`.
 */
import * as React from "react";
import { PairIcons } from "@/components/TokenIcon";
import { BASE_GRID_STOCKS } from "@/lib/agenticGrid";
import { BASE_USDC_ICON, baseStockIcon } from "@/lib/baseStockIcons";

type Stock = (typeof BASE_GRID_STOCKS)[number];

/** One pool's display facts as the plane serves them (`src/agentic/gridPools.ts`); every field may be null. */
export type GridPoolFacts = { readonly feePips: number | null; readonly tvlUsd: number | null; readonly volume24hUsd: number | null };

const usd = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
const pips = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value < 1_000_000 ? value : null;

/** The plane's answer, checked row by row: a row that is not one of the pinned stocks, or not well formed, is dropped. */
export function parseGridPoolFacts(payload: unknown): ReadonlyMap<string, GridPoolFacts> {
  const out = new Map<string, GridPoolFacts>();
  const data = typeof payload === "object" && payload !== null ? (payload as { data?: unknown }).data : undefined;
  if (!Array.isArray(data)) return out;
  for (const row of data) {
    if (typeof row !== "object" || row === null) continue;
    const r = row as Record<string, unknown>;
    const stock = typeof r["stock"] === "string" ? r["stock"].toLowerCase() : null;
    if (stock === null || !BASE_GRID_STOCKS.some((s) => s.address === stock)) continue;
    out.set(stock, { feePips: pips(r["feePips"]), tvlUsd: usd(r["tvlUsd"]), volume24hUsd: usd(r["volume24hUsd"]) });
  }
  return out;
}

/** A fee in pips (1e-6) as a percent, exact, at most four decimals with trailing zeros dropped: 158 is "0.0158", 500 is "0.05". */
export function gridFeePercentText(feePips: number | null): string {
  if (feePips === null) return "-";
  const whole = Math.floor(feePips / 10_000), fraction = String(feePips % 10_000).padStart(4, "0").replace(/0+$/u, "");
  return fraction === "" ? String(whole) : `${whole}.${fraction}`;
}

/** The pool line's venue text: "Concentrated | 0.0158 %", or "Concentrated | -" while the fee is unknown. */
export function gridPoolFeeLabel(feePips: number | null): string {
  return feePips === null ? "Concentrated | -" : `Concentrated | ${gridFeePercentText(feePips)} %`;
}

/** The BSC pool row's USD figure (`GridLiveDeploy.tsx` `fmtUsd`), for a value that is present. */
export function gridPoolUsdText(value: number): string {
  if (value >= 1e9) return `$${(value / 1e9).toFixed(2)}B`;
  if (value >= 1e6) return `$${(value / 1e6).toFixed(2)}M`;
  if (value >= 1e3) return `$${(value / 1e3).toFixed(1)}K`;
  return `$${value.toFixed(0)}`;
}

/** One read of the pool facts on mount, through the BFF. Display only: a failure leaves the map empty. */
function useGridPoolFacts(): ReadonlyMap<string, GridPoolFacts> {
  const [facts, setFacts] = React.useState<ReadonlyMap<string, GridPoolFacts>>(() => new Map());
  React.useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch("/api/agentic/grid/pools", { cache: "no-store", signal: controller.signal });
        if (!response.ok) return;
        const parsed = parseGridPoolFacts(await response.json());
        if (!controller.signal.aborted) setFacts(parsed);
      } catch { /* a failed read keeps the hyphens */ }
    })();
    return () => controller.abort();
  }, []);
  return facts;
}

function shortAddr(address: string): string {
  return `${address.slice(0, 7)}...${address.slice(-4)}`;
}

function StockIcons({ stock }: { stock: Stock }) {
  return <PairIcons token0={{ src: baseStockIcon(stock.address), symbol: stock.symbol }} token1={{ src: BASE_USDC_ICON, symbol: "USDC" }} />;
}

function StockRow({ stock, facts, selected, onClick }: { stock: Stock; facts: GridPoolFacts | undefined; selected: boolean; onClick: () => void }) {
  const tvl = facts?.tvlUsd ?? null, volume = facts?.volume24hUsd ?? null;
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid="grid-pool-row"
      data-stock={stock.symbol}
      style={{
        cursor: "pointer", textAlign: "left", display: "flex", alignItems: "center", gap: 12,
        width: "100%", padding: "10px 14px",
        background: selected ? "var(--cat-grid-tint)" : "transparent",
        border: "none", borderRadius: "var(--radius-sm)",
      }}
    >
      <StockIcons stock={stock} />
      <span style={{ display: "grid", gap: 3, minWidth: 0 }}>
        <span style={{ font: "var(--weight-medium) var(--text-sm)/1 var(--font-sans)", color: "var(--ink-1)" }}>
          {stock.symbol} / USDC
        </span>
        <span style={{ font: "var(--weight-regular) var(--text-xs)/1.3 var(--font-mono)", color: "var(--text-subtle)" }}>
          {shortAddr(stock.pool)} · {gridPoolFeeLabel(facts?.feePips ?? null)}
        </span>
      </span>
      <span style={{ marginLeft: "auto", display: "grid", gap: 3, textAlign: "right", flex: "0 0 auto" }}>
        <span style={{ font: "var(--weight-medium) var(--text-sm)/1 var(--font-mono)", color: "var(--ink-1)" }}>
          {tvl === null ? "- TVL (NOT TRACKED)" : `${gridPoolUsdText(tvl)} TVL`}
        </span>
        <span style={{ font: "var(--weight-regular) var(--text-xs)/1 var(--font-mono)", color: "var(--text-subtle)" }}>
          {volume === null ? "- 24H VOL (NOT TRACKED)" : `${gridPoolUsdText(volume)} 24H VOL`}
        </span>
      </span>
    </button>
  );
}

export function BaseGridPoolSection({ value, onChange, lp = false }: { value: string | null; onChange: (stock: string) => void; lp?: boolean }) {
  const [q, setQ] = React.useState("");
  const [open, setOpen] = React.useState(false);
  const facts = useGridPoolFacts();
  const selected = BASE_GRID_STOCKS.find((stock) => stock.address === value) ?? null;
  // A typed symbol, or a pasted stock or pool address, narrows the fixed list in the browser; nothing is requested.
  const needle = q.toLowerCase().replace(/\s|-|\//gu, "");
  const list = BASE_GRID_STOCKS.filter((stock) => `${stock.symbol}usdc`.toLowerCase().includes(needle) || stock.address === needle || stock.pool === needle);
  const pick = (stock: Stock) => {
    onChange(stock.address);
    setOpen(false);
    setQ("");
  };
  return (
    <div style={{ display: "grid", gap: 14 }}>
      <span className="fl-eyebrow">Pool</span>
      <div style={{ display: "grid", gap: 10, position: "relative" }}>
        <input
          value={q}
          onFocus={() => setOpen(true)}
          onChange={(event) => { setQ(event.target.value); setOpen(true); }}
          placeholder="Search pair (e.g. NVDAc-USDC) or paste the stock or pool contract"
          style={{
            width: "100%", padding: "12px 14px", borderRadius: "var(--radius-sm)",
            background: "var(--surface-sunken)",
            border: `1px solid ${open ? "var(--cat-grid)" : "var(--line-1)"}`,
            color: "var(--ink-1)", font: "var(--weight-medium) var(--text-sm)/1.2 var(--font-sans)", outline: "none",
          }}
        />
        {open ? (
          <div style={{ background: "var(--surface-card)", border: "1px solid var(--line-1)", borderRadius: "var(--radius-sm)", padding: 8, display: "grid", gap: 2, maxHeight: 268, overflowY: "auto" }}>
            <span className="fl-eyebrow" style={{ padding: "4px 8px 6px" }}>B20 stock / USDC pools · Aero Concentrated</span>
            {list.length > 0 ? (
              list.map((stock) => <StockRow key={stock.address} stock={stock} facts={facts.get(stock.address)} selected={value === stock.address} onClick={() => pick(stock)} />)
            ) : (
              <span style={{ padding: "10px 14px", font: "var(--weight-regular) var(--text-sm)/1.3 var(--font-sans)", color: "var(--text-subtle)" }}>
                No pool matches. The {lp ? "LP agent" : "grid"} runs on the 11 pinned stocks only.
              </span>
            )}
          </div>
        ) : null}
        {selected !== null ? (
          <div data-testid="grid-pool-selected" style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 14px", borderRadius: "var(--radius-sm)", background: "var(--surface-sunken)", border: "1px solid var(--cat-grid)" }}>
            <StockIcons stock={selected} />
            <span style={{ display: "grid", gap: 3, minWidth: 0 }}>
              <span style={{ font: "var(--weight-medium) var(--text-sm)/1 var(--font-sans)", color: "var(--ink-1)" }}>
                {selected.symbol} / USDC
              </span>
              <span style={{ font: "var(--weight-regular) var(--text-xs)/1.3 var(--font-mono)", color: "var(--text-subtle)" }}>
                {shortAddr(selected.pool)} · {gridPoolFeeLabel(facts.get(selected.address)?.feePips ?? null)}
              </span>
            </span>
            <span style={{ marginLeft: "auto", font: "var(--weight-medium) var(--text-xs)/1 var(--font-mono)", color: "var(--cat-grid)", letterSpacing: "0.06em" }}>SELECTED</span>
          </div>
        ) : (
          <div style={{ padding: "10px 14px", borderRadius: "var(--radius-sm)", background: "var(--surface-sunken)", border: "1px dashed var(--line-1)", font: "var(--weight-regular) var(--text-sm)/1.3 var(--font-sans)", color: "var(--text-subtle)" }}>
            No pool selected yet.
          </div>
        )}
      </div>
    </div>
  );
}
