// The transaction journal on a fork: a pull is mined, the exit sale's receipt times out (the node stops
// mining), the desk restarts on the same journal and must not send anything until that sale settles; then
// the receipt is reconciled, and the desk's gas equals the agent's receipts on chain, each counted once.
//   RPC_URL=http://127.0.0.1:8545 npx tsx --test test/journal.test.ts
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, describe, it } from 'node:test';
import type { Hex } from 'viem';
import { tokenArtifact, vaultArtifact } from '../src/abi.js';
import { Desk } from '../src/desk.js';
import { classify } from '../src/errors.js';
import { TxJournal } from '../src/journal.js';
import { Ledger } from '../src/ledger.js';
import { ReplayFeed } from '../src/market.js';
import { DEFAULT_SETTINGS } from '../src/policy.js';
import { DEMO_DEFAULTS, Tx, deployDemo, type World } from '../src/setup.js';
import { forkClients, warp } from './helpers.js';

const c = await forkClients();
const V = vaultArtifact().abi;
const FAIR = 0.08;
const NOTE: Hex = `0x${'4a'.repeat(32)}`;
const dir = mkdtempSync(join(tmpdir(), 'ballast-journal-'));
const journalFile = join(dir, 'journal.jsonl');
let w: World;
const automine = (on: boolean) => c.pub.request({ method: 'evm_setAutomine' as any, params: [on] as any });
const deskOn = (tx: Tx) => new Desk(c, { vault: w.vault, hskIsToken0: w.hskIsToken0 },
  new ReplayFeed(Array(10).fill({ price: FAIR })), new Ledger(join(dir, 'ledger.jsonl')), { ...DEFAULT_SETTINGS }, tx);

describe('transaction journal: timeout and restart', () => {
  let saleHash: string;
  before(async () => {
    w = await deployDemo(c, new Tx(c, true), DEMO_DEFAULTS(FAIR));
    await warp(c, 120);
  });

  it('a mined pull, then an exit sale whose receipt times out: both are journaled, the sale as submitted', async () => {
    const tx = new Tx(c, true, new TxJournal(journalFile), 3_000);
    const desk = deskOn(tx);
    assert.equal((await desk.tick()).action.kind, 'rebalance'); // the first quote
    await tx.send('agent', 'pull liquidity', { address: w.vault, abi: V, functionName: 'pullLiquidity', args: [NOTE] });
    await automine(false);
    // the node stays paused until the third test, as if the RPC went away mid-wait
    await assert.rejects(tx.send('agent', 'exit swap to USDT', { address: w.vault, abi: V, functionName: 'exitSwap', args: [NOTE] }),
      (e) => classify(e).code === 'rpc:receipt_timeout');
    const latest = new TxJournal(journalFile).latest();
    const sale = latest.find((l) => l.label === 'exit swap to USDT')!;
    assert.equal(sale.status, 'submitted', 'the hash was journaled before waiting');
    assert.equal(latest.find((l) => l.label === 'pull liquidity')!.status, 'success');
    saleHash = sale.hash;
  });

  it('after a restart the desk sends nothing while the sale is unsettled', async () => {
    const tx = new Tx(c, true, new TxJournal(journalFile), 3_000); // a fresh process: only the file survives
    const agent = (await c.account('agent')).address;
    const nonce = await c.pub.getTransactionCount({ address: agent, blockTag: 'pending' });
    const { action } = await deskOn(tx).tick();
    assert.equal(action.kind, 'hold');
    assert.match(action.reason, /without a receipt/);
    assert.equal(await c.pub.getTransactionCount({ address: agent, blockTag: 'pending' }), nonce, 'no new transaction');
  });

  it('once mined, the receipt is reconciled and gas counts each agent receipt once', async () => {
    await c.pub.request({ method: 'evm_mine' as any, params: [] as any });
    await automine(true);
    const tx = new Tx(c, true, new TxJournal(journalFile), 3_000);
    const desk = deskOn(tx);
    assert.deepEqual(await tx.reconcile(), []);
    const sale = tx.journal.latest().find((l) => l.hash === saleHash)!;
    assert.equal(sale.status, 'success');
    assert.equal(tx.journal.lines().filter((l) => l.hash === saleHash && l.status === 'submitted').length, 1, 'the sale was sent once');
    // independently: every agent hash in the journal, priced from its receipt on chain
    let onChain = 0n;
    for (const l of tx.journal.latest().filter((x) => x.role === 'agent')) {
      const rc = await c.pub.getTransactionReceipt({ hash: l.hash as Hex });
      onChain += rc.gasUsed * rc.effectiveGasPrice;
    }
    assert.equal(tx.journal.gasWei(c.net.chainId, ['agent']), onChain);
    const snap = await desk.snapshot(FAIR);
    assert.ok(Math.abs(snap.gasUsd - (Number(onChain) / 1e18) * FAIR) < 1e-12, 'the mark includes every agent receipt');
  });
});

