// The language part of the desk: it turns the user's chat into a typed intent, and nothing else. It takes no
// part in any trading decision (those are policy.ts, deterministic). The desk validates every intent before
// anything changes; an on-chain change also waits for the owner's signature.
// Modes: INTENT_MODEL=gemini (free-tier key on stdin as `gemini`) or INTENT_MODEL=rules (no model).
// INTENT_CACHE=<file> stores every model answer by prompt hash, so a recorded run replays exactly.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { Risk, Settings } from './policy.js';
import { secret } from './secrets.js';
import { CodedError } from './errors.js';
import { RISKS } from './settings.js';

export type Intent =
  | { kind: 'settings'; changes: Partial<Pick<Settings, 'sizePct' | 'intervalSec' | 'risk' | 'lossLimitPct'>> }
  | { kind: 'stopBand'; lowerPct: number; upperPct: number } // on-chain mandate: needs the owner's signature
  | { kind: 'pause' } | { kind: 'resume' } | { kind: 'status' } | { kind: 'explain' } | { kind: 'withdraw' }
  | { kind: 'unstick' } // cancel a send recovery cannot finish (owner-confirmed, paid by that send's key)
  | { kind: 'assets'; pair: string }
  | { kind: 'unknown' };

export interface IntentParser {
  model: string;
  /** `by` names what parsed it: the model, or `rules` (with the model's failure in `note` when it fell back). */
  parseChat(text: string): Promise<Parsed>;
}

export interface Parsed { intent: Intent; by: string; note?: string }

// ---------------------------------------------------------------- validation

const SETTING_KEYS = ['sizePct', 'intervalSec', 'risk', 'lossLimitPct'] as const;
const BARE = ['pause', 'resume', 'status', 'explain', 'withdraw', 'unstick', 'unknown'] as const;

/// The intent exactly as typed, or a refusal: every variant, every key, finite numbers, known enums.
/// (Value bounds that the owner should hear about, like a 50% loss limit, are refused by chat with a reason.)
export function validateIntent(x: unknown): Intent {
  const bad = () => { throw new CodedError('intent_invalid'); };
  if (!x || typeof x !== 'object' || Array.isArray(x)) return bad();
  const o = x as Record<string, unknown>;
  const keys = Object.keys(o);
  const only = (...allowed: string[]) => keys.every((k) => allowed.includes(k)) || bad();
  const finite = (v: unknown, lo: number, hi: number) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi) || bad();
  if ((BARE as readonly unknown[]).includes(o.kind)) { only('kind'); return { kind: o.kind } as Intent; }
  switch (o.kind) {
    case 'settings': {
      only('kind', 'changes');
      const ch = o.changes as Record<string, unknown>;
      if (!ch || typeof ch !== 'object' || Array.isArray(ch)) return bad();
      const ck = Object.keys(ch);
      if (!ck.length || !ck.every((k) => (SETTING_KEYS as readonly string[]).includes(k))) return bad();
      if ('sizePct' in ch) finite(ch.sizePct, 0, 1e6);
      if ('intervalSec' in ch) { finite(ch.intervalSec, 0, 1e9); if (!Number.isInteger(ch.intervalSec)) bad(); }
      if ('lossLimitPct' in ch) finite(ch.lossLimitPct, 0, 1e6);
      if ('risk' in ch && !RISKS.includes(ch.risk as Risk)) bad();
      return { kind: 'settings', changes: ch as Extract<Intent, { kind: 'settings' }>['changes'] };
    }
    case 'stopBand':
      only('kind', 'lowerPct', 'upperPct');
      finite(o.lowerPct, 0.1, 90); finite(o.upperPct, 0.1, 1000);
      return { kind: 'stopBand', lowerPct: o.lowerPct as number, upperPct: o.upperPct as number };
    case 'assets':
      only('kind', 'pair');
      if (typeof o.pair !== 'string' || !/^[A-Za-z0-9]{1,10}\/[A-Za-z0-9]{1,10}$/.test(o.pair)) bad();
      return { kind: 'assets', pair: (o.pair as string).toUpperCase() };
    default: return bad();
  }
}

// ---------------------------------------------------------------- deterministic fallback

