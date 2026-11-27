// The transaction journal against a model chain, driven by seeded random interleavings: our sends (some with a
// deadline, some deliberate refusals), mining in the background and on demand, a key's nonce taken by another
// transaction (repriced, cancelled or different), mempool drops, RPC reads that fail or miss, lost and refused
// broadcasts, and restarts on the same journal file. The production Tx and TxJournal run unchanged over a real
// viem client; only the node is simulated. After every seed the chain is allowed to settle and these must hold:
//   - every transaction mined from our keys at a nonce we signed for is counted once, under its own hash, with
//     the fee the chain charged (and nothing else is counted);
//   - no transaction is both a replaced original and a replacement, and none replaces itself;
//   - nothing stays pending once the chain has settled it; nothing is pending at all after settling (what
//     recovery cannot finish, the owner cancels through Tx.stuck / Tx.cancelStuck, the confirmed path);
//   - one signed send per key and nonce (the gate), apart from a cancellation of our own and a send known never offered;
//   - a send with a deadline is never first offered to a node after it;
//   - a repricing of a deliberate refusal keeps the refusal; any other replacement has none.
//   SEEDS=500 npx tsx --test test/journal-model.test.ts
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createPublicClient, createWalletClient, custom, keccak256, parseTransaction, recoverTransactionAddress, toBytes, toHex,
  type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { refusalOf, TxJournal } from '../src/journal.js';
import { Tx } from '../src/setup.js';
import type { Clients, Role } from '../src/wallet.js';

const CHAIN = { id: 133, name: 'model', nativeCurrency: { name: 'HSK', symbol: 'HSK', decimals: 18 }, rpcUrls: { default: { http: ['http://model'] } } } as const;
const BASE_FEE = 1_000_000_000n;
const REVERT = '0xdead';
const KEYS: Record<string, Hex> = { agent: keccak256(toBytes('model:agent')), owner: keccak256(toBytes('model:owner')) };
const SINK: Address = '0x00000000000000000000000000000000000000b2';

function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { next, int: (n: number) => Math.floor(next() * n), chance: (p: number) => next() < p, pick: <T>(xs: T[]) => xs[Math.floor(next() * xs.length)] };
}

type MTx = { hash: Hex; raw: Hex; from: Address; nonce: number; to: Address | null; value: bigint; input: Hex; maxFee: bigint; tip: bigint; gas: bigint };
type Receipt = { block: number; index: number; gasUsed: bigint; price: bigint; status: 'success' | 'reverted' };

/// The model node: a mempool, blocks, receipts; and faults, injected per request, that a real RPC node shows.
class ModelChain {
  blocks: MTx[][] = Array.from({ length: 101 }, () => []);
  mempool = new Map<Hex, MTx>();
  mined = new Map<Hex, MTx>();
  receipts = new Map<Hex, Receipt>();
  firstSeen = new Map<Hex, number>();
  clock = 1_800_000_000_000;
  faults = { read: 0, miss: 0, lostAck: 0, refuse: 0, mine: 0 };
  constructor(private r: ReturnType<typeof rng>) {}

