// The desk's decision rules. Pure and deterministic: same state and settings in, same action out.
// No language model takes part in a decision; the model only turns chat into settings (intent.ts).
import { alignTick, tickAtPrice } from './v3math.js';

export type Risk = 'low' | 'medium' | 'high';

/// What the user sets in chat. The on-chain mandate caps all of it.
export interface Settings {
  sizePct: number; // share of the vault's balances to put into a position (0-100)
  intervalSec: number; // how often the desk looks (trade frequency)
  risk: Risk; // range width and size appetite
  lossLimitPct: number; // agent's own stop: exit when the position is this far behind simply holding
  tradeBufferBps: number; // extra edge required beyond the pool fee before an inventory trade
  paused: boolean;
}

export const DEFAULT_SETTINGS: Settings = { sizePct: 60, intervalSec: 60, risk: 'medium', lossLimitPct: 3, tradeBufferBps: 20, paused: false };

/// Range half-width in ticks for each risk setting (fixed, no volatility model): tighter = more fees, more exposure.
/// 400 ticks is about ±4% around the exchange price.
export const RISK_HALF_WIDTH: Record<Risk, number> = { low: 700, medium: 400, high: 240 };

export interface Mandate {
  maxAmount0: bigint; maxAmount1: bigint; maxSwapIn0: bigint; maxSwapIn1: bigint;
  minWidth: number; maxWidth: number; maxSpotTwapGap: number; maxSwapMove: number;
  stopLower: number; stopUpper: number; minInterval: number; twapWindow: number;
}

export interface DeskState {
  fair: number; // USDT per HSK
  spotTick: number;
  twapTick: number | null; // null: the pool has no history over the mandate's TWAP window yet
  poolPrice: number; // USDT per HSK
  hskIsToken0: boolean;
  dec0: number; dec1: number;
  spacing: number;
  feeBps: number; // pool fee in bps (30 for 0.3%)
  bal0: bigint; bal1: bigint; // idle in the vault
  position: null | { tickLower: number; tickUpper: number; amount0: bigint; amount1: bigint; fees0: bigint; fees1: bigint; liquidity?: bigint };
  lossVsHoldPct: number; // > 0 means behind holding the starting tokens
  mandate: Mandate;
  stopped: boolean; paused: boolean;
  secondsSinceRebalance: number;
  gasLeftWei: bigint; // the agent key's native balance
  gasReserveWei: bigint; // kept back so the exit can always be paid for (exit gas at the fee cap)
  sendCostWei: bigint; // the most one discretionary send can cost (its gas limit at the same fee cap)
  riskUsd: number; // idle risk token in the vault, valued at fair (what an exit still has to sell)
}

export type Action =
  | { kind: 'hold'; reason: string; facts: Record<string, unknown> }
  | { kind: 'exit'; reason: string; facts: Record<string, unknown>; pull: boolean } // pull = close the position and stop first
  | {
      kind: 'rebalance'; reason: string; facts: Record<string, unknown>;
      close: boolean;
      swap: null | { zeroForOne: boolean; amountIn: bigint; limitTick: number };
      mint: null | { tickLower: number; tickUpper: number; amount0: bigint; amount1: bigint };
    };

/// Pool tick for a USDT-per-HSK price, whichever token is token0.
/// A position earns fees while the pool's own price is inside it: lower <= spot tick < upper (V3's active
/// range excludes the upper tick). The exchange price does not decide this; the pool can sit elsewhere.
export function inRange(p: { tickLower: number; tickUpper: number } | null, spotTick: number): boolean {
  return !!p && p.tickLower <= spotTick && spotTick < p.tickUpper;
}

export function tickForUsdPrice(s: Pick<DeskState, 'hskIsToken0' | 'dec0' | 'dec1'>, usdPerHsk: number): number {
  return s.hskIsToken0 ? tickAtPrice(usdPerHsk, s.dec0, s.dec1) : tickAtPrice(1 / usdPerHsk, s.dec0, s.dec1);
}

