// The desk's record: one JSON line per decision, with tx links. The UI and the PnL read it.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface Entry {
  t: string; // ISO time
  kind: string; // hold | rebalance | exit | stopOut | chat | setup | market
  reason: string;
  noteHash?: string;
  txs?: { label: string; hash: string; link: string; gasWei?: string }[];
  nav?: Pnl;
  facts?: Record<string, unknown>;
}

/// Every figure at one exchange price taken at one time (`priceAt`), gas counted once (the agent key's own).
export interface Pnl {
  fair: number; priceAt: number;
  navUsd: number; // idle + position principal + uncollected fees
  principalUsd: number; feesUsd: number; // fees: collected so far + still owed
  startUsd: number; // the deposit, at the price when it was made
  holdUsd: number; // the deposit's tokens, at today's price
  gasUsd: number;
  vsStartUsd: number; vsHoldUsd: number; vsHoldPct: number; // net of gas
}

const big = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);

export class Ledger {
  constructor(public file: string) { mkdirSync(dirname(file), { recursive: true }); }
  add(e: Omit<Entry, 't'>): Entry {
    const full = { t: new Date().toISOString(), ...e };
    appendFileSync(this.file, JSON.stringify(full, big) + '\n');
    return full;
  }
  all(): Entry[] {
    if (!existsSync(this.file)) return [];
    return readFileSync(this.file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  }
}
