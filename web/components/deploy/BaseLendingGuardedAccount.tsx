"use client";

import * as React from "react";
import { useConnectModal } from "@rainbow-me/rainbowkit";
import { getAccount, getConnectorClient, watchAccount } from "wagmi/actions";
import { base } from "viem/chains";
import { formatUnits } from "viem";
import { getChainId, writeContract } from "viem/actions";
import { useAccount, useConfig, useSwitchChain } from "wagmi";
import { Button } from "@/design-system";
import { agenticRequest } from "@/lib/agentic";
import { isLendingPreview, lendingAddress, lendingReason, LENDING_CHAIN, LENDING_GIVER, LENDING_GRANT_ABI, LENDING_NOTE, LENDING_SPOKE, type LendingPreview } from "@/lib/agenticLending";

const grantDeadlineMs = 90_000;

export async function readLendingPreview(borrower: string, signal?: AbortSignal): Promise<LendingPreview> {
  const result = await agenticRequest<unknown>(`lending/preview?${new URLSearchParams({ borrower })}`, undefined, "POST", signal);
  if (!isLendingPreview(result, borrower)) throw new Error("Aave returned an unavailable or inconsistent wallet preview.");
  return result;
}

export function BaseLendingGuardedAccount({ onPreview }: { onPreview(preview: LendingPreview | null): void }) {
  const { address, chainId } = useAccount();
  const config = useConfig();
  const { openConnectModal } = useConnectModal();
  const { switchChain } = useSwitchChain();
  const [input, setInput] = React.useState("");
  const [preview, setPreview] = React.useState<LendingPreview | null>(null);
  const [status, setStatus] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [awaitingRead, setAwaitingRead] = React.useState(false);
  const request = React.useRef<AbortController | null>(null);
  const grant = React.useRef<{ controller: AbortController; borrower: string } | null>(null);
  const text = input.trim().toLowerCase();
  const belongs = address !== undefined && address.toLowerCase() === text;
  const canGrant = belongs && chainId === LENDING_CHAIN;

  const show = React.useCallback((value: LendingPreview | null) => { setPreview(value); onPreview(value); }, [onPreview]);

  React.useEffect(() => () => { request.current?.abort(); grant.current?.controller.abort(); }, []);
  React.useEffect(() => watchAccount(config, { onChange: (next, previous) => {
    if (next.address === previous.address && next.chainId === previous.chainId && next.connector?.uid === previous.connector?.uid) return;
    if (grant.current !== null) {
      grant.current.controller.abort();
      grant.current = null;
      setBusy(false);
      setAwaitingRead(false);
      setStatus(null);
      setError("The browser wallet changed. Check wallet A before continuing.");
      show(null);
    }
  } }), [config, show]);

  const edit = (next: string) => {
    request.current?.abort();
    grant.current?.controller.abort();
    grant.current = null;
    setInput(next);
    setBusy(false);
    setAwaitingRead(false);
    setStatus(null);
    setError(null);
    show(null);
  };

  const check = async () => {
    if (!lendingAddress(text) || grant.current !== null) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    show(null);
    setError(null);
    setStatus("Reading wallet A on Base…");
    setBusy(true);
    try {
      const value = await readLendingPreview(text, controller.signal);
      if (controller.signal.aborted) return;
      show(value);
      if (value.giverEnabled) setAwaitingRead(false);
      setStatus(null);
    } catch {
      if (!controller.signal.aborted) { setError("Wallet A could not be read at an agreed Base block. Check again."); setStatus(null); }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  const enable = async () => {
    if (preview?.borrower.toLowerCase() !== text || preview.giverEnabled || !preview.supported || !canGrant || !lendingAddress(text)
      || grant.current !== null || busy || awaitingRead) return;
    request.current?.abort();
    const controller = new AbortController();
    const locked = getAccount(config);
    if (locked.status !== "connected" || locked.address.toLowerCase() !== text || locked.chainId !== LENDING_CHAIN || locked.connector === undefined) return;
    grant.current = { controller, borrower: text };
    setBusy(true);
    setError(null);
    setStatus("Checking Aave Giver on Base…");
    const current = () => {
      const account = getAccount(config);
      return !controller.signal.aborted && account.status === "connected" && account.address.toLowerCase() === text
        && account.chainId === LENDING_CHAIN && account.connector?.uid === locked.connector.uid;
    };
    try {
      const before = await readLendingPreview(text, controller.signal);
      if (!current()) return;
      if (!before.supported) { show(before); setStatus(null); return; }
      if (before.giverEnabled) { show(before); setStatus("Aave Giver verified on Base."); return; }
      const client = await getConnectorClient(config, { connector: locked.connector, chainId: LENDING_CHAIN, account: locked.address });
      if (!current()) return;
      if (client.account.address.toLowerCase() !== text || await getChainId(client) !== LENDING_CHAIN) throw new Error("Wallet A connection changed.");
      if (!current()) return;
      setStatus("Confirm Enable Aave Giver in wallet A.");
      await writeContract(client, { address: LENDING_SPOKE, abi: LENDING_GRANT_ABI, functionName: "setUserPositionManager",
        args: [LENDING_GIVER, true], account: locked.address, chain: base });
      if (!current()) return;
      setAwaitingRead(true);
      setStatus("Approval sent. Waiting for Aave Giver to be verified on Base…");
      const until = Date.now() + grantDeadlineMs;
      while (current() && Date.now() < until) {
        try {
          const observed = await readLendingPreview(text, controller.signal);
          if (!current()) return;
          if (observed.giverEnabled && BigInt(observed.observationBlock) > BigInt(before.observationBlock)) {
            show(observed);
            setAwaitingRead(false);
            setStatus("Aave Giver verified on Base.");
            return;
          }
        } catch { if (!current()) return; }
        await new Promise<void>(resolve => setTimeout(resolve, 3_000));
      }
      if (current()) setStatus("Approval sent. Check wallet A again to verify Giver.");
    } catch {
      if (current()) { show(null); setStatus(null); setError("Wallet A approval was interrupted. Check wallet A before continuing."); }
    } finally {
      if (grant.current?.controller === controller) { grant.current = null; setBusy(false); }
    }
  };

  return <section aria-labelledby="base-guarded-heading" style={{ display: "grid", gap: 10 }}>
    <h2 className="fl-eyebrow" id="base-guarded-heading">Guarded account</h2>
    <label htmlFor="base-lending-borrower">Protected address (wallet A)</label>
    <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
      <input className="fl-input" id="base-lending-borrower" value={input} onChange={event => edit(event.target.value)}
        spellCheck={false} autoComplete="off" placeholder="0x…" style={{ flex: "1 1 320px", minWidth: 0 }} />
      {address !== undefined && !belongs ? <Button variant="ghost" onClick={() => edit(address)}>Use connected address</Button> : null}
      <Button variant="secondary" disabled={!lendingAddress(text) || busy} onClick={() => void check()}>Check account</Button>
    </div>
    <p>Wallet A holds the loan and collateral on AAVE. A separate Bankr wallet (wallet B) funds the guard.</p>
    {preview !== null ? <>
      <dl style={{ display: "grid", gridTemplateColumns: "max-content 1fr", gap: "6px 14px" }}>
        <dt>Collateral</dt><dd>{preview.collaterals.length === 0 ? "None supported" : preview.collaterals.map(asset => `${formatUnits(BigInt(asset.amountRaw), asset.decimals)} ${asset.symbol}`).join(" · ")}</dd>
        <dt>USDC debt</dt><dd>{formatUnits(BigInt(preview.debtUsdcRaw), 6)} USDC</dd>
        <dt>Health factor</dt><dd>{preview.healthFactor === null ? "Unavailable" : formatUnits(BigInt(preview.healthFactor), 18)}</dd>
        <dt>Aave Giver</dt><dd>{preview.giverEnabled ? "Enabled" : "Approval required"}</dd>
        <dt>Observed</dt><dd>Block {preview.observationBlock} · {new Date(preview.observationAt).toISOString()}</dd>
      </dl>
      {!preview.supported && lendingReason(preview.reason) !== null ? <p role="alert">{lendingReason(preview.reason)}</p> : null}
      {preview.supported && !preview.giverEnabled ? <>
        <p>{LENDING_NOTE}</p>
        {address === undefined && openConnectModal !== undefined ? <Button variant="ghost" onClick={openConnectModal}>Connect wallet A</Button> : null}
        {address !== undefined && !belongs ? <p>Connect the protected address in your browser wallet.</p> : null}
        {belongs && chainId !== LENDING_CHAIN ? <Button variant="ghost" onClick={() => switchChain({ chainId: LENDING_CHAIN })}>Switch wallet A to Base</Button> : null}
        <Button variant="primary" disabled={!canGrant || busy || awaitingRead} onClick={() => void enable()}>Enable Aave Giver</Button>
      </> : null}
    </> : null}
    {status === null ? null : <p role="status">{status}</p>}
    {error === null ? null : <p role="alert">{error}</p>}
  </section>;
}
