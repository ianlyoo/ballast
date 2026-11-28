// Reconcile a finished run against the chain, reading only (no key, nothing sent); the checks are in src/runcheck.ts.
// Writes <runDir>/reconciliation.json and exits 1 if any check fails.
//   npx tsx scripts/reconcile-run.ts runs/<run>              (a fork run: BALLAST_NETWORK=fork RPC_URL=…)
// A run whose summary.json records no feeBasis (one from before it was recorded) needs it named, as full or execution:
//   FEE_BASIS=execution npx tsx scripts/reconcile-run.ts runs/testnet-4
// RECORD=<file> also writes every chain answer it read, keyed by call (the replay test/reconcile-run.test.ts uses).
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, http } from 'viem';
import { chainOf, networkFromEnv } from '../src/config.js';
import { TxJournal } from '../src/journal.js';
import { callKey, reconcileRun, type ChainReader } from '../src/runcheck.js';

const runDir = process.argv[2];
if (!runDir) throw new Error('usage: reconcile-run.ts <runDir>');
const json = (f: string) => JSON.parse(readFileSync(join(runDir, f), 'utf8'));
const net = networkFromEnv();
const pub = createPublicClient({ chain: chainOf(net), transport: http(net.rpc, { timeout: 60_000, retryCount: 5 }) }) as unknown as ChainReader;

const answers: Record<string, unknown> = {};
const reader = (process.env.RECORD
  ? new Proxy(pub, { get: (o, m: string) => async (args: unknown) => { const v = await (o as any)[m](args); answers[callKey(m, args)] = v; return v; } })
  : pub) as ChainReader;

const out = await reconcileRun({ dir: runDir, summary: json('summary.json'), world: json('world.json'), journal: new TxJournal(join(runDir, 'journal.jsonl')) }, reader, net,
  { feeBasis: process.env.FEE_BASIS }); // read as given: reconcileRun refuses anything but 'full' or 'execution'
const big = (_k: string, v: unknown) => (typeof v === 'bigint' ? { $bigint: v.toString() } : v);
if (process.env.RECORD) writeFileSync(process.env.RECORD, JSON.stringify(answers, big) + '\n');
writeFileSync(join(runDir, 'reconciliation.json'), JSON.stringify({ ...out, checkedAt: new Date().toISOString() }, null, 1) + '\n');
const { receipts, reverted, networkFeesHsk, l1DataFeesHsk, feesByRole, feeBasis, owner, manifest, roles, vault, vaultTokens, checks } = out;
console.log(JSON.stringify({ receipts, reverted, networkFeesHsk, l1DataFeesHsk, feesByRole, feeBasis, owner, manifest, roles, vault, vaultTokens, checks }, null, 1));
const ok = Object.values(checks).every(Boolean);
console.log(ok ? 'reconciled: every check holds' : 'NOT reconciled');
process.exit(ok ? 0 : 1);
