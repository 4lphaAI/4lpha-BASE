"use client";
/* OWNER-SPEC 7.1, 7.2: the owner door at /account. The owner connects a Bankr Wallet by pasting an API key of that
   Bankr account (read once by 4lpha for the wallet address, never stored), then gets Pause, Resume and Remove on the
   agent hired on that wallet. Every card and control is built from the owner Entry alone (`GET owner/sessions`),
   never from the cached public read. The key follows CORE-SPEC 11.1 as in BankrKeyConnect: a password input, cleared
   on any answer, never written to storage, a cookie, a URL or a log, sent once through `agenticRequest`.
   UI-PORT-SPEC 6.2 (U-C1): the key entry, the requests and the freshness timer live in `useBankrOwner`, which the owner
   page imports too; this file keeps the markup. UI-PORT-SPEC 5.1: with `account`, the Base account layout renders each
   connected wallet in the markup of the BSC agent rows (`MyAgentsScreen` AccountScreenContent: name, status chip, PnL, a
   link to /account/<W>), keeping the panel's own notes and buttons. The PnL and open positions come from the wallet's
   public view, which the account screen reads and passes in for display only; no control reads them. */
import * as React from "react";
import { Button, DenseRow, DenseRowHeader, Icon, PROTOCOL_LOGOS } from "@/design-system";
import type { BankrOwnerEntry } from "@/lib/agentic";
import { BankrOwnerKeyField, OWNER_AI_PAUSE, OWNER_AI_REMOVE, OWNER_STALE_NOTE, ownerBody as body, ownerMono as mono, ownerSunken as sunken, shortWallet as short,
  useBankrOwner, type BankrOwner } from "./useBankrOwner";

/** What an account row shows from the wallet's public view (UI-PORT-SPEC 5.1), already formatted; null while unread or unreadable. */
export type AccountRowView = { pnl: string; tone: "profit" | "loss" | "flat"; open: string } | null;
export type AccountRows = { views: Readonly<Record<string, AccountRowView>>; onList(wallets: readonly string[]): void };

function ownerNote(owner: BankrOwner, entry: BankrOwnerEntry | null): string | null {
  const agent = entry?.agent ?? null;
  // Audit M5 (GRID-SPEC 9.2, 9.3): a grid hire is `ending` after Remove or a revoked key too, so it is not called a term end; the words are
  // the owner page's for a grid in `ending` (`BaseAgentOwnerScreen.tsx`). The Entry's `grid` (addendum A4) tells it.
  return entry === null ? "This wallet could not be read. Try again." : agent === null ? "No 4lpha agent runs on this wallet." : agent.state === "ending" ? (agent.lending === true ? "Retiring Health Guard." : agent.lp === true ? "Ending LP hire." : agent.grid === true ? "Ending." : "Ending at its term end.")
    : agent.state === "ended" ? "Ended." : owner.fresh(entry) ? null : OWNER_STALE_NOTE;
}

function OwnerButtons({ owner, wallet, entry, first, openKey }: { owner: BankrOwner; wallet: string; entry: BankrOwnerEntry | null; first?: React.ReactNode; openKey(): void }) {
  const agent = entry?.agent ?? null, bound = agent !== null && agent.state === "bound", fresh = owner.fresh(entry), busy = owner.busy;
  return <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
    {first}
    {bound && !agent.paused ? <Button variant="secondary" icon={<Icon name="pause" size={15} />} disabled={busy} onClick={() => owner.act(wallet, "pause", agent.hire)}>Pause</Button> : null}
    {bound && agent.paused && fresh ? <Button variant="secondary" icon={<Icon name="pause" size={15} />} disabled={busy} onClick={() => owner.act(wallet, "resume", agent.hire)}>Resume</Button> : null}
    {/* GRID-INTERFACE addendum A4: a grid hire's Remove asks the grid confirm (its positions are closed first, GRID-SPEC 9.2). */}
    {bound && fresh ? <Button variant="danger" icon={<Icon name="revoke" size={15} />} disabled={busy} onClick={() => owner.act(wallet, "remove", agent.hire, agent.lending === true ? "lending" : agent.lp === true ? "lp" : agent.grid === true)}>{agent.lending === true ? "Retire guard" : "Remove"}</Button> : null}
    {bound && !fresh ? <Button variant="secondary" disabled={busy} onClick={openKey}>Enter the key again</Button> : null}
    <Button variant="ghost" disabled={busy} onClick={() => owner.act(wallet, "disconnect")}>Disconnect</Button>
  </div>;
}

