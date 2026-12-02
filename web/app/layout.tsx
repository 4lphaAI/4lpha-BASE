import type { Metadata } from "next";
import "./globals.css";
import { Web3Provider } from "@/components/Web3Provider";

const SITE_URL = "https://base.4lpha.tech";
const TITLE = "4lpha Agent Marketplace";
const DESCRIPTION =
  "Hire autonomous DeFi agents on Base. Grid, trading, LP and lending agents that run your positions 24/7.";

/* UI-PORT-SPEC 3.6, U-D6 (a): the Base chain name in the text; `og.png` is BSC artwork (and 404 at the Base proxy), so no
   image is declared until a Base image exists. Ruled after the audit (L1, 2026-11-27): the Base domain and a Twitter card
   without an image. Revision 2 (2026-11-28): the marketplace shows all four kinds again, so the description is BSC's. */
export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: TITLE,
  description: DESCRIPTION,
  applicationName: TITLE,
  openGraph: {
    type: "website",
    url: SITE_URL,
    siteName: TITLE,
    title: TITLE,
    description: DESCRIPTION,
  },
  twitter: {
    card: "summary",
    site: "@4lpha_agent",
    creator: "@4lpha_agent",
    title: TITLE,
    description: DESCRIPTION,
  },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>
        <Web3Provider>{children}</Web3Provider>
      </body>
    </html>
  );
}
