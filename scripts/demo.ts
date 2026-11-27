// The whole Ballast story from one deterministic script, on HSK testnet or a local fork of it:
//   deploy (demo tokens, a stale HSKSwap pool, background LP, the vault) → the agent closes the pool's lag and
//   quotes liquidity → real HSK price path with two-way flow (fees) → a lag the arbitrage leg closes →
//   the owner tightens the stop in chat (signed on chain) → a crash while the agent is offline → a keeper
//   stops the vault out → PnL against simply holding.
// Every on-chain step prints an explorer link; everything lands in runs/<network>-<time>/.
//   fork:    BALLAST_NETWORK=fork    company secret feed token-hsk-testnet-deployer -- env STDIN_SECRETS=seed npx tsx scripts/demo.ts
//   testnet: BALLAST_NETWORK=testnet company secret feed token-hsk-testnet-deployer -- env STDIN_SECRETS=seed npx tsx scripts/demo.ts
// Add the Gemini key as a second secret with ADVISOR=gemini STDIN_SECRETS=seed,gemini for the AI review.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { formatEther, parseUnits } from 'viem';
import { vaultArtifact } from '../src/abi.js';
import { advisorFromEnv } from '../src/advisor.js';
import { Chat } from '../src/chat.js';
import { networkFromEnv, addressLink } from '../src/config.js';
import { Desk, type Snapshot } from '../src/desk.js';
import { keeperCheck } from '../src/keeper.js';
import { Ledger } from '../src/ledger.js';
import { ReplayFeed } from '../src/market.js';
import { DEFAULT_SETTINGS } from '../src/policy.js';
import { DEMO_DEFAULTS, Tx, deployDemo, takerMoveTo, takerRoundTrip, type World } from '../src/setup.js';
import { clients } from '../src/wallet.js';
import { amountsForLiquidity, sqrtPriceAtTick, sqrtPriceFromPrice } from '../src/v3math.js';

const net = networkFromEnv();
const c = clients(net);
const tx = new Tx(c);
const path = JSON.parse(readFileSync(process.env.PATH_FILE ?? 'demo/path.json', 'utf8'));
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const runDir = process.env.RUN_DIR ?? `runs/${net.name}-${stamp}`;
mkdirSync(runDir, { recursive: true });
const ledger = new Ledger(`${runDir}/ledger.jsonl`);
const save = (f: string, o: unknown) => writeFileSync(`${runDir}/${f}`, JSON.stringify(o, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 1));
const links = (from: number) => tx.log.slice(from).map((r) => ({ label: r.label, hash: r.hash, link: r.link }));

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
console.log('\n1. Setting up the market (demo tokens, stale HSKSwap pool, background LP) and the vault');
const opts = DEMO_DEFAULTS(path.steps[0].price);
const w: World = await deployDemo(c, tx, opts);
save('world.json', w);
ledger.add({
  kind: 'setup', reason: `Vault on HSKSwap pool dHSK/dUSDT 0.3%; the pool opened ${opts.staleBy * 100}% under the exchange price.`,
  txs: links(0), facts: { world: w, vaultLink: addressLink(net, w.vault), poolLink: addressLink(net, w.pool) },
});

const m = (await c.pub.readContract({ address: w.vault, abi: vaultArtifact().abi, functionName: 'getMandate' })) as any;
const wait = Math.max(Number(m.minInterval), Number(m.twapWindow)) + 2;
await pass(wait);

const feed = new ReplayFeed(path.steps, path.history);
const desk = new Desk(c, { vault: w.vault, hskIsToken0: w.hskIsToken0, start: { amount0: BigInt(w.start.amount0), amount1: BigInt(w.start.amount1) } },
  feed, ledger, await advisorFromEnv(), { ...DEFAULT_SETTINGS }, tx);
const chat = new Chat(c, tx, desk, w);
let beforeStress: Snapshot | null = null;
let outageNoted = false;

