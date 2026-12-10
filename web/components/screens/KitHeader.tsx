"use client";
/* Ported from the Claude Design export (ui_kits/marketplace/KitHeader.jsx).
   The JSX body is unchanged; only the IIFE wrapper, the design-system
   namespace proxies and the window globals became real imports/exports. */
import React from "react";
import { useConnectModal } from "@rainbow-me/rainbowkit";
import { useAccount, useDisconnect, useSwitchChain } from "wagmi";
import { Button, Icon, Input, PROTOCOL_LOGOS } from "@/design-system";
import { RESOURCES } from "@/lib/design-resources";
import { TUTORIAL_PLAYLIST } from "@/lib/tutorials";
import { BASE_CHAIN_ID } from "@/lib/baseStocks";
import { WallpaperButton } from "@/components/wallpaper/Wallpaper";

/** UI-PORT-SPEC 8: the network chip's mark, the Base square (`public/design/protocols/base.svg`). */
const BASE_MARK = PROTOCOL_LOGOS.base;
/** Operator, 2026-12-10: the Solana edition in the network menu, with the SOL edition's own header mark (copied from its `web/public/assets/solana.png`). */
const SOLANA_MARK = "/design/protocols/solana.png";

/**
 * CORE-SPEC 12.1, condition X03: the header's wallet control on Base. RainbowKit's
 * `ConnectButton` calls `useProfile`, which reads a balance on whatever chain the wallet is
 * on; so this control reads only wagmi's account state, opens RainbowKit's connect modal
 * (which reads no balance) to connect, and asks the wallet to switch to Base otherwise. The
 * account modal is not opened from here: it reads the balance when open. Disconnect is the
 * chip's own menu instead (operator ruling of 2026-11-23).
 */
function WalletControl() {
  const [ready, setReady] = React.useState(false);
  React.useEffect(() => setReady(true), []);
  const { address, chainId, isConnected } = useAccount();
  const { openConnectModal } = useConnectModal();
  const { switchChain } = useSwitchChain();
  const { disconnect } = useDisconnect();
  const [menuOpen, setMenuOpen] = React.useState(false);
  if (!ready || !isConnected || address === undefined) {
    return (
      <Button className="fl-wallet-button" variant="primary" icon={<Icon name="wallet" size={15} />} onClick={openConnectModal}
        style={!ready ? { opacity: 0, pointerEvents: "none", userSelect: "none" } : undefined}
        aria-hidden={!ready}>Connect wallet</Button>
    );
  }
  if (chainId !== BASE_CHAIN_ID) {
    return <Button className="fl-wallet-button" variant="primary" icon={<Icon name="wallet" size={15} />} onClick={() => switchChain({ chainId: BASE_CHAIN_ID })}>Switch to Base</Button>;
  }
  // The chip opens a one-item menu of our own: wagmi's `disconnect` reads nothing from the chain.
  return (
    <span style={{ position: "relative" }}>
      <button type="button" className="fl-wallet-account" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen(!menuOpen)}
        style={{ display: "flex", alignItems: "center", gap: 8, height: 34, padding: "0 12px", border: "1px solid var(--line-2)", borderRadius: "var(--radius-sm)", background: "var(--raised)", font: "var(--type-metric-sm)", color: "var(--ink-1)", cursor: "pointer" }}>
        <Icon name="wallet" size={14} />{address.slice(0, 4)}{"…"}{address.slice(-4)}
      </button>
      {menuOpen && (
        <ul role="menu" className="fl-netmenu">
          <li role="none" style={{ listStyle: "none" }}>
            <button type="button" role="menuitem" className="fl-netmenu__opt" onClick={() => { setMenuOpen(false); disconnect(); }}
              style={{ width: "100%", border: 0, background: "transparent", cursor: "pointer" }}>Disconnect</button>
          </li>
        </ul>
      )}
    </span>
  );
}

