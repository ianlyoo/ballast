// The language part of the desk: it turns the user's chat into a typed intent, and nothing else. It takes no
// part in any trading decision (those are policy.ts, deterministic). The desk validates every intent before
// anything changes; an on-chain change also waits for the owner's signature.
// Modes: INTENT_MODEL=gemini (free-tier key on stdin as `gemini`) or INTENT_MODEL=rules (no model).
// INTENT_CACHE=<file> stores every model answer by prompt hash, so a recorded run replays exactly.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { Risk, Settings } from './policy.js';
import { secret } from './secrets.js';

export type Intent =
  | { kind: 'settings'; changes: Partial<Pick<Settings, 'sizePct' | 'intervalSec' | 'risk' | 'lossLimitPct'>> }
  | { kind: 'stopBand'; lowerPct: number; upperPct: number } // on-chain mandate: needs the owner's signature
  | { kind: 'pause' } | { kind: 'resume' } | { kind: 'status' } | { kind: 'explain' } | { kind: 'withdraw' }
  | { kind: 'assets'; pair: string }
  | { kind: 'unknown' };

export interface IntentParser {
  model: string;
  /** `by` names what parsed it: the model, or `rules` (with the model's failure in `note` when it fell back). */
  parseChat(text: string): Promise<Parsed>;
}

export interface Parsed { intent: Intent; by: string; note?: string }

// ---------------------------------------------------------------- deterministic fallback

export function parseChatRules(text: string): Intent {
  const t = text.toLowerCase();
  const num = (re: RegExp) => { const m = t.match(re); return m ? Number(m[1]) : undefined; };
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

export class RulesParser implements IntentParser {
  model = 'rules';
  async parseChat(text: string): Promise<Parsed> { return { intent: parseChatRules(text), by: 'rules' }; }
}

// ---------------------------------------------------------------- Gemini (free tier)

const CHAT_SYSTEM = `Turn a user's message to their liquidity-desk agent into one JSON intent. Allowed shapes:
{"kind":"settings","changes":{"sizePct"?:0-100,"intervalSec"?:seconds,"risk"?:"low"|"medium"|"high","lossLimitPct"?:number}}
{"kind":"stopBand","lowerPct":number,"upperPct":number}  (percent below/above the current price where the vault must stop out)
{"kind":"pause"} {"kind":"resume"} {"kind":"status"} {"kind":"explain"} {"kind":"withdraw"} {"kind":"assets","pair":"XXX/YYY"} {"kind":"unknown"}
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
    if (!this.key) throw new Error('no Gemini key and no cached answer');
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${this.model}:generateContent`, {
      method: 'POST', signal: AbortSignal.timeout(30_000),
      headers: { 'content-type': 'application/json', 'x-goog-api-key': this.key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig: { temperature: 0, responseMimeType: 'application/json', maxOutputTokens: 800, ...(this.model.startsWith('gemini-2.5') ? { thinkingConfig: { thinkingBudget: 0 } } : {}) },
      }),
    });
    if (!r.ok) throw new Error(`gemini ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const j: any = await r.json();
    const text: string = j.candidates?.[0]?.content?.parts?.map((p: any) => p.text ?? '').join('') ?? '';
    this.cache[id] = text;
    if (this.cacheFile) writeFileSync(this.cacheFile, JSON.stringify(this.cache, null, 1));
    return text;
  }

  async parseChat(text: string): Promise<Parsed> {
    let note = 'model gave no intent';
    try {
      const j = JSON.parse(await this.ask(CHAT_SYSTEM, text));
      if (j && typeof j.kind === 'string') return { intent: j as Intent, by: this.model };
    } catch (e) { note = (e as Error).message.slice(0, 160); }
    return { intent: parseChatRules(text), by: 'rules', note };
  }
}

/** The free-tier model the chat uses; gemini-2.5-flash was withdrawn for new keys (404 on 11/27). */
export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

export async function parserFromEnv(): Promise<IntentParser> {
  if ((process.env.INTENT_MODEL ?? 'rules') === 'gemini')
    return new GeminiParser(process.env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL, await secret('gemini'), process.env.INTENT_CACHE);
  return new RulesParser();
}
