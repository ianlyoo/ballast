// Every transaction this code sends, as it happens: one line when it is signed (hash, nonce and the signed
// bytes, before it is broadcast), one when a node has accepted it, one when its outcome is known. The journal, not a decision record, is where gas comes from, so a receipt is
// never lost to a timeout, a failed second leg or a crash, and each one counts once (by chain and hash).
// `history` files (an earlier run of the same vault) are read but never written.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

// unsent: signed and journaled, then its deadline passed before it was offered; known never to have reached a node
// rejected: an owner-confirmed cancellation the node answered with a refusal (it holds no such transaction); never
// offered again: a new cancellation needs a new confirmation
export type TxStatus = 'signed' | 'submitted' | 'unsent' | 'rejected' | 'success' | 'reverted' | 'replaced';
const UNSETTLED: TxStatus[] = ['signed', 'submitted'];

export interface JournalLine {
  t: string; chainId: number; hash: string; role: string; label: string;
  nonce?: number; from?: string;
  status: TxStatus;
  gasUsed?: string; gasWei?: string; // the receipt's fee: gasUsed × effectiveGasPrice + its L1 data fee (feeOf)
  block?: string;
  contract?: string; // a mined deployment: the address it created
  refusal?: string; // the decoded refusal a deliberately refused order was expected to hit
  raw?: string; sentBlock?: string; // signed: the bytes that were broadcast, and the block they were signed at
  notAfter?: number; // signed: ms epoch after which a price-dependent send may not first reach a node
  by?: string; replacement?: 'repriced' | 'cancelled' | 'replaced'; // replaced: what mined at its nonce instead
  replaces?: string; // a mined transaction that took another's nonce points back at it (with `replacement`)
  intent?: string; // a deployment: what it was made for (Tx.deploy recovers it only for the same)
  cancels?: string; // an owner-confirmed cancellation (Tx.cancelStuck) at another line's nonce, so that one cannot mine
}

/// The refusal a reverted line was sent to hit, if it was a deliberate one (the field, or for journals written
/// before it existed, the label Tx.refused gives it).
export const refusalOf = (l: JournalLine): string | undefined => l.refusal ?? /→ refused: (\w+)$/.exec(l.label)?.[1];

const read = (f: string): JournalLine[] => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const key = (l: Pick<JournalLine, 'chainId' | 'hash'>) => `${l.chainId}:${l.hash.toLowerCase()}`;
// a settled line for a transaction we did not send, ranked by what it says it was: a repricing of ours or not
const settles = (l: JournalLine) => (!l.replaces ? 2 : l.replacement === 'repriced' ? 1 : 0);

export class TxJournal {
  private mem: JournalLine[] = [];
  /// With no file the journal lives in memory (tests and dry runs).
  constructor(public file?: string, private history: string[] = []) { if (file) mkdirSync(dirname(file), { recursive: true }); }

  add(l: Omit<JournalLine, 't'>): JournalLine {
    const full = { t: new Date().toISOString(), ...l };
    if (this.file) appendFileSync(this.file, JSON.stringify(full) + '\n'); else this.mem.push(full);
    return full;
  }

  lines(): JournalLine[] { return [...this.history.flatMap(read), ...(this.file ? read(this.file) : this.mem)]; }

  /// The last word on each transaction, by chain and hash (a settled line supersedes its submission). A mined
  /// line that `replaces` another settles that one too, as replaced by it: one append records both.
  latest(): JournalLine[] {
    const m = new Map<string, JournalLine>(), mined = new Map<string, JournalLine>(), lines = this.lines();
    // One mined transaction can settle several of ours, a line each. As a receipt it is what it was: our own send
    // if we wrote it before it mined (its label, refusal, what it cancels), else a repricing of ours if it was
    // one (with that refusal), else the replacement. What it did to each of the others is in the fold below.
    const sent = new Set<string>();
    for (const l of lines) {
      const k = key(l), prev = m.get(k);
      if (l.status !== 'success' && l.status !== 'reverted') { m.set(k, { ...prev, ...l }); sent.add(k); continue; }
      if (!prev) m.set(k, {} as JournalLine); // (keeps the order lines were first written in)
      const b = mined.get(k);
      if (!b || settles(l) > settles(b)) mined.set(k, l);
    }
    for (const [k, l] of mined) {
      const ours = m.get(k)!;
      if (!sent.has(k)) { m.set(k, { ...ours, ...l }); continue; }
      const { replaces: _r, replacement: _p, ...outcome } = l;
      m.set(k, { ...ours, ...outcome, label: ours.label, refusal: ours.refusal });
    }
    // from every appended line, not the merged view: one mined transaction can settle two of ours at its nonce
    // (a send and our own cancellation of it), each by its own line
    for (const l of lines) {
      if (!l.replaces || UNSETTLED.includes(l.status)) continue;
      const k = key({ chainId: l.chainId, hash: l.replaces }), orig = m.get(k);
      if (orig) m.set(k, { ...orig, status: 'replaced', by: l.hash, replacement: l.replacement });
    }
    return [...m.values()];
  }

  /// The mined transactions: one per receipt (a replacement that mined is one; the original it replaced, a
  /// signed or a submitted line, has no receipt of its own).
  receipts(): JournalLine[] { return this.latest().filter((l) => l.status === 'success' || l.status === 'reverted'); }

  pending(chainId: number): JournalLine[] { return this.latest().filter((l) => l.chainId === chainId && UNSETTLED.includes(l.status)); }

  /// Network fees paid on one chain by the given roles, each receipt once (up to a block, for a pinned mark).
  gasWei(chainId: number, roles: string[], atBlock?: bigint): bigint {
    let g = 0n;
    for (const l of this.latest())
      if (l.chainId === chainId && roles.includes(l.role) && l.gasWei && (atBlock === undefined || (l.block !== undefined && BigInt(l.block) <= atBlock))) g += BigInt(l.gasWei);
    return g;
  }
}
