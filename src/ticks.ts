// Price <-> tick conversions for planning a range and opening the demo pool. No position math lives off chain:
// what a position holds or pays out is read from the position manager itself (desk.ts), never computed here.
const Q96 = 2n ** 96n;

/// Human price of token0 in token1 units (e.g. USDT per HSK) from sqrtPriceX96.
export function priceFromSqrt(sqrtPriceX96: bigint, dec0: number, dec1: number): number {
  const s = Number(sqrtPriceX96) / Number(Q96);
  return s * s * 10 ** (dec0 - dec1);
}

export function priceAtTick(tick: number, dec0: number, dec1: number): number {
  return 1.0001 ** tick * 10 ** (dec0 - dec1);
}

/// Tick for a human price of token0 in token1 units (floored).
export function tickAtPrice(price: number, dec0: number, dec1: number): number {
  const raw = price / 10 ** (dec0 - dec1);
  return Math.floor(Math.log(raw) / Math.log(1.0001));
}

export function alignTick(tick: number, spacing: number, mode: 'down' | 'up' | 'nearest' = 'nearest'): number {
  const q = tick / spacing;
  const r = mode === 'down' ? Math.floor(q) : mode === 'up' ? Math.ceil(q) : Math.round(q);
  return r * spacing;
}

export function sqrtPriceFromPrice(price: number, dec0: number, dec1: number): bigint {
  const raw = price / 10 ** (dec0 - dec1);
  // sqrt(raw) * 2^96 with enough precision for pool initialisation
  const s = Math.sqrt(raw);
  return BigInt(Math.floor(s * 2 ** 48)) * 2n ** 48n;
}
