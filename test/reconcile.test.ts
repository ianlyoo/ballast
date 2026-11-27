// Recovering sent transactions against a scripted node (no chain, no keys): what Tx.reconcile concludes from
// what one RPC node says, pass after pass. The same code runs against the forks in journal.test.ts.
//   npx tsx --test test/reconcile.test.ts
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseTransaction, serializeTransaction, TransactionNotFoundError, TransactionReceiptNotFoundError, type Hex } from 'viem';
import { refusalOf, TxJournal } from '../src/journal.js';
import { Tx } from '../src/setup.js';
import type { Clients } from '../src/wallet.js';

const FROM = '0x00000000000000000000000000000000000000f1';
const OURS = `0x${'11'.repeat(32)}` as Hex, THEIRS = `0x${'22'.repeat(32)}` as Hex;
// signed bytes in the right shape (an unusable signature: nothing here reaches a chain)
const RAW = serializeTransaction({ chainId: 133, type: 'eip1559', nonce: 5, to: '0x00000000000000000000000000000000000000b2', value: 1n, gas: 21_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n },
  { r: `0x${'01'.repeat(32)}`, s: `0x${'02'.repeat(32)}`, yParity: 0 });

/// A node whose answers the test scripts: receipts by hash, the account's mined nonce count by block, the
/// transactions in each block, and what it says about a hash it may not know.
function node(s: { head: bigint; receipts: Record<string, { gas: bigint; block: bigint } | undefined>; countAt: (b: bigint) => number;
  blocks?: Record<string, { hash: Hex; nonce: number }[]>; knows?: boolean; missReceipts?: number }) {
  const calls = { blocks: 0, counts: 0, rebroadcast: [] as Hex[] };
  let misses = s.missReceipts ?? 0; // the first receipt reads miss (a node a block behind)
  const pub = {
    getBlockNumber: async () => s.head,
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      const r = s.receipts[hash];
      if (!r || misses-- > 0) throw new TransactionReceiptNotFoundError({ hash });
      return { transactionHash: hash, status: 'success', gasUsed: r.gas, effectiveGasPrice: 1n, blockNumber: r.block };
    },
    getTransactionCount: async ({ blockNumber }: { blockNumber?: bigint }) => { calls.counts++; return s.countAt(blockNumber ?? s.head); },
    getTransaction: async ({ hash }: { hash: Hex }) => { if (!s.knows) throw new TransactionNotFoundError({ hash }); return {}; },
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => {
      calls.blocks++;
      return { transactions: (s.blocks?.[blockNumber.toString()] ?? []).map((t) => ({ from: FROM, to: FROM, input: '0x', value: 0n, ...t })) };
    },
    sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => { calls.rebroadcast.push(serializedTransaction); return OURS; },
  };
  return { c: { net: { chainId: 133 }, pub } as unknown as Clients, calls };
}
const journalWith = (nonce = 5, sentBlock = 10n) => {
  const j = new TxJournal();
  j.add({ chainId: 133, hash: OURS, role: 'agent', label: 'pull', nonce, from: FROM, status: 'signed', raw: RAW, sentBlock: sentBlock.toString() });
  return j;
};

describe('reconcile: a node that does not know a transaction proves nothing', () => {
  it('a sent transaction the node has never heard of stays open (its bytes offered again), and its later receipt is counted', async () => {
    const j = journalWith();
    const s = { head: 12n, receipts: {} as Record<string, { gas: bigint; block: bigint } | undefined>, countAt: () => 5, knows: false };
    const n = node(s);
    const tx = new Tx(n.c, true, j);
    assert.equal((await tx.reconcile()).length, 1, 'still unsettled: the key stays held');
    assert.deepEqual(n.calls.rebroadcast, [RAW], 'the same signed bytes were broadcast again');
    s.receipts[OURS] = { gas: 20n, block: 13n }; s.head = 13n; // it mined after all
    assert.deepEqual(await tx.reconcile(), []);
    const l = j.latest()[0];
    assert.equal(l.status, 'success');
    assert.equal(j.gasWei(133, ['agent']), 20n, 'its fee is counted');
  });
});

