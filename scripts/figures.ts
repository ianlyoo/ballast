// The README's measured figures: each <!-- fig:NAME --> block below is written from the run files (and the
// checked-in inputs named in it), so nothing inside a block is typed by hand. CHECK=1 compares those blocks
// only; the prose outside them is not checked and carries no measurement (code constants, run commands).
//   npx tsx scripts/figures.ts            (RUN=runs/testnet-4 FORK_RUN=runs/testnet-4-fork; CHECK=1 fails if stale)
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatEther, keccak256, parseEther } from 'viem';
import { vaultArtifact } from '../src/abi.js';
import { refusalOf, TxJournal } from '../src/journal.js';

const RUN = process.env.RUN ?? 'runs/testnet-4';
const FORK_RUN = process.env.FORK_RUN ?? 'runs/testnet-4-fork';
const EXPLORER = 'https://testnet-explorer.hskchain.net';
const json = (f: string) => JSON.parse(readFileSync(f, 'utf8'));
const jsonl = (f: string) => readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

const usd = (x: number) => `${x < 0 ? '−' : ''}$${Math.abs(x).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const sgnUsd = (x: number) => `${x >= 0 ? '+' : ''}${usd(x)}`;
const pct = (x: number) => `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(2)}%`;
const hsk = (wei: bigint) => `${formatEther(wei)} HSK`;
const kst = (iso: string | number) => new Date(new Date(iso).getTime() + 9 * 3600_000).toISOString().slice(0, 16).replace('T', ' ');
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const firstSentence = (s: string) => (s.match(/^.*?[.!?](\s|$)/)?.[0] ?? s).trim();

// ---------------------------------------------------------------- the live run
const summary = json(join(RUN, 'summary.json'));
const world = json(join(RUN, 'world.json'));
const ledger = jsonl(join(RUN, 'ledger.jsonl'));
const journal = new TxJournal(join(RUN, 'journal.jsonl'));
const settled = journal.receipts();
const refused = settled.filter((l) => l.status === 'reverted' && refusalOf(l)).length, otherReverts = settled.filter((l) => l.status === 'reverted').length - refused;
// fees: each receipt's full fee as the chain charged it (execution + L1 data fee), from the run's reconciliation
// against the chain (scripts/reconcile-run.ts), which must hold before a figure is written from the run
const rec = json(join(RUN, 'reconciliation.json'));
if (!Object.values(rec.checks).every(Boolean) || rec.receipts !== settled.length) throw new Error(`${RUN}/reconciliation.json does not hold for this journal: run scripts/reconcile-run.ts`);
const roles = Object.keys(rec.feesByRole).sort();
const fees = (rs: string[]) => rs.reduce((a, r) => a + parseEther(rec.feesByRole[r]?.feesHsk ?? '0'), 0n);
const allFees = fees(roles), agentFees = fees(['agent']);
const gasUnits = settled.reduce((a, l) => a + BigInt(l.gasUsed ?? 0), 0n);
const times = settled.map((l) => l.t).sort();

const outlayGap = parseEther(summary.ownerHskSpent) - fees(['owner']); // the decimal string, to the wei
const run = [
  `\`${RUN}/\` (${kst(times[0])}–${kst(times.at(-1)!).slice(11)} KST): ${settled.length} transactions with receipts (${refused} refused on chain, kept${otherReverts ? `; ${otherReverts} other reverts` : ''}), ${(Number(gasUnits) / 1e6).toFixed(2)}M gas. Vault [\`${short(world.vault)}\`](${EXPLORER}/address/${world.vault}).`,
  '',
  `- **Network fees**, every receipt summed once at the fee the chain charged (execution plus its L1 data fee, ${rec.l1DataFeesHsk} HSK in all): **${hsk(allFees)}**; of that, the agent key's own: **${hsk(agentFees)}** (${roles.map((r) => `${r} ${formatEther(fees([r]))}`).join(' · ')}).`,
  `- **Reconciled against the chain** (\`${RUN}/reconciliation.json\`, \`scripts/reconcile-run.ts\`, read-only): the journal's ${rec.manifest.receipts} receipts are exactly the ${rec.manifest.listed} the run lists, each sent by its role's key; every one matches the chain's (status, gas, fee, block) and none is left unsettled; the owner's outlay equals its fees plus the gas money it sent, and its balance change; the vault is the contract the run's creation receipt deployed, and its final ${rec.vaultTokens.map((v: any) => v.token).join(' and ')} balances equal what its receipts' Transfer logs moved, to the base unit.${rec.feeBasis.basis === 'execution' ? ` (This run's journal, written before the L1 data fee was counted, records the execution fee of ${rec.receipts} receipts; the figures here are the chain's full fees.)` : ''}`,
  `- **Owner cash outlay**, the owner key's balance change over the run: ${summary.ownerHskSpent} HSK; its own fees were ${formatEther(fees(['owner']))} HSK${outlayGap > 0n ? `, and the other ${formatEther(outlayGap)} HSK went to the other keys as gas money (still held by them or spent as their fees above)` : ''}. It is shown apart because it is not a cost of the strategy.`,
  `- **What was played:** ${summary.prices.realCloses} real Gate HSK/USDT 4‑hour closes (${summary.prices.firstClose.slice(0, 16)}Z to ${summary.prices.lastClose.slice(0, 16)}Z, a ${summary.prices.spanHours}‑hour span, one tick each), then the labelled scripted and synthetic steps (${summary.prices.steps} steps in all); ${summary.flow.replayed} real mainnet swaps (${summary.flow.distinct} distinct) replayed as the flow, from mainnet blocks ${summary.flow.playedFromBlock}–${summary.flow.playedToBlock}.`,
].join('\n');

