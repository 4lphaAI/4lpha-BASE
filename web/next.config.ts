import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  agentRules: false,
  // CORE-SPEC 12.1 (W05): the replaced host gate (proxy.ts) never redirects; without this, Next's own
  // trailing-slash 308 would run before proxy.ts sees the request.
  skipTrailingSlashRedirect: true,
  turbopack: {
    root: process.cwd(),
  },
};

export default nextConfig;
