"use client";

import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RainbowKitProvider, darkTheme, getDefaultConfig } from "@rainbow-me/rainbowkit";
import { injectedWallet } from "@rainbow-me/rainbowkit/wallets";
import { WagmiProvider, http } from "wagmi";
import { base } from "wagmi/chains";

import "@rainbow-me/rainbowkit/styles.css";

const projectId = process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID?.trim() ?? "";
const enableWalletConnect = /^[a-f0-9]{32}$/iu.test(projectId);

const config = getDefaultConfig({
  appName: "4lpha Agent Marketplace",
  projectId,
  ...(enableWalletConnect ? {} : { wallets: [{ groupName: "Browser wallets", wallets: [injectedWallet] }] }),
  // CORE-SPEC 12.2, condition X03: Base only. With no chain-56 entry there is no chain-56
  // transport, so nothing on a Base page can read BSC, whatever chain the extension is on.
  chains: [base],
  transports: { [base.id]: http() },
  ssr: true,
});

export function Web3Provider({ children }: { children: React.ReactNode }) {
  // One client per browser session; never recreated on re-render.
  const [queryClient] = React.useState(() => new QueryClient());

  return (
    <WagmiProvider config={config}>
      <QueryClientProvider client={queryClient}>
        <RainbowKitProvider
          theme={darkTheme({
            accentColor: "var(--brand)",
            borderRadius: "small",
            overlayBlur: "small",
          })}
        >
          {children}
        </RainbowKitProvider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}