// decisions: which have receipts, which are local records
const link = (t: { label: string; hash: string }) => `[${t.label}](${EXPLORER}/tx/${t.hash})`;
const shown = ['rebalance', 'owner', 'refused', 'exit', 'stopOut'];
const rows = ledger.filter((e) => shown.includes(e.kind)).map((e) => `| ${e.kind} | ${firstSentence(e.reason).replace(/\|/g, '/')} | ${(e.txs ?? []).map(link).join(' · ')} |`);
const holds = ledger.filter((e) => e.kind === 'hold');
const chats = ledger.filter((e) => e.kind === 'chat');
const decisions = [
  '| decision | why (the ledger\'s words) | receipt |',
  '|---|---|---|',
  ...rows,
  '',
  `Every rebalance and exit carries the hash of its decision note on chain; the ledger keeps the exact note, so anyone can re‑hash it. The ${holds.length} WAITs (e.g. "${firstSentence(holds[0]?.reason ?? '')}") and the ${chats.length} chat turns are **local ledger entries without a transaction**: a WAIT sends nothing, by design.`,
].join('\n');

// results
const b = summary.beforeStress, e = summary.end;
// A bound, from observed amounts only: a V3 position only gains HSK as the price falls, so the pre-crash vault
// left in place is worth at most its pre-crash HSK and USDT held unchanged, at the final price, before any fees
// earned during the fall (and with the pool at that price). No liquidity math.
const preUsd = b.navUsd - summary.exposure.hskBeforeCrash * b.fair;
const bound = summary.exposure.hskBeforeCrash * e.fair + preUsd;
const vsBound = e.navUsd - bound;
const results = [
  'At one exchange price each, net of the agent key\'s network fees (both benchmarks are defined under "Accounting"):',
  '',
  '| | at | value | principal + fees | agent fees | vs holding | vs net capital in |',
  '|---|---|---|---|---|---|---|',
  `| after the real path, before the crash | ${b.fair} | ${usd(b.navUsd)} | ${usd(b.principalUsd)} + ${usd(b.feesUsd)} | ${(b.gasUsd / b.fair).toFixed(6)} HSK | **${sgnUsd(b.vsHoldUsd)} (${pct(b.vsHoldPct)})** | ${sgnUsd(b.vsCapitalUsd)} |`,
  `| after the crash | ${e.fair} | ${usd(e.navUsd)} | ${usd(e.principalUsd)} + ${usd(e.feesUsd)} | ${(e.gasUsd / e.fair).toFixed(6)} HSK | **${sgnUsd(e.vsHoldUsd)} (${pct(e.vsHoldPct)})** | ${sgnUsd(e.vsCapitalUsd)} |`,
  '',
  `**Observed:** the vault held ${summary.exposure.hskBeforeCrash.toLocaleString('en-US', { maximumFractionDigits: 1 })} mWHSK before the crash and ${summary.exposure.hskAtEnd.toLocaleString('en-US', { maximumFractionDigits: 1 })} at the final mark (${e.idleUsd.toLocaleString('en-US', { maximumFractionDigits: 2 })} mUSDT). The exit did not undo the loss against holding; it ended the exposure that caused it.`,
  '',
  `**Bound, not a measurement:** left in place through the fall, the pre‑crash vault would be worth **at most ${usd(bound)}** at ${e.fair} before fees earned on the way down: its ${summary.exposure.hskBeforeCrash.toLocaleString('en-US', { maximumFractionDigits: 1 })} mWHSK and ${preUsd.toLocaleString('en-US', { maximumFractionDigits: 2 })} mUSDT held unchanged, at that price (a V3 position only adds HSK while the price falls). The observed final value, ${usd(e.navUsd)}, is ${usd(Math.abs(vsBound))} ${vsBound >= 0 ? 'higher' : 'lower'} than that bound.`,
].join('\n');