  get head() { return this.blocks.length - 1; }
  countAt(addr: Address, block: number) {
    let n = 0;
    for (let b = 0; b <= Math.min(block, this.head); b++) for (const t of this.blocks[b]) if (t.from.toLowerCase() === addr.toLowerCase()) n++;
    return n;
  }
  pendingCount(addr: Address) {
    let n = this.countAt(addr, this.head);
    const mine = [...this.mempool.values()].filter((t) => t.from.toLowerCase() === addr.toLowerCase());
    while (mine.some((t) => t.nonce === n)) n++;
    return n;
  }
  /// Mine one block: for each sender, the mempool transactions that continue its nonce, in order (some or all).
  mine(all = false) {
    const block: MTx[] = [];
    const senders = new Set([...this.mempool.values()].map((t) => t.from.toLowerCase()));
    for (const s of senders) {
      let n = this.countAt(s as Address, this.head);
      for (;;) {
        const t = [...this.mempool.values()].find((x) => x.from.toLowerCase() === s && x.nonce === n);
        if (!t || (!all && this.r.chance(0.3))) break;
        block.push(t); n++;
      }
    }
    for (const t of [...this.mempool.values()]) if (block.some((b) => b.from.toLowerCase() === t.from.toLowerCase() && b.nonce === t.nonce)) this.mempool.delete(t.hash);
    // a transaction whose nonce is now used can never mine: the node forgets it
    for (const t of [...this.mempool.values()]) if (t.nonce < this.countAt(t.from, this.head) + block.filter((b) => b.from.toLowerCase() === t.from.toLowerCase()).length) this.mempool.delete(t.hash);
    const number = this.blocks.length;
    block.forEach((t, index) => {
      const price = BASE_FEE + t.tip < t.maxFee ? BASE_FEE + t.tip : t.maxFee;
      this.mined.set(t.hash, t);
      this.receipts.set(t.hash, { block: number, index, gasUsed: 21_000n + BigInt((t.input.length - 2) / 2), price, status: t.input.startsWith(REVERT) ? 'reverted' : 'success' });
    });
    this.blocks.push(block);
  }
  async accept(raw: Hex): Promise<Hex> {
    const p = parseTransaction(raw);
    const from = await recoverTransactionAddress({ serializedTransaction: raw as any });
    const hash = keccak256(raw);
    if (this.mempool.has(hash) || this.mined.has(hash)) throw new Error('already known');
    if (p.nonce! < this.countAt(from, this.head)) throw new Error('nonce too low');
    const t: MTx = { hash, raw, from, nonce: p.nonce!, to: p.to ?? null, value: p.value ?? 0n, input: p.data ?? '0x', maxFee: p.maxFeePerGas!, tip: p.maxPriorityFeePerGas!, gas: p.gas! };
    const rival = [...this.mempool.values()].find((x) => x.from.toLowerCase() === from.toLowerCase() && x.nonce === t.nonce);
    if (rival) {
      if (t.maxFee * 10n < rival.maxFee * 11n || t.tip * 10n < rival.tip * 11n) throw new Error('replacement transaction underpriced');
      this.mempool.delete(rival.hash);
    }
    this.mempool.set(hash, t);
    if (!this.firstSeen.has(hash)) this.firstSeen.set(hash, this.clock);
    return hash;
  }

  private txJson(t: MTx) {
    const r = this.receipts.get(t.hash);
    const p = parseTransaction(t.raw) as any;
    return { hash: t.hash, nonce: toHex(t.nonce), from: t.from, to: t.to, value: toHex(t.value), input: t.input, gas: toHex(t.gas),
      maxFeePerGas: toHex(t.maxFee), maxPriorityFeePerGas: toHex(t.tip), type: '0x2', chainId: toHex(133), accessList: [],
      r: p.r, s: p.s, yParity: toHex(p.yParity ?? 0), v: toHex(p.yParity ?? 0),
      blockNumber: r ? toHex(r.block) : null, blockHash: r ? this.blockHash(r.block) : null, transactionIndex: r ? toHex(r.index) : null };
  }
  private blockHash(n: number): Hex { return keccak256(toBytes(`block:${n}`)); }
  private blockJson(n: number, full: boolean) {
    return { number: toHex(n), hash: this.blockHash(n), parentHash: this.blockHash(n - 1), timestamp: toHex(1_700_000_000 + n), baseFeePerGas: toHex(BASE_FEE),
      gasLimit: toHex(30_000_000), gasUsed: '0x0', miner: SINK, difficulty: '0x0', totalDifficulty: '0x0', extraData: '0x', logsBloom: `0x${'00'.repeat(256)}`,
      nonce: '0x0000000000000000', sha3Uncles: this.blockHash(-1), size: '0x0', stateRoot: this.blockHash(-2), transactionsRoot: this.blockHash(-3),
      receiptsRoot: this.blockHash(-4), mixHash: this.blockHash(-5), uncles: [], transactions: this.blocks[n].map((t) => (full ? this.txJson(t) : t.hash)) };
  }
  private blockTag(tag: string) { return tag === 'latest' || tag === 'pending' ? this.head : Number(BigInt(tag)); }

