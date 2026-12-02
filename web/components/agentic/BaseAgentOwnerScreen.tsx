"use client";
/* UI-PORT-SPEC 6 (U-D10 (a)): the owner page /account/<W>. On BSC an Agentic Wallet hire has no /account/<id> page (F6), so
   this page composes: the hired-agent frame of a trade agent (`TradeAgentDetail`, as `HiredAgentScreen` renders it: back to My
   agents, the name and status, the tiles, the action bar) around the body of the public page. `AgenticPublicScreen` already
   renders that frame's markup, so it is mounted here with the owner's action bar in place of its Read-only note; neither
   `HiredAgentScreen` nor `MyAgentsScreen` is imported (F6).
   Requests (6.5): the public page's own `GET wallets/<W>` every 15 s; `GET owner/sessions` on mount and after each action;
   the owner actions on click. All of them through `useBankrOwner` (U-C1), the code BankrOwnerPanel runs. */
import * as React from "react";
import { Button, Icon } from "@/design-system";
import { AgenticPublicScreen } from "./AgenticPublicScreen";
import { BankrOwnerKeyField, OWNER_AI_PAUSE, OWNER_AI_REMOVE, OWNER_GRID_CLOSING, OWNER_LP_CLOSING, OWNER_STALE_NOTE, ownerBody as body, ownerMono as mono, useBankrOwner } from "./useBankrOwner";
import type { GridPublicView } from "@/lib/agenticGrid";
import type { LpPublicView } from "@/lib/agenticLp";
import type { LendingPublicView } from "@/lib/agenticLending";
import { BASE_LENDING_DEPLOY_ENABLED } from "@/lib/baseCatalogueIds";
import { BaseLendingPlacement } from "@/components/deploy/BaseLendingPlacement";

/** 6.2: where BSC shows its withdraw reason; Base has no withdraw button (4lpha cannot move funds out of a Bankr Wallet). */
export const OWNER_WITHDRAW_LINE = "Withdraw from your Bankr Wallet at bankr.bot.";

