"use client";
/* UI-PORT-SPEC 6.2, build condition U-C1: the one client code path for Bankr key entry and the owner actions. It was the
   body of BankrOwnerPanel (OWNER-SPEC 7.1, 7.2) and is moved here unchanged, so the panel at /account and the owner page
   /account/<W> import the same code and send the same requests at the same moments: `GET owner/sessions` on mount and
   after every answer, `POST owner/sessions { apiKey }` once per Connect, `POST owner/wallets/<W>/<verb>` per click, Remove
   only after `window.confirm`. The key follows CORE-SPEC 11.1 as in BankrKeyConnect: a password input, cleared on any
   answer, never written to storage, a cookie, a URL or a log, sent once through `agenticRequest`. */
import * as React from "react";
import { Button } from "@/design-system";
import { OWNER_WALLETS_MAX, agenticRequest, type BankrOwnerEntry } from "@/lib/agentic";

export const KEY_FORMAT = /^bk_[\x21-\x7E]{8,512}$/u;
export const ownerBody: React.CSSProperties = { font: "var(--weight-regular) var(--text-sm)/1.55 var(--font-sans)", color: "var(--text-muted)", margin: 0, textWrap: "pretty" };
export const ownerSunken: React.CSSProperties = { border: "1px solid var(--line-1)", borderRadius: "var(--radius-sm)", background: "var(--surface-sunken)" };
export const ownerMono: React.CSSProperties = { font: "var(--weight-regular) var(--text-xs)/1 var(--font-mono)", color: "var(--text-subtle)" };
export const shortWallet = (address: string) => address.slice(0, 6) + "..." + address.slice(-4);
const failure = (e: unknown) => e instanceof Error ? e.message : "agentic_unavailable";
export const OWNER_REMOVE_CONFIRM = "Removing ends this agent at 4lpha: it places no new orders, and 4lpha deletes the agent's copy of your API key. Your stocks and USDC stay in your Bankr Wallet. An order that was already being placed when you removed it can still complete, fail or be held for review. To stop every use of the key at Bankr, revoke it at bankr.bot.";
/** GRID-SPEC 9.2 (GD6): a grid hire's Remove closes its positions first, then ends the hire and deletes the key. */
export const OWNER_GRID_REMOVE_CONFIRM = "Removing first closes your grid positions, then ends this agent at 4lpha and deletes the agent's copy of your API key. Your USDC and stock stay in your Bankr Wallet. A move that was already being placed when you removed it can still complete, fail or be held for review. If you revoke the key at bankr.bot before the positions are closed, 4lpha can no longer close them.";
/** GRID-INTERFACE 6: what the owner page's Remove reads while a grid's run is closing. */
export const OWNER_GRID_CLOSING = "Closing your grid positions";
export const OWNER_LP_CLOSING = "Closing your LP position";
export const OWNER_LP_REMOVE_CONFIRM = "Removing withdraws any remaining LP position to your Bankr Wallet before ending the agent and deleting its copy of your API key. An operation already being placed can still complete, fail or be held for review. Leave the Bankr key active until the position is closed.";
export const OWNER_LENDING_REMOVE_CONFIRM = "Retiring stops new rescues and returns the redeemable reserve to wallet B. Vault shares that cannot be withdrawn stay available for later redemption. An operation already sent can still complete. Keep the Bankr key active until the reserve closes.";

/** AI-TRADE-SPEC 11.2 (P4-D13): what Pause and Remove mean for an AI agent's open positions. */
export const OWNER_AI_PAUSE = "Paused: no new order or data payment starts, and the stop loss does not run. One already being placed can still complete.";
export const OWNER_AI_REMOVE = "Positions stay in your Bankr Wallet. The agent starts no further sale; one already being placed can still complete.";

/** OWNER-SPEC 7.2: the stale note, shown past a wallet's fresh window. */
export const OWNER_STALE_NOTE = "Your key entry for this wallet has expired: Pause still works. To resume or remove, enter the key again.";

export type OwnerList = { wallets: readonly BankrOwnerEntry[]; unavailable: readonly string[] };
export type OwnerVerb = "pause" | "resume" | "remove" | "disconnect" | "lending/continue";
export type OwnerCard = { wallet: string; entry: BankrOwnerEntry | null };

export type BankrOwner = {
  apiKey: string;
  /** The input's change handler: the typed value, and the last error cleared. */
  typeKey(value: string): void;
  busy: boolean;
  connecting: boolean;
  error: string | null;
  /** The connected wallets, at most 5, in ascending address order: each with its Entry, or null when it could not be read. */
  cards: readonly OwnerCard[];
  /** True once a read of `owner/sessions` has answered, so `cards` says which wallets this browser has a session for (audit L2). */
  loaded: boolean;
  keyInput: React.RefObject<HTMLInputElement | null>;
  connect(): void;
  /** `grid`: the wallet runs a grid hire, so Remove asks the grid confirm (GRID-SPEC 9.2). */
  act(wallet: string, verb: OwnerVerb, hire?: string, position?: boolean | "lp" | "lending"): void;
  /** OWNER-SPEC 3.3: Resume and Remove need a key entered in the last 30 minutes. */
  fresh(entry: BankrOwnerEntry | null): boolean;
};

