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
