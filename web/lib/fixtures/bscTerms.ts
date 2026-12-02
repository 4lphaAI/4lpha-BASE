/** UI-PORT-SPEC I5 (tests only): the BSC terms no opened Base screen may show, and a stock symbol ending in a capital B. */
export const BSC_TERMS: readonly RegExp[] = [/\bBNB\b/u, /\bBSC\b/u, /\bUSDT\b/u, /Binance/u, /PancakeSwap/iu, /\bVenus\b/u, /\bOndo\b/u, /bStock/iu, /BscScan/iu,
  /passkey/iu, /Altana/iu, /\b[A-Z]{2,5}B\b/u];
/** The writing rule of `CLAUDE.md` (audit M1): no U+2014 on a Base screen. */
export const EM_DASH = new RegExp(String.fromCharCode(0x2014), "u");
