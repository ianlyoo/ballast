// Ballast desk server: runs the agent loop against the live HSK price and serves the chat + dashboard.
// It loads the world (vault, pool, tokens) from a demo run and binds to 127.0.0.1 only: it holds the
// testnet owner key so the owner can confirm on-chain changes from the chat (a real deployment would ask
// the owner's own wallet to sign instead).
//   company secret feed token-hsk-testnet-deployer mac-mini-gemini-api-free -- \
//     env BALLAST_NETWORK=testnet STDIN_SECRETS=seed,gemini INTENT_MODEL=gemini WORLD=runs/testnet-2 npx tsx server/index.ts
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { Chat } from '../src/chat.js';
import { addressLink, networkFromEnv } from '../src/config.js';
import { Desk, type Snapshot } from '../src/desk.js';
import { parserFromEnv } from '../src/intent.js';
import { Ledger } from '../src/ledger.js';
import { LiveFeed, ReplayFeed, type FairFeed } from '../src/market.js';
import { DEFAULT_SETTINGS, type Mandate } from '../src/policy.js';
import { Tx, type World } from '../src/setup.js';
import { clients } from '../src/wallet.js';

const here = dirname(fileURLToPath(import.meta.url));
const worldDir = process.env.WORLD ?? 'runs/testnet-2';
const w: World = JSON.parse(readFileSync(join(worldDir, 'world.json'), 'utf8'));
const net = networkFromEnv();
const c = clients(net);
const tx = new Tx(c);
// the run's own record stays as it was; the server continues it in its own file
const ledger = new Ledger(process.env.LEDGER ?? join(worldDir, 'desk-ledger.jsonl'), [join(worldDir, 'ledger.jsonl')]);
let feed: FairFeed;
if (process.env.PATH_FILE) feed = ReplayFeed.fromFile(process.env.PATH_FILE);
else { const f = new LiveFeed(); await f.seedHistory(); feed = f; }
const desk = new Desk(c, { vault: w.vault, hskIsToken0: w.hskIsToken0, start: { amount0: BigInt(w.start.amount0), amount1: BigInt(w.start.amount1) }, startFair: w.startFair },
  feed, ledger, { ...DEFAULT_SETTINGS }, tx);
const chat = new Chat(c, tx, desk, w, await parserFromEnv());

let fair = w.startFair;
let last: Snapshot | null = null;
let pending: { id: number; summary: string } | null = null;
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
      fair = r.entry.nav?.fair ?? fair;
      console.log(`[tick] ${r.action.kind}: ${r.entry.reason}`);
    });
  } catch (e) {
    const err = e as { shortMessage?: string; details?: string; message: string };
    const reason = ([err.shortMessage, err.details].filter(Boolean).join(' — ') || err.message).slice(0, 400);
    ledger.add({ kind: 'error', reason });
    console.error('[tick] error', reason);
  }
  setTimeout(loop, desk.settings.intervalSec * 1000);
}

const usdRange = (lo: number, hi: number) => {
  const p = (t: number) => 1.0001 ** t * 10 ** (w.dec0 - w.dec1);
  return w.hskIsToken0 ? [p(lo), p(hi)] : [1 / p(hi), 1 / p(lo)];
};

async function state() {
  last = await desk.snapshot(fair, feed.sigma1m());
  const s = last.state;
  const m = s.mandate as Mandate;
  const [stopLo, stopHi] = usdRange(m.stopLower, m.stopUpper);
  const pos = s.position ? usdRange(s.position.tickLower, s.position.tickUpper) : null;
  return {
    network: net.name, chainId: net.chainId,
    links: { vault: addressLink(net, w.vault), pool: addressLink(net, w.pool), explorer: net.explorer },
    vault: w.vault, pool: w.pool, agent: w.agent,
    fair: s.fair, poolPrice: s.poolPrice,
    priceAt: last.priceAt, navUsd: last.navUsd, principalUsd: last.principalUsd, feesUsd: last.feesUsd, gasUsd: last.gasUsd,
    startUsd: last.startUsd, holdUsd: last.holdUsd, vsHoldUsd: last.vsHoldUsd, vsHoldPct: last.vsHoldPct, vsStartUsd: last.vsStartUsd,
    position: pos && { lo: pos[0], hi: pos[1], inRange: s.fair >= pos[0] && s.fair <= pos[1] },
    stopBand: { lo: stopLo, hi: stopHi },
    stopped: s.stopped, paused: s.paused, settings: desk.settings, chatModel: chat.parser.model,
    mandate: { minIntervalSec: m.minInterval, twapWindowSec: m.twapWindow, maxSpotTwapGapTicks: m.maxSpotTwapGap, maxSwapMoveTicks: m.maxSwapMove },
    pending,
    log: ledger.all().slice(-60).reverse(),
  };
}

async function body(req: IncomingMessage): Promise<any> {
  let b = '';
  for await (const ch of req) { b += ch; if (b.length > 10_000) throw new Error('body too large'); }
  return b ? JSON.parse(b) : {};
}

function send(res: ServerResponse, code: number, data: unknown, type = 'application/json') {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(data, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)) : (data as string));
}

createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) return send(res, 200, readFileSync(join(here, 'public', 'index.html'), 'utf8'), 'text/html; charset=utf-8');
    if (req.method === 'GET' && req.url === '/api/state') return send(res, 200, await state());
    if (req.method === 'POST' && req.url === '/api/chat') {
      const { text } = await body(req);
      if (typeof text !== 'string' || !text.trim()) return send(res, 400, { error: 'text required' });
      const r = await exclusive(() => chat.handle(text.slice(0, 500), fair));
      pending = r.pending ?? null;
      return send(res, 200, r);
    }
    if (req.method === 'POST' && req.url === '/api/confirm') {
      const { id } = await body(req);
      const txs = await exclusive(() => chat.confirm(Number(id)));
      pending = null;
      return send(res, 200, { txs: txs.map((t) => ({ label: t.label, link: t.link })) });
    }
    if (req.method === 'POST' && req.url === '/api/cancel') { pending = null; return send(res, 200, { ok: true }); }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, 500, { error: (e as Error).message.slice(0, 300) });
  }
}).listen(Number(process.env.PORT ?? 8787), '127.0.0.1', () => {
  console.log(`Ballast desk on ${net.name}: http://127.0.0.1:${process.env.PORT ?? 8787}  vault ${w.vault}`);
  if (process.env.NO_LOOP !== '1') loop();
});
