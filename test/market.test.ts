// The exchange quote: the exchange's own time, a freshness limit, and refusals for books that are no price.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CodedError } from '../src/errors.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Desk } from '../src/desk.js';
import { FlowBook, NO_FLOWS } from '../src/flows.js';
import { Ledger } from '../src/ledger.js';
import { isFresh, MAX_QUOTE_AGE_S, quoteFromBook, type FairQuote } from '../src/market.js';
import { DEFAULT_SETTINGS, tickForUsdPrice } from '../src/policy.js';
import { Tx } from '../src/setup.js';
import type { Clients } from '../src/wallet.js';

const now = 1_795_759_340;
const book = (o: Record<string, unknown> = {}) => ({ current: now * 1000 - 500, update: now * 1000 - 900, bids: [['0.08', '4901']], asks: [['0.08014', '149']], ...o });
const code = (f: () => unknown) => { try { f(); } catch (e) { return e instanceof CodedError ? e.code : 'other'; } return 'none'; };

describe('exchange quote', () => {
  it('a live book gives the mid at the exchange\'s own time', () => {
    const q = quoteFromBook(book(), now);
    assert.equal(q.price, (0.08 + 0.08014) / 2);
    assert.equal(q.at, now - 0.9, 'dated by the book\'s last change on the exchange clock, not by the answer or the fetch');
    assert.ok(isFresh(q, now));
  });
  it('refuses a stale answer, a stale book, a crossed or wide book, and garbage', () => {
    assert.equal(code(() => quoteFromBook(book({ current: (now - MAX_QUOTE_AGE_S - 1) * 1000, update: (now - MAX_QUOTE_AGE_S - 2) * 1000 }), now)), 'feed:stale');
    assert.equal(code(() => quoteFromBook(book({ current: now * 1000, update: (now - MAX_QUOTE_AGE_S - 30) * 1000 }), now)), 'feed:stale',
      'a fresh answer about a book unchanged for longer than the limit is stale');
    assert.equal(code(() => quoteFromBook(book({ asks: [['0.07', '1']] }), now)), 'feed:malformed');
    assert.equal(code(() => quoteFromBook(book({ asks: [['0.09', '1']] }), now)), 'feed:spread_too_wide');
    assert.equal(code(() => quoteFromBook({ bids: [], asks: [] }, now)), 'feed:malformed');
    assert.equal(code(() => quoteFromBook(book({ bids: [['NaN', '1']] }), now)), 'feed:malformed');
  });
  it('a quote ages out after the limit', () => {
    const q = quoteFromBook(book(), now);
    assert.ok(isFresh(q, now + MAX_QUOTE_AGE_S - 1));
    assert.ok(!isFresh(q, now + MAX_QUOTE_AGE_S + 1));
  });
});

