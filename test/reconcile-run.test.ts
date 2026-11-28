// The run reconciliation (src/runcheck.ts) on testnet-4's own files against the chain's recorded answers
// (test/fixtures/testnet-4-chain.json, written by `RECORD=… scripts/reconcile-run.ts`): no network, no key.
// Each case changes one thing in a copy of the run and asserts the reconciliation notices.
//   npx tsx --test test/reconcile-run.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { TxJournal, type JournalLine } from '../src/journal.js';
import { callKey, reconcileRun, type ChainReader } from '../src/runcheck.js';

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

async function check(f = files(), reader = chain()) {
  const journal = new TxJournal();
  for (const l of f.lines) journal.add(l);
  return reconcileRun({ dir: RUN, summary: f.summary, world: f.world, journal }, reader, NET);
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
});
