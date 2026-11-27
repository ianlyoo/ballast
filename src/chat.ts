// The conversational desk. Words become a typed intent (intent.ts: a language model, or rules); the desk checks it against the
// mandate and either applies it (off-chain settings) or prepares an on-chain change that waits for the
// owner's explicit confirmation (stop band, pause, withdraw).
// Chat is the only store of pending on-chain actions. Each one belongs to the session that previewed it, has
// a random id and a digest of the exact action, expires, and runs at most once; cancel removes that exact id.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Address } from 'viem';
import { erc20Abi, vaultArtifact } from './abi.js';
import type { Desk } from './desk.js';
import { CodedError } from './errors.js';
import { LIMITS, within } from './settings.js';
import type { Intent, IntentParser } from './intent.js';
import { isFresh, MAX_QUOTE_AGE_S, utc, type FairQuote } from './market.js';
import type { Mandate } from './policy.js';
import { inRange, tickForUsdPrice } from './policy.js';
import type { Tx, TxRecord, World } from './setup.js';
import type { Clients } from './wallet.js';

export interface PendingView { id: string; digest: string; summary: string; expiresAt: number }
interface PendingAction extends PendingView { session: string; check?: () => Promise<void>; run: () => Promise<TxRecord[]> }
export interface ChatReply { reply: string; intent: Intent; pending?: PendingView; parsedBy?: string }

export const PENDING_TTL_MS = 5 * 60_000;
const json = (x: unknown) => JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));