/** `onList` is told the connected wallets after each successful read of `owner/sessions`; it is read through a ref, so a new
    function from the caller never starts another read. */
export function useBankrOwner(onList?: (wallets: readonly string[]) => void): BankrOwner {
  const [apiKey, setApiKey] = React.useState("");
  const [busy, setBusy] = React.useState(false), [connecting, setConnecting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [list, setList] = React.useState<OwnerList>({ wallets: [], unavailable: [] }), [loaded, setLoaded] = React.useState(false);
  const keyInput = React.useRef<HTMLInputElement>(null);
  const listed = React.useRef(onList);
  React.useEffect(() => { listed.current = onList; });
  const load = React.useCallback(() => agenticRequest<OwnerList>("owner/sessions").then(value => {
    setList(value); setLoaded(true);
    listed.current?.(ownerCards(value).map(card => card.wallet));
  }, (e: unknown) => setError(failure(e))), []);
  React.useEffect(() => { void load(); }, [load]);
  const connect = () => {
    if (busy || !KEY_FORMAT.test(apiKey)) return;
    const sent = apiKey;
    setBusy(true); setConnecting(true); setError(null);
    void agenticRequest("owner/sessions", { apiKey: sent })
      .then(() => setApiKey(""), (e: unknown) => { setApiKey(""); setError(failure(e)); })
      .finally(() => { setBusy(false); setConnecting(false); void load(); });
  };
  const act = (wallet: string, verb: OwnerVerb, hire?: string, position: boolean | "lp" | "lending" = false) => {
    if (busy) return;
    if (verb === "remove" && !(position === "lp" ? window.confirm(OWNER_LP_REMOVE_CONFIRM)
      : position === "lending" ? window.confirm(OWNER_LENDING_REMOVE_CONFIRM) : position ? window.confirm(OWNER_GRID_REMOVE_CONFIRM) : window.confirm(OWNER_REMOVE_CONFIRM))) return;
    setBusy(true); setError(null);
    void agenticRequest("owner/wallets/" + wallet + "/" + verb, hire === undefined ? {} : { hire })
      .catch((e: unknown) => setError(failure(e)))
      .finally(() => { setBusy(false); void load(); });
  };
  const cards = ownerCards(list);
  // One timer for the nearest displayed fresh window still ahead, so an untouched tab drops Resume and Remove when it passes
  // (V02, A09). `passed` re-arms it after every firing, an early one included; the cap is the largest delay setTimeout takes.
  const [passed, setPassed] = React.useState(0);
  const nearest = Math.min(...cards.flatMap(({ entry }) => entry !== null && Date.now() < entry.freshUntilMs ? [entry.freshUntilMs] : []));
  React.useEffect(() => {
    if (nearest === Infinity) return;
    const timer = setTimeout(() => setPassed(n => n + 1), Math.min(nearest - Date.now(), 2_147_483_647));
    return () => clearTimeout(timer);
  }, [nearest, passed]);
  return {
    apiKey, typeKey: value => { setApiKey(value); setError(null); }, busy, connecting, error, cards, loaded, keyInput, connect, act,
    fresh: entry => entry !== null && Date.now() < entry.freshUntilMs,
  };
}

function ownerCards(list: OwnerList): OwnerCard[] {
  return [...list.wallets.map(entry => ({ wallet: entry.walletAddress, entry })), ...list.unavailable.map(wallet => ({ wallet, entry: null }))]
    .sort((a, b) => a.wallet < b.wallet ? -1 : a.wallet > b.wallet ? 1 : 0).slice(0, OWNER_WALLETS_MAX);
}

/** OWNER-SPEC 7.2: the key input and its Connect button, as one piece, so its security attributes exist once. */
export function BankrOwnerKeyField({ owner }: { owner: BankrOwner }) {
  return <div style={{ display: "flex", gap: 10, alignItems: "flex-end", flexWrap: "wrap" }}>
    <label style={{ display: "grid", gap: 6, flex: "1 1 360px", minWidth: 0 }}>
      <span className="fl-field__label">Bankr API key</span>
      <input ref={owner.keyInput} type="password" autoComplete="off" spellCheck={false} aria-label="Bankr API key" value={owner.apiKey} disabled={owner.busy} placeholder="bk_..."
        onChange={e => owner.typeKey(e.target.value)}
        style={{ ...ownerSunken, padding: "8px 10px", color: "var(--ink-1)", font: "var(--weight-medium) var(--text-sm)/1 var(--font-mono)" }} />
    </label>
    <Button variant="secondary" disabled={owner.busy || !KEY_FORMAT.test(owner.apiKey)} onClick={owner.connect}>{owner.connecting ? "Connecting..." : "Connect"}</Button>
  </div>;
}
