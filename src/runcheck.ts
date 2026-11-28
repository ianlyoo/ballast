// A finished run reconciled against the chain, reading only (no key, nothing sent). The command is
// scripts/reconcile-run.ts; this is its logic, driven by any reader of the chain (a test replays recorded answers).
//   The node, the configuration, summary.json and every journal line must name one chain, or nothing is checked.
//   0. the journal's receipts are exactly the run's manifest (summary.txs, by the hash in each explorer link, and
//      txCount): none missing, none extra, none twice;
//   1. every receipt the journal holds matches the chain's receipt for that hash: status, gas used, fee, block;
//      and no journal line is left unsettled. The fee is matched on the run's own basis: summary.json's `feeBasis`
//      ('full': `feeOf`, execution plus the L1 data fee), or, for a run from before it was recorded, the basis the
//      caller names ('execution': a journal written before 91b9c2d). The figures are the chain's full fees either way;
//   1b. each receipt's role in the journal is the manifest's, and its sender is that role's key: the owner and the
//      agent as the vault names them on chain, the others as summary.json's `keys` records them, or, for a run from
//      before they were recorded, as the recipients of the owner's `gas for the <role> key` transfers;
//   2. the owner's cash outlay in summary.json equals its full fees (reverted receipts included) plus the native value
//      its successful transactions sent to others, from the
//      chain's own transactions, and equals its balance change across the run's blocks;
//   3. the vault is the contract the run's own creation receipt deployed (the manifest's `deploy BallastVault`
//      transaction, sent by the owner), named alike by summary.json and world.json; its sides are the chain's: the
//      USD side is its token0 or token1 as the vault's immutable baseIsToken0() says, the HSK side the other, and
//      world.json's token0/token1, usd/hsk and hskIsToken0 must all say the same; only then, under those labels:
//      the vault's final balance of each token equals what the Transfer logs of the run's receipts moved in
//      and out of it, to the base unit.
import { erc20Abi, formatEther, parseAbi, parseAbiItem, parseEther, parseEventLogs, type Address, type Hex, type PublicClient } from 'viem';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TxJournal, type JournalLine } from './journal.js';
import { feeOf } from './setup.js';

/// The chain reads a reconciliation makes; nothing here can sign or send.
export type ChainReader = Pick<PublicClient, 'getChainId' | 'getTransactionReceipt' | 'getTransaction' | 'getBalance' | 'readContract'>;

export interface Run { dir: string; summary: any; world: any; journal: TxJournal }

/// The files a reconciliation checks. A report is bound to their exact bytes, and a figure is written from it only
/// while the run's files still hold those bytes (a refused or unfinished rerun cannot leave an older pass standing).
const INPUTS = ['summary.json', 'world.json', 'journal.jsonl'] as const;
export interface Inputs { digest: string; files: Record<string, string> }
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
function inputsOf(text: Record<string, string>): Inputs {
  const files = Object.fromEntries(INPUTS.map((f) => [f, sha256(text[f])]));
  return { digest: sha256(INPUTS.map((f) => `${f} ${files[f]}`).join('\n')), files };
}
const readInputs = (dir: string) => Object.fromEntries(INPUTS.map((f) => [f, readFileSync(join(dir, f), 'utf8')]));

/// A run as its files hold it, read once: what is checked is what is digested.
export function loadRun(dir: string): { run: Run; inputs: Inputs } {
  const text = readInputs(dir), journal = new TxJournal();
  for (const l of text['journal.jsonl'].split('\n').filter(Boolean)) journal.add(JSON.parse(l) as JournalLine);
  return { run: { dir, summary: JSON.parse(text['summary.json']), world: JSON.parse(text['world.json']), journal }, inputs: inputsOf(text) };
}

/// The report, with the digest of the inputs it checked.
export function writeReport(dir: string, out: object, inputs: Inputs) {
  const big = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);
  writeFileSync(join(dir, 'reconciliation.json'), JSON.stringify({ ...out, inputs, checkedAt: new Date().toISOString() }, big, 1) + '\n');
}