describe('desk: the price a decision acts on', () => {
  const T0 = 1_795_759_340_000;
  const state = () => {
    const t = tickForUsdPrice({ hskIsToken0: false, dec0: 6, dec1: 18 }, 0.08);
    return { fair: 0.08, spotTick: t, twapTick: t, poolPrice: 0.08, hskIsToken0: false, dec0: 6, dec1: 18, spacing: 60, feeBps: 30,
      bal0: 800_000_000n, bal1: 10_000n * 10n ** 18n, position: null, lossVsHoldPct: 0,
      mandate: { maxAmount0: 10n ** 12n, maxAmount1: 10n ** 24n, maxSwapIn0: 10n ** 12n, maxSwapIn1: 10n ** 24n, minWidth: 120, maxWidth: 2000,
        maxSpotTwapGap: 400, maxSwapMove: 800, stopLower: t - 1500, stopUpper: t + 1500, minInterval: 60, twapWindow: 60 },
      stopped: false, paused: false, secondsSinceRebalance: 1000, gasLeftWei: 10n ** 18n, gasReserveWei: 10n ** 15n, sendCostWei: 10n ** 15n, riskUsd: 800 };
  };
  /// A desk on stubs whose first chain read takes `slowMs`; the feed's quotes are dated `ages` seconds before "now".
  function rig(slowMs: number, ages: number[], over: Record<string, unknown> = {}) {
    let clock = T0, reads = 0;
    const sends: string[] = [], quotes: FairQuote[] = [], deadlines: (number | undefined)[] = [];
    const feed = { next: async () => { const q = { price: 0.08, source: 'test', at: clock / 1000 - ages[quotes.length] }; quotes.push(q); return q; } };
    const tx = { reconcile: async () => [], send: async (_r: string, label: string, req: { notAfter?: number }) => { sends.push(label); deadlines.push(req.notAfter); return { label, hash: '0x1', link: '', gasWei: 0n }; } } as unknown as Tx;
    const c = { net: { chainId: 133 }, account: async () => ({ address: '0x00000000000000000000000000000000000000f1' }), pub: { simulateContract: async () => ({}) } };
    const desk = new Desk(c as unknown as Clients, { vault: '0x00000000000000000000000000000000000000a1', hskIsToken0: false },
      feed, new Ledger(join(mkdtempSync(join(tmpdir(), 'ballast-desk-')), 'l.jsonl')), { ...DEFAULT_SETTINGS }, tx);
    desk.snapshot = async (fair: number, at?: number) => {
      if (reads++ === 0) clock += slowMs;
      return { state: { ...state(), ...over }, tokenId: over.position ? 1n : 0n, fees: { maxFeePerGas: 1n, maxPriorityFeePerGas: 1n }, counters: NO_FLOWS, fair, priceAt: at ?? 0, block: 1,
        navUsd: 0, principalUsd: 0, feesUsd: 0, capitalUsd: 0, holdUsd: 0, gasUsd: 0, vsCapitalUsd: 0, vsHoldUsd: 0, vsHoldPct: 0 } as any;
    };
    const realNow = Date.now;
    return { desk, sends, quotes, deadlines, run: async () => { Date.now = () => clock; try { return await desk.tick(); } finally { Date.now = realNow; } } };
  }

  it('a quote that aged past the limit during the chain reads is replaced before anything is sent', async () => {
    const r = rig(31_000, [1, 1]);
    const { action, entry } = await r.run();
    assert.equal(action.kind, 'rebalance');
    assert.equal(r.quotes.length, 2, 'priced again after the slow read');
    assert.equal((entry.facts as any).quote.at, r.quotes[1].at, 'the decision and its note use the fresh quote');
    assert.equal(r.sends.length, 1);
    assert.deepEqual(r.deadlines, [(r.quotes[1].at + MAX_QUOTE_AGE_S) * 1000], 'the send carries the quote\'s expiry into signing');
  });

  it('a loss-limit exit is priced too: its pull carries the quote\'s expiry; the sale after it is bounded on chain instead', async () => {
    const position = { tickLower: 0, tickUpper: 60, amount0: 1n, amount1: 1n, fees0: 0n, fees1: 0n };
    const r = rig(0, [1], { lossVsHoldPct: 10, position });
    const { action } = await r.run();
    assert.equal(action.kind, 'exit');
    assert.deepEqual(r.sends, ['pull liquidity (agent loss limit)', 'exit swap to USDT']);
    assert.deepEqual(r.deadlines, [(r.quotes[0].at + MAX_QUOTE_AGE_S) * 1000, undefined]);
  });

  it('a loss-limit exit through the real sender, with a 31 s preparation: the signer is never asked and nothing is offered', async () => {
    let clock = T0;
    const signedAt: number[] = [], offered: number[] = [];
    const feed = { next: async () => ({ price: 0.08, source: 'test', at: clock / 1000 }) };
    const account = { address: '0x00000000000000000000000000000000000000f1', signTransaction: async () => { signedAt.push(clock); return '0xc0'; } };
    const c = { net: { chainId: 133, name: 'fork' }, account: async () => account,
      wallet: async () => ({ account, chain: {}, prepareTransactionRequest: async (r: object) => { clock += 31_000; return r; }, signTransaction: () => account.signTransaction() }), // (as a viem wallet: through its key)
      pub: { simulateContract: async () => ({}), getBlockNumber: async () => 1n, getTransactionCount: async () => 1,
        sendRawTransaction: async () => { offered.push(clock); return '0x01'; } } } as unknown as Clients;
    const desk = new Desk(c, { vault: '0x00000000000000000000000000000000000000a1', hskIsToken0: false }, feed,
      new Ledger(join(mkdtempSync(join(tmpdir(), 'ballast-desk-')), 'l.jsonl')), { ...DEFAULT_SETTINGS }, new Tx(c, true));
    const position = { tickLower: 0, tickUpper: 60, amount0: 1n, amount1: 1n, fees0: 0n, fees1: 0n };
    desk.snapshot = async (fair: number, at?: number) => ({ state: { ...state(), lossVsHoldPct: 10, position }, tokenId: 1n, fees: { maxFeePerGas: 1n, maxPriorityFeePerGas: 1n },
      counters: NO_FLOWS, fair, priceAt: at ?? 0, block: 1, navUsd: 0, principalUsd: 0, feesUsd: 0, capitalUsd: 0, holdUsd: 0, gasUsd: 0, vsCapitalUsd: 0, vsHoldUsd: 0, vsHoldPct: 0 } as any);
    const realNow = Date.now; Date.now = () => clock;
    try { await desk.tick().catch(() => undefined); } finally { Date.now = realNow; }
    assert.deepEqual([signedAt, offered], [[], []]);
  });

  it('if the replacement is stale too, it holds and sends nothing', async () => {
    const r = rig(31_000, [1, MAX_QUOTE_AGE_S + 5]);
    const { action } = await r.run();
    assert.equal(action.kind, 'hold');
    assert.match(action.reason, /aged past 30s/);
    assert.deepEqual(r.sends, []);
  });
});

describe('flows: a mark counts only what had happened by its block', () => {
  const value = (price: number, d: { deposited0: bigint; withdrawn0: bigint }) => price * Number(d.deposited0 - d.withdrawn0);
  it('a deposit first recorded at block 101 is not capital in a mark pinned to block 100', () => {
    const book = new FlowBook(undefined, 133, '0xa1');
    const after = { ...NO_FLOWS, deposited0: 1n };
    assert.ok(book.record(after, 101, 2, 0), 'a later tick values the deposit at $2');
    assert.equal(book.capitalUsd(NO_FLOWS, 100, 1, value), 0, 'the earlier mark (counters at block 100, price $1) has no capital');
    assert.equal(book.capitalUsd(after, 101, 1, value), 2, 'the mark at block 101 has it, at the price it was valued at');
  });
  it('a mark older than the newest flow records nothing, so no flow is valued twice', () => {
    const book = new FlowBook(undefined, 133, '0xa1');
    book.record({ ...NO_FLOWS, deposited0: 3n }, 101, 2, 0); // deposits at blocks 99 and 101, first seen together
    assert.equal(book.record({ ...NO_FLOWS, deposited0: 1n }, 100, 1, 0), null);
    assert.deepEqual(book.seen(), { ...NO_FLOWS, deposited0: 3n });
  });
});
