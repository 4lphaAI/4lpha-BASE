"use client";
/* CORE-SPEC 4.2, 4.5, 11.1: the connect step that replaces the QR pairing. The owner pastes an API key of their own
   Bankr account and confirms the listed requirements. The key is the user's money: it lives only in this password input and in the one
   request that sends it (`agenticRequest`, `redirect: "error"`), is cleared on any answer, and is never written to
   storage, a cookie, a URL or a log. Nothing about the checklist is sent or stored.
   The residency box (operator, 2026-12-09, after Stocks Maxxing's rule that projects enabling trading for U.S. users are out of
   scope) is a second, separate confirmation that Connect also needs. Bankr itself refuses tokenized stocks to the U.S. (FINDINGS 1.8). */
import * as React from "react";
import { Button } from "@/design-system";
import { agenticRequest } from "@/lib/agentic";

export type BankrConnected = { pairingId: string; walletAddress: string; state: string; continuationDeadlineMs: number };

const KEY_FORMAT = /^bk_[\x21-\x7E]{8,512}$/u;
const body: React.CSSProperties = { font: "var(--weight-regular) var(--text-sm)/1.55 var(--font-sans)", color: "var(--text-muted)", margin: 0, textWrap: "pretty" };
const sunken: React.CSSProperties = { border: "1px solid var(--line-1)", borderRadius: "var(--radius-sm)", background: "var(--surface-sunken)" };

/** GRID-SPEC 11, 0 (the key posture of the 2026-11-28 rulings): the leaked-key sentence, word for word. */
export const GRID_LEAKED_KEY = "A leaked key can empty this wallet: raw contract calls are not limited by Bankr's spending limits.";

/** The residency confirmation, word for word: tokenized stocks are not offered to U.S. persons, the UK or sanctioned regions. */
export const NOT_US_PERSON = "I am not a U.S. person, and I am not located in the United States, the United Kingdom or a sanctioned region.";

/**
 * `grid` (GRID-SPEC 11): a grid hire needs raw contract calls, so C3's recipient allowlist, which refuses every raw call
 * (FINDINGS 1.3), gives way to a key without Trusted Addresses, and the grid's own items join: MFA, arbitrary contract calls on
 * for the whole hire with no timer, ETH for gas, and the leaked-key sentence. C1 is the dedicated account the spec lists; the
 * other items (C4 to C9) hold for the grid's opening swap and its account as for every Base hire.
 */
export function bankrChecklist(dailyUsd: string, entryUsd: string, grid = false): readonly { id: string; text: string }[] {
  if (grid) return [
    { id: "C1", text: "This Bankr account is used only by 4lpha while the agent runs." },
    { id: "G1", text: "MFA is on for this Bankr account." },
    { id: "G2", text: "\"Enable arbitrary contract calls\" is on for the whole hire, with no timer (bankr.bot > Security)." },
    { id: "G3", text: "This key has no Trusted Addresses: a key with Trusted Addresses is refused every contract call." },
    { id: "C4", text: "Agent API is off for this key." },
    { id: "C5", text: "Token launch is off for this key." },
    { id: "C6", text: "The account has no Bankr limit, stop, DCA or TWAP orders." },
    // GRID-INTERFACE addendum A6: as the plane's grid `daily-limit` row, both limits at least the entry (the half swap), since raw calls count 0 USD.
    { id: "C7", text: `The daily limit and the per-transaction limit are each at least ${entryUsd} USD (bankr.bot > Security).` },
    { id: "C8", text: "I passed the location check at bankr.bot in the last 30 days." },
    { id: "C9", text: "The key is read-write and Wallet API is on." },
    { id: "G4", text: "The wallet will hold 0.0005 ETH on Base for the gas of its contract calls (the funding step checks it)." },
    { id: "G5", text: GRID_LEAKED_KEY },
  ];
  return [
    { id: "C1", text: "This Bankr account is used only by 4lpha while the agent runs." },
    { id: "C3", text: "The account has a recipient allowlist with my own withdrawal address." },
    { id: "C4", text: "Agent API is off for this key." },
    { id: "C5", text: "Token launch is off for this key." },
    { id: "C6", text: "The account has no Bankr limit, stop, DCA or TWAP orders." },
    { id: "C7", text: `The daily limit is at least ${dailyUsd} USD and the per-transaction limit at least ${entryUsd} USD (bankr.bot > Security).` },
    { id: "C8", text: "I passed the location check at bankr.bot in the last 30 days." },
    { id: "C9", text: "The key is read-write and Wallet API is on." },
  ];
}