function OwnerAiLines({ entry }: { entry: BankrOwnerEntry | null }) {
  const agent = entry?.agent ?? null;
  return agent !== null && agent.state === "bound" && agent.ai ? <div data-testid="owner-ai-lines" style={{ display: "grid", gap: 4 }}>
    <p style={{ ...body, fontSize: "var(--text-xs)" }}>{OWNER_AI_PAUSE}</p>
    <p style={{ ...body, fontSize: "var(--text-xs)" }}>{OWNER_AI_REMOVE}</p>
  </div> : null;
}

/** The status chip of an account row, from the owner Entry (the same states the panel's notes name). */
function rowStatus(entry: BankrOwnerEntry | null): { status: string; label: string; warning: boolean } {
  const agent = entry?.agent ?? null;
  if (entry === null) return { status: "paused", label: "Unavailable", warning: true };
  if (agent === null) return { status: "paused", label: "No agent", warning: false };
  if (agent.state === "ended") return { status: "danger", label: "Ended", warning: false };
  if (agent.state === "ending") return { status: "paused", label: "Ending", warning: false };
  return agent.paused ? { status: "paused", label: "Paused", warning: false } : { status: "live", label: "Live", warning: false };
}

/** The three facts the owner needs before pasting a key (OWNER-SPEC 7.2, shortened on the operator's word of 2026-12-02). */
const OWNER_FACTS: readonly { icon: string; title: string; text: string }[] = [
  { icon: "key", title: "Read-only key works", text: "4lpha reads your wallet address once. The key is never stored." },
  { icon: "health-shield", title: "Control only", text: "Cannot hire, trade, sell, withdraw or change settings." },
  { icon: "clock", title: "Up to 24 h in this browser", text: "Pause anytime. Resume and Remove need a key from the last 30 min." },
];

function OwnerFacts() {
  return <ul aria-label="What this connection can do" style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 10, gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))" }}>
    {OWNER_FACTS.map(fact => <li key={fact.title} style={{ ...sunken, display: "flex", gap: 10, alignItems: "flex-start", padding: "10px 12px" }}>
      <span style={{ flex: "none", display: "grid", placeItems: "center", width: 26, height: 26, borderRadius: "var(--radius-sm)", background: "var(--raised)", border: "1px solid var(--line-1)", color: "var(--ink-1)" }}><Icon name={fact.icon} size={14} /></span>
      <span style={{ display: "grid", gap: 3, minWidth: 0 }}>
        <span style={{ font: "var(--weight-semibold) var(--text-sm)/1.3 var(--font-sans)", color: "var(--ink-1)" }}>{fact.title}</span>
        <span style={{ ...body, fontSize: "var(--text-xs)", lineHeight: 1.45 }}>{fact.text}</span>
      </span>
    </li>)}
  </ul>;
}

