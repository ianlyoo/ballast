// The conversational desk. Words become a typed intent (intent.ts: a language model, or rules); the desk checks it against the
// mandate and either applies it (off-chain settings) or prepares an on-chain change that waits for the
// owner's explicit confirmation (stop band, pause, withdraw).
import type { Address } from 'viem';
import { erc20Abi, vaultArtifact } from './abi.js';
import type { Desk } from './desk.js';
import type { Intent, IntentParser } from './intent.js';
import type { Mandate } from './policy.js';
import { tickForUsdPrice } from './policy.js';
import type { Tx, TxRecord, World } from './setup.js';
import type { Clients } from './wallet.js';

export interface Pending { id: number; summary: string; run: () => Promise<TxRecord[]> }
export interface ChatReply { reply: string; intent: Intent; pending?: { id: number; summary: string }; parsedBy?: string }

const pct = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(2)}%`;

export class Chat {
  private pending: Pending | null = null;
  private seq = 0;
  private V = vaultArtifact().abi;
  constructor(private c: Clients, private tx: Tx, private desk: Desk, private w: World, public parser: IntentParser) {}

  private ownerSend(label: string, functionName: string, args: unknown[]) {
    return this.tx.send('owner', label, { address: this.w.vault, abi: this.V, functionName, args });
  }

  async handle(text: string, fair: number): Promise<ChatReply> {
    const parsed = await this.parser.parseChat(text);
    const r = await this.respond(parsed.intent, fair);
    this.desk.ledger.add({ kind: 'chat', reason: `user: ${text}`, facts: { intent: parsed.intent, parsedBy: parsed.by, parseNote: parsed.note, reply: r.reply, pending: r.pending?.summary } });
    return { ...r, parsedBy: parsed.by };
  }

  private async respond(intent: Intent, fair: number): Promise<ChatReply> {
    const s = this.desk.settings;
    switch (intent.kind) {
      case 'settings': {
        const ch = intent.changes, done: string[] = [], refused: string[] = [];
        const m = (await this.c.pub.readContract({ address: this.w.vault, abi: this.V, functionName: 'getMandate' })) as Mandate;
        if (ch.sizePct !== undefined) (ch.sizePct >= 5 && ch.sizePct <= 100 ? (s.sizePct = ch.sizePct, done.push(`size ${ch.sizePct}% of the vault`)) : refused.push('size must be 5–100%'));
        if (ch.intervalSec !== undefined) (ch.intervalSec >= m.minInterval ? (s.intervalSec = ch.intervalSec, done.push(`look every ${ch.intervalSec}s`)) : refused.push(`the vault allows at most one move per ${m.minInterval}s`));
        if (ch.risk) { s.risk = ch.risk; done.push(`risk ${ch.risk} (${ch.risk === 'low' ? 'wider' : ch.risk === 'high' ? 'tighter' : 'medium'} range)`); }
        if (ch.lossLimitPct !== undefined) (ch.lossLimitPct >= 0.5 && ch.lossLimitPct <= 20 ? (s.lossLimitPct = ch.lossLimitPct, done.push(`exit if ${ch.lossLimitPct}% behind holding`)) : refused.push('loss limit must be 0.5–20%'));
        return { intent, reply: [done.length ? `Done: ${done.join(', ')}. Applies from the next tick.` : '', refused.length ? `Not changed: ${refused.join('; ')}.` : ''].filter(Boolean).join(' ') };
      }
      case 'stopBand': {
        const m = (await this.c.pub.readContract({ address: this.w.vault, abi: this.V, functionName: 'getMandate' })) as Mandate;
        const st = { hskIsToken0: this.w.hskIsToken0, dec0: this.w.dec0, dec1: this.w.dec1 };
        const lo = fair * (1 - intent.lowerPct / 100), hi = fair * (1 + intent.upperPct / 100);
        const a = tickForUsdPrice(st, lo), b = tickForUsdPrice(st, hi);
        const next = { ...m, stopLower: Math.min(a, b), stopUpper: Math.max(a, b) };
        const looser = next.stopLower < m.stopLower || next.stopUpper > m.stopUpper;
        const summary = `Set the on-chain stop band to ${lo.toFixed(5)}–${hi.toFixed(5)} USDT/HSK (−${intent.lowerPct}% / +${intent.upperPct}% from ${fair.toFixed(5)})${looser ? ' — this LOOSENS the stop' : ''}.`;
        return this.ask(intent, summary, async () => [await this.ownerSend('owner: setMandate (new stop band)', 'setMandate', [next])]);
      }
      case 'pause': return this.ask(intent, 'Pause the agent on chain (it can do nothing until you resume; the keeper stop still works).', async () => [await this.ownerSend('owner: pause', 'setPaused', [true])]);
      case 'resume': return this.ask(intent, 'Resume the agent on chain.', async () => {
        const out = [await this.ownerSend('owner: unpause', 'setPaused', [false])];
        if (await this.c.pub.readContract({ address: this.w.vault, abi: this.V, functionName: 'stopped' })) out.push(await this.ownerSend('owner: resume after stop-out', 'resume', []));
        return out;
      });
      case 'withdraw': return this.ask(intent, 'Close the position and send every token in the vault to your address.', async () => {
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
        const snap = await this.desk.snapshot(fair, this.desk.feed.sigma1m());
        const st = snap.state, d0 = 10 ** st.dec0, d1 = 10 ** st.dec1;
        const hsk = (x0: bigint, x1: bigint) => (this.w.hskIsToken0 ? Number(x0) / d0 : Number(x1) / d1);
        const usdt = (x0: bigint, x1: bigint) => (this.w.hskIsToken0 ? Number(x1) / d1 : Number(x0) / d0);
        const inv0 = st.bal0 + (st.position?.amount0 ?? 0n), inv1 = st.bal1 + (st.position?.amount1 ?? 0n);
        const usd = (x: number) => `${x < 0 ? '−' : ''}$${Math.abs(x).toFixed(2)}`;
        const p = snap.state.position;
        const lo = p ? 1.0001 ** p.tickLower * 10 ** (this.w.dec0 - this.w.dec1) : 0, hi = p ? 1.0001 ** p.tickUpper * 10 ** (this.w.dec0 - this.w.dec1) : 0;
        const [a, b] = this.w.hskIsToken0 ? [lo, hi] : [1 / hi, 1 / lo];
        const inRange = p ? fair >= a && fair <= b : false;
        return { intent, reply: [
          p ? `Position: ${a.toFixed(5)}–${b.toFixed(5)} USDT/HSK, ${inRange ? 'in range, earning fees' : 'OUT of range'}.` : 'No open position.',
          `Inventory ${hsk(inv0, inv1).toFixed(1)} WHSK + ${usdt(inv0, inv1).toFixed(2)} USDT. At ${fair.toFixed(5)} (${new Date(snap.priceAt * 1000).toISOString().slice(11, 19)} UTC): principal ${usd(snap.principalUsd)}, fees ${usd(snap.feesUsd)}, agent gas ${(snap.gasUsd / fair).toFixed(5)} HSK.`,
          `Against holding the deposit: ${usd(snap.vsHoldUsd)} (${pct(snap.vsHoldPct)}). Against the start value ${usd(snap.startUsd)}: ${usd(snap.vsStartUsd)}.`,
          `Settings: size ${s.sizePct}%, every ${s.intervalSec}s, risk ${s.risk}, loss limit ${s.lossLimitPct}%.${snap.state.stopped ? ' Vault is STOPPED.' : snap.state.paused ? ' Vault is PAUSED.' : ''}`,
        ].join(' ') };
      }
      default: return { intent, reply: 'I can change size, frequency, risk and loss limit, set the stop band, pause/resume, withdraw, or show status.' };
    }
  }

  private ask(intent: Intent, summary: string, run: () => Promise<TxRecord[]>): ChatReply {
    this.pending = { id: ++this.seq, summary, run };
    return { intent, reply: `${summary} This is an on-chain change by the owner: confirm to sign it.`, pending: { id: this.seq, summary } };
  }

  async confirm(id: number): Promise<TxRecord[]> {
    if (!this.pending || this.pending.id !== id) throw new Error('nothing to confirm (or it was replaced)');
    const p = this.pending; this.pending = null;
    const txs = await p.run();
    this.desk.ledger.add({ kind: 'owner', reason: p.summary, txs: txs.map((t) => ({ label: t.label, hash: t.hash, link: t.link })) });
    return txs;
  }
}
