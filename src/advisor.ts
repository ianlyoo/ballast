// The AI part of the desk, kept on a short leash:
//  - review(): looks at a proposed re-quote with its facts and may approve it, skip it, or widen/tighten
//    the range. It cannot create a trade, change a swap, or touch a risk exit (exits never wait for it).
//    The on-chain mandate caps whatever comes out.
//  - parseChat(): turns the user's words into a typed intent; the desk validates it before anything changes.
// Modes: ADVISOR=gemini (free-tier key on stdin as `gemini`) or ADVISOR=rules (no model, deterministic).
// ADVISOR_CACHE=<file> stores every model answer by prompt hash, so a recorded run replays exactly.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { Action, DeskState, Risk, Settings } from './policy.js';
import { secret } from './secrets.js';

export type Verdict = 'approve' | 'skip' | 'widen' | 'tighten';
export interface Review { verdict: Verdict; reason: string; model: string }

export type Intent =
  | { kind: 'settings'; changes: Partial<Pick<Settings, 'sizePct' | 'intervalSec' | 'risk' | 'lossLimitPct'>> }
  | { kind: 'stopBand'; lowerPct: number; upperPct: number } // on-chain mandate: needs the owner's signature
  | { kind: 'pause' } | { kind: 'resume' } | { kind: 'status' } | { kind: 'explain' } | { kind: 'withdraw' }
  | { kind: 'assets'; pair: string }
  | { kind: 'unknown' };

export interface Advisor {
  model: string;
  review(a: Action, s: DeskState, settings: Settings): Promise<Review>;
  /** `by` names what parsed it: the model, or `rules` (with the model's failure in `note` when it fell back). */
  parseChat(text: string): Promise<Parsed>;
}

export interface Parsed { intent: Intent; by: string; note?: string }

const fmt = (o: unknown) => JSON.stringify(o, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));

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

export class RulesAdvisor implements Advisor {
  model = 'rules';
  async review(): Promise<Review> { return { verdict: 'approve', reason: 'rules mode: the deterministic policy stands', model: this.model }; }
  async parseChat(text: string): Promise<Parsed> { return { intent: parseChatRules(text), by: 'rules' }; }
}

// ---------------------------------------------------------------- Gemini (free tier)

const REVIEW_SYSTEM = `You review one proposed move of an automated liquidity desk on HSKSwap (a Uniswap V3 DEX on HSK Chain).
The desk quotes a concentrated-liquidity range around the exchange (fair) price and may first trade the pool back to fair.
You may answer only one of: "approve", "skip" (do not re-quote now; only allowed when no arbitrage swap is proposed), "widen" (1.5x range: choose when volatility or trend makes being knocked out of range likely), "tighten" (0.75x range: choose only in a calm, mean-reverting market).
Default to "approve". Reply as JSON {"verdict": "...", "reason": "<one plain sentence a user can read, citing the numbers>"}.`;

const CHAT_SYSTEM = `Turn a user's message to their liquidity-desk agent into one JSON intent. Allowed shapes:
{"kind":"settings","changes":{"sizePct"?:0-100,"intervalSec"?:seconds,"risk"?:"low"|"medium"|"high","lossLimitPct"?:number}}
{"kind":"stopBand","lowerPct":number,"upperPct":number}  (percent below/above the current price where the vault must stop out)
{"kind":"pause"} {"kind":"resume"} {"kind":"status"} {"kind":"explain"} {"kind":"withdraw"} {"kind":"assets","pair":"XXX/YYY"} {"kind":"unknown"}
"status" = any question about positions, value, profit/PnL, fees or performance (e.g. "how am I doing against holding?"). "explain" = only "why did you ..." questions about the agent's last decision.
"risk": low = wide range, high = tight range. "trade every 2 minutes" -> intervalSec 120. Reply with the JSON only.`;

export class GeminiAdvisor implements Advisor {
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

  async review(a: Action, s: DeskState, settings: Settings): Promise<Review> {
    if (a.kind !== 'rebalance') return { verdict: 'approve', reason: a.kind === 'exit' ? 'risk exits never wait for the AI' : 'nothing to review', model: 'none' };
    const user = fmt({ proposed: { reason: a.reason, swap: a.swap, mint: a.mint ? { tickLower: a.mint.tickLower, tickUpper: a.mint.tickUpper } : null },
      market: { fair: s.fair, poolPrice: s.poolPrice, sigma1m: s.sigma1m, spotTick: s.spotTick, twapTick: s.twapTick },
      settings: { risk: settings.risk, sizePct: settings.sizePct } });
    try {
      const j = JSON.parse(await this.ask(REVIEW_SYSTEM, user));
      const v: Verdict = ['approve', 'skip', 'widen', 'tighten'].includes(j.verdict) ? j.verdict : 'approve';
      return { verdict: v === 'skip' && a.swap ? 'approve' : v, reason: String(j.reason ?? '').slice(0, 300), model: this.model };
    } catch (e) {
      return { verdict: 'approve', reason: `advisor unavailable (${(e as Error).message.slice(0, 80)}); deterministic policy stands`, model: 'none' };
    }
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

/** The free-tier model the desk uses; gemini-2.5-flash was withdrawn for new keys (404 on 11/27). */
export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

export async function advisorFromEnv(): Promise<Advisor> {
  if ((process.env.ADVISOR ?? 'rules') === 'gemini')
    return new GeminiAdvisor(process.env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL, await secret('gemini'), process.env.ADVISOR_CACHE);
  return new RulesAdvisor();
}