describe('reconcile: a replacement is found however late it mined', () => {
  it('signed at block 10, the nonce used by another transaction at block 2010: found in one pass, in a few reads', async () => {
    const j = journalWith(5, 10n);
    const n = node({ head: 2011n, receipts: { [THEIRS]: { gas: 30n, block: 2010n } }, countAt: (b) => (b >= 2010n ? 6 : 5), blocks: { 2010: [{ hash: THEIRS, nonce: 5 }] } });
    assert.deepEqual(await new Tx(n.c, true, j).reconcile(), [], 'settled: the desk is free to act (and to pull)');
    assert.ok(n.calls.blocks + n.calls.counts < 40, `${n.calls.blocks} block and ${n.calls.counts} nonce reads`);
    const ours = j.latest().find((l) => l.hash === OURS)!;
    assert.deepEqual([ours.status, ours.by], ['replaced', THEIRS]);
    assert.equal(j.gasWei(133, ['agent']), 30n);
  });
});

describe('reconcile: a replacement is settled by one durable write', () => {
  it('one appended line settles ours as replaced and books the mined fee once (a crash cannot fall between two writes)', async () => {
    const j = journalWith(5, 10n);
    const n = node({ head: 12n, receipts: { [THEIRS]: { gas: 30n, block: 11n } }, countAt: (b) => (b >= 11n ? 6 : 5), blocks: { 11: [{ hash: THEIRS, nonce: 5 }] } });
    const before = j.lines().length;
    await new Tx(n.c, true, j).reconcile();
    assert.equal(j.lines().length - before, 1, 'one line written');
    // what a restart reads from that one line
    assert.deepEqual(j.pending(133), []);
    const ours = j.latest().find((l) => l.hash === OURS)!, theirs = j.latest().find((l) => l.hash === THEIRS)!;
    assert.deepEqual([ours.status, ours.by, ours.replacement], ['replaced', THEIRS, 'cancelled']);
    assert.deepEqual([theirs.status, theirs.replaces], ['success', OURS]);
    assert.equal(j.gasWei(133, ['agent']), 30n);
  });
});

describe('reconcile: our own transaction found at its nonce is our receipt, not a replacement', () => {
  it('the receipt read misses, the nonce search then finds ours: settled as ours, counted once with its fee', async () => {
    const j = journalWith(5, 10n);
    const n = node({ head: 11n, receipts: { [OURS]: { gas: 20n, block: 11n } }, countAt: (b) => (b >= 11n ? 6 : 5), blocks: { 11: [{ hash: OURS, nonce: 5 }] }, missReceipts: 1 });
    await new Tx(n.c, true, j).reconcile();
    const l = j.latest().find((x) => x.hash === OURS)!;
    assert.deepEqual([l.status, l.replaces, l.by], ['success', undefined, undefined]);
    assert.deepEqual(j.receipts().map((x) => x.hash), [OURS]);
    assert.equal(j.gasWei(133, ['agent']), 20n);
  });
});

describe('reconcile: a repriced deliberate refusal is still that refusal', () => {
  it('the same call mined at another fee and reverted keeps the expected refusal; a cancellation of it does not', async () => {
    const sent = parseTransaction(RAW);
    for (const [mined, refusal] of [[{ to: sent.to!, input: '0x' as Hex, value: sent.value! }, 'BadRange'], [{ to: FROM, input: '0x' as Hex, value: 0n }, undefined]] as const) {
      const j = new TxJournal();
      j.add({ chainId: 133, hash: OURS, role: 'agent', label: 'too narrow → refused: BadRange', nonce: 5, from: FROM, status: 'signed', raw: RAW, sentBlock: '10', refusal: 'BadRange' });
      const n = node({ head: 12n, receipts: { [THEIRS]: { gas: 30n, block: 11n } }, countAt: (b) => (b >= 11n ? 6 : 5), blocks: { 11: [{ hash: THEIRS, nonce: 5, ...mined }] as any } });
      await new Tx(n.c, true, j).reconcile();
      const r = j.receipts().find((l) => l.hash === THEIRS)!;
      assert.equal(refusalOf(r), refusal, `${r.replacement}`);
    }
  });
});