  /// One JSON-RPC request; the response comes back a second later (the deadline clock).
  async request({ method, params }: { method: string; params?: any[] }): Promise<unknown> {
    try {
      if (this.r.chance(this.faults.mine)) this.mine();
      const read = !['eth_sendRawTransaction', 'eth_chainId'].includes(method);
      if (read && this.r.chance(this.faults.read)) throw new Error(`model: ${method} timed out`);
      const miss = this.r.chance(this.faults.miss); // a node behind the others: does not have it yet
      switch (method) {
        case 'eth_chainId': return toHex(133);
        case 'eth_blockNumber': return toHex(this.head);
        case 'eth_maxPriorityFeePerGas': return toHex(1_000_000_000n);
        case 'eth_gasPrice': return toHex(2n * BASE_FEE);
        case 'eth_estimateGas': return toHex(60_000);
        case 'eth_getBlockByNumber': return this.blockJson(this.blockTag(params![0]), params![1]);
        case 'eth_getTransactionCount': return toHex(params![1] === 'pending' ? this.pendingCount(params![0]) : this.countAt(params![0], this.blockTag(params![1])));
        case 'eth_getTransactionByHash': {
          const t = this.mined.get(params![0]) ?? this.mempool.get(params![0]);
          return t && !miss ? this.txJson(t) : null;
        }
        case 'eth_getTransactionReceipt': {
          const r = this.receipts.get(params![0]), t = this.mined.get(params![0]);
          if (!r || !t || miss) return null;
          return { transactionHash: t.hash, transactionIndex: toHex(r.index), blockHash: this.blockHash(r.block), blockNumber: toHex(r.block), from: t.from, to: t.to,
            cumulativeGasUsed: toHex(r.gasUsed), gasUsed: toHex(r.gasUsed), effectiveGasPrice: toHex(r.price), contractAddress: null, logs: [],
            logsBloom: `0x${'00'.repeat(256)}`, status: r.status === 'success' ? '0x1' : '0x0', type: '0x2' };
        }
        case 'eth_sendRawTransaction': {
          if (this.r.chance(this.faults.refuse)) throw new Error('model: connection refused');
          const hash = await this.accept(params![0]);
          if (this.r.chance(this.faults.lostAck)) throw new Error('model: socket hang up');
          return hash;
        }
        default: throw new Error(`model: no ${method}`);
      }
    } finally { this.clock += 1_000; }
  }
}

function clientsOn(chain: ModelChain): Clients {
  const transport = custom({ request: (a: any) => chain.request(a) }, { retryCount: 0 });
  const pub = createPublicClient({ chain: CHAIN, transport, pollingInterval: 2, cacheTime: 0 });
  const wallets = new Map<string, any>();
  const account = async (role: Role) => privateKeyToAccount(KEYS[role]);
  return {
    net: { name: 'fork', chainId: 133 } as any, pub: pub as any, account,
    wallet: async (role: Role) => { if (!wallets.has(role)) wallets.set(role, createWalletClient({ account: await account(role), chain: CHAIN, transport })); return wallets.get(role); },
  };
}

async function runSeed(seed: number, steps: number) {
  const r = rng(seed);
  const chain = new ModelChain(r);
  const c = clientsOn(chain);
  const file = join(mkdtempSync(join(tmpdir(), 'ballast-model-')), 'journal.jsonl');
  const realNow = Date.now;
  Date.now = () => chain.clock;
  const roles = ['agent', 'owner'] as const;
  let tx = new Tx(c, true, new TxJournal(file), 40);
  const trace: string[] = [`journal ${file}`];
  try {
    for (let i = 0; i < steps; i++) {
      chain.faults = { read: r.chance(0.3) ? 0.08 : 0, miss: r.chance(0.4) ? 0.25 : 0, lostAck: r.chance(0.3) ? 0.4 : 0, refuse: r.chance(0.2) ? 0.4 : 0, mine: r.chance(0.5) ? 0.15 : 0 };
      const op = r.int(9);
      const role = r.pick([...roles]);
      try {
        if (op <= 2) {
          // a send: a payment, a deadline-bound call or a deliberate refusal
          const kind = r.int(3);
          trace.push(`${i}: send ${role} ${['pay', 'deadline', 'refusal'][kind]}`);
          const s = tx as any;
          if (kind === 0) await tx.pay(role, `pay ${i}`, SINK, BigInt(i + 1));
          else if (kind === 1) await s.wait(role, `call ${i}`, await s.submit(role, `call ${i}`, { to: SINK, data: toHex(`call ${i}`), notAfter: chain.clock + (5 + r.int(30)) * 1_000 }));
          else await s.wait(role, `refused ${i} → refused: BadRange`, await s.submit(role, `refused ${i} → refused: BadRange`, { to: SINK, data: `${REVERT}${i.toString(16).padStart(4, '0')}`, gas: 600_000n }, { refusal: 'BadRange' }), 'BadRange');
        } else if (op === 3) { trace.push(`${i}: mine`); chain.mine(); }
        else if (op === 4) {
          // another transaction takes the nonce of one of ours still in flight: same call repriced, a cancel, or another call
          const open = new TxJournal(file).pending(133).filter((l) => l.from && l.nonce! >= chain.countAt(l.from as Address, chain.head));
          if (!open.length) continue;
          const l = r.pick(open);
          const ours = parseTransaction(l.raw as Hex);
          const how = r.int(3), w = await c.wallet(Object.entries(KEYS).find(([k]) => privateKeyToAccount(KEYS[k]).address.toLowerCase() === l.from!.toLowerCase())![0] as Role);
          const fees = { maxFeePerGas: ours.maxFeePerGas! * 2n, maxPriorityFeePerGas: ours.maxPriorityFeePerGas! * 2n };
          const body = how === 0 ? { to: ours.to!, data: ours.data, value: ours.value } : how === 1 ? { to: l.from as Address, value: 0n } : { to: SINK, value: 7n, data: '0xbeef' as Hex };
          const raw = await w.signTransaction(await w.prepareTransactionRequest({ ...body, nonce: l.nonce, gas: 600_000n, ...fees }));
          trace.push(`${i}: replace ${l.hash.slice(0, 8)} ${['repriced', 'cancelled', 'replaced'][how]}`);
          await chain.accept(raw).catch(() => undefined);
        } else if (op === 5) { const t = r.pick([...chain.mempool.values()]); if (t) { chain.mempool.delete(t.hash); trace.push(`${i}: drop ${t.hash.slice(0, 8)}`); } }
        else if (op === 6) { trace.push(`${i}: restart`); tx = new Tx(c, true, new TxJournal(file), 40); }
        else if (op === 7 && r.chance(0.3)) { trace.push(`${i}: owner cancels what is stuck`); for (const s of await tx.stuck()) await tx.cancelStuck(s); }
        else { trace.push(`${i}: reconcile`); await tx.reconcile(); }
      } catch { /* a failed operation is part of the run; the invariants judge the outcome */ }
    }
    // the chain settles: no faults; mine whatever is in flight, reconcile, repeat
    chain.faults = { read: 0, miss: 0, lostAck: 0, refuse: 0, mine: 0 };
    tx = new Tx(c, true, new TxJournal(file), 40);
    // what recovery cannot finish, the owner cancels (the confirmed path: Tx.stuck, then Tx.cancelStuck)
    for (let k = 0; k < 8; k++) {
      chain.mine(true); await tx.reconcile().catch(() => undefined);
      if (k === 3) for (const s of await tx.stuck().catch(() => [])) await tx.cancelStuck(s).catch(() => undefined);
    }
    check(chain, new TxJournal(file), trace);
    tally(new TxJournal(file), chain);
  } finally { Date.now = realNow; }
}

