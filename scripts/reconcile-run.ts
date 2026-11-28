// Reconcile a finished run against the chain, reading only (no key, nothing sent):
//   1. every receipt the journal holds matches the chain's receipt for that hash: status, gas used, fee, block;
//      and no journal line is left unsettled. The fee is the full fee (`feeOf`: execution plus the L1 data fee);
//      a journal written before 91b9c2d recorded the execution fee only, which is matched and counted as such;
//   2. the owner's cash outlay in summary.json equals its full fees plus the native value it sent, from the
//      chain's own transactions, and equals its balance change across the run's blocks;
//   3. the vault's final balance of each token equals what the Transfer logs of the run's receipts moved in
//      and out of it, to the base unit.
// Writes <runDir>/reconciliation.json and exits 1 if any check fails.
//   npx tsx scripts/reconcile-run.ts runs/testnet-4          (a fork run: BALLAST_NETWORK=fork RPC_URL=…)
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, erc20Abi, formatEther, http, parseAbiItem, parseEther, parseEventLogs, type Address, type Hex } from 'viem';
import { chainOf, networkFromEnv } from '../src/config.js';
import { TxJournal } from '../src/journal.js';
import { feeOf } from '../src/setup.js';

const runDir = process.argv[2];
if (!runDir) throw new Error('usage: reconcile-run.ts <runDir>');
const json = (f: string) => JSON.parse(readFileSync(join(runDir, f), 'utf8'));
const summary = json('summary.json'), world = json('world.json');
const net = networkFromEnv();
if (summary.chainId !== net.chainId) throw new Error(`the run is on chain ${summary.chainId}, the network is ${net.chainId}`);
const pub = createPublicClient({ chain: chainOf(net), transport: http(net.rpc, { timeout: 60_000, retryCount: 5 }) });

const journal = new TxJournal(join(runDir, 'journal.jsonl'));
const receipts = journal.receipts(), open = journal.pending(net.chainId);
const vault = (world.vault as string).toLowerCase(), owner = (world.owner as string).toLowerCase();
const tokens = { [world.hsk.toLowerCase()]: 'mWHSK', [world.usd.toLowerCase()]: 'mUSDT' } as Record<string, string>;
const transfer = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');

const mismatches: string[] = [];
const moved: Record<string, bigint> = Object.fromEntries(Object.keys(tokens).map((t) => [t, 0n]));
const byRole: Record<string, { fees: bigint; l1: bigint }> = {}, recorded = { full: 0, 'execution only': 0 };
let ownerFees = 0n, ownerValue = 0n, first = BigInt(Number.MAX_SAFE_INTEGER), last = 0n;
for (const l of receipts) {
  const h = l.hash as Hex;
  const [r, t] = await Promise.all([pub.getTransactionReceipt({ hash: h }), pub.getTransaction({ hash: h })]);
  const fee = feeOf(r), exec = r.gasUsed * r.effectiveGasPrice, status = r.status === 'success' ? 'success' : 'reverted';
  const kind = BigInt(l.gasWei ?? -1) === fee ? 'full' : BigInt(l.gasWei ?? -1) === exec ? 'execution only' : null;
  if (kind) recorded[kind]++;
  if (status !== l.status || r.gasUsed !== BigInt(l.gasUsed!) || !kind || r.blockNumber !== BigInt(l.block!))
    mismatches.push(`${h} ${l.label}: journal ${l.status}/${l.gasUsed}/${l.gasWei}/${l.block}, chain ${status}/${r.gasUsed}/${fee} (execution ${exec})/${r.blockNumber}`);
  const role = (byRole[l.role] ??= { fees: 0n, l1: 0n }); role.fees += fee; role.l1 += fee - exec;
  if (r.from.toLowerCase() === owner) { ownerFees += fee; ownerValue += t.value; }
  if (r.blockNumber < first) first = r.blockNumber;
  if (r.blockNumber > last) last = r.blockNumber;
  for (const e of parseEventLogs({ abi: [transfer], logs: r.logs })) {
    const tk = e.address.toLowerCase();
    if (!(tk in moved)) continue;
    if (e.args.to.toLowerCase() === vault) moved[tk] += e.args.value;
    if (e.args.from.toLowerCase() === vault) moved[tk] -= e.args.value;
  }
}

const outlay = parseEther(summary.ownerHskSpent);
const [before, after] = await Promise.all([pub.getBalance({ address: owner as Address, blockNumber: first - 1n }), pub.getBalance({ address: owner as Address, blockNumber: last })]);
const vaultTokens = await Promise.all(Object.keys(tokens).map(async (tk) => {
  const held = await pub.readContract({ address: tk as Address, abi: erc20Abi, functionName: 'balanceOf', args: [vault as Address], blockNumber: last });
  return { token: tokens[tk], address: tk, fromReceipts: moved[tk].toString(), onChain: held.toString(), match: held === moved[tk] };
}));

const checks = {
  'every journaled receipt matches the chain (status, gas used, fee, block)': mismatches.length === 0,
  'no journal line is left unsettled': open.length === 0,
  "the owner's outlay equals its full fees plus the value it sent": outlay === ownerFees + ownerValue,
  "the owner's outlay equals its balance change across the run's blocks": outlay === before - after,
  "the vault's final token balances equal what its receipts' Transfer logs moved": vaultTokens.every((v) => v.match),
};
const out = {
  run: runDir, network: net.name, chainId: net.chainId, checkedAt: new Date().toISOString(), blocks: { first: first.toString(), last: last.toString() },
  receipts: receipts.length, reverted: receipts.filter((l) => l.status === 'reverted').length, unsettled: open.map((l) => l.hash),
  networkFeesHsk: formatEther(Object.values(byRole).reduce((a, r) => a + r.fees, 0n)), l1DataFeesHsk: formatEther(Object.values(byRole).reduce((a, r) => a + r.l1, 0n)),
  feesByRole: Object.fromEntries(Object.entries(byRole).sort().map(([k, r]) => [k, { feesHsk: formatEther(r.fees), l1DataFeesHsk: formatEther(r.l1) }])),
  journalRecorded: recorded, // per receipt: the full fee, or the execution fee only (a journal written before 91b9c2d)
  owner: { outlayHsk: summary.ownerHskSpent, feesHsk: formatEther(ownerFees), valueSentHsk: formatEther(ownerValue), balanceChangeHsk: formatEther(before - after) },
  vaultTokens, mismatches, checks,
};
writeFileSync(join(runDir, 'reconciliation.json'), JSON.stringify(out, null, 1) + '\n');
console.log(JSON.stringify({ receipts: out.receipts, reverted: out.reverted, networkFeesHsk: out.networkFeesHsk, l1DataFeesHsk: out.l1DataFeesHsk, feesByRole: out.feesByRole, journalRecorded: recorded, owner: out.owner, vaultTokens, checks }, null, 1));
const ok = Object.values(checks).every(Boolean);
console.log(ok ? 'reconciled: every check holds' : 'NOT reconciled');
process.exit(ok ? 0 : 1);
