// The exchange quote: the exchange's own time, a freshness limit, and refusals for books that are no price.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CodedError } from '../src/errors.js';
import { isFresh, MAX_QUOTE_AGE_S, quoteFromBook } from '../src/market.js';

const now = 1_795_759_340;
const book = (o: Record<string, unknown> = {}) => ({ current: now * 1000 - 500, update: now * 1000 - 900, bids: [['0.08', '4901']], asks: [['0.08014', '149']], ...o });
const code = (f: () => unknown) => { try { f(); } catch (e) { return e instanceof CodedError ? e.code : 'other'; } return 'none'; };

describe('exchange quote', () => {
  it('a live book gives the mid at the exchange\'s own time', () => {
    const q = quoteFromBook(book(), now);
    assert.equal(q.price, (0.08 + 0.08014) / 2);
    assert.equal(q.at, now - 0.5, 'observed at the exchange clock, not the fetch time');
    assert.ok(isFresh(q, now));
  });
  it('refuses a stale answer, an idle book, a crossed or wide book, and garbage', () => {
    assert.equal(code(() => quoteFromBook(book({ current: (now - MAX_QUOTE_AGE_S - 1) * 1000, update: (now - MAX_QUOTE_AGE_S - 2) * 1000 }), now)), 'feed:stale');
    assert.equal(code(() => quoteFromBook(book({ update: (now - 3600) * 1000 }), now)), 'feed:book_idle');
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