/// The run's report, only if every check held on exactly the files the run holds now.
export function reconciledReport(dir: string) {
  const rec = JSON.parse(readFileSync(join(dir, 'reconciliation.json'), 'utf8'));
  if (!rec.checks || !Object.values(rec.checks).every(Boolean)) throw new Error(`${dir}/reconciliation.json does not hold: run scripts/reconcile-run.ts`);
  const now = inputsOf(readInputs(dir));
  if (rec.inputs?.digest !== now.digest) {
    const changed = INPUTS.filter((f) => rec.inputs?.files?.[f] !== now.files[f]);
    throw new Error(`${dir}/reconciliation.json checked other inputs than the run holds now (${changed.join(', ')} changed): run scripts/reconcile-run.ts`);
  }
  return rec;
}

/// One call's identity, for recording a reader's answers and replaying them.
export const callKey = (method: string, args: unknown) => `${method} ${JSON.stringify(args, (_k, v) => (typeof v === 'bigint' ? v.toString() : typeof v === 'string' ? v.toLowerCase() : v))}`;

export type FeeBasis = 'full' | 'execution';
/// The one reading of a fee basis, for the caller's and the run's alike: absent, or exactly one of the two.
export function parseFeeBasis(v: unknown, from: string): FeeBasis | undefined {
  if (v === undefined) return undefined;
  if (v === 'full' || v === 'execution') return v;
  throw new Error(`${from} names an unknown fee basis: ${JSON.stringify(v)} (it is 'full' or 'execution')`);
}

