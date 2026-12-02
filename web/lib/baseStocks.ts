/**
 * The Base edition's fixed token facts for the browser (CORE-SPEC 5.2, 12.2). A copy, never an
 * import: `web/` reaches the plane only over HTTP. The 11 pinned B20 stocks of the 2026-11-19
 * ruling (FINDINGS 2.2), the same list and order as the plane's `BASE_PINNED_STOCKS`, and USDC on
 * Base (6 decimals). Addresses are lowercase, as every web comparison uses.
 */
export const BASE_CHAIN_ID = 8453;
export const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
export const BASE_PINNED_STOCKS: readonly { readonly symbol: string; readonly address: string }[] = [
  { symbol: "NVDAc", address: "0xb20000000000000000000078ee7ce2fe4908108c" },
  { symbol: "METAc", address: "0xb2000000000000000000008bc8786b856e61707c" },
  { symbol: "GOOGLc", address: "0xb2000000000000000000002d0ba3164cc74f58b7" },
  { symbol: "AAPLc", address: "0xb200000000000000000000c2e324d24d7eecd1fb" },
  { symbol: "SPCXc", address: "0xb2000000000000000000007b9fcbd005511acbd5" },
  { symbol: "MSFTc", address: "0xb200000000000000000000ab99cfa739e253872b" },
  { symbol: "AMZNc", address: "0xb200000000000000000000d9192b6b456483c2e8" },
  { symbol: "SNDKc", address: "0xb200000000000000000000397293cb8cda9a10c5" },
  { symbol: "MSTRc", address: "0xb2000000000000000000004884b426556b92883d" },
  { symbol: "TSLAc", address: "0xb2000000000000000000001e800a7f5189430cd0" },
  { symbol: "MUc", address: "0xb200000000000000000000fd2f87532b90095211" },
];
