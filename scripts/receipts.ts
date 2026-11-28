// Rebuild a run's transaction journal from the chain: one line per transaction the run recorded, settled from
// its receipt (status, gas used, effective gas price, block). For runs made before the journal existed
// (testnet-2); it reads only, sends nothing, needs no key. Totals are printed per role from the receipts.
//   npx tsx scripts/receipts.ts runs/testnet-2
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, formatEther, http, type Hex } from 'viem';
import { chainOf, TESTNET } from '../src/config.js';
import type { JournalLine } from '../src/journal.js';
import { feeOf } from '../src/setup.js';

const runDir = process.argv[2];
if (!runDir) throw new Error('usage: receipts.ts <runDir>');
const out = join(runDir, 'journal.jsonl');
if (existsSync(out)) throw new Error(`${out} exists; the journal is append-only`);
const summary = JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8'));
if (summary.chainId !== TESTNET.chainId) throw new Error(`run is on chain ${summary.chainId}`);
const pub = createPublicClient({ chain: chainOf(TESTNET), transport: http(process.env.RPC_URL || TESTNET.rpc, { retryCount: 5 }) });

const lines: JournalLine[] = [];
const seen = new Set<string>();
for (const t of summary.txs as { label: string; link: string; role: string; error?: string }[]) {
  const hash = t.link.split('/tx/')[1] as Hex;
  if (seen.has(hash.toLowerCase())) continue;
  seen.add(hash.toLowerCase());
  const [rc, tx] = await Promise.all([pub.getTransactionReceipt({ hash }), pub.getTransaction({ hash })]);
  const block = await pub.getBlock({ blockNumber: rc.blockNumber });
  lines.push({
    t: new Date(Number(block.timestamp) * 1000).toISOString(), chainId: TESTNET.chainId, hash, role: t.role, label: t.label,
    nonce: tx.nonce, from: rc.from, status: rc.status, gasUsed: rc.gasUsed.toString(),
    gasWei: feeOf(rc).toString(), block: rc.blockNumber.toString(), ...(t.error ? { refusal: t.error } : {}),
  });
}
writeFileSync(out, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

const by = new Map<string, bigint>();
for (const l of lines) by.set(l.role, (by.get(l.role) ?? 0n) + BigInt(l.gasWei!));
const total = [...by.values()].reduce((a, b) => a + b, 0n);
console.log(`${lines.length} receipts (${lines.filter((l) => l.status !== 'success').length} reverted) → ${out}`);
console.log(`network fees, all roles: ${total} wei = ${formatEther(total)} HSK`);
for (const [r, g] of [...by].sort()) console.log(`  ${r}: ${g} wei = ${formatEther(g)} HSK`);
