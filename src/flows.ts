// The owner's capital flows. The vault counts what the owner deposits (deposit()) and withdraws (withdraw())
// per pool token; this book remembers how far those counters have been valued, so each flow is valued once,
// at the exchange price the desk held when it first saw it (the next tick after the flow, at most one interval
// later). The benchmarks then net every flow instead of assuming the first deposit is still invested.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface Counters { deposited0: bigint; deposited1: bigint; withdrawn0: bigint; withdrawn1: bigint }
export const NO_FLOWS: Counters = { deposited0: 0n, deposited1: 0n, withdrawn0: 0n, withdrawn1: 0n };
const KEYS = ['deposited0', 'deposited1', 'withdrawn0', 'withdrawn1'] as const;

/// One newly seen change of the counters (a delta), with the price it was valued at.
export interface Flow { t: string; chainId: number; vault: string; block: number; price: number; priceAt: number; delta: Record<keyof Counters, string> }

export class FlowBook {
  private mem: Flow[] = [];
  /// With no file the book lives in memory (tests).
  constructor(public file: string | undefined, private chainId: number, private vault: string) { if (file) mkdirSync(dirname(file), { recursive: true }); }

  /// The flows valued from counters read at or before `atBlock` (all of them without one). A mark pinned to a
  /// block uses only these: a flow first seen at a later block is not part of that block's state.
  flows(atBlock = Infinity): Flow[] {
    const all: Flow[] = this.file ? (existsSync(this.file) ? readFileSync(this.file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []) : this.mem;
    return all.filter((f) => f.chainId === this.chainId && f.vault.toLowerCase() === this.vault.toLowerCase() && f.block <= atBlock);
  }

  /// The counters as far as they had been valued at that block.
  seen(atBlock = Infinity): Counters {
    const s = { ...NO_FLOWS };
    for (const f of this.flows(atBlock)) for (const k of KEYS) s[k] += BigInt(f.delta[k]);
    return s;
  }

  /// What the vault's counters, read at that block, show beyond what had been valued by then.
  unseen(now: Counters, atBlock = Infinity): Counters {
    const s = this.seen(atBlock);
    return { deposited0: now.deposited0 - s.deposited0, deposited1: now.deposited1 - s.deposited1, withdrawn0: now.withdrawn0 - s.withdrawn0, withdrawn1: now.withdrawn1 - s.withdrawn1 };
  }

  /// The owner's net capital in USDT as of a mark pinned to `block`: each flow valued by then at its own price,
  /// and what the counters at that block show beyond them at the mark's price. `value` prices a set of counters.
  capitalUsd(now: Counters, block: number, price: number, value: (price: number, d: Counters) => number): number {
    const counters = (f: Flow): Counters => ({ deposited0: BigInt(f.delta.deposited0), deposited1: BigInt(f.delta.deposited1), withdrawn0: BigInt(f.delta.withdrawn0), withdrawn1: BigInt(f.delta.withdrawn1) });
    return this.flows(block).reduce((a, f) => a + value(f.price, counters(f)), 0) + value(price, this.unseen(now, block));
  }

  /// Value whatever is new at this price; returns the flow, or null when nothing moved. The book is kept in block
  /// order: a mark older than the newest flow records nothing (that flow already valued its counters).
  record(now: Counters, block: number, price: number, priceAt: number): Flow | null {
    if (this.flows().some((f) => f.block > block)) return null;
    const d = this.unseen(now);
    if (KEYS.every((k) => d[k] === 0n)) return null;
    const f: Flow = { t: new Date().toISOString(), chainId: this.chainId, vault: this.vault, block, price, priceAt,
      delta: Object.fromEntries(KEYS.map((k) => [k, d[k].toString()])) as Flow['delta'] };
    if (this.file) appendFileSync(this.file, JSON.stringify(f) + '\n'); else this.mem.push(f);
    return f;
  }
}
