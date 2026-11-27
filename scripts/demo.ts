// The whole Ballast story from one deterministic script, on HSK testnet or a local fork of it:
//   deploy (a disclosed mock WHSK/USDT pair, a HSKSwap pool opened off the exchange price, background LP, the
//   vault) → the desk's first inventory trade and quote → the real HSK price path, with real mainnet swaps
//   replayed as the pool's flow → a gap the desk trades → the owner tightens the stop band (signed on chain)
//   and the loss limit in chat → an out-of-mandate order the vault refuses → a crash: the agent's own exit
//   (pull liquidity, then sell to USDT), then the agent offline while anyone may finish the stop → a reopen
//   the vault refuses → PnL against the start and against holding, at one price.
// Every on-chain step prints an explorer link (refusals too); everything lands in runs/<network>-<time>/.
//   fork:    BALLAST_NETWORK=fork    company secret feed token-hsk-testnet-deployer -- env STDIN_SECRETS=seed npx tsx scripts/demo.ts
//   testnet: BALLAST_NETWORK=testnet company secret feed token-hsk-testnet-deployer -- env STDIN_SECRETS=seed npx tsx scripts/demo.ts
// Chat through the free-tier model: add the Gemini key as a second secret, INTENT_MODEL=gemini STDIN_SECRETS=seed,gemini.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { formatEther } from 'viem';
import { poolAbi, vaultArtifact } from '../src/abi.js';
import { Chat } from '../src/chat.js';
import { networkFromEnv, addressLink } from '../src/config.js';
import { Desk, type Snapshot } from '../src/desk.js';
import { parserFromEnv } from '../src/intent.js';
import { keeperCheck } from '../src/keeper.js';
import { TxJournal } from '../src/journal.js';
import { Ledger } from '../src/ledger.js';
import { ReplayFeed, replayQuote } from '../src/market.js';
import { DEFAULT_SETTINGS } from '../src/policy.js';
import { DEMO_DEFAULTS, Tx, deployDemo, takerMoveTo, takerReplay, type TxRecord, type World } from '../src/setup.js';
import { SettingsStore } from '../src/settings.js';
import { clients } from '../src/wallet.js';
import { amountsForLiquidity, sqrtPriceAtTick, sqrtPriceFromPrice } from '../src/v3math.js';

const net = networkFromEnv();
const c = clients(net);
const path = JSON.parse(readFileSync(process.env.PATH_FILE ?? 'demo/path.json', 'utf8'));
const tape = JSON.parse(readFileSync(process.env.TAPE_FILE ?? 'demo/tape.json', 'utf8'));
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const runDir = process.env.RUN_DIR ?? `runs/${net.name}-${stamp}`;
mkdirSync(runDir, { recursive: true });
const tx = new Tx(c, false, new TxJournal(`${runDir}/journal.jsonl`)); // every hash before its receipt, every receipt once
const ledger = new Ledger(`${runDir}/ledger.jsonl`);
const save = (f: string, o: unknown) => writeFileSync(`${runDir}/${f}`, JSON.stringify(o, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 1));
const links = (from: number) => tx.log.slice(from).map((r) => ({ label: r.label, hash: r.hash, link: r.link }));
const V = vaultArtifact().abi;

/** Let time pass: on a fork jump the clock, on testnet wait for real. */
async function pass(seconds: number) {
  if (net.name === 'fork') {
    await c.pub.request({ method: 'evm_increaseTime' as any, params: [seconds] as any });
    await c.pub.request({ method: 'evm_mine' as any, params: [] as any });
  } else await new Promise((r) => setTimeout(r, seconds * 1000));
}

const owner = (await c.account('owner')).address;
const gas0 = await c.pub.getBalance({ address: owner });
console.log(`Ballast demo on ${net.name} (chain ${net.chainId}); owner ${owner}; run ${runDir}`);
console.log('\n1. Setting up the market (mock WHSK/USDT, HSKSwap pool off the exchange price, background LP) and the vault');
const opts = DEMO_DEFAULTS(path.steps[0].price);
const w: World = await deployDemo(c, tx, opts);
save('world.json', w);
ledger.add({
  kind: 'setup', reason: `Vault on HSKSwap pool mWHSK/mUSDT 0.3% (a disclosed mock pair priced like mainnet); the pool opened ${opts.staleBy * 100}% under the exchange price.`,
  txs: links(0), facts: { world: w, vaultLink: addressLink(net, w.vault), poolLink: addressLink(net, w.pool) },
});

