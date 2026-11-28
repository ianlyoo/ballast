// A finished run reconciled against the chain, reading only (no key, nothing sent). The command is
// scripts/reconcile-run.ts; this is its logic, driven by any reader of the chain (a test replays recorded answers).
//   0. the journal's receipts are exactly the run's manifest (summary.txs, by the hash in each explorer link, and
//      txCount): none missing, none extra, none twice;
//   1. every receipt the journal holds matches the chain's receipt for that hash: status, gas used, fee, block;
//      and no journal line is left unsettled. The fee is matched on the run's own basis: summary.json's `feeBasis`
//      ('full': `feeOf`, execution plus the L1 data fee), or, for a run from before it was recorded, the basis the
//      caller names ('execution': a journal written before 91b9c2d). The figures are the chain's full fees either way;
//   2. the owner's cash outlay in summary.json equals its full fees plus the native value it sent, from the
//      chain's own transactions, and equals its balance change across the run's blocks;
//   3. the vault is the contract the run's own creation receipt deployed (the manifest's `deploy BallastVault`
//      transaction, sent by the owner), named alike by summary.json and world.json, and its token0/token1 on chain
//      are the tokens world.json names; only then:
//      the vault's final balance of each token equals what the Transfer logs of the run's receipts moved in
//      and out of it, to the base unit.
import { erc20Abi, formatEther, parseAbi, parseAbiItem, parseEther, parseEventLogs, type Address, type Hex, type PublicClient } from 'viem';
import type { TxJournal } from './journal.js';
import { feeOf } from './setup.js';

/// The chain reads a reconciliation makes; nothing here can sign or send.
export type ChainReader = Pick<PublicClient, 'getChainId' | 'getTransactionReceipt' | 'getTransaction' | 'getBalance' | 'readContract'>;

export interface Run { dir: string; summary: any; world: any; journal: TxJournal }

/// One call's identity, for recording a reader's answers and replaying them.
export const callKey = (method: string, args: unknown) => `${method} ${JSON.stringify(args, (_k, v) => (typeof v === 'bigint' ? v.toString() : typeof v === 'string' ? v.toLowerCase() : v))}`;

export type FeeBasis = 'full' | 'execution';

export async function reconcileRun(run: Run, pub: ChainReader, net: { name: string; chainId: number }, opts: { feeBasis?: FeeBasis } = {}) {
  const { summary, world, journal } = run;
  const recorded: FeeBasis | undefined = summary.feeBasis;
  if (recorded !== undefined && recorded !== 'full' && recorded !== 'execution') throw new Error(`summary.json names an unknown fee basis: ${recorded}`);
  if (recorded && opts.feeBasis && opts.feeBasis !== recorded) throw new Error(`the run records fee basis '${recorded}'; '${opts.feeBasis}' was named`);
  if (!recorded && !opts.feeBasis) throw new Error("the run records no fee basis (it predates summary.feeBasis): name it (FEE_BASIS=execution for a journal written before 91b9c2d)");
  const feeBasis = { basis: (recorded ?? opts.feeBasis)!, from: recorded ? 'summary.json' : 'named by the caller' };
  if (summary.chainId !== net.chainId) throw new Error(`the run is on chain ${summary.chainId}, the network is ${net.chainId}`);
  const receipts = journal.receipts(), open = journal.pending(net.chainId);
  const vault = (world.vault as string).toLowerCase(), owner = (world.owner as string).toLowerCase();
  const tokens = { [world.hsk.toLowerCase()]: 'mWHSK', [world.usd.toLowerCase()]: 'mUSDT' } as Record<string, string>;
  const hashOf = (link: string) => (/\/tx\/(0x[0-9a-fA-F]{64})$/.exec(link)?.[1] ?? link).toLowerCase();
  const creations = (summary.txs as { label: string; link: string }[]).filter((t) => t.label.startsWith('deploy BallastVault')).map((t) => hashOf(t.link));
  let creation: { hash: string; address?: string; from: string; status: string } | undefined;
  const transfer = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');

  const mismatches: string[] = [];
  const moved: Record<string, bigint> = Object.fromEntries(Object.keys(tokens).map((t) => [t, 0n]));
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
    if (r.from.toLowerCase() === owner) { ownerFees += fee; ownerValue += t.value; }
    if (creations.includes(h.toLowerCase())) creation = { hash: h, address: r.contractAddress?.toLowerCase(), from: r.from.toLowerCase(), status: r.status };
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
  // the vault: the creation receipt's contract, named alike by both files, holding the pair world.json names
  const deployed = creation?.status === 'success' ? creation.address : undefined;
  const pair = parseAbi(['function token0() view returns (address)', 'function token1() view returns (address)']);
  const side = (fn: 'token0' | 'token1') => (deployed ? pub.readContract({ address: deployed as Address, abi: pair, functionName: fn, blockNumber: last }).then((a) => a.toLowerCase(), () => null) : null);
  const [token0, token1] = await Promise.all([side('token0'), side('token1')]);
  const lc = (a?: string) => a?.toLowerCase();
  const vaultId = {
    creations: creations.length, createdBy: creation?.hash ?? null, deployed: deployed ?? null, summary: lc(summary.vault), world: vault, token0, token1,
    ok: creations.length === 1 && !!deployed && creation!.from === owner && lc(summary.vault) === deployed && vault === deployed
      && token0 === lc(world.token0) && token1 === lc(world.token1) && lc(world.hsk) === (world.hskIsToken0 ? token0 : token1) && lc(world.usd) === (world.hskIsToken0 ? token1 : token0),
  };
  const vaultTokens = !vaultId.ok ? [] : await Promise.all(Object.keys(tokens).map(async (tk) => {
    const held = await pub.readContract({ address: tk as Address, abi: erc20Abi, functionName: 'balanceOf', args: [vault as Address], blockNumber: last });
    return { token: tokens[tk], address: tk, fromReceipts: moved[tk].toString(), onChain: held.toString(), match: held === moved[tk] };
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
    manifest, vault: vaultId, vaultTokens, mismatches, checks,
  };
}
