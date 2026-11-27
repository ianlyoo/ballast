// Ballast desk server: runs the agent loop against the live HSK price and serves the chat + dashboard.
// It loads the world (vault, pool, tokens) from a demo run and binds to 127.0.0.1 only: it holds the
// testnet owner key so the owner can confirm on-chain changes from the chat (a real deployment would ask
// the owner's own wallet to sign instead). Requests are checked in server/app.ts; to sign in, open the
// one-time link the server writes to .ballast/login-url (mode 0600; the console prints only the path).
//   company secret feed token-hsk-testnet-deployer mac-mini-gemini-api-free -- \
//     env BALLAST_NETWORK=testnet STDIN_SECRETS=seed,gemini INTENT_MODEL=gemini npx tsx server/index.ts
// WORLD picks the run directory (default: the newest runs/testnet-N). Before any key is loaded into the chat
// or the loop starts, the world's vault is read from the chain and must answer every function this code calls.
import { createServer } from 'node:http';
import { chmodSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { missingVaultFunctions } from '../src/abi.js';
import { Chat } from '../src/chat.js';
import { addressLink, networkFromEnv } from '../src/config.js';
import { Desk, type Snapshot } from '../src/desk.js';
import { parserFromEnv } from '../src/intent.js';
import { TxJournal } from '../src/journal.js';
import { Ledger } from '../src/ledger.js';
import { ageOf, isFresh, LiveFeed, ReplayFeed, type FairFeed } from '../src/market.js';
import { CodedError, errorCode } from '../src/errors.js';
import { DEFAULT_SETTINGS, inRange, type Mandate } from '../src/policy.js';
import { Tx, type World } from '../src/setup.js';
import { SettingsStore } from '../src/settings.js';
import { clients } from '../src/wallet.js';
import { chatApi, createApp } from './app.js';

const here = dirname(fileURLToPath(import.meta.url));
const newestTestnet = () => {
  const n = readdirSync('runs').map((d) => /^testnet-(\d+)$/.exec(d)?.[1]).filter(Boolean).map(Number).sort((a, b) => b - a)[0];
  if (n === undefined) throw new Error('no runs/testnet-N world: set WORLD');
  return `runs/testnet-${n}`;
};
const worldDir = process.env.WORLD ?? newestTestnet();
const w: World = JSON.parse(readFileSync(join(worldDir, 'world.json'), 'utf8'));
const net = networkFromEnv();
const c = clients(net);
const missing = missingVaultFunctions(await c.pub.getCode({ address: w.vault }));
if (missing.length) {
  console.error(`${worldDir}: the vault ${w.vault} on ${net.name} does not answer ${missing.join(', ')}; it was deployed by an earlier build. ` +
    'Deploy a world with this build (scripts/demo.ts) and point WORLD at it. Not starting.');
  process.exit(1);
}
// the run's own journal stays as it was (history); the server journals its own sends beside it
const tx = new Tx(c, false, new TxJournal(join(worldDir, 'desk-journal.jsonl'), [join(worldDir, 'journal.jsonl')]));
// the run's own record stays as it was; the server continues it in its own file
const ledger = new Ledger(process.env.LEDGER ?? join(worldDir, 'desk-ledger.jsonl'), [join(worldDir, 'ledger.jsonl')]);
let feed: FairFeed;
if (process.env.PATH_FILE) feed = ReplayFeed.fromFile(process.env.PATH_FILE);
else feed = new LiveFeed();
// the owner's settings for this vault, as last confirmed (by the run or by this server), before the first tick
const store = new SettingsStore(join(worldDir, 'settings.json'), net.chainId, w.vault);
const saved = store.load();
console.log(saved ? `settings restored from ${store.file}` : 'no saved settings for this vault: defaults');
const desk = new Desk(c, { vault: w.vault, hskIsToken0: w.hskIsToken0, flowsFile: join(worldDir, 'flows.jsonl') },
  feed, ledger, saved ?? { ...DEFAULT_SETTINGS }, tx, store);
// chat prices band changes and status at a quote fetched for the purpose (live); a replay has only its current step
const chat = new Chat(c, tx, desk, w, await parserFromEnv(),
  feed instanceof LiveFeed ? () => desk.quote() : async () => { if (!desk.lastQuote) throw new CodedError('feed:none'); return desk.lastQuote; });

let last: Snapshot | null = null;
let busy = false; // one on-chain actor at a time: the loop and the chat never send concurrently

async function exclusive<T>(f: () => Promise<T>): Promise<T> {
  while (busy) await new Promise((r) => setTimeout(r, 200));
  busy = true;
  try { return await f(); } finally { busy = false; }
}

async function loop() {
  try {
    await exclusive(async () => {
      const r = await desk.tick();
      console.log(`[tick] ${r.action.kind}: ${r.entry.reason}`);
    });
  } catch (e) {
    const code = errorCode(e); // a code only: upstream text can carry URLs, bodies or credentials
    ledger.add({ kind: 'error', reason: `Tick failed: ${code}.`, facts: { error: code } });
    console.error('[tick] error', code);
  }
  setTimeout(loop, desk.settings.intervalSec * 1000);
}

const usdRange = (lo: number, hi: number) => {
  const p = (t: number) => 1.0001 ** t * 10 ** (w.dec0 - w.dec1);
  return w.hskIsToken0 ? [p(lo), p(hi)] : [1 / p(hi), 1 / p(lo)];
};

async function state(session: string) {
  const base = { network: net.name, chainId: net.chainId, links: { vault: addressLink(net, w.vault), pool: addressLink(net, w.pool), explorer: net.explorer },
    vault: w.vault, pool: w.pool, agent: w.agent, settings: desk.settings, chatModel: chat.parser.model, pending: chat.pendingFor(session),
    log: ledger.all().slice(-60).reverse() };
  const q = desk.lastQuote;
  if (!q) return { ...base, noPrice: true }; // no mark without an exchange price; nothing is stamped as current
  // the mark carries the quote's own time and age; the page labels it stale past the limit
  last = await desk.snapshot(q.price, q.at);
  const s = last.state;
  const m = s.mandate as Mandate;
  const [stopLo, stopHi] = usdRange(m.stopLower, m.stopUpper);
  const pos = s.position ? usdRange(s.position.tickLower, s.position.tickUpper) : null;
  return {
    ...base,
    fair: s.fair, poolPrice: s.poolPrice, priceSource: q.source, priceAgeSec: Math.round(ageOf(q)), priceFresh: isFresh(q),
    priceAt: last.priceAt, navUsd: last.navUsd, principalUsd: last.principalUsd, feesUsd: last.feesUsd, gasUsd: last.gasUsd,
    capitalUsd: last.capitalUsd, holdUsd: last.holdUsd, vsHoldUsd: last.vsHoldUsd, vsHoldPct: last.vsHoldPct, vsCapitalUsd: last.vsCapitalUsd,
    position: pos && { lo: pos[0], hi: pos[1], inRange: inRange(s.position, s.spotTick) },
    stopBand: { lo: stopLo, hi: stopHi },
    stopped: s.stopped, paused: s.paused,
    mandate: { minIntervalSec: m.minInterval, twapWindowSec: m.twapWindow, maxSpotTwapGapTicks: m.maxSpotTwapGap, maxSwapMoveTicks: m.maxSwapMove },
  };
}

const port = Number(process.env.PORT ?? 8787);
const home = process.env.BALLAST_HOME ?? '.ballast';
const loginFile = join(home, 'login-url');
mkdirSync(home, { recursive: true, mode: 0o700 });
const app = createApp(chatApi(chat, { state, exclusive }), {
  port,
  page: () => readFileSync(join(here, 'public', 'index.html'), 'utf8'),
  onLoginLink: (url) => { writeFileSync(loginFile, url + '\n', { mode: 0o600 }); chmodSync(loginFile, 0o600); },
});

createServer(app.handler).listen(port, '127.0.0.1', () => {
  console.log(`Ballast desk on ${net.name}: http://127.0.0.1:${port}  vault ${w.vault}`);
  console.log(`sign in with the one-time link in ${loginFile} (a new link is written after each use)`);
  if (process.env.NO_LOOP !== '1') loop();
});