function check(chain: ModelChain, j: TxJournal, trace: string[]) {
  const short = (v: unknown) => (typeof v === 'string' && v.startsWith('0x') && v.length > 20 ? v.slice(0, 10) : v);
  const ctx = () => `\n${trace.join('\n')}\njournal:\n${j.lines().map(({ raw: _r, t: _t, chainId: _c, ...l }) => JSON.stringify(Object.fromEntries(Object.entries(l).map(([k, v]) => [k, short(v)])))).join('\n')}`;
  const ours = new Set(Object.values(KEYS).map((k) => privateKeyToAccount(k).address.toLowerCase()));
  const lines = j.lines(), latest = j.latest(), receipts = j.receipts();
  const signedNonces = new Set(lines.filter((l) => l.status === 'signed').map((l) => `${l.from!.toLowerCase()}:${l.nonce}`));
  // counted once, under its own hash, at the chain's fee; nothing counted that did not mine
  for (const l of receipts) {
    const rc = chain.receipts.get(l.hash as Hex);
    assert.ok(rc, `counted but never mined: ${l.hash}${ctx()}`);
    assert.equal(l.status, rc.status, `status of ${l.hash}${ctx()}`);
    assert.equal(BigInt(l.gasWei!), rc.gasUsed * rc.price, `fee of ${l.hash}${ctx()}`);
  }
  const counted = new Set(receipts.map((l) => l.hash.toLowerCase()));
  for (const t of chain.mined.values()) {
    if (!ours.has(t.from.toLowerCase()) || !signedNonces.has(`${t.from.toLowerCase()}:${t.nonce}`)) continue;
    assert.ok(counted.has(t.hash.toLowerCase()), `mined at our nonce ${t.nonce} but not counted: ${t.hash}${ctx()}`);
  }
  // no transaction both original and replacement; none replaces itself; a replaced one points at a receipt
  for (const l of latest) {
    assert.ok(!(l.status === 'replaced' && l.replaces), `both replaced and a replacement: ${l.hash}${ctx()}`);
    assert.notEqual(l.replaces?.toLowerCase(), l.hash.toLowerCase(), `replaces itself: ${l.hash}${ctx()}`);
    if (l.status === 'replaced') assert.ok(counted.has(l.by!.toLowerCase()), `replaced by ${l.by}, which is not counted${ctx()}`);
  }
  // nothing pending once settled
  assert.deepEqual(j.pending(133).map((l) => l.hash), [], `still pending after the chain settled${ctx()}`);
  // the gate: one signed send per key and nonce, apart from our own cancellation of one
  const perNonce = new Map<string, number>();
  const unsent = new Set(latest.filter((l) => l.status === 'unsent').map((l) => l.hash));
  for (const l of lines) if (l.status === 'signed' && !l.cancels && !unsent.has(l.hash)) perNonce.set(`${l.from}:${l.nonce}`, (perNonce.get(`${l.from}:${l.nonce}`) ?? 0) + 1);
  for (const [k, n] of perNonce) assert.equal(n, 1, `two sends signed for ${k}${ctx()}`);
  // a deadline is about the first offer to a node
  for (const l of lines) if (l.status === 'signed' && l.notAfter !== undefined) {
    const seen = chain.firstSeen.get(l.hash as Hex);
    assert.ok(seen === undefined || seen <= l.notAfter, `offered ${(seen! - l.notAfter) / 1000}s after its deadline: ${l.hash}${ctx()}`);
  }
  // a deliberate refusal is journaled with it; a repricing keeps it; a cancellation or another call has none
  // (expected from what the generator sent, not from the journal)
  const expected = (label: string) => (/^refused \d+/.test(label) ? 'BadRange' : undefined);
  for (const l of lines) if (l.status === 'signed' && !l.cancels) assert.equal(l.refusal, expected(l.label), `refusal of ${l.label}${ctx()}`);
  // A receipt is what mined: our own send if we signed that hash (it keeps that send's label and refusal even
  // when it also took the nonce of our cancellation of it); otherwise another transaction, a refusal only if it
  // repriced one of ours. One mined transaction can settle several of ours, each by its own line.
  const byHash = new Map(latest.map((l) => [l.hash.toLowerCase(), l]));
  for (const l of receipts) {
    const own = lines.find((x) => x.status === 'signed' && x.hash.toLowerCase() === l.hash.toLowerCase());
    const settles = lines.filter((x) => x.hash.toLowerCase() === l.hash.toLowerCase() && x.replaces);
    const repriced = settles.find((x) => x.replacement === 'repriced');
    const want = own ? (own.cancels ? undefined : expected(own.label)) : repriced && expected(byHash.get(repriced.replaces!.toLowerCase())!.label);
    const what = `${l.hash} (${own ? 'ours' : 'another'}; settles ${settles.map((x) => x.replacement).join(', ') || 'nothing else'})${ctx()}`;
    assert.equal(refusalOf(l), want, `refusal of ${what}`);
    if (own) assert.deepEqual([l.label, l.replaces], [own.label, undefined], `our own receipt read as something else: ${what}`);
    else if (repriced) assert.equal(l.replacement, 'repriced', `a repricing read as ${l.replacement}: ${what}`);
  }
}