export function parseChatRules(text: string): Intent {
  const t = text.toLowerCase();
  const num = (re: RegExp) => { const m = t.match(re); return m ? Number(m[1]) : undefined; };
  if (/\b(stuck|unsettled)\b/.test(t) || /\bcancel\b.*\b(transaction|tx|nonce)s?\b/.test(t)) return { kind: 'unstick' };
  if (/\b(pause|stop trading|halt|kill)\b/.test(t)) return { kind: 'pause' };
  if (/\b(resume|unpause|start again|restart)\b/.test(t)) return { kind: 'resume' };
  if (/\bwithdraw\b/.test(t)) return { kind: 'withdraw' };
  if (/\bstop/.test(t) && /%/.test(t)) {
    const all = [...t.matchAll(/(\d+(?:\.\d+)?)\s*%/g)].map((m) => Number(m[1]));
    const below = num(/(\d+(?:\.\d+)?)\s*%\s*(?:below|under|down)/), above = num(/(\d+(?:\.\d+)?)\s*%\s*(?:above|over|up)/);
    if (all.length) return { kind: 'stopBand', lowerPct: below ?? all[0], upperPct: above ?? all[1] ?? all[0] };
  }
  const changes: Extract<Intent, { kind: 'settings' }>['changes'] = {};
  const size = num(/(?:size|use|deploy|allocate)[^\d]{0,20}(\d+(?:\.\d+)?)\s*%/); if (size !== undefined) changes.sizePct = size;
  const loss = num(/loss[^\d]{0,20}(\d+(?:\.\d+)?)\s*%/); if (loss !== undefined) changes.lossLimitPct = loss;
  const mins = num(/every\s+(\d+)\s*min/); const secs = num(/every\s+(\d+)\s*s/);
  if (mins !== undefined) changes.intervalSec = mins * 60; else if (secs !== undefined) changes.intervalSec = secs;
  const risk = t.match(/\b(low|medium|high)\b[^.]{0,10}risk|risk[^.]{0,15}\b(low|medium|high)\b|\b(conservative|aggressive|safer|riskier)\b/);
  if (risk) {
    const w = risk[1] ?? risk[2] ?? risk[3];
    changes.risk = (({ conservative: 'low', safer: 'low', aggressive: 'high', riskier: 'high' } as Record<string, Risk>)[w] ?? w) as Risk;
  }
  if (Object.keys(changes).length) return { kind: 'settings', changes };
  const pair = t.match(/\b([a-z]{2,6})\s*\/\s*([a-z]{2,6})\b/); if (pair && /\b(trade|switch|pool|pair)\b/.test(t)) return { kind: 'assets', pair: `${pair[1]}/${pair[2]}`.toUpperCase() };
  if (/\b(why|explain|reason)\b/.test(t)) return { kind: 'explain' };
  if (/\b(status|position|pnl|p&l|profit|how are|doing)\b/.test(t)) return { kind: 'status' };
  return { kind: 'unknown' };
}

/// The rules' own output goes through the same check; what fails it is `unknown`, never applied.
export function rulesIntent(text: string): Parsed {
  try { return { intent: validateIntent(parseChatRules(text)), by: 'rules' }; } catch { return { intent: { kind: 'unknown' }, by: 'rules', note: 'intent_invalid' }; }
}

export class RulesParser implements IntentParser {
  model = 'rules';
  async parseChat(text: string): Promise<Parsed> { return rulesIntent(text); }
}

// ---------------------------------------------------------------- Gemini (free tier)

const CHAT_SYSTEM = `Turn a user's message to their liquidity-desk agent into one JSON intent. Allowed shapes:
{"kind":"settings","changes":{"sizePct"?:0-100,"intervalSec"?:seconds,"risk"?:"low"|"medium"|"high","lossLimitPct"?:number}}
{"kind":"stopBand","lowerPct":number,"upperPct":number}  (percent below/above the current price where the vault must stop out)
{"kind":"pause"} {"kind":"resume"} {"kind":"status"} {"kind":"explain"} {"kind":"withdraw"} {"kind":"assets","pair":"XXX/YYY"} {"kind":"unknown"}
{"kind":"unstick"} = cancel a stuck or unsettled transaction.
"status" = any question about positions, value, profit/PnL, fees or performance (e.g. "how am I doing against holding?"). "explain" = only "why did you ..." questions about the agent's last decision.
"risk": low = wide range, high = tight range. "trade every 2 minutes" -> intervalSec 120. Reply with the JSON only.`;

export class GeminiParser implements IntentParser {
  private cache: Record<string, string>;
  constructor(public model: string, private key: string | undefined, private cacheFile?: string) {
    this.cache = cacheFile && existsSync(cacheFile) ? JSON.parse(readFileSync(cacheFile, 'utf8')) : {};
  }

  private async ask(system: string, user: string): Promise<string> {
    const id = createHash('sha256').update(`${this.model}\n${system}\n${user}`).digest('hex').slice(0, 32);
    if (this.cache[id] !== undefined) return this.cache[id];
    if (!this.key) throw new CodedError('model:no_key');
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${this.model}:generateContent`, {
      method: 'POST', signal: AbortSignal.timeout(30_000),
      headers: { 'content-type': 'application/json', 'x-goog-api-key': this.key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig: { temperature: 0, responseMimeType: 'application/json', maxOutputTokens: 800, ...(this.model.startsWith('gemini-2.5') ? { thinkingConfig: { thinkingBudget: 0 } } : {}) },
      }),
    });
    if (!r.ok) throw new CodedError(`model:http_${r.status}`); // the body is not kept: it can echo the request
    const j: any = await r.json();
    const text: string = j.candidates?.[0]?.content?.parts?.map((p: any) => p.text ?? '').join('') ?? '';
    this.cache[id] = text;
    if (this.cacheFile) writeFileSync(this.cacheFile, JSON.stringify(this.cache, null, 1));
    return text;
  }

  /// A model answer (fresh or cached) is applied only if it validates; otherwise the rules parse the text.
  async parseChat(text: string): Promise<Parsed> {
    let note: string;
    try {
      return { intent: validateIntent(JSON.parse(await this.ask(CHAT_SYSTEM, text))), by: this.model };
    } catch (e) { note = e instanceof CodedError ? e.code : e instanceof SyntaxError ? 'model_not_json' : 'model:unreachable'; }
    const r = rulesIntent(text);
    return { ...r, note: r.note ? `${note}; ${r.note}` : note };
  }

}

/** The free-tier model the chat uses; gemini-2.5-flash was withdrawn for new keys (404 on 11/27). */
export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

export async function parserFromEnv(): Promise<IntentParser> {
  if ((process.env.INTENT_MODEL ?? 'rules') === 'gemini')
    return new GeminiParser(process.env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL, await secret('gemini'), process.env.INTENT_CACHE);
  return new RulesParser();
}
