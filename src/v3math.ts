// Uniswap V3 math in bigint, for HSKSwap (a V3 deployment). Ported from the V3 whitepaper formulas.
const Q96 = 2n ** 96n;
export const MIN_TICK = -887272;
export const MAX_TICK = 887272;

export function sqrtPriceAtTick(tick: number): bigint {
  const absTick = BigInt(Math.abs(tick));
  let ratio = (absTick & 0x1n) !== 0n ? 0xfffcb933bd6fad37aa2d162d1a594001n : 0x100000000000000000000000000000000n;
  const m: [bigint, bigint][] = [
    [0x2n, 0xfff97272373d413259a46990580e213an], [0x4n, 0xfff2e50f5f656932ef12357cf3c7fdccn],
    [0x8n, 0xffe5caca7e10e4e61c3624eaa0941cd0n], [0x10n, 0xffcb9843d60f6159c9db58835c926644n],
    [0x20n, 0xff973b41fa98c081472e6896dfb254c0n], [0x40n, 0xff2ea16466c96a3843ec78b326b52861n],
    [0x80n, 0xfe5dee046a99a2a811c461f1969c3053n], [0x100n, 0xfcbe86c7900a88aedcffc83b479aa3a4n],
    [0x200n, 0xf987a7253ac413176f2b074cf7815e54n], [0x400n, 0xf3392b0822b70005940c7a398e4b70f3n],
    [0x800n, 0xe7159475a2c29b7443b29c7fa6e889d9n], [0x1000n, 0xd097f3bdfd2022b8845ad8f792aa5825n],
    [0x2000n, 0xa9f746462d870fdf8a65dc1f90e061e5n], [0x4000n, 0x70d869a156d2a1b890bb3df62baf32f7n],
    [0x8000n, 0x31be135f97d08fd981231505542fcfa6n], [0x10000n, 0x9aa508b5b7a84e1c677de54f3e99bc9n],
    [0x20000n, 0x5d6af8dedb81196699c329225ee604n], [0x40000n, 0x2216e584f5fa1ea926041bedfe98n],
    [0x80000n, 0x48a170391f7dc42444e8fa2n],
  ];
  for (const [bit, mul] of m) if ((absTick & bit) !== 0n) ratio = (ratio * mul) >> 128n;
  if (tick > 0) ratio = (2n ** 256n - 1n) / ratio;
  return (ratio >> 32n) + (ratio % (1n << 32n) === 0n ? 0n : 1n);
}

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

/// Token amounts held by `liquidity` between two sqrt prices, at the current sqrt price.
export function amountsForLiquidity(sqrtP: bigint, sqrtA: bigint, sqrtB: bigint, liquidity: bigint): [bigint, bigint] {
  if (sqrtA > sqrtB) [sqrtA, sqrtB] = [sqrtB, sqrtA];
  if (sqrtP <= sqrtA) return [(liquidity * Q96 * (sqrtB - sqrtA)) / sqrtB / sqrtA, 0n];
  if (sqrtP >= sqrtB) return [0n, (liquidity * (sqrtB - sqrtA)) / Q96];
  return [(liquidity * Q96 * (sqrtB - sqrtP)) / sqrtB / sqrtP, (liquidity * (sqrtP - sqrtA)) / Q96];
}