/// What the runs exercised, summed over seeds (printed, so a run that stopped reaching a path shows it).
const seen: Record<string, number> = {};
function tally(j: TxJournal, chain: ModelChain) {
  const add = (k: string, n = 1) => { seen[k] = (seen[k] ?? 0) + n; };
  const lines = j.lines(), latest = j.latest();
  add('signed', lines.filter((l) => l.status === 'signed').length);
  add('signed with a deadline', lines.filter((l) => l.status === 'signed' && l.notAfter !== undefined).length);
  add('never acknowledged (no submitted line)', latest.filter((l) => l.raw && !lines.some((x) => x.hash === l.hash && x.status === 'submitted')).length);
  for (const l of latest) if (l.status === 'replaced') add(`replaced: ${l.replacement}`);
  add('own receipts', latest.filter((l) => (l.status === 'success' || l.status === 'reverted') && !l.replaces).length);
  add('our cancellations', lines.filter((l) => l.status === 'signed' && l.cancels).length);
  add('blocks', chain.head - 100);
}

describe('transaction journal: model-based interleavings', () => {
  const seeds = Number(process.env.SEEDS ?? 200), from = Number(process.env.SEED_FROM ?? 1);
  it(`${seeds} seeded runs hold every invariant`, { timeout: 600_000 }, async () => {
    for (let s = from; s < from + seeds; s++) {
      try { await runSeed(s, 40); } catch (e) { console.error(`seed ${s} failed`); throw e; }
    }
    console.log('exercised:', JSON.stringify(seen));
  });
});
