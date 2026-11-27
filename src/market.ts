// Fair price: what HSK trades at on exchanges, read live (HashKey Global, Gate) or replayed from a fixture.
import { readFileSync } from 'node:fs';

export interface FairQuote {
  price: number; // USDT per HSK
  sources: Record<string, number>;
  at: number; // unix seconds
}

export interface FairFeed {
  next(): Promise<FairQuote>;
}

async function getJson(url: string): Promise<any> {
  const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return r.json();
}

export const SOURCES: Record<string, () => Promise<number>> = {
  hashkeyGlobal: async () => Number((await getJson('https://api-glb.hashkey.com/quote/v1/ticker/price?symbol=HSKUSDT'))[0].p),
  gate: async () => Number((await getJson('https://api.gateio.ws/api/v4/spot/tickers?currency_pair=HSK_USDT'))[0].last),
};

/// Live feed: median of the exchanges that answer; refuses when they disagree by more than 1%.
export class LiveFeed implements FairFeed {
  constructor(private maxDisagreement = 0.01) {}
  async next(): Promise<FairQuote> {
    const sources: Record<string, number> = {};
    await Promise.all(Object.entries(SOURCES).map(async ([k, f]) => { try { const p = await f(); if (p > 0) sources[k] = p; } catch { /* source down */ } }));
    const ps = Object.values(sources).sort((a, b) => a - b);
    if (ps.length === 0) throw new Error('no fair-price source answered');
    if (ps.length > 1 && ps[ps.length - 1] / ps[0] - 1 > this.maxDisagreement) throw new Error(`sources disagree: ${JSON.stringify(sources)}`);
    const price = ps.length % 2 ? ps[(ps.length - 1) / 2] : (ps[ps.length / 2 - 1] + ps[ps.length / 2]) / 2;
    return { price, sources, at: Math.floor(Date.now() / 1000) };
  }
}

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
    return { price: s.price, sources: { replay: s.price }, at: Math.floor(Date.now() / 1000) };
  }
}
