"use client";

import * as React from "react";
import { formatUnits } from "viem";
import { Button } from "@/design-system";
import { agenticRequest } from "@/lib/agentic";
import { isLendingPlacement, lendingReason, lendingUnits, LENDING_ACK, type LendingPlacement } from "@/lib/agenticLending";

type Binding = { wallet: string; borrower: string } & ({ pairingId: string; ownerHire?: never } | { pairingId?: never; ownerHire: string });
const USDC = (raw: string | bigint) => `${formatUnits(BigInt(raw), 6)} USDC`;
const HF = (raw: string) => formatUnits(BigInt(raw), 18);

export async function readLendingPlacement(binding: Binding, signal?: AbortSignal): Promise<LendingPlacement> {
  const path = binding.ownerHire === undefined ? `lending/placement/${binding.pairingId}` : `owner/wallets/${binding.wallet}/lending/placement?${new URLSearchParams({ hire: binding.ownerHire })}`;
  const value = await agenticRequest<unknown>(path, undefined, "POST", signal);
  if (!isLendingPlacement(value, binding.wallet, binding.borrower) || binding.ownerHire !== undefined && value.hire !== binding.ownerHire) throw new Error("The saved reserve settings could not be verified for these wallets.");
  return value;
}

function sameSaved(before: LendingPlacement, after: LendingPlacement): boolean {
  const x = before.settings, y = after.settings;
  return before.budgetUsdcRaw === after.budgetUsdcRaw && before.hire === after.hire && before.hireEndMs === after.hireEndMs
    && x.version === y.version && x.liquidBps === y.liquidBps && x.triggerHf === y.triggerHf
    && x.targetHf === y.targetHf && x.maxRepayUsdcRaw === y.maxRepayUsdcRaw && x.cooldownSeconds === y.cooldownSeconds && x.rescueCount === y.rescueCount;
}