// the same script on a fork of testnet, for comparison
let fork = '';
if (existsSync(join(FORK_RUN, 'summary.json'))) {
  const f = json(join(FORK_RUN, 'summary.json'));
  const seq = (l: any[]) => l.filter((x) => !['market', 'chat', 'note', 'setup'].includes(x.kind)).map((x) => x.kind);
  const here = seq(ledger), there = seq(jsonl(join(FORK_RUN, 'ledger.jsonl')));
  const same = here.length === there.length && here.every((k, i) => k === there[i]);
  fork = `The same script on a fork of HSK testnet (\`${FORK_RUN}/\`, same code) ended at ${usd(f.end.navUsd)} against ${usd(e.navUsd)} here (${sgnUsd(e.navUsd - f.end.navUsd)}); before the crash ${usd(f.beforeStress.navUsd)} against ${usd(b.navUsd)} (${sgnUsd(b.navUsd - f.beforeStress.navUsd)}). ${same ? `Both runs made the same ${here.length} decisions in the same order (${[...new Set(here)].join(', ')}); the differences in value come from block timing (TWAP windows, fee accrual).` : `The decision sequences differ (${here.length} here, ${there.length} on the fork): ${here.join(' ')} vs ${there.join(' ')}.`}`;
}

// ---------------------------------------------------------------- Gate 1
const g = json('runs/gate1.json');
const gate = `Last run ${g.ranAt.slice(0, 16)}Z on a fork of chain ${g.fork.chainId} pinned at block ${g.fork.block}. The fill: mainnet block ${g.fill.mainnetBlock}, ${g.fill.usdtIn.toFixed(2)} USDT. The exit sale was signed with a limit ${g.exitLimit.twap - g.exitLimit.limitTick} ticks below the TWAP (tick ${g.exitLimit.limitTick}); the pool ended at tick ${g.exitLimit.endSpot}, and it sold ${(Number(BigInt(g.exitLimit.spent)) / 1e18).toFixed(1)} of the ${(Number(BigInt(g.exitLimit.requested)) / 1e18).toFixed(1)} mWHSK it held. The rest stays as inventory, counted at ${usd(g.riskLeft.usd)}.`;

// ---------------------------------------------------------------- the mainnet screen
const wdir = 'runs/mainnet-watch';
const wrows = readdirSync(wdir).filter((f) => f.endsWith('.jsonl')).sort().flatMap((f) => jsonl(join(wdir, f)));
const label = (r: any) => r.screen ?? (r.decision === 'TRADE' ? 'OPPORTUNITY' : 'NONE');
const opp = wrows.filter((r) => label(r) === 'OPPORTUNITY'), none = wrows.filter((r) => label(r) === 'NONE');
const firstScreen = wrows.find((r) => r.screen);
const gaps = wrows.map((r) => r.gapBps);
const sizes = [...new Set(wrows.filter((r) => r.atSize).map((r) => r.atSize.usd))];
const lastNone = none.at(-1);
const watch = [
  `${wrows.length} checks from ${wrows[0].t.slice(0, 16)}Z to ${wrows.at(-1).t.slice(0, 16)}Z (mainnet blocks ${wrows[0].block}–${wrows.at(-1).block}). The pool sat ${Math.min(...gaps)} to ${Math.max(...gaps)} bps from the exchange price. **${opp.length}** checks found a gap past fee + buffer with a positive edge at ${sizes.join(' / ')} USDT after gas (OPPORTUNITY); **${none.length}** did not (NONE).`,
  lastNone ? `The latest NONE: ${lastNone.t.slice(0, 16)}Z, block ${lastNone.block}: ${lastNone.why}.` : 'No check so far has found the pool inside fee + buffer; none is shown.',
  firstScreen ? `Rows before ${firstScreen.t.slice(0, 16)}Z were written by earlier versions (labelled TRADE/WAIT, the first ones averaging two exchanges, and costing a sale with the buy‑side gas estimate); they are kept as written and counted here under the new names.` : '',
].filter(Boolean).join(' ');

