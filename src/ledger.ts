// The desk's record: one JSON line per decision, with tx links. The UI and the PnL read it.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface Entry {
  t: string; // ISO time
  kind: string; // hold | rebalance | exit | stopOut | chat | setup | market
  reason: string;
  noteHash?: string;
  note?: Record<string, unknown>; // the exact object whose JSON is hashed into noteHash (re-hash it to check)
  txs?: { label: string; hash: string; link: string; gasWei?: string }[];
  nav?: Pnl;
  facts?: Record<string, unknown>;
}

/// Every figure at one exchange price taken at one time (`priceAt`), gas counted once (the agent key's own).
export interface Pnl {
  fair: number; priceAt: number;
  block?: number; // every chain read of this mark is at this block
  navUsd: number; // idle + position principal + uncollected fees
  principalUsd: number; feesUsd: number; // fees: collected so far + still owed
  capitalUsd: number; // net capital in: each deposit minus each withdrawal, at the exchange price when it was seen
  holdUsd: number; // net tokens in (deposited minus withdrawn, per token), at this mark's price: the "never deposited" benchmark
  gasUsd: number;
  vsCapitalUsd: number; vsHoldUsd: number; vsHoldPct: number; // net of gas
}

const big = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);

const read = (f: string): Entry[] => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

/// Appends to `file`. `history` is an earlier record of the same vault (e.g. the demo run's ledger), read but
/// never written, so the desk's gas and the decision log continue from it without altering it.
export class Ledger {
  constructor(public file: string, private history: string[] = []) { mkdirSync(dirname(file), { recursive: true }); }
  add(e: Omit<Entry, 't'>): Entry {
    const full = { t: new Date().toISOString(), ...e };
    appendFileSync(this.file, JSON.stringify(full, big) + '\n');
    return full;
  }
  all(): Entry[] {
    return [...this.history.flatMap(read), ...read(this.file)];
  }
}
