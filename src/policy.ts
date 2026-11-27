// The desk's decision rules. Pure and deterministic: same state and settings in, same action out.
// The AI advisor (advisor.ts) may only approve, skip a non-risk move, or scale the range within the mandate.
import { alignTick, tickAtPrice } from './v3math.js';

export type Risk = 'low' | 'medium' | 'high';

/// What the user sets in chat. The on-chain mandate caps all of it.
export interface Settings {
  sizePct: number; // share of the vault's balances to put into a position (0-100)
  intervalSec: number; // how often the desk looks (trade frequency)
  risk: Risk; // range width and size appetite
  lossLimitPct: number; // agent's own stop: exit when the position is this far behind simply holding
  arbBufferBps: number; // extra edge required beyond the pool fee before the arbitrage leg trades
  paused: boolean;
}

export const DEFAULT_SETTINGS: Settings = { sizePct: 60, intervalSec: 60, risk: 'medium', lossLimitPct: 3, arbBufferBps: 20, paused: false };

/// Range half-width in units of the expected move over one hour: tighter = more fees, more exposure.
export const RISK_K: Record<Risk, number> = { low: 4, medium: 2.5, high: 1.5 };

export interface Mandate {
  maxAmount0: bigint; maxAmount1: bigint; maxSwapIn0: bigint; maxSwapIn1: bigint;
  minWidth: number; maxWidth: number; maxSpotTwapGap: number; maxSwapMove: number;
  stopLower: number; stopUpper: number; minInterval: number; twapWindow: number;
}

export interface DeskState {
  fair: number; // USDT per HSK
  sigma1m: number;
  spotTick: number;
  twapTick: number;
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
}

export type Action =
  | { kind: 'hold'; reason: string; facts: Record<string, unknown> }
  | { kind: 'exit'; reason: string; facts: Record<string, unknown> }
  | {
      kind: 'rebalance'; reason: string; facts: Record<string, unknown>;
      close: boolean;
      swap: null | { zeroForOne: boolean; amountIn: bigint; limitTick: number };
      mint: null | { tickLower: number; tickUpper: number; amount0: bigint; amount1: bigint };
    };

/// Pool tick for a USDT-per-HSK price, whichever token is token0.
export function tickForUsdPrice(s: Pick<DeskState, 'hskIsToken0' | 'dec0' | 'dec1'>, usdPerHsk: number): number {
  return s.hskIsToken0 ? tickAtPrice(usdPerHsk, s.dec0, s.dec1) : tickAtPrice(1 / usdPerHsk, s.dec0, s.dec1);
}

export function rangeFor(s: DeskState, settings: Settings, widthScale = 1): { tickLower: number; tickUpper: number; halfWidth: number } {
  const center = tickForUsdPrice(s, s.fair);
  const sigmaHour = Math.max(s.sigma1m, 0.0005) * Math.sqrt(60); // floor: 0.05% a minute
  let half = Math.round((RISK_K[settings.risk] * sigmaHour * widthScale) / Math.log(1.0001));
  half = Math.max(half, Math.ceil(s.mandate.minWidth / 2), s.spacing);
  half = Math.min(half, Math.floor(s.mandate.maxWidth / 2));
  let tickLower = alignTick(center - half, s.spacing, 'down');
  let tickUpper = alignTick(center + half, s.spacing, 'up');
  while (tickUpper - tickLower > s.mandate.maxWidth) { tickLower += s.spacing; if (tickUpper - tickLower > s.mandate.maxWidth) tickUpper -= s.spacing; }
  tickLower = Math.max(tickLower, alignTick(s.mandate.stopLower, s.spacing, 'up'));
  tickUpper = Math.min(tickUpper, alignTick(s.mandate.stopUpper, s.spacing, 'down'));
  return { tickLower, tickUpper, halfWidth: half };
}

function min(a: bigint, b: bigint) { return a < b ? a : b; }