/// The quote's range: centred on the exchange price, as wide as the risk setting within the mandate's widths,
/// and inside the stop band. Ticks sit on the pool's spacing, so the only widths that exist are the multiples
/// of the spacing between minWidth and maxWidth that also fit the band; the risk width is clamped into that
/// set, and where the band cuts the range it slides inward at that width. When the set is empty no range can
/// be minted and this returns null.
export function rangeFor(s: DeskState, settings: Settings): { tickLower: number; tickUpper: number; halfWidth: number } | null {
  const center = tickForUsdPrice(s, s.fair);
  const lo = alignTick(s.mandate.stopLower, s.spacing, 'up'), hi = alignTick(s.mandate.stopUpper, s.spacing, 'down');
  const fewest = Math.max(alignTick(s.mandate.minWidth, s.spacing, 'up'), s.spacing);
  const most = Math.min(alignTick(s.mandate.maxWidth, s.spacing, 'down'), hi - lo);
  if (fewest > most) return null;
  const width = Math.min(Math.max(alignTick(2 * RISK_HALF_WIDTH[settings.risk], s.spacing, 'up'), fewest), most);
  let tickLower = alignTick(center - width / 2, s.spacing, 'down');
  let tickUpper = tickLower + width;
  if (tickLower < lo) { tickLower = lo; tickUpper = lo + width; }
  if (tickUpper > hi) { tickUpper = hi; tickLower = hi - width; }
  return { tickLower, tickUpper, halfWidth: width / 2 };
}

function min(a: bigint, b: bigint) { return a < b ? a : b; }

