// Recovering sent transactions against a scripted node (no chain, no keys): what Tx.reconcile concludes from
// what one RPC node says, pass after pass. The same code runs against the forks in journal.test.ts.
//   npx tsx --test test/reconcile.test.ts
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { transformSync } from 'esbuild';
import { createWalletClient, custom, keccak256, parseTransaction, RpcRequestError, serializeTransaction, toBytes, TransactionNotFoundError, TransactionReceiptNotFoundError, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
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
function node(s: { head: bigint; receipts: Record<string, { gas: bigint; block: bigint; l1Fee?: string } | undefined>; countAt: (b: bigint) => number;
  blocks?: Record<string, { hash: Hex; nonce: number }[]>; knows?: boolean; missReceipts?: number }) {
  const calls = { blocks: 0, counts: 0, rebroadcast: [] as Hex[] };
  let misses = s.missReceipts ?? 0; // the first receipt reads miss (a node a block behind)
  const pub = {
    getBlockNumber: async () => s.head,
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      const r = s.receipts[hash];
      if (!r || misses-- > 0) throw new TransactionReceiptNotFoundError({ hash });
      return { transactionHash: hash, status: 'success', gasUsed: r.gas, effectiveGasPrice: 1n, blockNumber: r.block, ...(r.l1Fee ? { l1Fee: r.l1Fee } : {}) };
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
  it("a receipt's fee includes the L1 data fee an OP Stack chain charges (HSK Chain receipts carry `l1Fee`, as hex)", async () => {
    const j = journalWith();
    const tx = new Tx(node({ head: 13n, receipts: { [OURS]: { gas: 20n, block: 13n, l1Fee: '0x64' } }, countAt: () => 6 }).c, true, j);
    assert.deepEqual(await tx.reconcile(), []);
    assert.equal(j.latest()[0].gasWei, '120', '20 gas × 1 wei, plus 100 wei of L1 data fee');
  });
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

describe('the deadline is a property of the signer and the first offer: neither is reached after it', () => {
  // Every mention in code (comments dropped, types erased) of a way to a signer or a node: a method or action of
  // viem's under any call shape (`.x(`, `?.x?.(`, `['x'](`, a standalone import), a raw RPC method name, and
  // Tx's own broadcast.
  const reaches = (file: string, src: string) => {
    const code = file.endsWith('.html') ? src : transformSync(src, { loader: 'ts', minifyWhitespace: true }).code;
    return [...code.matchAll(/\b(signTransaction|sendRawTransaction|sendTransaction|writeContract|deployContract|signMessage|signTypedData|signAuthorization|broadcast|eth_send\w*|eth_sign\w*|personal_sign|viem\/actions)\b/g)].map((m) => `${file}: ${m[1]}`);
  };
  it('the boundary is the only way to a signer or a node: no other source reaches one', () => {
    const files = ['src', 'server', 'scripts'].flatMap((d) => readdirSync(d, { recursive: true }).map(String).filter((f) => /\.([mc]?[jt]sx?|html)$/.test(f)).map((f) => join(d, f)));
    assert.deepEqual(files.flatMap((f) => reaches(f, readFileSync(f, 'utf8'))), ['src/setup.ts: broadcast', 'src/setup.ts: sendRawTransaction',
      'src/setup.ts: signTransaction', 'src/setup.ts: signTransaction', 'src/setup.ts: broadcast'],
    'Tx.broadcast (declared, with its one node call), Tx.sign (the key checked, then called), and offer: the one caller of broadcast');
  });
  it('the scan sees every call shape, not only `.method(`; a comment naming one is no reach', () => {
    const before = /\.(signTransaction|sendRawTransaction|sendTransaction|writeContract|deployContract|signMessage|signTypedData)\(/; // the scan at efb394a
    const shapes = {
      'a standalone action': "import { sendRawTransaction } from 'viem/actions'; await sendRawTransaction(client, { serializedTransaction: raw });",
      'optional calls': 'await account?.signTransaction?.(req);',
      'a raw RPC request': "await client.request({ method: 'eth_sendRawTransaction', params: [raw] });",
      'bracket access': "await wallet['sendTransaction'](req);",
      'a second path to the node inside Tx': 'await this.broadcast(raw);',
    };
    for (const [shape, src] of Object.entries(shapes)) {
      assert.ok(!before.test(src), `${shape}: missed before`);
      assert.notDeepEqual(reaches('x.ts', src), [], `${shape}: seen now`);
    }
    assert.deepEqual(reaches('x.ts', '// signTransaction is reached only through Tx.sign\nconst n = 1;'), []);
  });
  const F = { address: FROM, abi: [{ type: 'function', name: 'f', inputs: [], outputs: [], stateMutability: 'nonpayable' }], functionName: 'f' } as const;
  /// A sender on a stub node and a real viem wallet whose every step can cost time (its own chain-id round trip
  /// included); records when the key itself and the node were first called (on the stub clock), and what the
  /// journal holds. The key is a test key derived here; nothing it signs is valid anywhere that matters.
  function rig(cost: { prepare?: number; block?: number; chainId?: number; sign?: number; append?: number }, deadlineIn = 30_000) {
    let clock = 1_000_000;
    const start = clock, at = { sign: [] as number[], offer: [] as number[] };
    const n = node({ head: 12n, receipts: {}, countAt: () => 5 });
    const pub = { ...n.c.pub, getBlockNumber: async () => { clock += cost.block ?? 0; return 12n; },
      sendRawTransaction: async () => { at.offer.push(clock - start); return OURS; },
      waitForTransactionReceipt: async ({ hash }: any) => ({ transactionHash: hash, blockNumber: 13n, status: 'success', gasUsed: 1n, effectiveGasPrice: 1n }) };
    const key = privateKeyToAccount(keccak256(toBytes('reconcile:rig')));
    const account = { ...key, signTransaction: async (t: any, o?: any) => { at.sign.push(clock - start); clock += cost.sign ?? 0; return key.signTransaction(t, o); } };
    const chain = { id: 133, name: 'rig', nativeCurrency: { name: 'HSK', symbol: 'HSK', decimals: 18 }, rpcUrls: { default: { http: ['http://rig'] } } } as const;
    const real = createWalletClient({ account, chain, transport: custom({ request: async ({ method }: any) => {
      if (method === 'eth_chainId') { clock += cost.chainId ?? 0; return '0x85'; }
      throw new Error(`rig: no ${method}`);
    } }) });
    const wallet = { account, chain, signTransaction: real.signTransaction,
      prepareTransactionRequest: async (r: object) => { clock += cost.prepare ?? 0; return { ...r, type: 'eip1559', chainId: 133, gas: 50_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n }; } };
    const j = new TxJournal(), add = j.add.bind(j);
    j.add = (l) => { const r = add(l); clock += cost.append ?? 0; return r; };
    const send = async () => {
      const realNow = Date.now; Date.now = () => clock;
      try { return await new Tx({ net: { chainId: 133 }, pub, wallet: async () => wallet } as unknown as Clients, true, j).send('agent', 'pull', { ...F, notAfter: start + deadlineIn }); }
      catch (e: any) { return e.code as string; } finally { Date.now = realNow; }
    };
    return { j, at, send };
  }
  it('a slow preparation (31 s against 30 s): the signer is never asked; nothing is journaled or offered', async () => {
    const r = rig({ prepare: 31_000 });
    assert.equal(await r.send(), 'quote:expired');
    assert.deepEqual([r.at.sign, r.at.offer, r.j.lines()], [[], [], []]);
  });
  it('a slow block-number read before signing: the signer is never asked', async () => {
    const r = rig({ block: 31_000 });
    assert.equal(await r.send(), 'quote:expired');
    assert.deepEqual([r.at.sign, r.at.offer, r.j.lines()], [[], [], []]);
  });
  it('a wallet that reads the chain id before using its key, on a slow node (2 s against 1 s): no round trip between the check and the key', async () => {
    const r = rig({ chainId: 2_000 }, 1_000);
    await r.send();
    assert.ok(r.at.sign.length > 0 && r.at.sign.every((t) => t <= 1_000), `the key was asked at ${r.at.sign} ms, the deadline 1000 ms`);
    assert.ok(r.at.offer.every((t) => t <= 1_000));
  });
  it('a signer that returns after the deadline: its signature is discarded, never journaled or offered', async () => {
    const r = rig({ sign: 31_000 });
    assert.equal(await r.send(), 'quote:expired');
    assert.deepEqual([r.at.sign, r.at.offer, r.j.lines()], [[0], [], []]);
  });
  it('the deadline passes while the signed line is written: never offered, and the line ends as unsent (nothing pending)', async () => {
    const r = rig({ append: 2 }, 1); // the reviewer's probe: checked 1 ms before the deadline, a 2 ms append
    assert.equal(await r.send(), 'quote:expired');
    assert.deepEqual(r.at.offer, [], 'the node is never called');
    assert.deepEqual(r.j.latest().map((l) => l.status), ['unsent']);
    assert.deepEqual([r.j.pending(133), r.j.receipts()], [[], []]);
  });
  it('in time: signed and first offered at or before the deadline', async () => {
    const r = rig({ prepare: 10_000, block: 10_000, sign: 1_000, append: 1_000 });
    assert.equal(typeof (await r.send()), 'object');
    assert.ok(r.at.offer.length === 1 && r.at.offer[0] <= 30_000 && r.at.sign[0] <= 30_000);
  });
});

describe('recovery spends no fee and picks no wallet on its own; a stuck send is cancelled only as the owner confirmed it', () => {
  const NEWER = '0x00000000000000000000000000000000000000f2';
  const setup = (o: { status?: 'signed' | 'submitted'; role?: string; signer?: string; offer?: (raw: Hex) => Promise<Hex>; knows?: (hash: Hex) => boolean } = {}) => {
    const j = new TxJournal();
    j.add({ chainId: 133, hash: OURS, role: o.role ?? 'owner', label: 'setStopBand', nonce: 5, from: FROM, status: 'signed', raw: RAW, sentBlock: '10', notAfter: 1_000 });
    if (o.status === 'submitted') j.add({ chainId: 133, hash: OURS, role: o.role ?? 'owner', label: 'setStopBand', nonce: 5, from: FROM, status: 'submitted' });
    const n = node({ head: 12n, receipts: {}, countAt: () => 5 });
    let pub: any = o.offer ? { ...n.c.pub, sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => { n.calls.rebroadcast.push(serializedTransaction); return o.offer!(serializedTransaction); } } : n.c.pub;
    if (o.knows) pub = { ...pub, getTransaction: async ({ hash }: { hash: Hex }) => { if (!o.knows!(hash)) throw new TransactionNotFoundError({ hash }); return {}; } };
    const asked: any[] = [];
    const account = { address: o.signer ?? FROM, signTransaction: async (r: any) => { asked.push(r); return serializeTransaction({ ...r, chainId: 133, type: 'eip1559' }, { r: `0x${'03'.repeat(32)}`, s: `0x${'04'.repeat(32)}`, yParity: 0 }); } };
    const wallet = { account, chain: {}, prepareTransactionRequest: async (r: any) => r, signTransaction: (r: any) => account.signTransaction(r) }; // (as a viem wallet: through its key)
    const tx = new Tx({ net: { chainId: 133 }, pub, wallet: async () => wallet } as unknown as Clients, true, j, 5);
    return { j, n, asked, tx };
  };
  it('reconcile alone: an expired send no node ever acknowledged stays pending, is not offered, and no signer is asked (twice over)', async () => {
    const { j, n, asked, tx } = setup();
    await tx.reconcile(); await tx.reconcile();
    assert.deepEqual([asked.length, n.calls.rebroadcast.length, j.pending(133).map((l) => l.hash)], [0, 0, [OURS]]);
  });
  it('reconcile alone, with another key in the role after a restart: no signer is asked', async () => {
    const { asked, tx } = setup({ role: 'agent', signer: NEWER });
    await tx.reconcile();
    assert.equal(asked.length, 0);
  });
  it('acknowledged before its deadline and dropped since: the same bytes are offered again (no new signature)', async () => {
    const { n, asked, tx } = setup({ status: 'submitted' });
    await tx.reconcile();
    assert.deepEqual([n.calls.rebroadcast, asked.length], [[RAW], 0]);
  });
  it('stuck(): names the journal sender, the nonce, and a fee ceiling above the stuck send', async () => {
    const { tx } = setup();
    const [s] = await tx.stuck();
    assert.deepEqual([s.role, s.from, s.nonce, s.maxFeePerGas, s.maxPriorityFeePerGas, s.hashes], ['owner', FROM, 5, 2n, 2n, [OURS]]);
  });
  it('an authorized cancellation: from the journal sender to itself, at its nonce, at exactly the confirmed fee caps, journaled as cancelling it', async () => {
    const { j, asked, tx } = setup();
    const [s] = await tx.stuck();
    await tx.cancelStuck(s).catch(() => undefined); // (its receipt never comes on this node)
    assert.equal(asked.length, 1);
    assert.deepEqual([asked[0].to, asked[0].value, asked[0].nonce, asked[0].gas, asked[0].maxFeePerGas, asked[0].maxPriorityFeePerGas], [FROM, 0n, 5, 21_000n, 2n, 2n]);
    assert.ok(j.lines().some((l) => l.cancels === OURS && l.from === FROM));
  });
  it('the role\'s wallet is not the journal sender: refused before any signature', async () => {
    const { asked, tx } = setup({ signer: NEWER });
    const [s] = await tx.stuck();
    await assert.rejects(tx.cancelStuck(s), (e: any) => e.code === 'tx:wrong_wallet');
    assert.equal(asked.length, 0);
  });
  it('a cancellation that names anything else than what is stuck is refused before any signature', async () => {
    const { asked, tx } = setup();
    const [s] = await tx.stuck();
    await assert.rejects(tx.cancelStuck({ ...s, nonce: 6 }), (e: any) => e.code === 'tx:not_stuck');
    assert.equal(asked.length, 0);
  });
  // a node's JSON-RPC error answer, as viem's http transport raises it
  const refusal = () => new RpcRequestError({ body: {}, url: 'http://node', error: { code: -32000, message: 'insufficient funds for gas * price + value' } });
  it('a cancellation the node refuses (no funds for its fee) is terminal: never offered again, even once the key is funded, and never priced over', async () => {
    let funded = false;
    const { j, n, asked, tx } = setup({ offer: async () => { if (!funded) throw refusal(); return OURS; } });
    const [s] = await tx.stuck();
    await assert.rejects(tx.cancelStuck(s), /insufficient funds/);
    await tx.reconcile(); await tx.reconcile();
    funded = true;
    await tx.reconcile();
    assert.deepEqual([n.calls.rebroadcast.length, asked.length], [1, 1], 'offered once, at the confirmation, and signed once');
    assert.deepEqual(j.latest().map((l) => l.status), ['signed', 'rejected']);
    assert.deepEqual(j.pending(133).map((l) => l.hash), [OURS]);
    const [again] = await tx.stuck();
    assert.deepEqual([again.hashes, again.maxFeePerGas, again.maxPriorityFeePerGas], [[OURS], s.maxFeePerGas, s.maxPriorityFeePerGas], 'the same ceiling, from the stuck send alone');
  });
  it('once the node holds our cancellation, its nonce is not stuck (whatever the node says of the send it cancels)', async () => {
    let cancel: Hex | undefined;
    const { j, tx } = setup({ offer: async (raw) => { cancel = keccak256(raw); return cancel; }, knows: (h) => h === cancel });
    const [s] = await tx.stuck();
    await tx.cancelStuck(s).catch(() => undefined); // accepted; its receipt has not come yet
    assert.deepEqual(j.pending(133).map((l) => l.hash), [OURS, cancel]);
    assert.deepEqual(await tx.stuck(), []);
  });
  it('a cancellation is prepared with its chain named: a node that fills transactions is never asked, so the fee caps signed are those the owner confirmed', async () => {
    const key = privateKeyToAccount(keccak256(toBytes('reconcile:fill')));
    const j = new TxJournal();
    j.add({ chainId: 133, hash: OURS, role: 'owner', label: 'setStopBand', nonce: 5, from: key.address, status: 'signed', raw: RAW, sentBlock: '10', notAfter: 1_000 });
    const n = node({ head: 12n, receipts: {}, countAt: () => 5 });
    const asked: string[] = [];
    const filling = async ({ method }: any) => { // a node that implements eth_fillTransaction and prices the send its own way
      asked.push(method);
      if (method === 'eth_chainId') return '0x85';
      if (method === 'eth_fillTransaction') return { raw: '0x', tx: { type: '0x2', chainId: '0x85', from: key.address, to: key.address, value: '0x0', input: '0x', nonce: '0x5', gas: '0x5208', maxFeePerGas: '0x3e7', maxPriorityFeePerGas: '0x3e7' } };
      throw new Error(`unexpected ${method}`);
    };
    const wallet = createWalletClient({ account: key, chain: { id: 133, name: 'HashKey testnet', nativeCurrency: { name: 'HSK', symbol: 'HSK', decimals: 18 }, rpcUrls: { default: { http: ['http://node'] } } }, transport: custom({ request: filling }) });
    let signed: Hex | undefined;
    const pub = { ...n.c.pub, sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => { signed = serializedTransaction; return keccak256(signed); } };
    const tx = new Tx({ net: { chainId: 133 }, pub, wallet: async () => wallet } as unknown as Clients, true, j, 5);
    const [s] = await tx.stuck();
    assert.equal(s.maxFeePerGas, 2n);
    await tx.cancelStuck(s).catch(() => undefined);
    assert.ok(signed, 'the cancellation was offered');
    const t = parseTransaction(signed!);
    assert.deepEqual([t.chainId, t.nonce, t.gas, t.maxFeePerGas, t.maxPriorityFeePerGas], [133, 5, 21_000n, 2n, 2n]);
    assert.deepEqual(asked, [], 'nothing asked of the node to prepare it');
  });
  it('a cancellation whose answer was lost (no answer, not a refusal) stays open: its same bytes are offered again, as the owner confirmed them', async () => {
    let lost = true;
    const { j, n, asked, tx } = setup({ offer: async () => { if (lost) { lost = false; throw new Error('socket hang up'); } return OURS; } });
    const [s] = await tx.stuck();
    await assert.rejects(tx.cancelStuck(s), /socket hang up/);
    await tx.reconcile();
    assert.equal(j.pending(133).length, 2);
    assert.deepEqual([n.calls.rebroadcast.length, n.calls.rebroadcast[0] === n.calls.rebroadcast[1], asked.length], [2, true, 1]);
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
  it('a repriced deliberate refusal that also took our cancellation\'s nonce: one receipt, a repricing that keeps its refusal, in either order', () => {
    for (const cancelFirst of [false, true]) {
      const j = new TxJournal(), base = { chainId: 133, role: 'owner', nonce: 3 };
      j.add({ ...base, hash: '0x0a', label: 'refused 0 → refused: BadRange', status: 'submitted', refusal: 'BadRange' });
      j.add({ ...base, hash: '0x0b', label: 'cancel: refused 0 (owner-confirmed, nonce 3)', status: 'submitted', cancels: '0x0a' });
      const repriced = () => j.add({ ...base, hash: '0x0c', label: 'refused 0 → refused: BadRange (repriced at nonce 3)', status: 'reverted', gasWei: '9', replaces: '0x0a', replacement: 'repriced', refusal: 'BadRange' });
      const replaced = () => j.add({ ...base, hash: '0x0c', label: 'cancel: refused 0 (replaced at nonce 3)', status: 'reverted', gasWei: '9', replaces: '0x0b', replacement: 'replaced', refusal: undefined });
      if (cancelFirst) { replaced(); repriced(); } else { repriced(); replaced(); }
      const r = j.receipts();
      assert.deepEqual(r.map((l) => [l.hash, l.replacement, l.replaces, refusalOf(l)]), [['0x0c', 'repriced', '0x0a', 'BadRange']], `cancel line ${cancelFirst ? 'first' : 'second'}`);
      assert.deepEqual(j.latest().filter((l) => l.status === 'replaced').map((l) => [l.hash, l.by]), [['0x0a', '0x0c'], ['0x0b', '0x0c']]);
    }
  });
  it('our owner-confirmed cancellation mined, known only from settling what it cancelled: the receipt is our cancellation', () => {
    const j = new TxJournal(), base = { chainId: 133, role: 'agent', nonce: 1 };
    j.add({ ...base, hash: '0x0a', label: 'call 17', status: 'submitted' });
    j.add({ ...base, hash: '0x0b', label: 'cancel: call 17 (owner-confirmed, nonce 1)', status: 'signed', cancels: '0x0a', raw: '0x01' });
    j.add({ ...base, hash: '0x0b', label: 'call 17 (cancelled at nonce 1)', status: 'success', gasWei: '9', replaces: '0x0a', replacement: 'cancelled' });
    assert.deepEqual(j.receipts().map((l) => [l.hash, l.label, l.cancels, l.replaces]), [['0x0b', 'cancel: call 17 (owner-confirmed, nonce 1)', '0x0a', undefined]]);
    assert.deepEqual(j.latest().filter((l) => l.status === 'replaced').map((l) => [l.hash, l.by, l.replacement]), [['0x0a', '0x0b', 'cancelled']]);
  });
  it('our own refusal mined at its nonce, which our cancellation of it also had: the receipt is that refusal, not the cancellation\'s replacement', () => {
    for (const cancelFirst of [false, true]) {
      const j = new TxJournal(), base = { chainId: 133, role: 'agent', nonce: 4 };
      j.add({ ...base, hash: '0x0a', label: 'refused 17 → refused: BadRange', status: 'submitted', refusal: 'BadRange' });
      j.add({ ...base, hash: '0x0b', label: 'cancel: refused 17 (owner-confirmed, nonce 4)', status: 'signed', cancels: '0x0a' });
      const own = () => j.add({ ...base, hash: '0x0a', label: 'refused 17 → refused: BadRange', status: 'reverted', gasWei: '9' });
      const replaced = () => j.add({ ...base, hash: '0x0a', label: 'cancel: refused 17 (owner-confirmed, nonce 4) (replaced at nonce 4)', status: 'reverted', gasWei: '9', replaces: '0x0b', replacement: 'replaced', refusal: undefined });
      if (cancelFirst) { replaced(); own(); } else { own(); replaced(); }
      assert.deepEqual(j.receipts().map((l) => [l.hash, l.label, l.replaces, refusalOf(l)]), [['0x0a', 'refused 17 → refused: BadRange', undefined, 'BadRange']], `cancel line ${cancelFirst ? 'first' : 'second'}`);
      assert.deepEqual(j.latest().filter((l) => l.status === 'replaced').map((l) => [l.hash, l.by]), [['0x0b', '0x0a']]);
    }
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