const pct = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(2)}%`;

export class Chat {
  private pending = new Map<string, PendingAction>();
  private V = vaultArtifact().abi;
  /// `price` gives a fresh exchange quote or throws (live: the desk's feed; replay: the step's price).
  constructor(private c: Clients, private tx: Tx, private desk: Desk, private w: World, public parser: IntentParser,
    private price: () => Promise<FairQuote>, private now: () => number = Date.now) {}

  private async mandate(): Promise<Mandate> {
    return (await this.c.pub.readContract({ address: this.w.vault, abi: this.V, functionName: 'getMandate' })) as Mandate;
  }

  private ownerSend(label: string, functionName: string, args: unknown[]) {
    return this.tx.send('owner', label, { address: this.w.vault, abi: this.V, functionName, args });
  }

  async handle(session: string, text: string): Promise<ChatReply> {
    const parsed = await this.parser.parseChat(text);
    const r = await this.respond(session, parsed.intent);
    this.desk.ledger.add({ kind: 'chat', reason: `user: ${text}`, facts: { intent: parsed.intent, parsedBy: parsed.by, parseNote: parsed.note, reply: r.reply, pending: r.pending?.summary } });
    return { ...r, parsedBy: parsed.by };
  }

  /// A fresh quote, or the reply that says why there is none (nothing price-dependent runs on a stale one).
  private async fresh(intent: Intent): Promise<FairQuote | ChatReply> {
    try {
      const q = await this.price();
      if (isFresh(q)) return q;
    } catch { /* reported below */ }
    const last = this.desk.lastQuote;
    return { intent, reply: `No exchange price newer than ${MAX_QUOTE_AGE_S}s right now${last ? ` (the last was ${last.price} at ${utc(last)})` : ''}, so I will not price this. Try again shortly.` };
  }

  private async respond(session: string, intent: Intent): Promise<ChatReply> {
    const s = this.desk.settings;
    switch (intent.kind) {
      case 'settings': {
        const ch = intent.changes, done: string[] = [], refused: string[] = [], next = { ...s };
        const m = await this.mandate();
        const [sz, iv, ll] = [LIMITS.sizePct, LIMITS.intervalSec, LIMITS.lossLimitPct];
        if (ch.sizePct !== undefined) (within('sizePct', ch.sizePct) ? (next.sizePct = ch.sizePct, done.push(`size ${ch.sizePct}% of the vault`)) : refused.push(`size must be ${sz[0]}–${sz[1]}%`));
        if (ch.intervalSec !== undefined) (!within('intervalSec', ch.intervalSec) ? refused.push(`the interval must be a whole number of seconds up to ${iv[1]}`)
          : ch.intervalSec < m.minInterval ? refused.push(`the vault allows at most one move per ${m.minInterval}s`)
          : (next.intervalSec = ch.intervalSec, done.push(`look every ${ch.intervalSec}s`)));
        if (ch.risk) { next.risk = ch.risk; done.push(`risk ${ch.risk} (${ch.risk === 'low' ? 'wider' : ch.risk === 'high' ? 'tighter' : 'medium'} range)`); }
        if (ch.lossLimitPct !== undefined) (within('lossLimitPct', ch.lossLimitPct) ? (next.lossLimitPct = ch.lossLimitPct, done.push(`exit if ${ch.lossLimitPct}% behind holding`)) : refused.push(`loss limit must be ${ll[0]}–${ll[1]}%`));
        if (done.length) this.desk.applySettings(next); // saved before the reply says Done
        return { intent, reply: [done.length ? `Done: ${done.join(', ')}. Applies from the next tick.` : '', refused.length ? `Not changed: ${refused.join('; ')}.` : ''].filter(Boolean).join(' ') };
      }
      case 'stopBand': {
        const q = await this.fresh(intent);
        if (!('price' in q)) return q;
        const fair = q.price;
        const m = await this.mandate();
        const st = { hskIsToken0: this.w.hskIsToken0, dec0: this.w.dec0, dec1: this.w.dec1 };
        const lo = fair * (1 - intent.lowerPct / 100), hi = fair * (1 + intent.upperPct / 100);
        const a = tickForUsdPrice(st, lo), b = tickForUsdPrice(st, hi);
        const next = { ...m, stopLower: Math.min(a, b), stopUpper: Math.max(a, b) };
        const looser = next.stopLower < m.stopLower || next.stopUpper > m.stopUpper;
        const summary = `Set the vault's stop band (executed by a keeper) to ${lo.toFixed(5)}–${hi.toFixed(5)} USDT/HSK (−${intent.lowerPct}% / +${intent.upperPct}% from ${fair.toFixed(5)}, ${q.source} at ${utc(q)})${looser ? ' — this LOOSENS the stop' : ''}.`;
        // `next` keeps every other limit as read now, so it is only signed if the mandate is still exactly this one
        const seen = json(m);
        const check = async () => { if (json(await this.mandate()) !== seen) throw new CodedError('mandate_changed'); };
        return this.ask(session, intent, summary, { kind: 'setMandate', params: next }, async () => [await this.ownerSend('owner: setMandate (new stop band)', 'setMandate', [next])], check);
      }
      case 'pause': return this.ask(session, intent, 'Pause the agent on chain (it can do nothing until you resume; the keeper stop still works).', { kind: 'setPaused', params: true }, async () => [await this.ownerSend('owner: pause', 'setPaused', [true])]);
      case 'resume': return this.ask(session, intent, 'Resume the agent on chain.', { kind: 'resume', params: null }, async () => {
        const out = [await this.ownerSend('owner: unpause', 'setPaused', [false])];
        if (await this.c.pub.readContract({ address: this.w.vault, abi: this.V, functionName: 'stopped' })) out.push(await this.ownerSend('owner: resume after stop-out', 'resume', []));
        return out;
      });
      case 'withdraw': return this.ask(session, intent, 'Close the position and send every token in the vault to your address.', { kind: 'withdrawAll', params: this.w.owner }, async () => {
        const out = [await this.ownerSend('owner: close position', 'ownerClose', [])];
        for (const t of [this.w.hsk, this.w.usd] as Address[]) {
          const bal = (await this.c.pub.readContract({ address: t, abi: erc20Abi, functionName: 'balanceOf', args: [this.w.vault] })) as bigint;
          if (bal > 0n) out.push(await this.ownerSend('owner: withdraw', 'withdraw', [t, this.w.owner, bal]));
        }
        return out;
      });
      case 'assets': return { intent, reply: `This vault is bound on chain to one pool (mock WHSK/USDT 0.3%, ${this.w.pool}). Another pair means another vault: \`npm run deploy\` with that pool. ${intent.pair} is not switched.` };
      case 'explain': {
        const last = [...this.desk.ledger.all()].reverse().find((e) => ['rebalance', 'hold', 'exit', 'stopOut'].includes(e.kind));
        return { intent, reply: last ? `Last decision (${last.kind}, ${last.t.slice(11, 19)} UTC): ${last.reason}${last.txs?.length ? ` Receipts: ${last.txs.map((t) => t.link).join(' ')}` : ''}` : 'No decision yet.' };
      }
      case 'status': {
        const q = await this.fresh(intent);
        if (!('price' in q)) return q;
        const fair = q.price;
        const snap = await this.desk.snapshot(fair, q.at);
        const st = snap.state, d0 = 10 ** st.dec0, d1 = 10 ** st.dec1;
        const hsk = (x0: bigint, x1: bigint) => (this.w.hskIsToken0 ? Number(x0) / d0 : Number(x1) / d1);
        const usdt = (x0: bigint, x1: bigint) => (this.w.hskIsToken0 ? Number(x1) / d1 : Number(x0) / d0);
        const inv0 = st.bal0 + (st.position?.amount0 ?? 0n), inv1 = st.bal1 + (st.position?.amount1 ?? 0n);
        const usd = (x: number) => `${x < 0 ? '−' : ''}$${Math.abs(x).toFixed(2)}`;
        const p = snap.state.position;
        const lo = p ? 1.0001 ** p.tickLower * 10 ** (this.w.dec0 - this.w.dec1) : 0, hi = p ? 1.0001 ** p.tickUpper * 10 ** (this.w.dec0 - this.w.dec1) : 0;
        const [a, b] = this.w.hskIsToken0 ? [lo, hi] : [1 / hi, 1 / lo];
        const active = inRange(p, snap.state.spotTick);
        return { intent, reply: [
          p ? `Position: ${a.toFixed(5)}–${b.toFixed(5)} USDT/HSK, ${active ? 'in range at the pool price, earning fees' : 'OUT of range at the pool price'}.` : 'No open position.',
          `Inventory ${hsk(inv0, inv1).toFixed(1)} WHSK + ${usdt(inv0, inv1).toFixed(2)} USDT. At ${fair.toFixed(5)} (${new Date(snap.priceAt * 1000).toISOString().slice(11, 19)} UTC): principal ${usd(snap.principalUsd)}, fees ${usd(snap.feesUsd)}, agent gas ${(snap.gasUsd / fair).toFixed(5)} HSK.`,
          `Against never having deposited (net tokens in, at today's price): ${usd(snap.vsHoldUsd)} (${pct(snap.vsHoldPct)}). Against net capital in ${usd(snap.capitalUsd)} (each deposit and withdrawal at its own price): ${usd(snap.vsCapitalUsd)}.`,
          `Settings: size ${s.sizePct}%, every ${s.intervalSec}s, risk ${s.risk}, loss limit ${s.lossLimitPct}%.${snap.state.stopped ? ' Vault is STOPPED.' : snap.state.paused ? ' Vault is PAUSED.' : ''}`,
        ].join(' ') };
      }
      default: return { intent, reply: 'I can change size, frequency, risk and loss limit, set the stop band, pause/resume, withdraw, or show status.' };
    }
  }

  /// A new preview replaces the session's earlier one, so a session has at most one action waiting.
  private ask(session: string, intent: Intent, summary: string, action: { kind: string; params: unknown }, run: () => Promise<TxRecord[]>, check?: () => Promise<void>): ChatReply {
    for (const [k, p] of this.pending) if (p.session === session) this.pending.delete(k);
    const id = randomBytes(16).toString('hex');
    const digest = createHash('sha256').update(json({ chainId: this.c.net.chainId, vault: this.w.vault, ...action })).digest('hex');
    const view = { id, digest, summary, expiresAt: this.now() + PENDING_TTL_MS };
    this.pending.set(id, { ...view, session, run, check });
    return { intent, reply: `${summary} This is an on-chain change by the owner: confirm to sign it.`, pending: view };
  }

  pendingFor(session: string): PendingView | null {
    for (const p of this.pending.values()) if (p.session === session && p.expiresAt > this.now()) return { id: p.id, digest: p.digest, summary: p.summary, expiresAt: p.expiresAt };
    return null;
  }

  /// Another session's id is answered exactly like an unknown one.
  cancel(session: string, id: string): void {
    const p = this.pending.get(id);
    if (!p || p.session !== session) throw new CodedError('no_pending');
    this.pending.delete(id);
    this.desk.ledger.add({ kind: 'chat', reason: `owner cancelled: ${p.summary}` });
  }

  async confirm(session: string, id: string, digest: string): Promise<TxRecord[]> {
    const p = this.pending.get(id);
    if (!p || p.session !== session) throw new CodedError('no_pending');
    if (digest.length !== p.digest.length || !timingSafeEqual(Buffer.from(digest), Buffer.from(p.digest))) throw new CodedError('action_mismatch');
    this.pending.delete(id); // single use, whatever happens next
    if (p.expiresAt <= this.now()) throw new CodedError('expired');
    await p.check?.(); // the chain moved since the preview: the owner previews and confirms again
    const txs = await p.run();
    this.desk.ledger.add({ kind: 'owner', reason: p.summary, txs: txs.map((t) => ({ label: t.label, hash: t.hash, link: t.link })) });
    return txs;
  }
}
