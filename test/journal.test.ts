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
import { vaultArtifact } from '../src/abi.js';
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
const deskOn = (tx: Tx) => new Desk(c, { vault: w.vault, hskIsToken0: w.hskIsToken0, start: { amount0: BigInt(w.start.amount0), amount1: BigInt(w.start.amount1) }, startFair: w.startFair },
  new ReplayFeed(Array(10).fill({ price: FAIR }), Array(30).fill(FAIR)), new Ledger(join(dir, 'ledger.jsonl')), { ...DEFAULT_SETTINGS }, tx);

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
    const snap = await desk.snapshot(FAIR, 0.002);
    assert.ok(Math.abs(snap.gasUsd - (Number(onChain) / 1e18) * FAIR) < 1e-12, 'the mark includes every agent receipt');
  });
});
