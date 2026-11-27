// The conversational desk. Words become a typed intent (intent.ts: a language model, or rules); the desk checks it against the
// mandate and either applies it (off-chain settings) or prepares an on-chain change that waits for the
// owner's explicit confirmation (stop band, pause, withdraw).
// Chat is the only store of pending on-chain actions. Each one belongs to the session that previewed it, has
// a random id and a digest of its exact call list (function, arguments, destination, amounts), expires, and
// runs at most once; cancel removes that exact id. The call list is built once, from one read of the vault,
// and stored with the preview; the confirmation sends exactly those calls, and is refused if anything that
// read saw is different when it is read again.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { formatEther, formatGwei, formatUnits, type Address } from 'viem';
import { erc20Abi, vaultArtifact } from './abi.js';
import type { Desk } from './desk.js';
import { CodedError } from './errors.js';
import { LIMITS, within } from './settings.js';
import type { Intent, IntentParser } from './intent.js';
import { isFresh, MAX_QUOTE_AGE_S, utc, type FairQuote } from './market.js';
import type { Mandate } from './policy.js';
import { inRange, tickForUsdPrice } from './policy.js';
import type { Stuck, Tx, TxRecord, World } from './setup.js';
import type { Clients } from './wallet.js';

export interface PendingView { id: string; digest: string; summary: string; expiresAt: number; calls: OwnerCall[] }
/// One owner call, exactly as it is sent.
export interface OwnerCall { label: string; fn: string; args: unknown[] }
/// What a preview read, and how to read it again.
type Inputs = { read: () => Promise<string>; seen: string };
interface PendingAction extends PendingView {
  session: string;
  inputs?: Inputs; // read again at the confirmation; it must equal what the calls were built from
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

