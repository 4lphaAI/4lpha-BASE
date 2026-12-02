/** Walk from the active bin. Only pass bounds whose crossings are all known. */
export function liquidityBins(input: {
  readonly active: bigint; readonly currentBin: number; readonly spacing: number;
  readonly low: number; readonly high: number; readonly netAt: ReadonlyMap<number, bigint>;
}): { readonly tickLower: number; readonly liquidity: bigint }[] {
  const { active, currentBin, spacing, low, high, netAt } = input;
  const below = [];
  let running = active;
  for (let bin = currentBin - spacing; bin >= low; bin -= spacing) {
    running -= netAt.get(bin + spacing) ?? 0n;
    below.push({ tickLower: bin, liquidity: running < 0n ? 0n : running });
  }
  const bins = below.reverse();
  running = active;
  for (let bin = currentBin; bin <= high; bin += spacing) {
    if (bin !== currentBin) running += netAt.get(bin) ?? 0n;
    bins.push({ tickLower: bin, liquidity: running < 0n ? 0n : running });
  }
  return bins;
}