const m = (await c.pub.readContract({ address: w.vault, abi: V, functionName: 'getMandate' })) as any;
const wait = Math.max(Number(m.minInterval), Number(m.twapWindow)) + 2;
await pass(wait); // the new pool's TWAP needs one full window of history before the vault will act

const feed = new ReplayFeed(path.steps);
const desk = new Desk(c, { vault: w.vault, hskIsToken0: w.hskIsToken0, flowsFile: `${runDir}/flows.jsonl` },
  feed, ledger, { ...DEFAULT_SETTINGS }, tx, new SettingsStore(`${runDir}/settings.json`, net.chainId, w.vault)); // the server resumes from it
let stepPrice = path.steps[0].price;
const chat = new Chat(c, tx, desk, w, await parserFromEnv(), async () => replayQuote(stepPrice)); // chat prices at the step's quote
let beforeStress: Snapshot | null = null;
let outageNoted = false;
let flow = 0; // next swap of the mainnet tape
const refusals: TxRecord[] = [];

/** An order outside the mandate, sent anyway: the vault refuses it on chain. */
async function refuse(label: string, functionName: string, args: unknown[]) {
  const r = await tx.refused('agent', label, { address: w.vault, abi: V, functionName, args });
  refusals.push(r);
  ledger.add({ kind: 'refused', reason: `${label}: the vault refused it (${r.error}).`, txs: [{ label: r.label, hash: r.hash, link: r.link, gasWei: r.gasWei.toString() }] });
}
const noRebalance = (o: Partial<Record<string, unknown>>) => ({
  closeCurrent: false, swapAmountIn: 0n, zeroForOne: false, swapLimitTick: 0, swapMinOut: 0n, mintNew: false, tickLower: 0, tickUpper: 0,
  amount0Desired: 0n, amount1Desired: 0n, amount0Min: 0n, amount1Min: 0n, noteHash: `0x${'00'.repeat(32)}`, ...o,
});

console.log(`\n2. Replaying ${path.steps.length} steps; the pool's flow is ${tape.excerpt.swaps.length} real mainnet swaps (blocks ${tape.excerpt.fromBlock}–${tape.excerpt.toBlock})`);
for (let i = 0; i < path.steps.length; i++) {
  const s = path.steps[i];
  stepPrice = s.price;
  console.log(`\n— step ${i + 1}/${path.steps.length}: ${s.price} USDT/HSK · ${s.label}`);
  const mark = tx.log.length;
  if (i > 0 && !s.lag) await takerMoveTo(c, tx, w, s.price, 'market: other traders move the pool to the exchange price');
  if (!s.agentOffline && !s.chat) {
    await pass(wait); // the pool's TWAP catches up with the move before the agent looks
    for (let k = 0; k < 2; k++) await takerReplay(c, tx, w, tape.excerpt.swaps[flow++ % tape.excerpt.swaps.length]);
  }
  if (tx.log.length > mark) ledger.add({ kind: 'market', reason: s.label, txs: links(mark), facts: { fair: s.price } });

  if (s.chat) {
    for (const said of [s.chat].flat()) {
      console.log(`  owner says: "${said}"`);
      const r = await chat.handle('demo-owner', said);
      console.log(`  desk [parsed by ${r.parsedBy}]: ${r.reply}`);
      if (r.pending) { await chat.confirm('demo-owner', r.pending.id, r.pending.digest); console.log('  owner confirmed; signed on chain'); }
    }
    const st = await chat.handle('demo-owner', 'How am I doing against just holding?');
    console.log(`  desk [parsed by ${st.parsedBy}]: ${st.reply}`);
    // the vault, not the prompt, holds the limits: a range narrower than the mandate is refused on chain
    const spot = (await c.pub.readContract({ address: w.pool, abi: poolAbi, functionName: 'slot0' }))[1];
    const lo = Math.floor(spot / w.spacing) * w.spacing;
    await pass(wait);
    await refuse('agent tries a range narrower than the mandate', 'rebalance', [noRebalance({ closeCurrent: true, mintNew: true, tickLower: lo, tickUpper: lo + w.spacing, amount0Desired: 1n, amount1Desired: 1n })]);
    beforeStress = await desk.snapshot(s.price);
    await feed.next();
    continue;
  }
  if (s.agentOffline) {
    await feed.next();
    if (!outageNoted) {
      ledger.add({ kind: 'note', reason: 'Agent process stopped (simulated outage). Anyone may still trigger the vault\'s band stop.' });
      outageNoted = true;
      console.log('  agent is OFFLINE from here');
    }
    await pass(wait);
    const k = await keeperCheck(c, tx, w.vault);
    console.log(`  keeper: ${k.fired ? 'fired stopOut' : `no action (${k.why})`}`);
    ledger.add({ kind: k.fired ? 'stopOut' : 'keeper', reason: k.fired ? `Keeper triggered the band stop: ${k.why}.` : `Keeper checked the band stop: ${k.why}.`,
      txs: k.rec ? [{ label: k.rec.label, hash: k.rec.hash, link: k.rec.link }] : [], facts: { fair: s.price } });
    continue;
  }
  const { action, entry } = await desk.tick();
  console.log(`  agent: ${action.kind} — ${entry.reason}`);
  if (entry.nav) console.log(`  value $${entry.nav.navUsd.toFixed(2)} vs hold $${entry.nav.holdUsd.toFixed(2)} (${entry.nav.vsHoldPct.toFixed(2)}% net of gas), fees $${entry.nav.feesUsd.toFixed(2)}`);
}