export function BankrKeyConnect({ dailyUsd, entryUsd, disabled, onConnected, grid = false, lending = false }: { dailyUsd: string; entryUsd: string; disabled: boolean; onConnected(pairing: BankrConnected): void; grid?: boolean; lending?: boolean }) {
  const [apiKey, setApiKey] = React.useState("");
  const [accepted, setAccepted] = React.useState(false);
  const [notUs, setNotUs] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const checklist = bankrChecklist(dailyUsd, entryUsd, grid || lending);
  const items = lending ? checklist.filter(item => item.id !== "C7").map(item => item.id === "G4" ? { ...item, text: "Wallet B holds ETH on Base for gas. 4lpha checks the gas reserve before accepting the hire." } : item) : checklist;
  const ready = !disabled && !busy && notUs && accepted && KEY_FORMAT.test(apiKey);
  const connect = () => {
    if (!ready) return;
    const sent = apiKey;
    setBusy(true); setError(null);
    void agenticRequest<BankrConnected>("pairings", { apiKey: sent })
      .then(pairing => { setApiKey(""); onConnected(pairing); })
      .catch((e: unknown) => { setApiKey(""); setError(e instanceof Error ? e.message : "agentic_unavailable"); })
      .finally(() => setBusy(false));
  };
  const keyLink = <a href="https://bankr.bot/api-keys" target="_blank" rel="noopener noreferrer" style={{ textDecoration: "underline" }}>bankr.bot/api-keys</a>;
  return <div style={{ display: "grid", gap: 12 }}>
    {/* GRID-SPEC 11: a grid key also makes contract calls, which Bankr's limits do not bound, so "inside the limits" and "lower the limits" are not said of it. */}
    {lending ? <p style={{ ...body, color: "var(--ink-1)" }}>Create an API key for the dedicated Bankr wallet B at {keyLink}. This key lets 4lpha place the USDC reserve, redeem it to wallet B and spend its USDC to repay wallet A. You can pause wallet B or revoke its key at Bankr.</p>
      : grid ? <p style={{ ...body, color: "var(--ink-1)" }}>Create an API key at {keyLink} and paste it here. The key lets 4lpha swap from this Bankr Wallet and open and close its grid positions there.</p>
      : <p style={{ ...body, color: "var(--ink-1)" }}>Create an API key at {keyLink} and paste it here. The key lets 4lpha swap from this Bankr Wallet inside the limits you set at Bankr.</p>}
    <label style={{ display: "grid", gap: 6 }}>
      <span className="fl-field__label">Bankr API key</span>
      <input type="password" autoComplete="off" spellCheck={false} aria-label="Bankr API key" value={apiKey} disabled={busy} placeholder="bk_..."
        onChange={e => { setApiKey(e.target.value); setError(null); }}
        style={{ ...sunken, padding: "8px 10px", color: "var(--ink-1)", font: "var(--weight-medium) var(--text-sm)/1 var(--font-mono)" }} />
    </label>
    <div aria-label="Bankr key checklist" style={{ ...sunken, padding: 12 }}>
      <ul style={{ ...body, paddingLeft: 18, listStyle: "disc" }}>
        {items.map(item => <li key={item.id} style={{ paddingBlock: 3 }}>{item.text}</li>)}
      </ul>
      <label style={{ display: "flex", alignItems: "baseline", gap: 8, marginTop: 12 }}>
        <input type="checkbox" checked={notUs} disabled={busy} onChange={e => setNotUs(e.target.checked)} />
        {NOT_US_PERSON}
      </label>
      <label style={{ display: "flex", alignItems: "baseline", gap: 8, marginTop: 8 }}>
        <input type="checkbox" checked={accepted} disabled={busy} onChange={e => setAccepted(e.target.checked)} />
        I have read and agree to all the requirements above.
      </label>
    </div>
    <div><Button variant="secondary" disabled={!ready} onClick={connect}>{busy ? "Connecting..." : "Connect"}</Button></div>
    {error ? <p role="alert" style={{ ...body, color: "var(--loss)" }}>{error}</p> : null}
  </div>;
}