// ---------------------------------------------------------------- inputs read once from chain (scripts write them)
const tp = json('runs/testnet-pairs.json');
const live = tp.pools.filter((x: any) => BigInt(x.liquidity) > 0n);
const pairs = `Testnet does have WHSK/USDT pools, but they trade far from the market. At testnet block ${tp.block} (\`runs/testnet-pairs.json\`, \`scripts/testnet-pairs.ts\`): ${live.map((x: any) => `the ${x.fee / 10000}% pool at ${x.usdtPerWhsk.toFixed(2)} USDT per WHSK`).join(', ')}, against ${b.fair.toFixed(3)}‑ish on exchanges in the run. A desk anchored to the exchange price would see a permanent gap of about ${Math.round(Math.min(...live.map((x: any) => x.usdtPerWhsk)) / b.fair)}×, so the mock pair opens at the real price instead.`;

const tape = json('demo/tape.json');
const wk = tape.week, top = wk.topSenders[0];
const tapeText = `On that pool, mainnet blocks ${wk.fromBlock}–${wk.toBlock} (${wk.days} days to ${tape.fetchedAt.slice(0, 10)}) had **${wk.swaps} swaps and about ${wk.usdVolume.toLocaleString('en-US')} USDT of volume from ${wk.distinctSenders} senders, of which one automated wallet sent ${top.swaps} (${(top.share * 100).toFixed(1)}%)** (\`scripts/make-tape.ts\`, written to \`demo/tape.json\`).`;

const dep = json('runs/mainnet-deploy-estimate.json');
// the estimate names the vault build it priced; a figure for another build than this one is not shown as this build's
if (dep.creationCodeHash !== keccak256(vaultArtifact().bytecode)) throw new Error('runs/mainnet-deploy-estimate.json prices another vault build: run the DRY_RUN=1 deploy again');
const deploy = `The mainnet deploy of this vault build (creation code \`${dep.creationCodeHash.slice(0, 10)}…\`), priced by the read-only dry run on ${dep.at.slice(0, 10)} (mainnet block ${dep.block}, \`runs/mainnet-deploy-estimate.json\`, nothing sent): ${(Number(dep.gas) / 1e6).toFixed(2)}M gas at ${(Number(dep.gasPriceWei) / 1e9).toFixed(0)} gwei = **${Number(dep.hsk).toFixed(2)} HSK**.`;

// ---------------------------------------------------------------- the superseded run the round-1 review read
const t2 = new TxJournal('runs/testnet-2/journal.jsonl').receipts();
const earlier = `**Earlier runs, superseded.** \`runs/testnet-3/\` is a run of the build before the second review's fixes (its vault has no \`setStopBand\` or \`stopCount\`, so the current server refuses to start on it); \`runs/testnet-3-fork/\` is its fork twin. \`runs/testnet-2/\` is the run the first review read (before its fixes); its files are unchanged except \`journal.jsonl\`, rebuilt from its ${t2.length} receipts by \`scripts/receipts.ts\`. \`runs/testnet-1/\` predates the design verdict. All are kept as evidence, not as results.`;

// ---------------------------------------------------------------- write
const blocks: Record<string, string> = { pairs, tape: tapeText, deploy, run, decisions, results, fork, earlier, gate, watch };
let readme = readFileSync('README.md', 'utf8');
for (const [name, body] of Object.entries(blocks)) {
  const re = new RegExp(`(<!-- fig:${name} -->\\n)[\\s\\S]*?(\\n<!-- /fig:${name} -->)`);
  if (!re.test(readme)) throw new Error(`README has no fig:${name} block`);
  readme = readme.replace(re, (_m, a, z) => `${a}${body}${z}`);
}
if (process.env.CHECK === '1') {
  if (readme !== readFileSync('README.md', 'utf8')) { console.error('README figures are stale: run scripts/figures.ts'); process.exit(1); }
  console.log('README figures match the run files');
} else {
  writeFileSync('README.md', readme);
  console.log(`README figures written from ${RUN}, ${FORK_RUN}, runs/gate1.json and ${wrows.length} watch rows`);
}