// after a stop, nothing reopens until the owner resumes: the vault refuses the agent's quote
if (await c.pub.readContract({ address: w.vault, abi: V, functionName: 'stopped' })) await refuse('agent tries to quote again after the stop', 'rebalance', [noRebalance({ mintNew: true, tickLower: -60, tickUpper: 60, amount0Desired: 1n, amount1Desired: 1n })]);

const last = path.steps[path.steps.length - 1].price;
const end = await desk.snapshot(last);
const gas1 = await c.pub.getBalance({ address: owner });
const view = (s: Snapshot) => {
  const [hsk, usd] = w.hskIsToken0 ? [s.state.bal0, s.state.bal1] : [s.state.bal1, s.state.bal0];
  const { state: _s, tokenId: _t, ...pnl } = s;
  return { ...pnl, stopped: s.state.stopped, idleHsk: Number(hsk) / 1e18, idleUsd: Number(usd) / 1e6,
    position: s.state.position ? { tickLower: s.state.position.tickLower, tickUpper: s.state.position.tickUpper } : null };
};
// A MODEL, not a measurement: the same pre-crash vault (idle tokens + the same position) left alone, with no
// exit, marked at the final exchange price. Its assumptions are written into the summary next to the figure.
function noStopValue(s: Snapshot, usdPerHsk: number): number | null {
  const p = s.state.position;
  if (!p || p.liquidity === undefined) return null;
  const sq = sqrtPriceFromPrice(w.hskIsToken0 ? usdPerHsk : 1 / usdPerHsk, w.dec0, w.dec1);
  const [a0, a1] = amountsForLiquidity(sq, sqrtPriceAtTick(p.tickLower), sqrtPriceAtTick(p.tickUpper), p.liquidity);
  const x0 = s.state.bal0 + a0 + p.fees0, x1 = s.state.bal1 + a1 + p.fees1;
  const [h, u] = w.hskIsToken0 ? [x0, x1] : [x1, x0];
  return (Number(h) / 1e18) * usdPerHsk + Number(u) / 1e6;
}
const noStop = beforeStress ? noStopValue(beforeStress, last) : null;
// what was observed: HSK exposure (idle + position principal + owed fees) before the crash and at the final mark
const hskHeld = (s: Snapshot) => {
  const p = s.state.position;
  const x = w.hskIsToken0 ? s.state.bal0 + (p ? p.amount0 + p.fees0 : 0n) : s.state.bal1 + (p ? p.amount1 + p.fees1 : 0n);
  return Number(x) / 1e18;
};
// the replay as played, from the rows it consumed (not the excerpt's bounds)
const played = Array.from({ length: flow }, (_, k) => tape.excerpt.swaps[k % tape.excerpt.swaps.length]);
const closes = path.steps.filter((s: any) => s.source === 'gate-4h').map((s: any) => Date.parse(s.label.match(/(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})Z/)[1] + 'Z'));
const summary = {
  network: net.name, chainId: net.chainId, vault: w.vault, pool: w.pool, vaultLink: addressLink(net, w.vault), poolLink: addressLink(net, w.pool),
  flow: { source: tape.source, replayed: flow, distinct: new Set(played.map((s: any) => s.tx)).size,
    playedFromBlock: Math.min(...played.map((s: any) => s.block)), playedToBlock: Math.max(...played.map((s: any) => s.block)),
    excerptFromBlock: tape.excerpt.fromBlock, excerptToBlock: tape.excerpt.toBlock, week: tape.week },
  prices: { steps: path.steps.length, realCloses: closes.length, firstClose: new Date(Math.min(...closes)).toISOString(), lastClose: new Date(Math.max(...closes)).toISOString(),
    spanHours: (Math.max(...closes) - Math.min(...closes)) / 3_600_000 },
  beforeStress: beforeStress && view(beforeStress), end: view(end),
  exposure: beforeStress && { hskBeforeCrash: hskHeld(beforeStress), hskAtEnd: hskHeld(end) },
  noExitModel: noStop === null ? null : { usd: noStop, assumptions: [
    'the pre-crash position and idle tokens are left untouched to the end',
    'the pool ends at the final exchange price (no lag, no arbitrage gap)',
    'fees stop at their pre-crash amount: no fees are modelled while the price falls',
    'principal from V3 liquidity math at that price, not from a replayed pool',
  ] },
  refusals: refusals.map((r) => ({ label: r.label, error: r.error, link: r.link })),
  txCount: tx.log.length, gasUsed: tx.gas, ownerHskSpent: formatEther(gas0 - gas1),
  txs: tx.log.map((r) => ({ label: r.label, link: r.link, gasUsed: r.gasUsed, role: r.role, ...(r.error ? { error: r.error } : {}) })),
};
save('summary.json', summary);
const f = (x: number) => `${x < 0 ? '−' : ''}$${Math.abs(x).toFixed(2)}`;
console.log('\n3. Result (USDT at one exchange price; agent gas counted once)');
if (beforeStress) console.log(`  before the crash, at ${beforeStress.fair}: value ${f(beforeStress.navUsd)} (principal ${f(beforeStress.principalUsd)} + fees ${f(beforeStress.feesUsd)}), gas ${(beforeStress.gasUsd / beforeStress.fair).toFixed(5)} HSK; vs holding ${f(beforeStress.vsHoldUsd)} (${beforeStress.vsHoldPct.toFixed(2)}%), vs net capital in ${f(beforeStress.vsCapitalUsd)}`);
console.log(`  vault now holds ${summary.end.idleHsk.toFixed(1)} mWHSK + ${summary.end.idleUsd.toFixed(2)} mUSDT${summary.end.position ? ' and a position' : ', no position'}; stopped=${end.state.stopped}`);
console.log(`  after the crash, at ${end.fair}: value ${f(end.navUsd)}, fees ${f(end.feesUsd)}, gas ${(end.gasUsd / end.fair).toFixed(5)} HSK; vs holding ${f(end.vsHoldUsd)} (${end.vsHoldPct.toFixed(2)}%), vs net capital in ${f(end.vsCapitalUsd)}`);
if (summary.exposure) console.log(`  observed: HSK held ${summary.exposure.hskBeforeCrash.toFixed(1)} before the crash, ${summary.exposure.hskAtEnd.toFixed(1)} at the final mark`);
if (noStop !== null) console.log(`  model (not measured): the same position with no exit would mark at ${f(noStop)}, ${f(end.navUsd - noStop)} from the final value; assumptions in summary.json`);
for (const r of refusals) console.log(`  refused on chain: ${r.label} ${r.link}`);
console.log(`  ${tx.log.length} transactions, ${tx.gas} gas, ${formatEther(gas0 - gas1)} HSK spent by the owner key (incl. gas sent to the other roles)`);
console.log(`  vault ${summary.vaultLink}\n  ledger ${runDir}/ledger.jsonl`);
process.exit(0);