describe('a price-dependent send does not reach a node after its price expires', () => {
  it('a deadline that passes while the send is being prepared stops it before any broadcast; nothing is journaled', async () => {
    let clock = 1_795_759_340_000, signed = 0;
    const n = node({ head: 12n, receipts: {}, countAt: () => 5 });
    const wallet = { account: { address: FROM }, chain: {}, prepareTransactionRequest: async (r: object) => { clock += 31_000; return r; },
      signTransaction: async () => { signed++; return RAW; } };
    const c = { ...n.c, wallet: async () => wallet } as unknown as Clients;
    const j = new TxJournal();
    const realNow = Date.now; Date.now = () => clock;
    try {
      const notAfter = clock + 30_000; // a quote 0 s old at the decision, 31 s old once the send is prepared
      await assert.rejects(new Tx(c, true, j).send('agent', 'rebalance', { address: FROM, abi: [{ type: 'function', name: 'f', inputs: [], outputs: [], stateMutability: 'nonpayable' }], functionName: 'f', notAfter }),
        (e: any) => e.code === 'quote:expired');
    } finally { Date.now = realNow; }
    assert.ok(signed <= 1, 'a signature at most (it initiates nothing)');
    assert.deepEqual([n.calls.rebroadcast, j.lines()], [[], []], 'nothing broadcast or journaled');
  });
});

describe('a deadline-bearing send reaches a node before its deadline or not at all', () => {
  it('a slow block-number read: the deadline is checked after it, so nothing is broadcast or journaled', async () => {
    const j = new TxJournal(), n = node({ head: 12n, receipts: {}, countAt: () => 5 });
    let clock = 1_000_000, signed = 0, broadcast = 0;
    const start = clock;
    const pub = { ...n.c.pub, getBlockNumber: async () => { clock += 31_000; return 12n; }, sendRawTransaction: async () => { broadcast++; return OURS; } };
    const c = { net: { chainId: 133 }, pub, wallet: async () => ({ account: { address: FROM }, chain: {}, prepareTransactionRequest: async (r: any) => r, signTransaction: async () => { signed++; return RAW; } }) };
    const realNow = Date.now; Date.now = () => clock;
    try {
      await assert.rejects(new Tx(c as any, true, j).send('agent', 'rebalance', { address: FROM, abi: [{ type: 'function', name: 'f', inputs: [], outputs: [], stateMutability: 'nonpayable' }], functionName: 'f', notAfter: start + 30_000 }),
        (e: any) => e.code === 'quote:expired');
    } finally { Date.now = realNow; }
    assert.ok(signed <= 1);
    assert.deepEqual([broadcast, j.lines().length], [0, 0]);
  });
});

describe('reconcile: a price-dependent send no node acknowledged is cancelled after its deadline, never offered again', () => {
  const setup = (status: 'signed' | 'submitted') => {
    const j = journalWith(5, 10n);
    if (status === 'submitted') j.add({ chainId: 133, hash: OURS, role: 'agent', label: 'pull', nonce: 5, from: FROM, status: 'submitted' });
    const line = j.lines()[0] as any; line.notAfter = 1_000; // (journalWith's line, given a deadline long past)
    const n = node({ head: 12n, receipts: {}, countAt: () => 5 });
    const signedReqs: any[] = [];
    const wallet = { account: { address: FROM }, chain: {}, prepareTransactionRequest: async (r: any) => r,
      signTransaction: async (r: any) => { signedReqs.push(r); return serializeTransaction({ ...r, chainId: 133, type: 'eip1559' }, { r: `0x${'03'.repeat(32)}`, s: `0x${'04'.repeat(32)}`, yParity: 0 }); } };
    return { j, n, signedReqs, c: { ...n.c, wallet: async () => wallet } as unknown as Clients };
  };
  it('never acknowledged and unknown: a zero-value send to itself at its nonce, above its fee, journaled as its cancellation', async () => {
    const { j, n, signedReqs, c } = setup('signed');
    await new Tx(c, true, j).reconcile();
    assert.ok(!n.calls.rebroadcast.includes(RAW), 'the expired bytes are not offered again');
    assert.equal(signedReqs.length, 1);
    const [cx] = signedReqs;
    assert.deepEqual([cx.to, cx.value, cx.nonce, cx.maxFeePerGas > 1n], [FROM, 0n, 5, true]);
    const cancel = j.lines().find((l) => l.cancels === OURS)!;
    assert.ok(cancel && n.calls.rebroadcast.length === 1, 'the cancellation is journaled and broadcast');
    await new Tx(c, true, j).reconcile(); // a second pass sends no second cancellation
    assert.equal(signedReqs.length, 1);
  });
  it('acknowledged before its deadline and dropped since: the same bytes are offered again (not a new initiation)', async () => {
    const { j, n, signedReqs, c } = setup('submitted');
    await new Tx(c, true, j).reconcile();
    assert.deepEqual([n.calls.rebroadcast, signedReqs.length], [[RAW], 0]);
  });
});

