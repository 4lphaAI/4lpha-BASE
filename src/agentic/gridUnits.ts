import type { Address } from "viem";
import { BASE_USDC, baseTokenDecimals, baseToLane, baseToRaw } from "./base.js";

/**
 * GRID-SPEC 3: the decimals boundary of the grid lane. Inside the lane every token amount is a raw pool unit (USDC 10^-6,
 * stock 10^-8); lane units (10^-18) cross the boundary only at the settings, the hire facts, the public view and the arm swap
 * with its quote (3.4). The brands exist at compile time only (3.2): a raw USDC amount passed where raw stock is expected, or
 * a lane amount where a raw one is expected, does not compile. Arithmetic on a branded value yields a plain bigint, which a
 * builder must brand again through the functions below, so a conversion is always visible at the call site.
 */
declare const brand: unique symbol;
export type RawUsdc = bigint & { readonly [brand]: "raw-usdc" };
export type RawStock = bigint & { readonly [brand]: "raw-stock" };
export type LaneWei = bigint & { readonly [brand]: "lane-wei" };

/** 3.3: a negative raw amount is refused before any conversion; it never reaches `baseToLane`. */
function nonNegative(value: bigint): bigint {
  if (value < 0n) throw new Error("GRID_NEGATIVE_RAW");
  return value;
}
export function rawUsdc(value: bigint): RawUsdc { return nonNegative(value) as RawUsdc; }
export function rawStock(value: bigint): RawStock { return nonNegative(value) as RawStock; }
export function laneWei(value: bigint): LaneWei { return nonNegative(value) as LaneWei; }

/** The stock must be a pinned B20 stock (8 decimals); USDC and any unpinned token are refused at the boundary table. */
function stockOnly(stock: Address): Address {
  if (baseTokenDecimals(stock) !== 8) throw new Error("GRID_NOT_A_STOCK");
  return stock;
}
export function usdcToLane(raw: RawUsdc): LaneWei { return baseToLane(BASE_USDC, nonNegative(raw)) as LaneWei; }
export function stockToLane(stock: Address, raw: RawStock): LaneWei { return baseToLane(stockOnly(stock), nonNegative(raw)) as LaneWei; }
/** `baseToRaw` refuses an off-grid or negative lane amount; it never rounds (CORE-SPEC 5.2). */
export function laneToUsdc(lane: LaneWei): RawUsdc { return baseToRaw(BASE_USDC, lane) as RawUsdc; }
export function laneToStock(stock: Address, lane: LaneWei): RawStock { return baseToRaw(stockOnly(stock), lane) as RawStock; }