  /// One read of the vault (each field is an input to some preview), as it would be compared at a confirmation.
  private inputs<T>(read: () => Promise<T>) {
    return async (): Promise<{ v: T; inputs: Inputs }> => { const v = await read(); return { v, inputs: { read: async () => json(await read()), seen: json(v) } }; };
  }
  private status = this.inputs(async () => {
    const [paused, stopped, stopCount, tokenId] = await Promise.all([this.read<boolean>('paused'), this.read<boolean>('stopped'), this.read<number>('stopCount'), this.read<bigint>('tokenId')]);
    return { paused, stopped, stopCount: Number(stopCount), tokenId };
  });
  private holdings = this.inputs(async () => {
    const [paused, tokenId, bh, bu] = await Promise.all([this.read<boolean>('paused'), this.read<bigint>('tokenId'),
      this.read<bigint>('balanceOf', [this.w.vault], this.w.hsk, erc20Abi), this.read<bigint>('balanceOf', [this.w.vault], this.w.usd, erc20Abi)]);
    return { paused, tokenId, bh, bu };
  });
  private stuck = this.inputs(() => this.tx.stuck());
  private band = this.inputs(async () => { const m = await this.mandate(); return { stopLower: m.stopLower, stopUpper: m.stopUpper }; });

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
        const { v: m, inputs } = await this.band();
        const st = { hskIsToken0: this.w.hskIsToken0, dec0: this.w.dec0, dec1: this.w.dec1 };
        const lo = fair * (1 - intent.lowerPct / 100), hi = fair * (1 + intent.upperPct / 100);
        const a = tickForUsdPrice(st, lo), b = tickForUsdPrice(st, hi);
        const next = { stopLower: Math.min(a, b), stopUpper: Math.max(a, b) };
        const looser = next.stopLower < m.stopLower || next.stopUpper > m.stopUpper;
        const summary = `Set the vault's stop band (executed by a keeper) to ${lo.toFixed(5)}–${hi.toFixed(5)} USDT/HSK (−${intent.lowerPct}% / +${intent.upperPct}% from ${fair.toFixed(5)}, ${q.source} at ${utc(q)})${looser ? ' — this LOOSENS the stop' : ''}.`;
        // only the band is written (setStopBand), so no other limit can be written back; and the preview lives
        // only as long as the quote it was priced from
        return this.ask(session, intent, summary, [{ label: 'owner: setStopBand', fn: 'setStopBand', args: [next.stopLower, next.stopUpper] }], { until: (q.at + MAX_QUOTE_AGE_S) * 1000, inputs });
      }
      case 'pause': return this.ask(session, intent, 'Pause the agent on chain (it can do nothing until you resume; the keeper stop still works).', [{ label: 'owner: pause', fn: 'setPaused', args: [true] }]);
      case 'resume': {
        // unpause if paused; lift the stop if stopped, naming it (the vault refuses if it has stopped again since)
        const { v, inputs } = await this.status();
        const calls: OwnerCall[] = [
          ...(v.paused ? [{ label: 'owner: unpause', fn: 'setPaused', args: [false] }] : []),
          ...(v.stopped ? [{ label: `owner: resume after stop-out #${v.stopCount}`, fn: 'resume', args: [v.stopCount] }] : []),
        ];
        if (!calls.length) return { intent, reply: 'Nothing to resume: the vault is neither paused nor stopped.' };
        const summary = [v.paused ? 'Unpause the agent' : '', v.stopped ? `lift stop-out #${v.stopCount} (refused on chain if the vault stops again before this is mined)` : ''].filter(Boolean).join(' and ');
        return this.ask(session, intent, `${summary[0].toUpperCase()}${summary.slice(1)}.`, calls, { inputs });
      }
      case 'withdraw': {
        // a position's proceeds are not known until it is closed, so a withdrawal with one open is two steps:
        // pause the agent and close that position (by id), then withdraw the exact balances that are idle
        const { v, inputs } = await this.holdings();
        if (v.tokenId !== 0n) {
          const calls: OwnerCall[] = [...(v.paused ? [] : [{ label: 'owner: pause', fn: 'setPaused', args: [true] }]),
            { label: `owner: close position #${v.tokenId}`, fn: 'ownerClose', args: [v.tokenId] }];
          return this.ask(session, intent, `${v.paused ? 'Close' : 'Pause the agent and close'} position #${v.tokenId} (refused on chain if the vault holds another by then). Then ask again to withdraw what the vault holds.`, calls, { inputs });
        }
        const [dh, du] = this.w.hskIsToken0 ? [this.w.dec0, this.w.dec1] : [this.w.dec1, this.w.dec0];
        const legs = ([[this.w.hsk, v.bh, dh, 'WHSK'], [this.w.usd, v.bu, du, 'USDT']] as [Address, bigint, number, string][]).filter(([, b]) => b > 0n);
        if (!legs.length) return { intent, reply: 'The vault holds nothing to withdraw.' };
        const calls = legs.map(([t, b]) => ({ label: 'owner: withdraw', fn: 'withdraw', args: [t, this.w.owner, b] }));
        const amounts = legs.map(([, b, dec, sym]) => `${formatUnits(b, dec)} ${sym}`); // exact: the integer the call sends, at the token's decimals
        return this.ask(session, intent, `Withdraw ${amounts.join(' and ')} to ${this.w.owner} (exactly what the vault holds now; refused if that changes before you confirm).`, calls, { inputs });
      }
      case 'unstick': {
        // what recovery cannot finish: only the owner may pay to cancel it, from the key that sent it
        const { v, inputs } = await this.stuck();
        if (!v.length) return { intent, reply: 'Nothing is stuck: every transaction on record is settled, or still with a node.' };
        const calls: OwnerCall[] = v.map((x) => ({ label: `cancel ${x.role} nonce ${x.nonce}`, fn: 'cancelStuck', args: [x.role, x.from, x.nonce, x.maxFeePerGas, x.maxPriorityFeePerGas] }));
        const each = v.map((x) => `"${x.label}" from the ${x.role} key ${x.from} at nonce ${x.nonce}: a zero-value send to itself, at most 21,000 gas × ${formatGwei(x.maxFeePerGas)} gwei = ${formatEther(21_000n * x.maxFeePerGas)} HSK, paid by that key`);
        return this.ask(session, intent, `Cancel ${v.length === 1 ? 'a transaction' : `${v.length} transactions`} no node has and that will not be offered again: ${each.join('; ')}. Refused if the key in use for that role is not that sender.`, calls, { inputs });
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
      default: return { intent, reply: 'I can change size, frequency, risk and loss limit, set the stop band, pause/resume, withdraw, cancel a stuck transaction, or show status.' };
    }
  }

  /// A new preview replaces the session's earlier one, so a session has at most one action waiting. The digest
  /// covers the chain, the vault and the exact call list; `inputs` is the read the list was built from.
  private async ask(session: string, intent: Intent, summary: string, calls: OwnerCall[], o: { until?: number; inputs?: Inputs } = {}): Promise<ChatReply> {
    for (const [k, p] of this.pending) if (p.session === session) this.pending.delete(k);
    const id = randomBytes(16).toString('hex');
    const digest = createHash('sha256').update(json({ chainId: this.c.net.chainId, vault: this.w.vault, calls })).digest('hex');
    const view = { id, digest, summary, calls, expiresAt: Math.min(this.now() + PENDING_TTL_MS, o.until ?? Infinity) };
    this.pending.set(id, { ...view, session, inputs: o.inputs, until: o.until });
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
    if (p.inputs && (await p.inputs.read()) !== p.inputs.seen) throw new CodedError('action_changed'); // preview again
    const txs: TxRecord[] = [];
    for (const call of p.calls) { // exactly as previewed
      if (call.fn === 'cancelStuck') {
        const [role, from, nonce, maxFeePerGas, maxPriorityFeePerGas] = call.args as [Stuck['role'], Address, number, bigint, bigint];
        txs.push(await this.tx.cancelStuck({ role, from, nonce, maxFeePerGas, maxPriorityFeePerGas }));
      } else txs.push(await this.ownerSend(call.label, call.fn, call.args, p.until));
    }
    this.desk.ledger.add({ kind: 'owner', reason: p.summary, txs: txs.map((t) => ({ label: t.label, hash: t.hash, link: t.link })) });
    return txs;
  }
}
