/**
 * The logos of the 11 pinned B20 stocks (operator hotfix 2026-11-29), keyed by the stock's lowercase address as in
 * `lib/baseStocks.ts`. Each URL is the issuer's own icon on Coinbase's metadata host, loaded by the browser at run time
 * (hotlinked, never downloaded into the repository). `TokenIcon` falls back to the symbol's first letter when an image
 * fails to load, so a missing logo never shows a broken image. USDC uses the local file of the UI port.
 */
export const BASE_STOCK_ICONS: Readonly<Record<string, string>> = {
  // NVDAc
  "0xb20000000000000000000078ee7ce2fe4908108c": "https://metadata.coinbase.com/equity_icons/1fee9b7a44e800d438dd9d96c3283e05784c925c2c871a48ff735950740b551a.png",
  // METAc
  "0xb2000000000000000000008bc8786b856e61707c": "https://metadata.coinbase.com/equity_icons/1cedbfb3caee9498470945ff5041715b8c90921d904b3567a43bc4df82069e66.png",
  // GOOGLc
  "0xb2000000000000000000002d0ba3164cc74f58b7": "https://metadata.coinbase.com/equity_icons/0e80e31df40f7c42b49a3c7f6d23c6351625d73f235aeb69006ddee9221702b0.png",
  // AAPLc
  "0xb200000000000000000000c2e324d24d7eecd1fb": "https://metadata.coinbase.com/equity_icons/873819f4b14efe44b94abecbc8e8864d2998163abd0ca55b449ee6eb07d0d94c.png",
  // SPCXc
  "0xb2000000000000000000007b9fcbd005511acbd5": "https://metadata.coinbase.com/equity_icons/79fa65beabbe27c7b84a38b8f67a492793a0c203a5312c8feddc23e4b7c66b79.png",
  // MSFTc
  "0xb200000000000000000000ab99cfa739e253872b": "https://metadata.coinbase.com/equity_icons/e90930ade985016f48816c6bd9fd1e8274b28507f4833881b3a16c77c2a3e2e7.png",
  // AMZNc
  "0xb200000000000000000000d9192b6b456483c2e8": "https://metadata.coinbase.com/equity_icons/06d3c2cac2c89e3a8bc4b2fe40ff259f104b55244321dea400e44b22f215896b.png",
  // SNDKc
  "0xb200000000000000000000397293cb8cda9a10c5": "https://metadata.coinbase.com/equity_icons/495de6bc9902690826d533b9506494890f59d611d10f04231c00936f659bb0cb.png",
  // MSTRc
  "0xb2000000000000000000004884b426556b92883d": "https://metadata.coinbase.com/equity_icons/496024423dd795f8b547ffa0668f12a1e6bf09af247534754546a1a6661c7969.png",
  // TSLAc
  "0xb2000000000000000000001e800a7f5189430cd0": "https://metadata.coinbase.com/equity_icons/a3b67028295d0e9fa3182c867b8a9afed5ebcbd8c012de3a46e160ae5e490980.png",
  // MUc
  "0xb200000000000000000000fd2f87532b90095211": "https://metadata.coinbase.com/equity_icons/25fc96eaeae0e9dc2490307a8cae3d153045c29caff8b90679abea6dcfcf7d95.png",
};

/** The local USDC mark (`public/design/protocols/usdc.svg`). */
export const BASE_USDC_ICON = "/design/protocols/usdc.svg";

/** A pinned stock's logo URL, or `null` for any other address (the caller's `TokenIcon` then shows the letter). */
export function baseStockIcon(address: string | null | undefined): string | null {
  return typeof address === "string" ? BASE_STOCK_ICONS[address.toLowerCase()] ?? null : null;
}