function KitHeader({ route, go, search, onSearchChange }: {
  route: string;
  go: (r: string) => void;
  search: string;
  onSearchChange: (value: string) => void;
}) {
  const [netOpen, setNetOpen] = React.useState(false);
  // UI-PORT-SPEC Revision 2 (operator, 2026-11-28): "Skill" is not ported to Base, so its link is not in the Base header.
  const nav: Array<[string, string]> = [["/", "Marketplace"], ["/account", "Account"]];
  const isOn = (href: string) => route.startsWith(href) && (href !== "/" || route === "/");
  // `whiteSpace: nowrap` keeps a label and its external icon on one line: the
  // nav shares the header row with a flexible search field, so at 1280px the
  // links get compressed and a two-word or icon-bearing item would otherwise
  // wrap under itself. The search box absorbs the difference instead.
  const linkBase = { padding: "0 10px", height: 28, display: "flex", alignItems: "center", gap: 6, borderRadius: "var(--radius-sm)", font: "var(--weight-medium) var(--text-base)/1 var(--font-sans)", textDecoration: "none", whiteSpace: "nowrap" as const, flex: "0 0 auto" };
  return (
    <header className="fl-header">
      <a className="fl-brand" href="#" onClick={(e) => { e.preventDefault(); go("/"); }} style={{ display: "flex", alignItems: "center", gap: 9, textDecoration: "none" }}>
        <img className="fl-brand__logo" src={RESOURCES.brandLogo} alt="4lpha" style={{ width: 150, height: 150, borderRadius: "var(--radius-sm)" }} />
      </a>
      <nav className="fl-primary-nav" aria-label="Primary navigation" style={{ display: "flex", alignItems: "center", gap: 2 }}>
        {nav.map(([href, label]) => (
          <a key={href} href="#" className={"fl-navlink" + (isOn(href) ? " fl-navlink--active" : "")} onClick={(e) => { e.preventDefault(); go(href); }}
            style={{ ...linkBase, color: isOn(href) ? "var(--brand)" : "var(--text-muted)" }}>{label}</a>
        ))}
        <span aria-disabled="true" title="Available after the hackathon"
          style={{ ...linkBase, color: "var(--text-disabled)", background: "transparent", cursor: "not-allowed" }}>List your agent</span>
        <a href="https://x.com/4lpha_agent" target="_blank" rel="noreferrer" className="fl-navlink" style={{ ...linkBase, color: "var(--text-muted)" }}>X</a>
        <a href="https://docs.4lpha.tech/base" target="_blank" rel="noreferrer" className="fl-navlink" style={{ ...linkBase, color: "var(--text-muted)" }}>Docs<Icon name="external" size={12} /></a>
        <a href={TUTORIAL_PLAYLIST} target="_blank" rel="noreferrer" className="fl-navlink" style={{ ...linkBase, color: "var(--text-muted)" }}>Tutorial<Icon name="external" size={12} /></a>
      </nav>
      <div className="fl-header-search" style={{ flex: 1, maxWidth: 320 }}>
        <Input
          icon={<Icon name="search" size={15} />}
          placeholder="Search agents"
          aria-label="Search agents"
          type="search"
          value={search}
          onChange={(event: React.ChangeEvent<HTMLInputElement>) => onSearchChange(event.target.value)}
        />
      </div>
      <div className="fl-header-actions" style={{ display: "flex", alignItems: "center", gap: 8, marginLeft: "auto" }}>
        {/* Network selector. Base is the only network this edition serves, so
            the menu lists exactly one option, plus the external link to the
            other edition. UI-PORT-SPEC 8: the Base square mark in the place of
            the BSC chain logo. */}
        <span className="fl-header-network" style={{ position: "relative" }}>
          <button type="button" aria-haspopup="listbox" aria-expanded={netOpen} onClick={() => setNetOpen(!netOpen)} className="fl-netbtn">
            <img src={BASE_MARK} alt="" style={{ width: 16, height: 16, flex: "0 0 auto" }} />
            <span>BASE</span>
            <Icon name="chevron-down" size={14} />
          </button>
          {netOpen && (
            <ul role="listbox" className="fl-netmenu">
              <li role="option" aria-selected="true" className="fl-netmenu__opt">
                <img src={BASE_MARK} alt="" style={{ width: 16, height: 16, flex: "0 0 auto" }} />
                <span>BASE</span>
              </li>
              <li role="option" aria-selected="false" style={{ listStyle: "none" }}>
                <a href="https://4lpha.tech/" target="_blank" rel="noreferrer" className="fl-netmenu__opt" style={{ textDecoration: "none" }}>
                  <img src={RESOURCES.bnbChain} alt="" style={{ width: 16, height: 16, flex: "0 0 auto" }} />
                  <span>BSC</span>
                </a>
              </li>
              <li role="option" aria-selected="false" style={{ listStyle: "none" }}>
                <a href="https://sol.4lpha.tech/" target="_blank" rel="noreferrer" className="fl-netmenu__opt" style={{ textDecoration: "none" }}>
                  <img src={SOLANA_MARK} alt="" style={{ width: 16, height: 16, flex: "0 0 auto", borderRadius: 4 }} />
                  <span>SOL</span>
                </a>
              </li>
            </ul>
          )}
        </span>
        <WallpaperButton />
        {/* The design's markup; the state behind it is wagmi's, with no balance hook (X03). */}
        <span className="fl-header-wallet"><WalletControl /></span>
      </div>
    </header>
  );
}

export { KitHeader };