export function decide(s: DeskState, settings: Settings): Action {
  const fairTick = tickForUsdPrice(s, s.fair);
  const gapBps = Math.round(((s.fair - s.poolPrice) / s.fair) * 10000); // > 0: pool cheaper than exchanges
  const facts: Record<string, unknown> = {
    fair: s.fair, poolPrice: s.poolPrice, gapBps, fairTick, spotTick: s.spotTick, twapTick: s.twapTick,
    sigma1m: Number(s.sigma1m.toFixed(5)), lossVsHoldPct: Number(s.lossVsHoldPct.toFixed(3)),
    position: s.position ? { tickLower: s.position.tickLower, tickUpper: s.position.tickUpper } : null,
  };

  if (s.stopped) return { kind: 'hold', reason: 'Vault is stopped out; only the owner can resume it.', facts };
  if (s.paused || settings.paused) return { kind: 'hold', reason: 'Paused by the owner.', facts };

  // 1. Risk first, and never waits for the AI: behind holding by more than the user's limit -> exit.
  if (s.position && s.lossVsHoldPct > settings.lossLimitPct)
    return { kind: 'exit', reason: `Position is ${s.lossVsHoldPct.toFixed(2)}% behind holding, past the ${settings.lossLimitPct}% loss limit.`, facts };
  // fair price already beyond the on-chain stop band: leave before the TWAP gets there
  const fairInBand = fairTick >= s.mandate.stopLower && fairTick <= s.mandate.stopUpper;
  if (!fairInBand && (s.position || s.bal0 > 0n || s.bal1 > 0n))
    return { kind: 'exit', reason: 'Exchange price is outside the owner\'s stop band.', facts };

  if (s.secondsSinceRebalance < Math.max(s.mandate.minInterval, settings.intervalSec))
    return { kind: 'hold', reason: 'Waiting: inside the trade-frequency limit.', facts };
  if (Math.abs(s.spotTick - s.twapTick) > s.mandate.maxSpotTwapGap)
    return { kind: 'hold', reason: 'Pool price is far from its own TWAP (possible manipulation); not acting.', facts };

  const size = BigInt(Math.round(settings.sizePct * 100));
  const range = rangeFor(s, settings);

  // 2. Arbitrage leg: the pool lags the exchanges by more than the fee plus a buffer -> trade it back to fair.
  let swap: null | { zeroForOne: boolean; amountIn: bigint; limitTick: number } = null;
  const edgeBps = s.feeBps + settings.arbBufferBps;
  if (Math.abs(gapBps) > edgeBps) {
    // pool tick must move to fairTick; moving up means buying token0 with token1 (oneForZero)
    const up = fairTick > s.spotTick;
    const zeroForOne = !up;
    const limitTick = Math.max(Math.min(fairTick, s.twapTick + s.mandate.maxSwapMove), s.twapTick - s.mandate.maxSwapMove);
    const idle = zeroForOne ? s.bal0 + (s.position?.amount0 ?? 0n) : s.bal1 + (s.position?.amount1 ?? 0n);
    const cap = zeroForOne ? s.mandate.maxSwapIn0 : s.mandate.maxSwapIn1;
    const amountIn = min((idle * size) / 10000n, cap);
    if (amountIn > 0n) swap = { zeroForOne, amountIn, limitTick };
  }

  const needsRecentre = !s.position
    || fairTick < s.position.tickLower || fairTick > s.position.tickUpper
    || Math.abs(fairTick - (s.position.tickLower + s.position.tickUpper) / 2) > range.halfWidth / 2;

  if (!swap && !needsRecentre) return { kind: 'hold', reason: 'In range and centred near fair price; earning fees.', facts: { ...facts, gapBps } };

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
    swap ? `Pool is ${Math.abs(gapBps)} bps ${gapBps > 0 ? 'below' : 'above'} exchanges (> ${edgeBps} bps fee+buffer): trading it back to fair.` : null,
    !s.position ? 'No position: quoting liquidity around fair price.' : needsRecentre ? 'Fair price moved away from the range centre: re-centring.' : 'Re-quoting after the arbitrage leg.',
  ].filter(Boolean).join(' ');
  return { kind: 'rebalance', reason: why, facts: { ...facts, range }, close: !!s.position, swap, mint };
}