export function BankrOwnerPanel({ go, account }: { go(route: string): void; account?: AccountRows }) {
  const owner = useBankrOwner(account?.onList);
  const stop = (event: React.SyntheticEvent) => event.stopPropagation();
  // The key field stays folded until the owner asks for it. Folding clears a half-typed key; a Connect that answers with no
  // error folds it again, a refusal leaves it open beside its alert.
  const [keyOpen, setKeyOpen] = React.useState(false);
  const wasConnecting = React.useRef(false);
  React.useEffect(() => {
    if (wasConnecting.current && !owner.connecting && owner.error === null) setKeyOpen(false);
    wasConnecting.current = owner.connecting;
  }, [owner.connecting, owner.error]);
  React.useEffect(() => { if (keyOpen) owner.keyInput.current?.focus(); }, [keyOpen, owner.keyInput]);
  const openKey = () => { if (keyOpen) owner.keyInput.current?.focus(); else setKeyOpen(true); };
  const closeKey = () => { owner.typeKey(""); setKeyOpen(false); };
  const empty = owner.cards.length === 0;
  return <section aria-label="Connected Bankr Wallets" style={{ border: "1px solid var(--line-1)", borderRadius: "var(--radius-lg)", background: "var(--raised)", padding: "18px 20px", marginBottom: 20, display: "grid", gap: 16 }}>
    <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
      <img src={PROTOCOL_LOGOS["bankr-wallet"]} alt="" width={36} height={36} style={{ flex: "none", borderRadius: "var(--radius-sm)" }} />
      <div style={{ display: "grid", gap: 4, flex: "1 1 240px", minWidth: 0 }}>
        <span style={{ font: "var(--weight-semibold) var(--text-base)/1.2 var(--font-sans)", color: "var(--ink-1)" }}>Connected Bankr Wallets</span>
        <p style={{ ...body, lineHeight: 1.4 }}>Pause, resume or remove the agent running on your Bankr Wallet.</p>
      </div>
      {keyOpen || owner.connecting ? null : <Button variant={empty ? "primary" : "secondary"} icon={<Icon name="key" size={15} />} disabled={owner.busy} onClick={openKey}>Connect Bankr Wallet</Button>}
    </div>
    {empty || keyOpen ? <OwnerFacts /> : null}
    {keyOpen || owner.connecting ? <div style={{ ...sunken, display: "grid", gap: 10, padding: "14px 16px" }}>
      <BankrOwnerKeyField owner={owner} />
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <p style={{ ...body, fontSize: "var(--text-xs)", flex: "1 1 260px" }}>Use a key of the Bankr account you dedicated to 4lpha.</p>
        <Button variant="ghost" size="sm" disabled={owner.busy} onClick={closeKey}>Cancel</Button>
      </div>
    </div> : null}
    {owner.error ? <p role="alert" style={{ ...body, color: "var(--loss)" }}>{owner.error}</p> : null}
    {account === undefined ? owner.cards.map(({ wallet, entry }) => {
      const agent = entry?.agent ?? null, note = ownerNote(owner, entry);
      return <div key={wallet} data-wallet={wallet} style={{ ...sunken, display: "grid", gap: 10, padding: "10px 12px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <span style={{ font: "var(--weight-medium) var(--text-sm)/1 var(--font-sans)", color: "var(--ink-1)" }}>{agent?.name ?? "Bankr Wallet"}</span>
          <span style={mono} title={wallet}>{short(wallet)}</span>
          <span style={{ marginLeft: "auto" }}><Button variant="ghost" size="sm" onClick={() => go("/agentic/" + wallet)}>Open agent page</Button></span>
        </div>
        {note === null ? null : <p style={{ ...body, fontSize: "var(--text-xs)" }}>{note}</p>}
        <OwnerButtons owner={owner} wallet={wallet} entry={entry} openKey={openKey} />
        <OwnerAiLines entry={entry} />
      </div>;
    }) : owner.cards.length === 0 ? null : <div className="fl-rows"><DenseRowHeader columns={["Agent", "PnL", ""]} />
      {owner.cards.map(({ wallet, entry }) => {
        const agent = entry?.agent ?? null, note = ownerNote(owner, entry), chip = rowStatus(entry), view = account.views[wallet] ?? null, open = () => go("/account/" + wallet);
        return <div key={wallet} data-wallet={wallet} role="button" tabIndex={0} style={{ cursor: "pointer" }} title={`Open ${wallet}`} onClick={open}
          onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); open(); } }}>
          <DenseRow name={agent?.name ?? "Bankr Wallet"} categoryId="trading" status={chip.status} warning={chip.warning} statusLabel={chip.label} statusLine={short(wallet)}
            value={view?.pnl ?? "-"} valueTone={view?.tone ?? "flat"} {...(view === null ? {} : { valueSub: view.open })} />
          <div onClick={stop} onKeyDown={stop} style={{ display: "grid", gap: 10, padding: "0 var(--row-pad-x) var(--row-pad-y)", cursor: "default" }}>
            {note === null ? null : <p style={{ ...body, fontSize: "var(--text-xs)" }}>{note}</p>}
            <OwnerButtons owner={owner} wallet={wallet} entry={entry} openKey={openKey} first={<Button variant="ghost" size="sm" onClick={open}>Open agent page</Button>} />
            <OwnerAiLines entry={entry} />
          </div>
        </div>;
      })}
    </div>}
  </section>;
}
