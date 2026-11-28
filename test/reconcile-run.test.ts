// The run reconciliation (src/runcheck.ts) on testnet-4's own files against the chain's recorded answers
// (test/fixtures/testnet-4-chain.json, written by `RECORD=… scripts/reconcile-run.ts`): no network, no key.
// Each case changes one thing in a copy of the run and asserts the reconciliation notices.
//   npx tsx --test test/reconcile-run.test.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { TxJournal, type JournalLine } from '../src/journal.js';
import { formatEther, parseEther } from 'viem';
import { feeOf } from '../src/setup.js';
import { callKey, loadRun, reconciledReport, reconcileRun, writeReport, type ChainReader } from '../src/runcheck.js';

const RUN = 'runs/testnet-4', NET = { name: 'testnet', chainId: 133 };
const recorded: Record<string, unknown> = JSON.parse(readFileSync('test/fixtures/testnet-4-chain.json', 'utf8'), (_k, v) => (v && typeof v === 'object' && '$bigint' in v ? BigInt(v.$bigint) : v));
const files = () => ({
  summary: JSON.parse(readFileSync(`${RUN}/summary.json`, 'utf8')), world: JSON.parse(readFileSync(`${RUN}/world.json`, 'utf8')),
  lines: readFileSync(`${RUN}/journal.jsonl`, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as JournalLine),
});

/// The chain as recorded. A call it did not record fails, except an ERC-20 balance, which any holder has (0).
function chain(extra: Record<string, unknown> = {}): ChainReader {
  const answers = { ...recorded, ...extra };
  return new Proxy({}, { get: (_o, m: string) => async (args: any) => {
    const k = callKey(m, args);
    if (k in answers) return answers[k];
    if (m === 'readContract' && args.functionName === 'balanceOf') return 0n;
    throw new Error(`not recorded: ${k}`);
  } }) as ChainReader;
}

// testnet-4's journal predates the full fee (91b9c2d) and its summary records no basis: it is named, as its command does
async function check(f = files(), reader = chain(), opts: { feeBasis?: 'execution' } = { feeBasis: 'execution' }) {
  const journal = new TxJournal();
  for (const l of f.lines) journal.add(l);
  return reconcileRun({ dir: RUN, summary: f.summary, world: f.world, journal }, reader, NET, opts);
}
const allHold = (out: { checks: Record<string, boolean> }) => Object.values(out.checks).every(Boolean);
const saved = JSON.parse(readFileSync(`${RUN}/reconciliation.json`, 'utf8'));

describe('reconcile-run: testnet-4 as recorded', () => {
  it('every check holds, with the published figures', async () => {
    const out = await check();
    assert.ok(allHold(out), JSON.stringify(out.checks));
    assert.deepEqual([out.receipts, out.reverted, out.networkFeesHsk, out.l1DataFeesHsk, out.feesByRole, out.owner, out.vaultTokens],
      [saved.receipts, saved.reverted, saved.networkFeesHsk, saved.l1DataFeesHsk, saved.feesByRole, saved.owner, saved.vaultTokens]);
  });
});

const LP_APPROVAL = '0x79fe57233dc55dfb10aef04f7f5a2591478852c6c810dfb37f36c6da4c2c4bfb'; // block 36325614, no owner or vault effect
describe("reconcile-run: the journal's receipts are the run's manifest (summary.txs), no more and no fewer", () => {
  it("a non-owner approval left out of the journal (79 receipts against 80 listed) fails, naming it", async () => {
    const f = files();
    f.lines = f.lines.filter((l) => l.hash !== LP_APPROVAL);
    const out = await check(f);
    assert.equal(allHold(out), false);
    assert.deepEqual(out.manifest.missing, [LP_APPROVAL]);
  });
  it('a receipt the manifest does not list, and a hash listed twice, fail', async () => {
    const f = files();
    const listed = f.summary.txs.find((t: { link: string }) => t.link.endsWith(LP_APPROVAL));
    f.summary.txs = f.summary.txs.filter((t: unknown) => t !== listed);
    f.summary.txCount--;
    assert.deepEqual((await check(f)).manifest.extra, [LP_APPROVAL]);
    const g = files();
    g.summary.txs.push(g.summary.txs[0]);
    g.summary.txCount++;
    const out = await check(g);
    assert.equal(allHold(out), false);
    assert.deepEqual(out.manifest.duplicates, [g.summary.txs[0].link.split('/tx/')[1]]);
  });
  it("txCount must be the manifest's length", async () => {
    const f = files();
    f.summary.txCount = 81;
    assert.equal(allHold(await check(f)), false);
  });
});

