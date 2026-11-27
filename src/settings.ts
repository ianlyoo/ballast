// The owner's off-chain settings: their bounds, and their file. Settings changed in chat are saved per
// chain and vault the moment they apply, and restored before the first tick, so a restart cannot loosen
// a limit the owner set (e.g. a 1% loss limit silently back to the 3% default).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { CodedError } from './errors.js';
import type { Risk, Settings } from './policy.js';

/// Inclusive bounds; chat refuses values outside them, and a saved file outside them is refused at start.
export const LIMITS = {
  sizePct: [5, 100], intervalSec: [1, 86_400], lossLimitPct: [0.5, 20], tradeBufferBps: [0, 1000],
} as const satisfies Record<string, readonly [number, number]>;
export const RISKS: readonly Risk[] = ['low', 'medium', 'high'];

export const within = (k: keyof typeof LIMITS, v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= LIMITS[k][0] && v <= LIMITS[k][1] && (k !== 'intervalSec' || Number.isInteger(v));

/// The whole settings object, or a refusal: nothing partial, nothing outside the bounds.
export function checkSettings(x: unknown): Settings {
  const s = x as Record<string, unknown>;
  const ok = !!s && typeof s === 'object'
    && within('sizePct', s.sizePct) && within('intervalSec', s.intervalSec) && within('lossLimitPct', s.lossLimitPct)
    && within('tradeBufferBps', s.tradeBufferBps) && RISKS.includes(s.risk as Risk) && typeof s.paused === 'boolean';
  if (!ok) throw new CodedError('settings_invalid');
  return { sizePct: s.sizePct as number, intervalSec: s.intervalSec as number, risk: s.risk as Risk, lossLimitPct: s.lossLimitPct as number,
    tradeBufferBps: s.tradeBufferBps as number, paused: s.paused as boolean };
}

export class SettingsStore {
  private key: string;
  constructor(public file: string, chainId: number, vault: string) { this.key = `${chainId}:${vault.toLowerCase()}`; }
  private all(): Record<string, unknown> { return existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : {}; }
  /// The saved settings for this vault, or null if none were ever saved; an invalid file is refused.
  load(): Settings | null {
    const s = this.all()[this.key];
    return s === undefined ? null : checkSettings(s);
  }
  save(s: Settings): void {
    const next = { ...this.all(), [this.key]: checkSettings(s) };
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file + '.tmp', JSON.stringify(next, null, 1));
    renameSync(this.file + '.tmp', this.file); // whole file or nothing
  }
}