export function decide(s: DeskState, settings: Settings): Action {
  const fairTick = tickForUsdPrice(s, s.fair);
  const gapBps = Math.round(((s.fair - s.poolPrice) / s.fair) * 10000); // > 0: pool cheaper than exchanges
  const facts: Record<string, unknown> = {
    fair: s.fair, poolPrice: s.poolPrice, gapBps, fairTick, spotTick: s.spotTick, twapTick: s.twapTick,
    lossVsHoldPct: Number(s.lossVsHoldPct.toFixed(3)),
    position: s.position ? { tickLower: s.position.tickLower, tickUpper: s.position.tickUpper } : null,
  };

  if (s.paused || settings.paused) return { kind: 'hold', reason: 'Paused by the owner.', facts };
  if (s.stopped) {
    if (!s.position && s.riskUsd >= 0.01)
      return { kind: 'exit', pull: false, reason: `Stopped; ${s.riskUsd.toFixed(2)} USDT of inventory left to sell, within the TWAP bound.`, facts };
    return { kind: 'hold', reason: 'Vault is stopped; only the owner can resume it.', facts };
  }

  // 1. Risk first: behind holding by more than the user's limit -> pull liquidity, then sell to USDT.
  if (s.position && s.lossVsHoldPct > settings.lossLimitPct)
    return { kind: 'exit', pull: true, reason: `Position is ${s.lossVsHoldPct.toFixed(2)}% behind holding, past the ${settings.lossLimitPct}% loss limit.`, facts };
  // fair price already beyond the on-chain stop band: leave before the TWAP gets there
  const fairInBand = fairTick >= s.mandate.stopLower && fairTick <= s.mandate.stopUpper;
  if (!fairInBand) return s.position || s.riskUsd >= 0.01
    ? { kind: 'exit', pull: true, reason: 'Exchange price is outside the owner\'s stop band.', facts }
    : { kind: 'hold', reason: 'Exchange price is outside the owner\'s stop band; staying in USDT, not quoting.', facts };
  // gas budget: a discretionary send must leave the exit reserve intact even if it costs its full gas limit
  if (s.gasLeftWei < s.sendCostWei + s.gasReserveWei) {
    const hsk = (x: bigint) => (Number(x) / 1e18).toFixed(5);
    return { kind: 'hold', reason: `Gas budget: ${hsk(s.gasLeftWei)} HSK left; a re-quote may cost up to ${hsk(s.sendCostWei)} HSK and ${hsk(s.gasReserveWei)} HSK stays kept for an exit; not re-quoting.`, facts };
  }

  if (s.secondsSinceRebalance < Math.max(s.mandate.minInterval, settings.intervalSec))
    return { kind: 'hold', reason: 'Waiting: inside the trade-frequency limit.', facts };
  // everything below plans a trade against the TWAP; with none readable the desk only marks, and the loss
  // limit and the band above still act (a pull reads no oracle)
  if (s.twapTick === null)
    return { kind: 'hold', reason: `The pool has no TWAP over the mandate's ${s.mandate.twapWindow}s window yet; not trading against it.`, facts };
  if (Math.abs(s.spotTick - s.twapTick) > s.mandate.maxSpotTwapGap)
    return { kind: 'hold', reason: 'Pool price is far from its own TWAP (possible manipulation); not acting.', facts };

  const size = BigInt(Math.round(settings.sizePct * 100));
  const range = rangeFor(s, settings);
  if (!range) return { kind: 'hold', reason: `No range the vault accepts: on a ${s.spacing}-tick spacing no width lies between the mandate's ${s.mandate.minWidth} and ${s.mandate.maxWidth} ticks inside the stop band; waiting for the owner.`, facts };

  // 2. Inventory trade: the pool is off the exchange price by more than the fee plus a buffer -> one bounded
  //    swap toward the exchange price (paying the pool fee), then re-quote. Inside fee + buffer -> wait.
  let swap: null | { zeroForOne: boolean; amountIn: bigint; limitTick: number } = null;
  let noRoom: string | null = null;
  const edgeBps = s.feeBps + settings.tradeBufferBps;
  if (Math.abs(gapBps) > edgeBps) {
    // pool tick must move to fairTick; moving up means buying token0 with token1 (oneForZero)
    const up = fairTick > s.spotTick;
    const zeroForOne = !up;
    const limitTick = Math.max(Math.min(fairTick, s.twapTick + s.mandate.maxSwapMove), s.twapTick - s.mandate.maxSwapMove);
    const idle = zeroForOne ? s.bal0 + (s.position?.amount0 ?? 0n) : s.bal1 + (s.position?.amount1 ?? 0n);
    const cap = zeroForOne ? s.mandate.maxSwapIn0 : s.mandate.maxSwapIn1;
    const amountIn = min((idle * size) / 10000n, cap);
    // the limit is held within maxSwapMove of the TWAP; if that puts it behind the spot, the trade has no room
    const room = zeroForOne ? limitTick < s.spotTick : limitTick > s.spotTick;
    if (!room) noRoom = `Pool is ${Math.abs(gapBps)} bps off exchanges, but within ${s.mandate.maxSwapMove} ticks of its TWAP there is no room to trade toward the exchange price (limit ${limitTick}, spot ${s.spotTick}): no inventory trade.`;
    else if (amountIn > 0n) swap = { zeroForOne, amountIn, limitTick };
  }

  const needsRecentre = !s.position
    || fairTick < s.position.tickLower || fairTick > s.position.tickUpper
    || Math.abs(fairTick - (s.position.tickLower + s.position.tickUpper) / 2) > range.halfWidth / 2;

  if (!swap && !needsRecentre) {
    if (noRoom) return { kind: 'hold', reason: `${noRoom} The quote stands.`, facts: { ...facts, edgeBps } };
    const wait = `Pool is ${Math.abs(gapBps)} bps ${gapBps >= 0 ? 'below' : 'above'} exchanges, inside the ${edgeBps} bps fee + buffer: no trade.`;
    return { kind: 'hold', reason: `${wait} Range still centred on the exchange price; the quote stands.`, facts: { ...facts, edgeBps } };
  }

  let total0 = s.bal0 + (s.position?.amount0 ?? 0n) + (s.position?.fees0 ?? 0n);
  let total1 = s.bal1 + (s.position?.amount1 ?? 0n) + (s.position?.fees1 ?? 0n);
  if (swap) { // estimate balances after the swap at its mid price (the vault caps the mint at real balances)
    const mid = 1.0001 ** ((s.spotTick + swap.limitTick) / 2); // raw token1 per token0
    const est = (x: bigint, r: number) => BigInt(Math.floor(Number(x) * r));
    if (swap.zeroForOne) { total0 -= swap.amountIn; total1 += est(swap.amountIn, mid * (1 - s.feeBps / 10000)); }
    else { total1 -= swap.amountIn; total0 += est(swap.amountIn, (1 / mid) * (1 - s.feeBps / 10000)); }
  }
  const mint = {
    tickLower: range.tickLower, tickUpper: range.tickUpper,
    amount0: min((total0 * size) / 10000n, s.mandate.maxAmount0),
    amount1: min((total1 * size) / 10000n, s.mandate.maxAmount1),
  };
  const why = [
    noRoom,
    swap ? `Pool is ${Math.abs(gapBps)} bps ${gapBps > 0 ? 'below' : 'above'} exchanges, past the ${edgeBps} bps fee + buffer: one inventory trade toward the exchange price.` : null,
    !s.position ? 'No position: quoting liquidity around the exchange price.' : needsRecentre ? 'Exchange price moved away from the range centre: re-centring.' : 'Re-quoting after the inventory trade.',
  ].filter(Boolean).join(' ');
  return { kind: 'rebalance', reason: why, facts: { ...facts, edgeBps, range }, close: !!s.position, swap, mint };
}
