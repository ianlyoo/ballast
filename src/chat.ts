// The conversational desk. Words become a typed intent (intent.ts: a language model, or rules); the desk checks it against the
// mandate and either applies it (off-chain settings) or prepares an on-chain change that waits for the
// owner's explicit confirmation (stop band, pause, withdraw).
// Chat is the only store of pending on-chain actions. Each one belongs to the session that previewed it, has
// a random id and a digest of its exact call list (function, arguments, destination, amounts or their
// maxima), expires, and runs at most once; cancel removes that exact id. Calls that depend on the vault's
// state are resolved at the preview, resolved again at the confirmation, and refused if they differ.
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

export interface PendingView { id: string; digest: string; summary: string; expiresAt: number; calls: OwnerCall[] }
/// One owner call as previewed. For `withdraw` the amount is a maximum: what is sent is the lesser of it and the balance.
/// `position` names the position an `ownerClose` was previewed against (in the digest; the vault closes its current one).
export interface OwnerCall { label: string; fn: string; args: unknown[]; position?: string }
interface PendingAction extends PendingView {
  session: string;
  /// the state the call list was built from, as `recheck` reads it again at the confirmation; they must be equal
  recheck?: () => Promise<string>; seen?: string;
  until?: number; // when the price the action was computed from expires: no call is signed after it
}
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

  private ownerSend(label: string, functionName: string, args: unknown[], notAfter?: number) {
    return this.tx.send('owner', label, { address: this.w.vault, abi: this.V, functionName, args, notAfter });
  }
  private read<T>(functionName: string, args: unknown[] = [], address: Address = this.w.vault, abi: any = this.V): Promise<T> {
    return this.c.pub.readContract({ address, abi, functionName, args }) as Promise<T>;
  }

  /// Unpause if paused; lift the stop if stopped, naming the stop (the vault refuses if it has stopped again since).
  private async resumeCalls(): Promise<OwnerCall[]> {
    const [paused, stopped, stops] = await Promise.all([this.read<boolean>('paused'), this.read<boolean>('stopped'), this.read<number>('stopCount')]);
    return [
      ...(paused ? [{ label: 'owner: unpause', fn: 'setPaused', args: [false] }] : []),
      ...(stopped ? [{ label: `owner: resume after stop-out #${stops}`, fn: 'resume', args: [Number(stops)] }] : []),
    ];
  }

  /// Close the position if there is one; then withdraw each token to the owner, at most what the vault holds
  /// now for it (idle + the position's principal and owed fees, as the position manager would pay them).
  private async withdrawCalls(): Promise<OwnerCall[]> {
    const snap = await this.desk.snapshot(this.desk.lastQuote?.price ?? 0);
    const st = snap.state, p = st.position;
    const max0 = st.bal0 + (p ? p.amount0 + p.fees0 : 0n), max1 = st.bal1 + (p ? p.amount1 + p.fees1 : 0n);
    const [t0, t1] = this.w.hskIsToken0 ? [this.w.hsk, this.w.usd] : [this.w.usd, this.w.hsk];
    return [
      ...(snap.tokenId !== 0n ? [{ label: `owner: close position #${snap.tokenId}`, fn: 'ownerClose', args: [], position: String(snap.tokenId) }] : []),
      ...([[t0, max0], [t1, max1]] as [Address, bigint][]).filter(([, m]) => m > 0n).map(([t, m]) => ({ label: 'owner: withdraw', fn: 'withdraw', args: [t, this.w.owner, m] })),
    ];
  }
  /// what a withdrawal's confirmation must find unchanged: which calls, which position, which tokens to whom (amounts are maxima)
  private shape = (calls: OwnerCall[]) => json(calls.map((c) => ({ fn: c.fn, position: c.position, args: c.fn === 'withdraw' ? c.args.slice(0, 2) : c.args })));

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
        // only the band is written (setStopBand), so no other limit can be written back; and the preview lives
        // only as long as the quote it was priced from
        return this.ask(session, intent, summary, [{ label: 'owner: setStopBand', fn: 'setStopBand', args: [next.stopLower, next.stopUpper] }], { until: (q.at + MAX_QUOTE_AGE_S) * 1000 });
      }
      case 'pause': return this.ask(session, intent, 'Pause the agent on chain (it can do nothing until you resume; the keeper stop still works).', [{ label: 'owner: pause', fn: 'setPaused', args: [true] }]);
      case 'resume': {
        const calls = await this.resumeCalls();
        if (!calls.length) return { intent, reply: 'Nothing to resume: the vault is neither paused nor stopped.' };
        const stop = calls.find((c) => c.fn === 'resume');
        const summary = [calls.some((c) => c.fn === 'setPaused') ? 'Unpause the agent' : '', stop ? `lift stop-out #${stop.args[0]} (refused on chain if the vault stops again before this is mined)` : ''].filter(Boolean).join(' and ');
        return this.ask(session, intent, `${summary[0].toUpperCase()}${summary.slice(1)}.`, calls, { expect: json, resolve: () => this.resumeCalls() });
      }
      case 'withdraw': {
        const calls = await this.withdrawCalls();
        if (!calls.length) return { intent, reply: 'The vault holds nothing to withdraw.' };
        const d = (t: unknown) => (t === this.w.hsk ? [this.w.hskIsToken0 ? this.w.dec0 : this.w.dec1, 'WHSK'] : [this.w.hskIsToken0 ? this.w.dec1 : this.w.dec0, 'USDT']) as [number, string];
        const amounts = calls.filter((c) => c.fn === 'withdraw').map((c) => { const [dec, sym] = d(c.args[0]); return `${(Number(c.args[2] as bigint) / 10 ** dec).toFixed(dec === 6 ? 2 : 4)} ${sym}`; });
        const summary = `${calls[0].fn === 'ownerClose' ? 'Close the position, then w' : 'W'}ithdraw to ${this.w.owner} at most ${amounts.join(' and ')} (what the vault holds now, fees included; anything that arrives later stays in the vault).`;
        return this.ask(session, intent, summary, calls, { expect: this.shape, resolve: () => this.withdrawCalls() });
      }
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

  /// A new preview replaces the session's earlier one, so a session has at most one action waiting. The digest
  /// covers the chain, the vault and the exact call list. A state-dependent list (`resolve`) is expected to resolve
  /// at the confirmation to what this preview shows (`expect` of the previewed calls themselves, not of another read).
  private async ask(session: string, intent: Intent, summary: string, calls: OwnerCall[],
    o: { until?: number; resolve?: () => Promise<OwnerCall[]>; expect?: (calls: OwnerCall[]) => string } = {}): Promise<ChatReply> {
    for (const [k, p] of this.pending) if (p.session === session) this.pending.delete(k);
    const id = randomBytes(16).toString('hex');
    const digest = createHash('sha256').update(json({ chainId: this.c.net.chainId, vault: this.w.vault, calls })).digest('hex');
    const view = { id, digest, summary, calls, expiresAt: Math.min(this.now() + PENDING_TTL_MS, o.until ?? Infinity) };
    const { resolve, expect } = o;
    const recheck = resolve && expect ? async () => expect(await resolve()) : undefined;
    this.pending.set(id, { ...view, session, recheck, seen: recheck && expect!(calls), until: o.until });
    return { intent, reply: `${summary} This is an on-chain change by the owner: confirm to sign it.`, pending: JSON.parse(json(view)) };
  }

  pendingFor(session: string): PendingView | null {
    for (const p of this.pending.values()) if (p.session === session && p.expiresAt > this.now()) return JSON.parse(json({ id: p.id, digest: p.digest, summary: p.summary, calls: p.calls, expiresAt: p.expiresAt }));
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
    if (p.recheck && (await p.recheck()) !== p.seen) throw new CodedError('action_changed'); // preview again
    const txs: TxRecord[] = [];
    for (const call of p.calls) {
      let args = call.args;
      if (call.fn === 'withdraw') { // the previewed amount is a maximum
        const bal = await this.read<bigint>('balanceOf', [this.w.vault], call.args[0] as Address, erc20Abi);
        const amount = bal < (call.args[2] as bigint) ? bal : (call.args[2] as bigint);
        if (amount === 0n) continue;
        args = [call.args[0], call.args[1], amount];
      }
      txs.push(await this.ownerSend(call.label, call.fn, args as unknown[], p.until));
    }
    this.desk.ledger.add({ kind: 'owner', reason: p.summary, txs: txs.map((t) => ({ label: t.label, hash: t.hash, link: t.link })) });
    return txs;
  }
}
