// Pure, fast tests: the decision rules, the V3 math, and the chat parser (no chain needed).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseChatRules } from '../src/intent.js';
import { DEFAULT_SETTINGS, decide, inRange, rangeFor, tickForUsdPrice, type DeskState } from '../src/policy.js';
import { amountsForLiquidity, priceAtTick, sqrtPriceAtTick, tickAtPrice } from '../src/v3math.js';

const base = (o: Partial<DeskState> = {}): DeskState => {
  const s = { hskIsToken0: false, dec0: 6, dec1: 18 };
  const t = tickForUsdPrice(s, 0.08);
  return {
    fair: 0.08, spotTick: t, twapTick: t, poolPrice: 0.08, ...s, spacing: 60, feeBps: 30,
    bal0: 800_000_000n, bal1: 10_000n * 10n ** 18n, position: null, lossVsHoldPct: 0,
    mandate: { maxAmount0: 10n ** 12n, maxAmount1: 10n ** 24n, maxSwapIn0: 10n ** 12n, maxSwapIn1: 10n ** 24n, minWidth: 120, maxWidth: 2000,
      maxSpotTwapGap: 400, maxSwapMove: 800, stopLower: t - 1500, stopUpper: t + 1500, minInterval: 60, twapWindow: 60 },
    stopped: false, paused: false, secondsSinceRebalance: 1000,
    gasLeftWei: 10n ** 18n, gasReserveWei: 10n ** 15n, sendCostWei: 10n ** 15n, riskUsd: 800, ...o,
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
  it('a pool 5% under the exchange price triggers one inventory trade, limited to the exchange-price tick', () => {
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
  it('with a centred quote, a small gap is a WAIT that states its inputs', () => {
    const s = base(); const t = tickForUsdPrice(s, 0.08 * 0.997);
    const r = rangeFor(s, DEFAULT_SETTINGS)!;
    const pos = { tickLower: r.tickLower, tickUpper: r.tickUpper, amount0: 1n, amount1: 1n, fees0: 0n, fees1: 0n };
    const a = decide({ ...s, position: pos, spotTick: t, twapTick: t, poolPrice: 0.08 * 0.997 }, DEFAULT_SETTINGS);
    assert.equal(a.kind, 'hold');
    assert.match(a.reason, /30 bps below exchanges, inside the 50 bps fee \+ buffer: no trade/);
  });
  it('gas budget: a re-quote needs its full cost plus the exit reserve; below that it holds, but still exits', () => {
    const need = { gasReserveWei: 7n * 10n ** 14n, sendCostWei: 3n * 10n ** 14n };
    assert.equal(decide(base({ ...need, gasLeftWei: 10n ** 15n }), DEFAULT_SETTINGS).kind, 'rebalance', 'exactly the sum: allowed');
    const short = decide(base({ ...need, gasLeftWei: 10n ** 15n - 1n }), DEFAULT_SETTINGS);
    assert.equal(short.kind, 'hold', 'one wei below the sum: holds');
    assert.match(short.reason, /Gas budget/);
    assert.equal(decide(base({ ...need, gasLeftWei: 7n * 10n ** 14n }), DEFAULT_SETTINGS).kind, 'hold', 'equal to the reserve alone: holds');
    const low = { gasLeftWei: 10n ** 14n, gasReserveWei: 10n ** 15n };
    assert.equal(decide(base(low), DEFAULT_SETTINGS).kind, 'hold');
    const pos = { tickLower: 0, tickUpper: 1, amount0: 1n, amount1: 1n, fees0: 0n, fees1: 0n };
    assert.equal(decide(base({ ...low, position: pos, lossVsHoldPct: 3.5 }), DEFAULT_SETTINGS).kind, 'exit');
  });
  it('risk comes first: loss limit and stop band exit; manipulation and frequency hold', () => {
    const pos = { tickLower: 0, tickUpper: 1, amount0: 1n, amount1: 1n, fees0: 0n, fees1: 0n };
    const exit = decide(base({ position: pos, lossVsHoldPct: 3.5 }), DEFAULT_SETTINGS);
    assert.ok(exit.kind === 'exit' && exit.pull, 'loss limit: pull first');
    assert.equal(decide(base({ fair: 0.06 }), DEFAULT_SETTINGS).kind, 'exit');
    const s = base(); assert.equal(decide({ ...s, spotTick: s.twapTick! + 500 }, DEFAULT_SETTINGS).kind, 'hold');
    assert.equal(decide(base({ secondsSinceRebalance: 10 }), DEFAULT_SETTINGS).kind, 'hold');
    const rest = decide(base({ stopped: true }), DEFAULT_SETTINGS); // stopped with inventory: keep selling, never reopen
    assert.ok(rest.kind === 'exit' && !rest.pull);
    assert.equal(decide(base({ stopped: true, riskUsd: 0 }), DEFAULT_SETTINGS).kind, 'hold');
    assert.equal(decide(base({ fair: 0.06, riskUsd: 0 }), DEFAULT_SETTINGS).kind, 'hold', 'all USDT already: nothing to exit');
  });
  it('with no TWAP readable the loss limit and the band still exit; planning a trade holds', () => {
    const pos = { tickLower: 0, tickUpper: 1, amount0: 1n, amount1: 1n, fees0: 0n, fees1: 0n };
    const loss = decide(base({ twapTick: null, position: pos, lossVsHoldPct: 3.5 }), DEFAULT_SETTINGS);
    assert.ok(loss.kind === 'exit' && loss.pull);
    assert.equal(decide(base({ twapTick: null, fair: 0.06 }), DEFAULT_SETTINGS).kind, 'exit');
    const plan = decide(base({ twapTick: null }), DEFAULT_SETTINGS);
    assert.equal(plan.kind, 'hold');
    assert.match(plan.reason, /no TWAP/);
  });
  it('a mandate with no spacing-aligned width between its limits is a WAIT, not a mint the vault refuses', () => {
    assert.equal(rangeFor(base({ mandate: { ...base().mandate, minWidth: 61, maxWidth: 119 } }), DEFAULT_SETTINGS), null, 'the review\'s probe: 61-119 on spacing 60');
    const a = decide(base({ mandate: { ...base().mandate, minWidth: 61, maxWidth: 119 } }), DEFAULT_SETTINGS);
    assert.equal(a.kind, 'hold');
    assert.match(a.reason, /No range the vault accepts/);
    // every width the planner proposes is a multiple of the spacing within the limits
    for (const [minWidth, maxWidth] of [[60, 60], [61, 180], [100, 2000], [1, 59 + 60]]) for (const risk of ['low', 'medium', 'high'] as const) {
      const r = rangeFor(base({ mandate: { ...base().mandate, minWidth, maxWidth } }), { ...DEFAULT_SETTINGS, risk })!;
      const w = r.tickUpper - r.tickLower;
      assert.ok(w >= minWidth && w <= maxWidth && w % 60 === 0 && r.tickLower % 60 === 0, `${minWidth}-${maxWidth} ${risk}: width ${w}`);
    }
  });
  it('risk setting widens or tightens the range', () => {
    const w = (risk: 'low' | 'high') => { const r = rangeFor(base(), { ...DEFAULT_SETTINGS, risk })!; return r.tickUpper - r.tickLower; };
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
    ['Set my loss limit to 1% against holding.', { kind: 'settings', changes: { lossLimitPct: 1 } }],
    ['pause', { kind: 'pause' }],
    ['how am I doing vs just holding?', { kind: 'status' }],
    ['why did you do that?', { kind: 'explain' }],
  ];
  for (const [text, want] of cases) it(text, () => assert.deepEqual(parseChatRules(text), want));
});

describe('in range is the pool price inside the position', () => {
  const p = { tickLower: -600, tickUpper: 600 };
  it('lower tick is inside, upper tick is not (V3 active range)', () => {
    assert.equal(inRange(p, -600), true);
    assert.equal(inRange(p, 599), true);
    assert.equal(inRange(p, 600), false);
    assert.equal(inRange(null, 0), false);
  });
  it('an exchange price inside the range does not make it active when the pool sits outside', () => {
    const s = { hskIsToken0: true, dec0: 18, dec1: 6 } as const;
    const exchangeTick = tickForUsdPrice(s, 1.0001 ** 0 * 1e12); // the exchange price maps to the middle of the range
    assert.ok(exchangeTick > p.tickLower && exchangeTick < p.tickUpper);
    assert.equal(inRange(p, 900), false, 'pool spot outside: no fees, whatever the exchange says');
  });
});

describe('the planner proposes only what the vault can execute', () => {
  const t = tickForUsdPrice(base(), 0.08);
  it('a range cut by the stop band slides inward at full width instead of narrowing below minWidth', () => {
    const m = { ...base().mandate, minWidth: 1000, stopLower: t - 100, stopUpper: t + 3000 };
    const a = decide(base({ mandate: m }), { ...DEFAULT_SETTINGS, risk: 'high' });
    assert.equal(a.kind, 'rebalance');
    if (a.kind !== 'rebalance') return;
    const { tickLower, tickUpper } = a.mint!;
    assert.ok(tickUpper - tickLower >= m.minWidth && tickUpper - tickLower <= m.maxWidth, `width ${tickUpper - tickLower}`);
    assert.ok(tickLower >= m.stopLower && tickUpper <= m.stopUpper, 'inside the band');
    assert.equal(tickLower % 60, 0); assert.equal(tickUpper % 60, 0);
  });
  it('a stop band narrower than minWidth is an explicit WAIT, not an order the vault refuses', () => {
    const a = decide(base({ mandate: { ...base().mandate, minWidth: 1000, stopLower: t - 200, stopUpper: t + 200 } }), DEFAULT_SETTINGS);
    assert.equal(a.kind, 'hold');
    assert.match(a.reason, /No range the vault accepts/);
  });
  it('a swap limit held behind the spot by the TWAP bound is dropped, with the reason', () => {
    // pool 1000 ticks under fair, TWAP 400 further under it: twap + maxSwapMove lands below the spot
    const s = base({ spotTick: t - 1000, twapTick: t - 1400, poolPrice: 0.08 * 0.9, mandate: { ...base().mandate, maxSwapMove: 300 } });
    const a = decide(s, DEFAULT_SETTINGS);
    assert.ok(a.kind === 'rebalance' && a.swap === null, 'no swap in the plan');
    assert.match(a.reason, /no room to trade/);
    const r = rangeFor(s, DEFAULT_SETTINGS)!;
    const centred = { tickLower: r.tickLower, tickUpper: r.tickUpper, amount0: 1n, amount1: 1n, fees0: 0n, fees1: 0n };
    const h = decide({ ...s, position: centred }, DEFAULT_SETTINGS);
    assert.equal(h.kind, 'hold');
    assert.match(h.reason, /no room to trade/);
  });
});