describe('reconcile-run: the vault is the one the run deployed, holding the tokens it names', () => {
  it("world.vault changed to an unused address (the summary still naming the real one) fails; no zero balance is certified", async () => {
    const f = files();
    f.world.vault = '0x000000000000000000000000000000000000dEaD';
    const out = await check(f);
    assert.equal(allHold(out), false);
    assert.equal(out.vault.ok, false);
  });
  it('both files naming another address than the creation receipt fails', async () => {
    const f = files();
    f.world.vault = f.summary.vault = '0x000000000000000000000000000000000000dEaD';
    assert.equal(allHold(await check(f)), false);
  });
  it("tokens other than the vault's own token0/token1 fail", async () => {
    const f = files();
    [f.world.hsk, f.world.usd] = [f.world.usd, f.world.hsk]; // the vault's pair, but not its order
    [f.world.token0, f.world.token1] = [f.world.token1, f.world.token0];
    const out = await check(f);
    assert.equal(allHold(out), false);
    assert.equal(out.vault.ok, false);
  });
  it("the token names swapped and hskIsToken0 flipped (the vault's own pair and order kept) fail: the sides are the vault's baseIsToken0()", async () => {
    const f = files();
    [f.world.hsk, f.world.usd] = [f.world.usd, f.world.hsk];
    f.world.hskIsToken0 = !f.world.hskIsToken0;
    const out = await check(f);
    assert.equal(allHold(out), false);
    assert.equal(out.vault.ok, false);
    assert.deepEqual(out.vaultTokens, []); // no balance is certified under the world's labels
  });
  it("as recorded, the labels come from the chain: mUSDT is the vault's base (stablecoin) side", async () => {
    const out = await check();
    const w = files().world;
    assert.equal((out.vault as any).baseIsToken0, false);
    assert.deepEqual(out.vaultTokens.map((v) => [v.token, v.address]), [['mWHSK', w.hsk], ['mUSDT', w.usd]]);
  });
});

