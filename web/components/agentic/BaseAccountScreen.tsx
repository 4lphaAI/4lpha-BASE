"use client";
/* UI-PORT-SPEC 5: the Base account page. It renders the layout `AccountScreenContent` (`MyAgentsScreen.tsx`) shows a BSC user
   whose only custody is the Agentic Wallet, with Bankr in place of the passkey: the page header; `BankrOwnerPanel` in place of
   the sign-in, the account switcher and the owner empty state, its wallets in the BSC agent-row markup; nothing in place of the
   portfolio panel, the Venus and coverage lines and the setup recovery (no Base source, F8); `ObserveAgenticWallet`, unchanged;
   the custody credits with the Bankr Wallet mark and no Altana credit. `MyAgentsScreen` is not imported (it pulls Altana,
   passkeys and `lib/mock`, F6): the markup it needs is copied.
   Requests (5.2): `GET owner/sessions` (the panel), `GET wallets/<W>` once for each connected wallet after each read of that
   list, so on mount and after each owner action, with no polling (F9); the owner actions on click; and the observation
   panel's own reads. Nothing else. */
import * as React from "react";
import { PROTOCOL_LOGOS } from "@/design-system";
import { agenticRequest } from "@/lib/agentic";
import { usdc2 } from "@/components/trade/TradeAgentDetail";
import { BankrOwnerPanel, type AccountRowView } from "./BankrOwnerPanel";
import { ObserveAgenticWallet } from "./ObserveAgenticWallet";

type PublicSummary = { agent?: { summary?: { grossDeltaWei?: unknown; openPositions?: unknown; maxOpenPositions?: unknown } } | null };

/** The row's PnL (the summary's gross delta, USDC) and open positions, from the wallet's public view; null when it carries no agent. */
export function accountRowView(value: PublicSummary): AccountRowView {
  const summary = value.agent?.summary;
  if (summary === undefined) return null;
  const gross = typeof summary.grossDeltaWei === "string" && /^-?\d+$/u.test(summary.grossDeltaWei) ? summary.grossDeltaWei : null;
  const open = typeof summary.openPositions === "number" ? summary.openPositions : null, max = typeof summary.maxOpenPositions === "number" ? summary.maxOpenPositions : null;
  return { pnl: usdc2(gross, true), tone: gross === null || BigInt(gross) === 0n ? "flat" : BigInt(gross) < 0n ? "loss" : "profit",
    open: open === null ? "Open positions -" : `Open positions ${open}${max === null ? "" : ` / ${max}`}` };
}

/** The custody credit at the foot of the account page (`MyAgentsScreen` CustodyCredits): the Bankr Wallet mark in place of the
    Binance Agentic Wallet lockup, and no Altana credit (UI-PORT-SPEC 5.1, 8). bankr.png is a square icon, so it takes the
    brand form (mark and name) the Altana credit uses. */
function CustodyCredits() {
  return <div className="fl-powered-by fl-powered-by--page fl-powered-by--credits">
    <span className="fl-powered-by__brand">
      <img src={PROTOCOL_LOGOS["bankr-wallet"]} alt="" />
      <span className="fl-powered-by__name">Bankr Wallet</span>
    </span>
  </div>;
}

export function BaseAccountScreen({ wallets, go }: { wallets: readonly string[]; go(route: string): void }) {
  const [views, setViews] = React.useState<Readonly<Record<string, AccountRowView>>>({});
  const active = React.useRef(true);
  React.useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const read = React.useCallback((connected: readonly string[]) => {
    for (const wallet of connected) {
      void agenticRequest<PublicSummary>("wallets/" + wallet).then(
        (value) => { if (active.current) setViews((previous) => ({ ...previous, [wallet]: accountRowView(value) })); },
        () => { if (active.current) setViews((previous) => ({ ...previous, [wallet]: null })); });
    }
  }, []);
  const account = React.useMemo(() => ({ views, onList: read }), [views, read]);
  // The header markup of AccountScreenContent; its subtitle is the one ruled after the audit (M2, 2026-11-27), since the BSC line
  // names a wallet balance, an allocation and LP PnL that Base does not show.
  return <div className="fl-shell fl-account-page">
    <div style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between", gap: 24, marginBottom: 20, flexWrap: "wrap" }}><div style={{ display: "flex", flexDirection: "column", gap: 8 }}><h1 style={{ font: "var(--type-page-title)" }}>Account</h1><p style={{ font: "var(--type-body-md)", color: "var(--text-muted)" }}>Your agents, their open positions and their PnL.</p></div></div>
    <BankrOwnerPanel go={go} account={account} />
    <ObserveAgenticWallet wallets={wallets} go={go} />
    <CustodyCredits />
  </div>;
}