/// A node that takes the transaction but whose answer never arrives.
class LostAck extends Tx {
  protected override async broadcast(raw: Hex): Promise<void> { await super.broadcast(raw); throw new Error('socket hang up'); }
}

describe('transaction journal: lost answers, one gate, replacements', () => {
  const file = () => join(mkdtempSync(join(tmpdir(), 'ballast-journal2-')), 'journal.jsonl');
  const lp = () => c.account('lp').then((a) => a.address);
  const bump = async () => { const f = await c.pub.estimateFeesPerGas(); return { maxFeePerGas: f.maxFeePerGas! * 3n, maxPriorityFeePerGas: f.maxPriorityFeePerGas! * 3n + 1n }; };
  const mine = () => c.pub.request({ method: 'evm_mine' as any, params: [] as any });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const lines = (f: string, hash: string) => new TxJournal(f).lines().filter((l) => l.hash.toLowerCase() === hash.toLowerCase());

  it('a transaction the node accepted while its answer was lost is on record before the broadcast, and settles after a restart', async () => {
    await automine(true);
    const f = file();
    await assert.rejects(new LostAck(c, true, new TxJournal(f)).pay('taker', 'probe payment', await lp(), 1n));
    const [signed] = new TxJournal(f).lines();
    assert.equal(signed.status, 'signed');
    assert.ok(signed.raw && signed.nonce !== undefined && signed.sentBlock, 'hash, nonce and the signed bytes were kept before broadcasting');
    assert.equal(lines(f, signed.hash).length, 1, 'no "submitted" line: the answer never came');
    const restarted = new Tx(c, true, new TxJournal(f));
    assert.deepEqual(await restarted.reconcile(), []);
    const s = restarted.journal.latest().find((l) => l.hash === signed.hash)!;
    assert.equal(s.status, 'success');
    assert.ok(BigInt(s.gasWei!) > 0n, 'its gas is counted');
  });

  it('a pending owner action blocks the next owner send, from any caller, until it settles', async () => {
    const f = file();
    const tx = new Tx(c, true, new TxJournal(f), 2_000);
    const owner = (await c.account('owner')).address;
    await automine(false);
    await assert.rejects(tx.pay('owner', 'owner action 1', await lp(), 1n), (e) => classify(e).code === 'rpc:receipt_timeout');
    const nonce = await c.pub.getTransactionCount({ address: owner, blockTag: 'pending' });
    // the same journal in another caller (a chat confirmation after a restart)
    await assert.rejects(new Tx(c, true, new TxJournal(f)).pay('owner', 'owner action 2', await lp(), 1n), (e) => classify(e).code === 'tx:unsettled');
    assert.equal(await c.pub.getTransactionCount({ address: owner, blockTag: 'pending' }), nonce, 'nothing was signed or sent');
    await mine(); await automine(true);
    const r = await new Tx(c, true, new TxJournal(f)).pay('owner', 'owner action 2', await lp(), 1n);
    assert.equal(r.label, 'owner action 2');
  });

  for (const [kind, value] of [['replaced', 2n], ['repriced', 1n]] as const) {
    it(`while waiting, a ${kind === 'replaced' ? 'different' : 'repriced'} transaction at the same nonce is journaled under its own hash${kind === 'replaced' ? ' and the send fails' : ' and counts as the send'}`, async () => {
      const f = file();
      const tx = new Tx(c, true, new TxJournal(f), 60_000);
      await automine(false);
      const sending = tx.pay('taker', 'pay 1 wei', await lp(), 1n).then((r) => ({ r }), (e) => ({ e }));
      await sleep(1_500);
      const ours = new TxJournal(f).lines()[0];
      const other = await (await c.wallet('taker')).sendTransaction({ to: await lp(), value, nonce: ours.nonce, ...(await bump()) } as any);
      await mine(); await automine(true);
      const out: any = await sending;
      const j = new TxJournal(f).latest();
      const mine_ = j.find((l) => l.hash.toLowerCase() === ours.hash.toLowerCase())!, theirs = j.find((l) => l.hash.toLowerCase() === other.toLowerCase())!;
      assert.deepEqual([mine_.status, mine_.by?.toLowerCase(), mine_.replacement], ['replaced', other.toLowerCase(), kind]);
      assert.deepEqual([theirs.status, theirs.replaces], ['success', ours.hash]);
      assert.ok(BigInt(theirs.gasWei!) > 0n && mine_.gasWei === undefined, 'gas is the mined transaction\'s, counted once');
      if (kind === 'replaced') assert.equal(classify(out.e).code, 'tx:replaced');
      else assert.equal(out.r.hash.toLowerCase(), other.toLowerCase());
    });
  }

  it('a deployment whose process exited after broadcasting is recovered from the journal on the next run, not deployed again', async () => {
    const f = file();
    const owner = (await c.account('owner')).address;
    const art = tokenArtifact(), args = ['Probe', 'PRB', 18];
    await automine(false);
    await assert.rejects(new Tx(c, true, new TxJournal(f), 2_000).deploy('owner', 'deploy a vault', art, args), (e) => classify(e).code === 'rpc:receipt_timeout');
    await mine(); await automine(true);
    const nonce = await c.pub.getTransactionCount({ address: owner });
    const again = await new Tx(c, true, new TxJournal(f)).deploy('owner', 'deploy a vault', art, args); // the next run
    assert.equal(await c.pub.getTransactionCount({ address: owner }), nonce, 'nothing new was sent');
    const [first] = new TxJournal(f).lines();
    const rc = await c.pub.getTransactionReceipt({ hash: first.hash as Hex });
    assert.equal(again.address, rc.contractAddress);
    assert.ok((await c.pub.getCode({ address: again.address }))?.length! > 2);
  });

  it('after a restart, a transaction whose nonce was used by another is settled as that one (found on chain), not left blank', async () => {
    const f = file();
    await automine(false);
    await assert.rejects(new Tx(c, true, new TxJournal(f), 2_000).pay('taker', 'pay 1 wei', await lp(), 1n), (e) => classify(e).code === 'rpc:receipt_timeout');
    const ours = new TxJournal(f).latest()[0];
    const other = await (await c.wallet('taker')).sendTransaction({ to: (await c.account('taker')).address, value: 0n, nonce: ours.nonce, ...(await bump()) } as any);
    await mine(); await mine(); await automine(true);
    const restarted = new Tx(c, true, new TxJournal(f));
    assert.deepEqual(await restarted.reconcile(), []);
    const j = restarted.journal.latest();
    const mine_ = j.find((l) => l.hash === ours.hash)!, theirs = j.find((l) => l.hash.toLowerCase() === other.toLowerCase())!;
    assert.deepEqual([mine_.status, mine_.replacement, mine_.by?.toLowerCase()], ['replaced', 'cancelled', other.toLowerCase()]);
    assert.equal(theirs.status, 'success');
    assert.ok(BigInt(theirs.gasWei!) > 0n);
  });
});