console.log(`\n2. Replaying ${path.steps.length} steps`);
for (let i = 0; i < path.steps.length; i++) {
  const s = path.steps[i];
  console.log(`\n— step ${i + 1}/${path.steps.length}: ${s.price} USDT/HSK · ${s.label}`);
  const mark = tx.log.length;
  if (i > 0 && !s.lag) await takerMoveTo(c, tx, w, s.price, 'market: arbitrageurs move the pool to the exchange price');
  if (!s.agentOffline) {
    await pass(wait); // the pool's TWAP catches up with the move before the agent looks
    for (const [k, usd] of [[1, 120 + (i % 3) * 40], [2, 90 + (i % 4) * 30]]) await takerRoundTrip(c, tx, w, parseUnits(String(usd), 6), `market: two-way flow ${k}`);
  }
  if (tx.log.length > mark) ledger.add({ kind: 'market', reason: s.label, txs: links(mark), facts: { fair: s.price } });

  if (s.chat) {
    console.log(`  owner says: "${s.chat}"`);
    const r = await chat.handle(s.chat, s.price);
    console.log(`  desk [parsed by ${r.parsedBy}]: ${r.reply}`);
    if (r.pending) { await chat.confirm(r.pending.id); console.log('  owner confirmed; signed on chain'); }
    const st = await chat.handle('How am I doing against just holding?', s.price);
    console.log(`  desk [parsed by ${st.parsedBy}]: ${st.reply}`);
    beforeStress = await desk.snapshot(s.price, feed.sigma1m());
    await feed.next();
    continue;
  }
  if (s.agentOffline) {
    await feed.next();
    if (!outageNoted) {
      ledger.add({ kind: 'note', reason: 'Agent process stopped (simulated outage). The vault does not need it to stop out.' });
      outageNoted = true;
      console.log('  agent is OFFLINE from here');
    }
    await pass(wait);
    const k = await keeperCheck(c, tx, w.vault);
    console.log(`  keeper: ${k.fired ? 'fired stopOut' : `no action (${k.why})`}`);
    if (k.fired) ledger.add({ kind: 'stopOut', reason: `Keeper stopped the vault out: ${k.why}.`, txs: [{ label: k.rec!.label, hash: k.rec!.hash, link: k.rec!.link }], facts: { fair: s.price } });
    continue;
  }
  const { action, entry } = await desk.tick();
  console.log(`  agent: ${action.kind} — ${entry.reason}`);
  if (entry.nav) console.log(`  value $${entry.nav.navUsd.toFixed(2)} vs hold $${entry.nav.holdUsd.toFixed(2)} (${entry.nav.vsHoldPct.toFixed(2)}%), fees $${entry.nav.feesUsd.toFixed(2)}`);
}

const last = path.steps[path.steps.length - 1].price;
const end = await desk.snapshot(last, feed.sigma1m());
const gas1 = await c.pub.getBalance({ address: owner });
const view = (s: Snapshot) => {
  const [hsk, usd] = w.hskIsToken0 ? [s.state.bal0, s.state.bal1] : [s.state.bal1, s.state.bal0];
  return { fair: s.state.fair, navUsd: s.navUsd, holdUsd: s.holdUsd, vsHoldPct: s.vsHoldPct, feesUsd: s.feesUsd, stopped: s.state.stopped,
    idleHsk: Number(hsk) / 1e18, idleUsd: Number(usd) / 1e6, position: s.state.position ? { tickLower: s.state.position.tickLower, tickUpper: s.state.position.tickUpper } : null };
};
// Second benchmark: the same pre-crash vault (idle tokens + the same position) left alone, with no stop.
// This is what the stop is for; "vs holding" alone hides it, because holding never bought on the way down.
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
const summary = {
  network: net.name, chainId: net.chainId, vault: w.vault, pool: w.pool, vaultLink: addressLink(net, w.vault), poolLink: addressLink(net, w.pool),
  beforeStress: beforeStress && view(beforeStress), end: view(end), noStopUsd: noStop,
  txCount: tx.log.length, gasUsed: tx.gas, ownerHskSpent: formatEther(gas0 - gas1),
  txs: tx.log.map((r) => ({ label: r.label, link: r.link, gasUsed: r.gasUsed, role: r.role })),
};
save('summary.json', summary);
console.log('\n3. Result');
if (beforeStress) console.log(`  before the crash: value $${beforeStress.navUsd.toFixed(2)} vs hold $${beforeStress.holdUsd.toFixed(2)} (${beforeStress.vsHoldPct.toFixed(2)}%), fees $${beforeStress.feesUsd.toFixed(2)}`);
console.log(`  vault now holds ${summary.end.idleHsk.toFixed(1)} dHSK + ${summary.end.idleUsd.toFixed(2)} dUSDT${summary.end.position ? ' and a position' : ', no position'}`);
console.log(`  after the crash:  value $${end.navUsd.toFixed(2)} vs hold $${end.holdUsd.toFixed(2)} (${end.vsHoldPct.toFixed(2)}%), stopped=${end.state.stopped}`);
if (noStop !== null) console.log(`  same position with no stop: $${noStop.toFixed(2)}; the stop kept $${(end.navUsd - noStop).toFixed(2)} (${(((end.navUsd - noStop) / noStop) * 100).toFixed(2)}%)`);
console.log(`  ${tx.log.length} transactions, ${tx.gas} gas, ${formatEther(gas0 - gas1)} HSK spent by the owner key (incl. gas sent to the other roles)`);
console.log(`  vault ${summary.vaultLink}\n  ledger ${runDir}/ledger.jsonl`);
process.exit(0);