export async function reconcileRun(run: Run, pub: ChainReader, net: { name: string; chainId: number }, opts: { feeBasis?: string } = {}) {
  const { summary, world, journal } = run;
  // both read before anything else, so an unknown value stops the run before the chain is asked anything
  const recorded = parseFeeBasis(summary.feeBasis, 'summary.json'), asked = parseFeeBasis(opts.feeBasis, 'the caller');
  if (recorded && asked && asked !== recorded) throw new Error(`the run records fee basis '${recorded}'; '${asked}' was named`);
  if (!recorded && !asked) throw new Error("the run records no fee basis (it predates summary.feeBasis): name it (FEE_BASIS=execution for a journal written before 91b9c2d)");
  const feeBasis = { basis: (recorded ?? asked)!, from: recorded ? 'summary.json' : 'named by the caller' };
  // one chain before anything is folded: the node's own answer, the configuration, the summary, every journal line
  const node = await pub.getChainId();
  const lines = journal.lines().filter((l) => l.chainId !== net.chainId);
  if (node !== net.chainId || summary.chainId !== net.chainId || lines.length)
    throw new Error(`not one chain: the node answers ${node}, the configuration ${net.chainId}, the summary ${summary.chainId}${lines.length ? `, ${lines.length} journal line(s) another (${[...new Set(lines.map((l) => l.chainId))].join(', ')})` : ''}`);
  const receipts = journal.receipts(), open = journal.pending(net.chainId);
  const vault = (world.vault as string).toLowerCase(), owner = (world.owner as string).toLowerCase();
  const hashOf = (link: string) => (/\/tx\/(0x[0-9a-fA-F]{64})$/.exec(link)?.[1] ?? link).toLowerCase();
  const creations = (summary.txs as { label: string; link: string }[]).filter((t) => t.label.startsWith('deploy BallastVault')).map((t) => hashOf(t.link));
  let creation: { hash: string; address?: string; from: string; status: string } | undefined;
  const seen: { hash: string; role: string; from: string; to: string | null; status: string }[] = [];
  const transfer = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');

  const mismatches: string[] = [];
  const moved: Record<string, bigint> = {}; // every token's net Transfer into the vault; the vault's own two are picked below
  const byRole: Record<string, { fees: bigint; l1: bigint }> = {};
  let ownerFees = 0n, ownerValue = 0n, first = BigInt(Number.MAX_SAFE_INTEGER), last = 0n;
  for (const l of receipts) {
    const h = l.hash as Hex;
    const [r, t] = await Promise.all([pub.getTransactionReceipt({ hash: h }), pub.getTransaction({ hash: h })]);
    const fee = feeOf(r), exec = r.gasUsed * r.effectiveGasPrice, status = r.status === 'success' ? 'success' : 'reverted';
    const journaled = BigInt(l.gasWei ?? -1) === (feeBasis.basis === 'full' ? fee : exec);
    if (status !== l.status || r.gasUsed !== BigInt(l.gasUsed!) || !journaled || r.blockNumber !== BigInt(l.block!))
      mismatches.push(`${h} ${l.label}: journal ${l.status}/${l.gasUsed}/${l.gasWei}/${l.block}, chain ${status}/${r.gasUsed}/${fee} (execution ${exec})/${r.blockNumber}`);
    const role = (byRole[l.role] ??= { fees: 0n, l1: 0n }); role.fees += fee; role.l1 += fee - exec;
    // a fee is paid whatever the status; native value leaves only on success, and only to someone else
    if (r.from.toLowerCase() === owner) { ownerFees += fee; if (r.status === 'success' && t.to?.toLowerCase() !== owner) ownerValue += t.value; }
    seen.push({ hash: h.toLowerCase(), role: l.role, from: r.from.toLowerCase(), to: t.to?.toLowerCase() ?? null, status: r.status });
    if (creations.includes(h.toLowerCase())) creation = { hash: h, address: r.contractAddress?.toLowerCase(), from: r.from.toLowerCase(), status: r.status };
    if (r.blockNumber < first) first = r.blockNumber;
    if (r.blockNumber > last) last = r.blockNumber;
    for (const e of parseEventLogs({ abi: [transfer], logs: r.logs })) {
      const tk = e.address.toLowerCase();
      moved[tk] ??= 0n;
      if (e.args.to.toLowerCase() === vault) moved[tk] += e.args.value;
      if (e.args.from.toLowerCase() === vault) moved[tk] -= e.args.value;
    }
  }

  const outlay = parseEther(summary.ownerHskSpent);
  const [before, after] = await Promise.all([pub.getBalance({ address: owner as Address, blockNumber: first - 1n }), pub.getBalance({ address: owner as Address, blockNumber: last })]);
  // the vault: the creation receipt's contract, named alike by both files; its pair and which side is USD, from the chain
  const deployed = creation?.status === 'success' ? creation.address : undefined;
  const pair = parseAbi(['function token0() view returns (address)', 'function token1() view returns (address)', 'function baseIsToken0() view returns (bool)']);
  const read = <T,>(fn: 'token0' | 'token1' | 'baseIsToken0') => (deployed ? pub.readContract({ address: deployed as Address, abi: pair, functionName: fn, blockNumber: last }).then((a) => a as T, () => null) : null);
  const [t0, t1, baseIsToken0] = await Promise.all([read<string>('token0'), read<string>('token1'), read<boolean>('baseIsToken0')]);
  const lc = (a?: string | null) => a?.toLowerCase();
  const token0 = lc(t0) ?? null, token1 = lc(t1) ?? null;
  const usdSide = baseIsToken0 === null ? null : baseIsToken0 ? token0 : token1, hskSide = baseIsToken0 === null ? null : baseIsToken0 ? token1 : token0;
  const vaultId = {
    creations: creations.length, createdBy: creation?.hash ?? null, deployed: deployed ?? null, summary: lc(summary.vault), world: vault, token0, token1, baseIsToken0,
    usd: usdSide, hsk: hskSide,
    ok: creations.length === 1 && !!deployed && creation!.from === owner && lc(summary.vault) === deployed && vault === deployed
      && !!token0 && !!token1 && typeof baseIsToken0 === 'boolean'
      && token0 === lc(world.token0) && token1 === lc(world.token1) && lc(world.usd) === usdSide && lc(world.hsk) === hskSide && world.hskIsToken0 === !baseIsToken0,
  };
  // the keys: the owner and agent the vault names, the others as recorded (or funded, for an older run)
  const named = parseAbi(['function owner() view returns (address)', 'function agent() view returns (address)']);
  const onVault = (fn: 'owner' | 'agent') => (deployed ? pub.readContract({ address: deployed as Address, abi: named, functionName: fn, blockNumber: last }).then((a) => a.toLowerCase(), () => null) : null);
  const [vaultOwner, vaultAgent] = await Promise.all([onVault('owner'), onVault('agent')]);
  const keys: Record<string, { address: string | null; from: string }> = { owner: { address: vaultOwner, from: 'vault.owner()' }, agent: { address: vaultAgent, from: 'vault.agent()' } };
  const manifestRole = new Map((summary.txs as { link: string; role: string; label: string }[]).map((t) => [hashOf(t.link), t]));
  const roles = new Set([...seen.map((x) => x.role), ...[...manifestRole.values()].map((t) => t.role)]);
  for (const r of roles) {
    if (r === 'owner' || r === 'agent') continue;
    if (summary.keys) { keys[r] = { address: lc(summary.keys[r]) ?? null, from: 'summary.keys' }; continue; }
    const paid = seen.filter((x) => x.status === 'success' && x.from === vaultOwner && manifestRole.get(x.hash)?.label === `gas for the ${r} key`);
    keys[r] = { address: paid.length === 1 ? paid[0].to : null, from: `gas for the ${r} key` };
  }
  const roleMismatches = [
    ...(lc(world.owner) !== vaultOwner || lc(world.agent) !== vaultAgent ? [`world.json names owner ${world.owner} and agent ${world.agent}; the vault names ${vaultOwner} and ${vaultAgent}`] : []),
    ...(summary.keys ? ['owner', 'agent'].filter((r) => lc(summary.keys[r]) !== keys[r].address).map((r) => `summary.keys.${r} ${summary.keys[r]}, the vault's ${keys[r].address}`) : []),
    ...seen.filter((x) => manifestRole.get(x.hash)?.role !== x.role || !keys[x.role]?.address || keys[x.role].address !== x.from)
      .map((x) => `${x.hash}: journal role ${x.role}, manifest role ${manifestRole.get(x.hash)?.role}, sender ${x.from}, ${x.role} key ${keys[x.role]?.address ?? 'unknown'}`),
  ];
  // labelled by the chain's sides, never by the world file's names
  const vaultTokens = !vaultId.ok ? [] : await Promise.all(([[hskSide!, 'mWHSK'], [usdSide!, 'mUSDT']] as const).map(async ([tk, token]) => {
    const held = await pub.readContract({ address: tk as Address, abi: erc20Abi, functionName: 'balanceOf', args: [vault as Address], blockNumber: last });
    const net = moved[tk] ?? 0n;
    return { token, address: tk, fromReceipts: net.toString(), onChain: held.toString(), match: held === net };
  }));

  // the run's own list of what it sent, against the journal's receipts
  const listed = (summary.txs as { link: string }[]).map((t) => hashOf(t.link));
  const mined = receipts.map((l) => l.hash.toLowerCase());
  const twice = (xs: string[]) => [...new Set(xs.filter((x, i) => xs.indexOf(x) !== i))];
  const manifest = {
    txCount: summary.txCount, listed: listed.length, receipts: mined.length,
    missing: [...new Set(listed.filter((h) => !mined.includes(h)))], extra: mined.filter((h) => !listed.includes(h)), duplicates: [...twice(listed), ...twice(mined)],
  };

  const checks = {
    "the journal's receipts are exactly the run's manifest (summary.txs and txCount)": manifest.txCount === listed.length && listed.length === mined.length
      && !manifest.missing.length && !manifest.extra.length && !manifest.duplicates.length,
    "every journaled receipt matches the chain (status, gas used, fee on the run's basis, block)": mismatches.length === 0,
    'no journal line is left unsettled': open.length === 0,
    "the owner's outlay equals its full fees plus the value it sent": outlay === ownerFees + ownerValue,
    "the owner's outlay equals its balance change across the run's blocks": outlay === before - after,
    "every receipt's role is the manifest's, sent by that role's key": roleMismatches.length === 0,
    "the vault is the one the run's creation receipt deployed, holding the tokens the run names": vaultId.ok,
    "the vault's final token balances equal what its receipts' Transfer logs moved": vaultId.ok && vaultTokens.length === 2 && vaultTokens.every((v) => v.match),
  };
  return {
    run: run.dir, network: net.name, chainId: net.chainId, blocks: { first: first.toString(), last: last.toString() },
    receipts: receipts.length, reverted: receipts.filter((l) => l.status === 'reverted').length, unsettled: open.map((l) => l.hash),
    networkFeesHsk: formatEther(Object.values(byRole).reduce((a, r) => a + r.fees, 0n)), l1DataFeesHsk: formatEther(Object.values(byRole).reduce((a, r) => a + r.l1, 0n)),
    feesByRole: Object.fromEntries(Object.entries(byRole).sort().map(([k, r]) => [k, { feesHsk: formatEther(r.fees), l1DataFeesHsk: formatEther(r.l1) }])),
    feeBasis, // what each journaled fee was matched as: the full fee, or the execution fee only (a journal written before 91b9c2d)
    owner: { outlayHsk: summary.ownerHskSpent, feesHsk: formatEther(ownerFees), valueSentHsk: formatEther(ownerValue), balanceChangeHsk: formatEther(before - after) },
    manifest, roles: { keys, mismatches: roleMismatches }, vault: vaultId, vaultTokens, mismatches, checks,
  };
}