describe('journal: one mined transaction can settle two of ours', () => {
  it('a send and our cancellation of it, both at the nonce another transaction took: both replaced, nothing open, the miner counted once', () => {
    const j = new TxJournal(), base = { chainId: 133, role: 'agent', nonce: 5, from: FROM };
    j.add({ ...base, hash: '0x0a', label: 'pull', status: 'submitted' });
    j.add({ ...base, hash: '0x0b', label: 'cancel: pull', status: 'submitted', cancels: '0x0a' });
    j.add({ ...base, hash: '0x0c', label: 'pull (replaced at nonce 5)', status: 'success', gasWei: '9', replaces: '0x0a', replacement: 'replaced' });
    j.add({ ...base, hash: '0x0c', label: 'cancel: pull (replaced at nonce 5)', status: 'success', gasWei: '9', replaces: '0x0b', replacement: 'replaced' });
    const by = Object.fromEntries(j.latest().map((l) => [l.hash, [l.status, l.by ?? null]]));
    assert.deepEqual(by, { '0x0a': ['replaced', '0x0c'], '0x0b': ['replaced', '0x0c'], '0x0c': ['success', null] });
    assert.deepEqual([j.pending(133).length, j.receipts().map((l) => l.hash)], [0, ['0x0c']]);
  });
});

describe('journal: what counts as a receipt', () => {
  it('only mined lines are receipts; a deliberate refusal is a reverted receipt that names its refusal', () => {
    const j = new TxJournal(), base = { chainId: 133, role: 'agent' };
    j.add({ ...base, hash: '0x01', label: 'never answered', status: 'signed', nonce: 1 });
    j.add({ ...base, hash: '0x02', label: 'still waiting', status: 'submitted', nonce: 2 });
    j.add({ ...base, hash: '0x03', label: 'lost its nonce', status: 'submitted', nonce: 3 });
    j.add({ ...base, hash: '0x04', label: 'lost its nonce (cancelled at nonce 3)', status: 'success', gasWei: '5', replaces: '0x03', replacement: 'cancelled' });
    j.add({ ...base, hash: '0x05', label: 'a rebalance', status: 'success', gasWei: '7' });
    j.add({ ...base, hash: '0x06', label: 'too narrow → refused: BadRange', status: 'reverted', gasWei: '3', refusal: 'BadRange' });
    j.add({ ...base, hash: '0x07', label: 'an older journal\'s refusal → refused: IsStopped', status: 'reverted', gasWei: '2' });
    j.add({ ...base, hash: '0x08', label: 'an unexpected revert', status: 'reverted', gasWei: '1' });
    const r = j.receipts();
    assert.deepEqual(r.map((l) => l.hash), ['0x04', '0x05', '0x06', '0x07', '0x08']);
    assert.deepEqual(r.filter((l) => l.status === 'reverted').map(refusalOf), ['BadRange', 'IsStopped', undefined]);
  });
});