export function BaseLendingPlacement({ pairingId, ownerHire, wallet, borrower, canWrite = true, go }: Binding & { go(route: string): void; canWrite?: boolean }) {
  const binding = React.useMemo<Binding>(() => pairingId === undefined ? { ownerHire: ownerHire!, wallet, borrower } : { pairingId, wallet, borrower }, [pairingId, ownerHire, wallet, borrower]);
  const mutationPath = ownerHire === undefined ? `lending/placement/${pairingId}` : `owner/wallets/${wallet}/lending/placement`;
  const active = React.useRef<AbortController | null>(null);
  const working = React.useRef(false);
  const editTouched = React.useRef(false);
  const [saved, setSaved] = React.useState<LendingPlacement | null>(null);
  const [edit, setEdit] = React.useState("");
  const [acknowledged, setAcknowledged] = React.useState(false);
  const [busy, setBusy] = React.useState(true);
  const [message, setMessage] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const run = React.useCallback(async (callback: (signal: AbortSignal) => Promise<void>) => {
    const signal = active.current?.signal;
    if (signal === undefined || signal.aborted || working.current) return;
    working.current = true;
    setBusy(true);
    setError(null);
    setMessage(null);
    try { await callback(signal); }
    catch (value) { if (!signal.aborted) setError(value instanceof Error ? value.message : "Settings unavailable. Refresh the saved reserve before continuing."); }
    finally { if (!signal.aborted) { working.current = false; setBusy(false); } }
  }, []);

  const reset = React.useCallback((value: LendingPlacement, signal: AbortSignal, preserveEdit = false) => {
    if (signal.aborted) return;
    setSaved(value);
    if (!preserveEdit || !editTouched.current) {
      setEdit(formatUnits(BigInt(value.settings.maxRepayUsdcRaw), 6));
      editTouched.current = false;
    }
    setAcknowledged(false);
  }, []);

  const refresh = React.useCallback(() => void run(async signal => { reset(await readLendingPlacement(binding, signal), signal, true); }), [binding, reset, run]);
  React.useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    working.current = false;
    editTouched.current = false;
    setSaved(null);
    setAcknowledged(false);
    refresh();
    return () => controller.abort();
  }, [refresh]);

  const parsed = lendingUnits(edit, 6);
  const dirty = saved !== null && parsed?.toString() !== saved.settings.maxRepayUsdcRaw;
  const expired = ownerHire === undefined && saved !== null && (saved.continuationDeadlineMs === null || saved.continuationDeadlineMs !== undefined && Date.now() >= saved.continuationDeadlineMs);
  const editable = canWrite && !expired && saved?.phase === "awaiting-placement" && !saved.placed;
  const save = () => {
    if (saved === null || !editable || !dirty || parsed === null || parsed <= 0n || parsed > BigInt(saved.budgetUsdcRaw)) return;
    const proposed = parsed.toString();
    void run(async signal => {
      const current = await readLendingPlacement(binding, signal);
      if (signal.aborted) return;
      if (!sameSaved(saved, current) || current.placed || current.phase !== "awaiting-placement") {
        reset(current, signal, true);
        throw new Error("The saved reserve changed. Review the current settings before saving.");
      }
      setAcknowledged(false);
      await agenticRequest(mutationPath, { ...(ownerHire === undefined ? {} : { hire: ownerHire }), settingsVersion: current.settings.version, lendingMaxRepayUsdcRaw: proposed }, "PATCH", signal);
      const reread = await readLendingPlacement(binding, signal);
      if (signal.aborted) return;
      const expected = { ...current, settings: { ...current.settings, version: current.settings.version + 1, maxRepayUsdcRaw: proposed } };
      if (!sameSaved(expected, reread) || reread.placed || reread.phase !== "awaiting-placement") {
        reset(reread, signal, true);
        throw new Error("The save could not be verified. Review the current settings.");
      }
      reset(reread, signal);
      setMessage(`Maximum repayment saved at ${USDC(proposed)}. Confirm the settings before placing the reserve.`);
    });
  };

  const place = () => {
    if (saved === null || !editable || dirty || !acknowledged) return;
    void run(async signal => {
      const current = await readLendingPlacement(binding, signal);
      if (signal.aborted) return;
      if (!sameSaved(saved, current) || current.placed || current.phase !== "awaiting-placement") {
        reset(current, signal);
        throw new Error("The saved reserve changed. Review and confirm the current settings.");
      }
      setAcknowledged(false);
      try {
        await agenticRequest(mutationPath, { ...(ownerHire === undefined ? {} : { hire: ownerHire }), settingsVersion: current.settings.version, lendingRepayAcknowledged: true }, "POST", signal);
      } catch (cause) {
        const readback = await readLendingPlacement(binding, signal).catch(() => null);
        if (readback === null || !readback.placed) throw cause;
        reset(readback, signal);
        return;
      }
      const reread = await readLendingPlacement(binding, signal);
      if (signal.aborted) return;
      reset(reread, signal);
      if (!reread.placed) throw new Error("Placement is unconfirmed. Refresh before taking another action.");
      setMessage("Reserve placement accepted. Follow its progress on the Health Guard page.");
    });
  };

  const cash = saved === null ? 0n : (BigInt(saved.budgetUsdcRaw) * BigInt(saved.settings.liquidBps) + 9999n) / 10000n;
  return <section aria-labelledby="lending-placement-title" style={{ display: "grid", gap: 10 }}>
    <h2 className="fl-eyebrow" id="lending-placement-title">Place reserve</h2>
    <p>Protected address (wallet A) <code style={{ overflowWrap: "anywhere" }}>{borrower}</code></p>
    <p>Funding address (wallet B) <code style={{ overflowWrap: "anywhere" }}>{wallet}</code></p>
    {saved === null ? null : <>
      <p>{USDC(saved.budgetUsdcRaw)} total · {USDC(cash)} liquid · {USDC(BigInt(saved.budgetUsdcRaw) - cash)} supplied to Aave.</p>
      <p>Act below HF {HF(saved.settings.triggerHf)} · Restore to HF {HF(saved.settings.targetHf)} · Cooldown {saved.settings.cooldownSeconds} sec · Gas for {saved.settings.rescueCount} rescues</p>
      {saved.hireEndMs == null ? null : <p>Term ends <time dateTime={new Date(saved.hireEndMs).toISOString()}>{new Date(saved.hireEndMs).toISOString()}</time></p>}
      <p>Saved max repay per event {USDC(saved.settings.maxRepayUsdcRaw)}</p>
      {saved.snapshot !== null && !saved.snapshot.giverEnabled ? <p role="alert">{lendingReason("giver-disabled")}</p> : null}
      {expired ? <p role="status">The Bankr pairing expired. Connect wallet B in My agents and open its owner page to place the saved reserve.</p> : null}
      {editable ? <>
        <label htmlFor="lending-saved-repay">Max repay per event (USDC)</label>
        <input className="fl-input" id="lending-saved-repay" inputMode="decimal" value={edit} disabled={busy} onChange={event => { editTouched.current = true; setEdit(event.target.value); setAcknowledged(false); }} />
        <Button variant="secondary" disabled={busy || !dirty || parsed === null || parsed <= 0n || parsed > BigInt(saved.budgetUsdcRaw)} onClick={save}>Save USDC max repay</Button>
        {dirty ? <p>Save the edited limit before placing the reserve.</p> : null}
        <label><input type="checkbox" checked={acknowledged} disabled={busy || dirty} onChange={event => setAcknowledged(event.target.checked)} /> {LENDING_ACK}</label>
        <Button variant="primary" onClick={place} disabled={busy || dirty || !acknowledged}>Place reserve</Button>
      </> : <p role="status">{saved.placed ? "Reserve placement accepted" : "Reserve status"} · {saved.phase.replace(/-/gu, " ")}</p>}
    </>}
    {busy ? <p role="status">Reading reserve settings…</p> : null}
    {message === null ? null : <p role="status">{message}</p>}
    {error === null ? null : <p role="alert">{error}</p>}
    <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
      <Button variant="ghost" disabled={busy} onClick={refresh}>Refresh saved settings</Button>
      <Button variant="secondary" onClick={() => go(`/agentic/${wallet}`)}>Open Health Guard</Button>
      {ownerHire === undefined ? <Button variant="ghost" onClick={() => go(`/account/${wallet}`)}>Manage wallet B</Button> : null}
    </div>
  </section>;
}