/// testnet-4 as a run that records the full fee: summary.feeBasis 'full', each receipt's journaled fee the chain's full fee
function fullFeeRun() {
  const f = files();
  f.summary.feeBasis = 'full';
  for (const l of f.lines) if (l.status === 'success' || l.status === 'reverted') l.gasWei = feeOf(recorded[callKey('getTransactionReceipt', { hash: l.hash })] as any).toString();
  return f;
}
describe('reconcile-run: the fee basis is the run\'s, never inferred from the amount under review', () => {
  it('a full-fee run reconciles on its own metadata, with no basis named', async () => {
    const out = await check(fullFeeRun(), chain(), {});
    assert.ok(allHold(out), JSON.stringify(out.mismatches));
    assert.deepEqual(out.feeBasis, { basis: 'full', from: 'summary.json' });
  });
  it('in a full-fee run, one receipt journaled without its L1 data fee fails', async () => {
    const f = fullFeeRun();
    const l = f.lines.find((x) => x.status === 'success' && x.role === 'lp')!;
    const r = recorded[callKey('getTransactionReceipt', { hash: l.hash })] as any;
    assert.ok(BigInt(r.l1Fee) > 0n);
    l.gasWei = (r.gasUsed * r.effectiveGasPrice).toString();
    const out = await check(f, chain(), {});
    assert.equal(allHold(out), false);
    assert.equal(out.mismatches.length, 1);
  });
  it('a run that records no basis is refused unless one is named; a named basis that contradicts the run is refused', async () => {
    await assert.rejects(check(files(), chain(), {}), /fee basis/);
    await assert.rejects(check(fullFeeRun(), chain(), { feeBasis: 'execution' }), /fee basis/);
  });
  it("an unknown basis ('ful'), named or recorded, is refused before any receipt is read", async () => {
    const asked: string[] = [];
    const reader = new Proxy(chain(), { get: (o, m: string) => { asked.push(m); return (o as any)[m]; } }) as ChainReader;
    await assert.rejects(check(files(), reader, { feeBasis: 'ful' as any }), /unknown fee basis.*ful/);
    const f = files();
    f.summary.feeBasis = 'ful';
    await assert.rejects(check(f, reader, { feeBasis: 'execution' }), /unknown fee basis.*ful/);
    await assert.rejects(check(fullFeeRun(), reader, { feeBasis: '' as any }), /unknown fee basis/);
    assert.deepEqual(asked, []);
  });
  it("the command with FEE_BASIS=ful on testnet-4's unmarked summary exits 1 and writes no report", () => {
    const dir = mkdtempSync(join(tmpdir(), 'g825-ful-'));
    for (const f of ['summary.json', 'world.json', 'journal.jsonl']) copyFileSync(`${RUN}/${f}`, join(dir, f));
    const r = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/reconcile-run.ts', dir], { env: { ...process.env, FEE_BASIS: 'ful', BALLAST_NETWORK: 'testnet' }, encoding: 'utf8' });
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /unknown fee basis.*ful/);
    assert.equal(existsSync(join(dir, 'reconciliation.json')), false);
  });
  it('testnet-4 named as execution-only: a full fee in it is a mismatch too', async () => {
    const f = files();
    const l = f.lines.find((x) => x.status === 'success' && x.role === 'lp')!;
    l.gasWei = feeOf(recorded[callKey('getTransactionReceipt', { hash: l.hash })] as any).toString();
    assert.equal(allHold(await check(f)), false);
  });
});

describe("reconcile-run: each receipt's role is the manifest's, and its sender is that role's key", () => {
  it('the LP approval relabelled as keeper in the journal fails (its fee would move to the keeper)', async () => {
    const f = files();
    for (const l of f.lines) if (l.hash === LP_APPROVAL) l.role = 'keeper';
    const out = await check(f);
    assert.equal(allHold(out), false);
    assert.equal(out.roles.mismatches.length, 1);
  });
  it('relabelled in the manifest too, it still fails: the sender is the LP key', async () => {
    const f = files();
    for (const l of f.lines) if (l.hash === LP_APPROVAL) l.role = 'keeper';
    for (const t of f.summary.txs) if (t.link.endsWith(LP_APPROVAL)) t.role = 'keeper';
    assert.equal(allHold(await check(f)), false);
  });
  it("testnet-4's keys: owner and agent from the vault on chain, the others from the owner's gas transfers to them", async () => {
    const out = await check();
    assert.deepEqual(Object.keys(out.roles.keys).sort(), ['agent', 'keeper', 'lp', 'owner', 'taker']);
    assert.equal(out.roles.keys.keeper.from, 'gas for the keeper key');
  });
  it('a run that records its keys is checked against them', async () => {
    const f = files();
    const keys = Object.fromEntries(Object.entries((await check()).roles.keys).map(([r, k]: [string, any]) => [r, k.address]));
    f.summary.keys = { ...keys, lp: keys.taker };
    assert.equal(allHold(await check(f)), false);
    f.summary.keys = keys;
    assert.ok(allHold(await check(f)));
  });
});