export function BaseAgentOwnerScreen({ wallet, go }: { wallet: string; go(route: string): void }) {
  const owner = useBankrOwner();
  const address = wallet.toLowerCase();
  const [deposit, setDeposit] = React.useState(false), [copied, setCopied] = React.useState(false), [reentry, setReentry] = React.useState(false);
  // 6.2: the actions show only while this browser holds a live owner session for W, which is exactly a readable Entry for W.
  // Audit L2: a card for W whose Entry could not be read is a session, not its absence, so it gets the panel's note, not the link.
  const card = owner.cards.find((candidate) => candidate.wallet === address);
  const entry = card?.entry ?? null;
  const agent = entry?.agent ?? null, bound = agent !== null && agent.state === "bound", fresh = owner.fresh(entry), busy = owner.busy;
  React.useEffect(() => { if (fresh) setReentry(false); }, [fresh]);
  const enterKeyAgain = () => { setReentry(true); window.setTimeout(() => owner.keyInput.current?.focus(), 0); };
  // GRID-INTERFACE 6, addendum A4, GRID-SPEC 9.2: whether the hire is a grid comes from the owner Entry's `grid`; only an Entry without the
  // field falls back to the page's own public read, which also gives the run's phase (the Entry carries none). While the run is closing
  // (after Remove, or the term-end close) Remove reads "Closing your grid positions"; Remove leaves the wallet `ending` with the close
  // requested, so the term-end note is not said of a grid.
  const [grid, setGrid] = React.useState<GridPublicView | null>(null);
  const [lp, setLp] = React.useState<LpPublicView | null>(null);
  const [lending, setLending] = React.useState<LendingPublicView | null>(null);
  const gridHire = agent?.grid ?? grid !== null;
  const lpHire = agent?.lp ?? lp !== null;
  const lendingHire = agent?.lending ?? lending !== null;
  const lendingContinue = agent?.state === "ending" && lending?.phase === "partially-retired" && lending.continuationRequired && lending.pending === null;
  const closing = grid?.phase === "closing" || lp?.phase === "closing" || agent?.state === "ending" && lendingHire && !lendingContinue;
  const note = agent === null ? "No 4lpha agent runs on this wallet." : agent.state === "ending" ? (closing || lendingHire ? null : gridHire || lpHire ? "Ending." : "Ending at its term end.") : agent.state === "ended" ? "Ended." : fresh ? null : OWNER_STALE_NOTE;
  // The frame's action bar (TradeAgentDetail `fl-hired-actions`): Pause or Resume and Remove as BankrOwnerPanel offers them, then Deposit. No Edit (an
  // owner session cannot change settings, OWNER-SPEC 8) and no sell-or-keep choice (Remove on Base sells nothing).
  const actions = entry === null ? null : <>
    {bound && !agent.paused ? <Button variant="secondary" icon={<Icon name="pause" size={15} />} disabled={busy} onClick={() => owner.act(address, "pause", agent.hire)}>Pause</Button> : null}
    {bound && agent.paused && fresh ? <Button variant="secondary" icon={<Icon name="pause" size={15} />} disabled={busy} onClick={() => owner.act(address, "resume", agent.hire)}>Resume</Button> : null}
    {closing && agent !== null && agent.state !== "ended" ? <Button variant="danger" icon={<Icon name="revoke" size={15} />} disabled>{lendingHire ? "Retiring Health Guard" : lpHire ? OWNER_LP_CLOSING : OWNER_GRID_CLOSING}</Button>
      : bound && fresh ? <Button variant="danger" icon={<Icon name="revoke" size={15} />} disabled={busy} onClick={() => owner.act(address, "remove", agent.hire, lendingHire ? "lending" : lpHire ? "lp" : gridHire)}>{lendingHire ? "Retire guard" : "Remove"}</Button> : null}
    {lendingContinue && fresh && agent !== null ? <Button variant="secondary" disabled={busy} onClick={() => owner.act(address, "lending/continue", agent.hire)}>Continue retirement</Button> : null}
    {(bound || lendingContinue) && !fresh ? <Button variant="secondary" disabled={busy} onClick={enterKeyAgain}>Enter the key again</Button> : null}
    <Button variant={deposit ? "primary" : "secondary"} icon={<Icon name="wallet" size={15} />} onClick={() => setDeposit((value) => !value)}>Deposit</Button>
  </>;
  const error = owner.error ? <p role="alert" style={{ ...body, color: "var(--loss)" }}>{owner.error}</p> : null;
  const below = (portfolio: boolean) => entry === null
    // 6.4: without an owner session for W the page is the public one, with one link to connect it: shown only once the owner list has
    // answered without W. A failed read shows its error instead, and a card for W that could not be read shows the panel's note.
    ? <div data-testid="owner-read-only" style={{ display: "grid", gap: 10, marginBottom: 16 }}>
      {error}
      {card !== undefined ? <p style={{ ...body, fontSize: "var(--text-xs)" }}>This wallet could not be read. Try again.</p>
        : owner.loaded ? <p data-testid="owner-connect" style={body}><a href="/account" onClick={(event) => { event.preventDefault(); go("/account"); }} style={{ color: "var(--brand)" }}>Connect this wallet</a></p> : null}
    </div>
    : <div data-testid="owner-door" style={{ display: "grid", gap: 10, marginBottom: 16 }}>
      {error}
      {note === null || (portfolio && note === OWNER_STALE_NOTE) ? null : <p style={{ ...body, fontSize: "var(--text-xs)" }}>{note}</p>}
      {reentry && (bound || lendingContinue) && !fresh ? <BankrOwnerKeyField owner={owner} /> : null}
      {lendingHire ? <p style={body}>Retiring returns redeemable USDC to wallet B and leaves wallet A's loan and collateral in place. Wallet A can revoke Giver at any time. If the Bankr key is revoked, the owner can redeem vault shares directly from wallet B after checking any pending operation.</p> : null}
      {bound && fresh && lending?.phase === "awaiting-placement" ? <BaseLendingPlacement ownerHire={agent.hire} wallet={address} borrower={lending.borrower} go={go} canWrite={BASE_LENDING_DEPLOY_ENABLED} /> : null}
      {bound && agent.ai ? <div data-testid="owner-ai-lines" style={{ display: "grid", gap: 4 }}>
        <p style={{ ...body, fontSize: "var(--text-xs)" }}>{OWNER_AI_PAUSE}</p>
        <p style={{ ...body, fontSize: "var(--text-xs)" }}>{OWNER_AI_REMOVE}</p>
      </div> : null}
      {/* 6.2 Deposit: the address and Copy of the hire flow's funding step (D8). That step has no QR on Base, and its extension-wallet
          send needs the hire flow's deficit, so neither is here (recorded in the build note). */}
      {deposit ? <section aria-label="Deposit to the Bankr Wallet" style={{ display: "grid", gap: 8 }}>
        <span className="fl-field__label">Bankr Wallet Address</span>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <code style={{ ...mono, color: "var(--ink-1)", padding: "5px 8px", border: "1px solid var(--line-1)", borderRadius: 4, overflowWrap: "anywhere" }}>{address}</code>
          <Button variant="ghost" size="sm" icon={<Icon name="copy" size={13} />}
            onClick={() => void navigator.clipboard.writeText(address).then(() => setCopied(true)).catch(() => setCopied(false))}>{copied ? "Address copied" : "Copy"}</Button>
        </div>
        <span style={mono}>Send USDC on Base to this address from any wallet, exchange or extension wallet.</span>
      </section> : null}
      {!portfolio && <p style={{ ...body, fontSize: "var(--text-xs)" }}>{OWNER_WITHDRAW_LINE}</p>}
    </div>;
  return <AgenticPublicScreen wallet={address} go={go} baseAi owner={{ actions, below, onGrid: setGrid, onLp: setLp, onLending: setLending }} />;
}
