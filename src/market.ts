// Fair price: what HSK trades at on an exchange, read live from one order book or replayed from a fixture.
// One feed with a freshness limit (the verdict's rule): a quote carries the exchange's own time, and a
// price-dependent action refuses a quote older than MAX_QUOTE_AGE_S, or one that is malformed.
import { readFileSync } from 'node:fs';
import { CodedError } from './errors.js';

export interface FairQuote {
  price: number; // USDT per HSK: the order book's mid
  source: string;
  at: number; // unix seconds when the exchange's book showed this price (its own clock)
  bid?: number; ask?: number;
}

export interface FairFeed {
  next(): Promise<FairQuote>;
}

/// The oldest quote a decision, a mark or a stop-band preview may use.
export const MAX_QUOTE_AGE_S = 30;
/// A book that has not changed for this long is treated as halted.
const MAX_BOOK_IDLE_S = 300;
/// A spread wider than this is no price to quote around.
const MAX_SPREAD = 0.02;

export const ageOf = (q: FairQuote, now = Date.now() / 1000) => now - q.at;
export const isFresh = (q: FairQuote | null, now = Date.now() / 1000): q is FairQuote => !!q && ageOf(q, now) <= MAX_QUOTE_AGE_S && ageOf(q, now) >= -5;
export const utc = (q: FairQuote) => new Date(q.at * 1000).toISOString().slice(11, 19) + ' UTC';

/// Gate's HSK/USDT order book (finer price grid than HashKey Global's 0.0001 at ~0.08: 1.25 vs 12.5 bps).
export const BOOK_URL = 'https://api.gateio.ws/api/v4/spot/order_book?currency_pair=HSK_USDT&limit=1&with_id=true';

/// A Gate order-book answer as a quote, or a refusal code. `now` is this machine's clock, in seconds.
export function quoteFromBook(j: unknown, now: number): FairQuote {
  const b = j as { current?: unknown; update?: unknown; bids?: unknown; asks?: unknown };
  const num = (x: unknown) => (typeof x === 'number' || typeof x === 'string' ? Number(x) : NaN);
  const bid = num((b?.bids as unknown[][] | undefined)?.[0]?.[0]), ask = num((b?.asks as unknown[][] | undefined)?.[0]?.[0]);
  const current = num(b?.current) / 1000, update = num(b?.update) / 1000;
  if (![bid, ask, current, update].every(Number.isFinite) || bid <= 0 || ask <= bid) throw new CodedError('feed:malformed');
  if (ask / bid - 1 > MAX_SPREAD) throw new CodedError('feed:spread_too_wide');
  if (current - update > MAX_BOOK_IDLE_S) throw new CodedError('feed:book_idle');
  const q = { price: (bid + ask) / 2, source: 'gate-book', at: current, bid, ask };
  if (!isFresh(q, now)) throw new CodedError('feed:stale');
  return q;
}

/// Live feed: one exchange order book, timestamped by the exchange.
export class LiveFeed implements FairFeed {
  async next(): Promise<FairQuote> {
    let j: unknown;
    try {
      const r = await fetch(BOOK_URL, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new CodedError(`feed:http_${r.status}`);
      j = await r.json();
    } catch (e) { throw e instanceof CodedError ? e : new CodedError('feed:unreachable'); }
    return quoteFromBook(j, Date.now() / 1000);
  }
}

/// A replayed price, observed now (the replay compresses time; each step is the market at that tick).
export const replayQuote = (price: number): FairQuote => ({ price, source: 'replay', at: Math.floor(Date.now() / 1000) });

/// Replay feed: a fixed price path (one step per agent tick), so a run is reproducible.
export class ReplayFeed implements FairFeed {
  private i = 0;
  constructor(private path: { price: number; label?: string }[]) {}
  static fromFile(file: string): ReplayFeed {
    return new ReplayFeed(JSON.parse(readFileSync(file, 'utf8')).steps);
  }
  get step(): number { return this.i; }
  get label(): string | undefined { return this.path[Math.min(this.i, this.path.length) - 1]?.label; }
  get done(): boolean { return this.i >= this.path.length; }
  peek(): number { return this.path[Math.min(this.i, this.path.length - 1)].price; }
  async next(): Promise<FairQuote> {
    const s = this.path[Math.min(this.i, this.path.length - 1)];
    this.i++;
    return replayQuote(s.price);
  }
}