describe('reconcile-run: one chain, named alike by the node, the configuration, the summary and every journal line', () => {
  it("one journal line of the LP approval on chain 177 is refused before any receipt is read", async () => {
    const f = files();
    const l = f.lines.find((x) => x.hash === LP_APPROVAL)!;
    l.chainId = 177;
    await assert.rejects(check(f), /chain/);
  });
  it('a node on another chain than the configuration is refused', async () => {
    await assert.rejects(check(files(), chain({ [callKey('getChainId', undefined)]: 177 })), /chain/);
  });
  it('a summary on another chain is refused', async () => {
    const f = files();
    f.summary.chainId = 177;
    await assert.rejects(check(f), /chain/);
  });
});

describe('reconcile-run: a reverted transaction costs its fee, and its value never left', () => {
  it('a reverted owner payment of 1 HSK: its fee is charged, its value is not counted as sent', async () => {
    const f = files(), last = BigInt(saved.blocks.last), owner = f.world.owner.toLowerCase();
    const hash = `0x${'ab'.repeat(32)}`, to = '0x00000000000000000000000000000000000000b2', fee = 21_000n * 1_001_000_000n;
    f.lines.push({ t: '2026-11-28T04:17:00.000Z', chainId: 133, hash, role: 'owner', label: 'owner pays (reverted)', nonce: 999, from: f.world.owner, status: 'reverted', gasUsed: '21000', gasWei: fee.toString(), block: last.toString() } as JournalLine);
    f.summary.txs.push({ label: 'owner pays (reverted)', link: `https://testnet-explorer.hskchain.net/tx/${hash}`, gasUsed: '21000', role: 'owner' });
    f.summary.txCount++;
    f.summary.ownerHskSpent = formatEther(parseEther(f.summary.ownerHskSpent) + fee); // the balance fell by the fee only
    const balance = callKey('getBalance', { address: owner, blockNumber: last });
    const out = await check(f, chain({
      [callKey('getTransactionReceipt', { hash })]: { transactionHash: hash, status: 'reverted', from: owner, to, gasUsed: 21_000n, effectiveGasPrice: 1_001_000_000n, l1Fee: '0x0', blockNumber: last, logs: [] },
      [callKey('getTransaction', { hash })]: { hash, from: owner, to, value: parseEther('1') },
      [balance]: (recorded[balance] as bigint) - fee,
    }));
    assert.ok(allHold(out), JSON.stringify(out.checks));
    assert.equal(out.owner.valueSentHsk, saved.owner.valueSentHsk);
  });
});

describe('reconcile-run: a passing report is bound to the exact inputs it checked', () => {
  it('green, then one LP line moved to chain 177 and the rerun refused: the old report no longer feeds the figures', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'g825-stale-'));
    for (const f of readdirSync(RUN)) copyFileSync(join(RUN, f), join(dir, f));
    rmSync(join(dir, 'reconciliation.json'));
    // green: the report the command writes, from the bytes it read
    const { run, inputs } = loadRun(dir);
    writeReport(dir, await reconcileRun(run, chain(), NET, { feeBasis: 'execution' }), inputs);
    assert.ok(allHold(reconciledReport(dir)));
    // the same single-line edit the review made: one LP line's chain id
    const lines = readFileSync(join(dir, 'journal.jsonl'), 'utf8').split('\n');
    const i = lines.findIndex((l) => l.includes('"role":"lp"'));
    lines[i] = lines[i].replace('"chainId":133', '"chainId":177');
    writeFileSync(join(dir, 'journal.jsonl'), lines.join('\n'));
    const again = loadRun(dir);
    await assert.rejects(reconcileRun(again.run, chain(), NET, { feeBasis: 'execution' }), /not one chain/);
    assert.throws(() => reconciledReport(dir), /other inputs.*journal\.jsonl/);
    // and the figures command refuses it, exiting nonzero before it compares or writes anything
    const r = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/figures.ts'], { env: { ...process.env, CHECK: '1', RUN: dir }, encoding: 'utf8' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /other inputs.*journal\.jsonl/);
  });
});
