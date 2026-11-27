// Pure, fast tests: the decision rules, the V3 math, and the chat parser (no chain needed).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseChatRules } from '../src/advisor.js';
import { DEFAULT_SETTINGS, decide, rangeFor, tickForUsdPrice, type DeskState } from '../src/policy.js';
import { amountsForLiquidity, priceAtTick, sqrtPriceAtTick, tickAtPrice } from '../src/v3math.js';

const base = (o: Partial<DeskState> = {}): DeskState => {
  const s = { hskIsToken0: false, dec0: 6, dec1: 18 };
  const t = tickForUsdPrice(s, 0.08);
  return {
    fair: 0.08, sigma1m: 0.002, spotTick: t, twapTick: t, poolPrice: 0.08, ...s, spacing: 60, feeBps: 30,
    bal0: 800_000_000n, bal1: 10_000n * 10n ** 18n, position: null, lossVsHoldPct: 0,
    mandate: { maxAmount0: 10n ** 12n, maxAmount1: 10n ** 24n, maxSwapIn0: 10n ** 12n, maxSwapIn1: 10n ** 24n, minWidth: 120, maxWidth: 2000,
      maxSpotTwapGap: 400, maxSwapMove: 800, stopLower: t - 1500, stopUpper: t + 1500, minInterval: 60, twapWindow: 60 },
    stopped: false, paused: false, secondsSinceRebalance: 1000, ...o,
  };
};

describe('v3 math', () => {
  it('tick <-> price round-trips and matches TickMath at the edges', () => {
    assert.equal(sqrtPriceAtTick(0), 2n ** 96n);
    assert.equal(sqrtPriceAtTick(-887272), 4295128739n);
    for (const p of [0.07, 0.08, 12.5]) assert.ok(Math.abs(priceAtTick(tickAtPrice(p, 18, 6), 18, 6) / p - 1) < 1e-4);
  });
  it('amounts for liquidity: all token0 below the range, all token1 above', () => {
    const a = sqrtPriceAtTick(-60), b = sqrtPriceAtTick(60);
    const [x0, y0] = amountsForLiquidity(sqrtPriceAtTick(-120), a, b, 10n ** 18n);
    assert.ok(x0 > 0n && y0 === 0n);
    const [x1, y1] = amountsForLiquidity(sqrtPriceAtTick(120), a, b, 10n ** 18n);
    assert.ok(x1 === 0n && y1 > 0n);
  });
});

describe('policy', () => {
  it('no position: quotes a range around fair, inside the stop band and width limits', () => {
    const a = decide(base(), DEFAULT_SETTINGS);
    assert.equal(a.kind, 'rebalance');
    if (a.kind !== 'rebalance') return;
    assert.equal(a.swap, null);
    const fairTick = tickForUsdPrice(base(), 0.08);
    assert.ok(a.mint!.tickLower < fairTick && fairTick < a.mint!.tickUpper);
    assert.ok(a.mint!.tickUpper - a.mint!.tickLower <= 2000 && a.mint!.tickLower % 60 === 0);
  });
  it('a pool 5% under fair triggers the arbitrage leg, limited to the fair tick', () => {
    const s = base(); const t = tickForUsdPrice(s, 0.08 * 0.95);
    const a = decide({ ...s, spotTick: t, twapTick: t, poolPrice: 0.076 }, DEFAULT_SETTINGS);
    assert.ok(a.kind === 'rebalance' && a.swap);
    if (a.kind === 'rebalance' && a.swap) assert.equal(a.swap.limitTick, tickForUsdPrice(s, 0.08));
  });
  it('a gap smaller than fee + buffer is not traded', () => {
    const s = base(); const t = tickForUsdPrice(s, 0.08 * 0.997);
    const a = decide({ ...s, spotTick: t, twapTick: t, poolPrice: 0.08 * 0.997 }, DEFAULT_SETTINGS);
    assert.ok(a.kind === 'rebalance' && a.swap === null);
  });
  it('risk comes first: loss limit and stop band exit; manipulation and frequency hold', () => {
    const pos = { tickLower: 0, tickUpper: 1, amount0: 1n, amount1: 1n, fees0: 0n, fees1: 0n };
    assert.equal(decide(base({ position: pos, lossVsHoldPct: 3.5 }), DEFAULT_SETTINGS).kind, 'exit');
    assert.equal(decide(base({ fair: 0.06 }), DEFAULT_SETTINGS).kind, 'exit');
    const s = base(); assert.equal(decide({ ...s, spotTick: s.twapTick + 500 }, DEFAULT_SETTINGS).kind, 'hold');
    assert.equal(decide(base({ secondsSinceRebalance: 10 }), DEFAULT_SETTINGS).kind, 'hold');
    assert.equal(decide(base({ stopped: true }), DEFAULT_SETTINGS).kind, 'hold');
  });
  it('risk setting widens or tightens the range', () => {
    const w = (risk: 'low' | 'high') => { const r = rangeFor(base(), { ...DEFAULT_SETTINGS, risk }); return r.tickUpper - r.tickLower; };
    assert.ok(w('low') > w('high'));
  });
});

describe('chat rules parser', () => {
  const cases: [string, unknown][] = [
    ['Tighten my stop: 8% below and 25% above the current price.', { kind: 'stopBand', lowerPct: 8, upperPct: 25 }],
    ['set my stop loss band to 12% below and 20% above', { kind: 'stopBand', lowerPct: 12, upperPct: 20 }],
    ['make it more conservative and only trade every 5 minutes', { kind: 'settings', changes: { intervalSec: 300, risk: 'low' } }],
    ['use 40% of the funds', { kind: 'settings', changes: { sizePct: 40 } }],
    ['exit if the loss reaches 2%', { kind: 'settings', changes: { lossLimitPct: 2 } }],
    ['pause', { kind: 'pause' }],
    ['how am I doing vs just holding?', { kind: 'status' }],
    ['why did you do that?', { kind: 'explain' }],
  ];
  for (const [text, want] of cases) it(text, () => assert.deepEqual(parseChatRules(text), want));
});
