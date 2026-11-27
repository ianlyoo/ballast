// The desk's record: one JSON line per decision, with tx links. The UI and the PnL read it.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface Entry {
  t: string; // ISO time
  kind: string; // hold | rebalance | exit | stopOut | chat | setup | market
  reason: string;
  noteHash?: string;
  advisor?: { verdict: string; reason: string; model: string };
  txs?: { label: string; hash: string; link: string }[];
  nav?: { fair: number; navUsd: number; holdUsd: number; feesUsd: number; vsHoldPct: number };
  facts?: Record<string, unknown>;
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
