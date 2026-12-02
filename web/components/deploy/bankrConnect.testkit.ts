// Shared by the HireAgenticTradeDeploy tests (CORE-SPEC 13.2): the Base connect step and the Base facts, so each
// test that went through the BSC QR pairing goes through the Bankr key step instead. Not a test file itself.
import { act } from "react";

/** A synthetic key in the 4.1 format; never a real key (11.1 fixtures). */
export const BANKR_TEST_KEY = "bk_test_" + "K".repeat(24);
export const PAIRING_ID = "private-pairing";

/** The plane's Base facts (4.4), USDC in lane units. */
export function bankrFacts(usdtWei: string, readAtMs: number, extra: Partial<{ walletApi: "ok" | "off" | "unavailable"; agentApi: "off" | "on" | "unknown"; status: string }> = {}) {
  return { readAtMs, status: "CONNECTED", walletApi: "ok" as const, agentApi: "off" as const, usdtWei, ...extra };
}

/** The BFF's connect answer (12.2): the four validated fields. */
export function bankrConnectAnswer(walletAddress: string, nowMs: number) {
  return { data: { pairingId: PAIRING_ID, walletAddress, state: "verified", continuationDeadlineMs: nowMs + 1_800_000 } };
}

/** Types the key, ticks the eight checklist items and presses Connect. */
export async function connectBankr(node: HTMLElement, key: string = BANKR_TEST_KEY): Promise<void> {
  const input = node.querySelector<HTMLInputElement>('input[aria-label="Bankr API key"]');
  if (input === null) throw new Error("connect step not shown");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, key);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  for (const box of [...node.querySelectorAll<HTMLInputElement>('[aria-label="Bankr key checklist"] input[type="checkbox"]')]) await act(async () => box.click());
  const connect = [...node.querySelectorAll("button")].find(b => b.textContent === "Connect");
  if (connect === undefined) throw new Error("no Connect button");
  await act(async () => connect.click());
}
