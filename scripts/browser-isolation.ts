// The desk's sign-in, checked in a real browser next to a harmless second service on the same loopback host.
// Browsers send a host's cookies to every port of it (RFC 6265 §8.5), so a session must not be a cookie. This
// starts the real server app and page (a stub desk behind them: nothing can sign), signs in through the
// one-time link, then visits a second local service on another port and records everything it receives,
// including a cross-origin attempt from its page to read the desk. Sends nothing to any chain.
//   CHROME=/path/to/chrome-headless-shell npx tsx scripts/browser-isolation.ts
import { spawn } from 'node:child_process';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp, type DeskApi } from '../server/app.js';

const chrome = process.env.CHROME;
if (!chrome) throw new Error('set CHROME to a Chromium or Chrome binary');

const listen = (s: ReturnType<typeof createServer>) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));

// the desk: the real app and page, a stub API that records who reached it
const reached: string[] = [];
const api: DeskApi = {
  state: async (sid) => { reached.push(`state:${sid.slice(0, 6)}`); return { noPrice: true, log: [] }; },
  chat: async () => { reached.push('chat'); return { reply: 'stub' }; },
  confirm: async () => { reached.push('confirm'); return { txs: [] }; },
  cancel: async () => { reached.push('cancel'); return { ok: true }; },
};
const desk = createServer();
const deskPort = await listen(desk);
let link = '';
const app = createApp(api, { port: deskPort, page: () => readFileSync('server/public/index.html', 'utf8'), onLoginLink: (u) => { link = u; } });
const deskSeen: { path: string; cookie?: string; authorization?: string; origin?: string }[] = [];
desk.on('request', (req: IncomingMessage, res) => {
  deskSeen.push({ path: req.url ?? '', cookie: req.headers.cookie, authorization: req.headers.authorization ? 'Bearer …' : undefined, origin: req.headers.origin });
  app.handler(req, res);
});

// the other local service: harmless, it only records what the browser hands it
const other = createServer((req, res) => {
  otherSeen.push({ path: req.url ?? '', cookie: req.headers.cookie, authorization: req.headers.authorization });
  if (req.url === '/report') { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => { attempt = JSON.parse(b); res.end('ok'); }); return; }
  res.setHeader('content-type', 'text/html');
  res.end(`<script>
    (async () => {
      const out = {};
      for (const [k, init] of [['plain', {}], ['withCredentials', { credentials: 'include' }]]) {
        try { const r = await fetch('http://127.0.0.1:${deskPort}/api/state', init); out[k] = 'status ' + r.status + ' ' + await r.text(); }
        catch (e) { out[k] = 'blocked: ' + e.name; }
      }
      out.cookieHere = document.cookie;
      await fetch('/report', { method: 'POST', body: JSON.stringify(out) });
    })();
  </script>`);
});
const otherSeen: { path: string; cookie?: string; authorization?: string }[] = [];
let attempt: Record<string, string> | null = null;
const otherPort = await listen(other);

// the browser, driven over the DevTools protocol
const profile = mkdtempSync(join(tmpdir(), 'ballast-browser-'));
const proc = spawn(chrome, ['--headless', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
const wsUrl = await new Promise<string>((resolve, reject) => {
  let err = '';
  proc.stderr!.on('data', (d) => { err += d; const m = /DevTools listening on (ws:\S+)/.exec(err); if (m) resolve(m[1]); });
  proc.on('exit', () => reject(new Error('browser exited')));
});
const browser = new WebSocket(wsUrl);
await new Promise((r) => browser.addEventListener('open', r, { once: true }));
let nextId = 0;
const waiting = new Map<number, (v: any) => void>();
browser.addEventListener('message', (ev) => { const m = JSON.parse(String(ev.data)); if (m.id && waiting.has(m.id)) { waiting.get(m.id)!(m); waiting.delete(m.id); } });
function cdp(method: string, params: object = {}, sessionId?: string): Promise<any> {
  const id = ++nextId;
  browser.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  return new Promise((r) => waiting.set(id, (m) => r(m.result ?? m)));
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
const go = async (url: string) => { await cdp('Page.navigate', { url }, sessionId); await sleep(1500); };
const evaluate = async (expr: string) => (await cdp('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sessionId)).result?.value;

// 1. sign in through the one-time link, as the operator would
await go(link);
const signedIn = {
  url: await evaluate('location.href'),
  sessionInTab: Boolean(await evaluate("sessionStorage.getItem('ballast_session')")),
  session: String(await evaluate("sessionStorage.getItem('ballast_session')")),
  cookieOnDesk: await evaluate('document.cookie'),
};
// 2. a control: a cookie this desk origin sets IS sent to the other port (the browser behaviour the review cites)
await evaluate("document.cookie = 'port_probe=1; path=/'");
// 3. the operator, in the same browser, visits the other local service
await go(`http://127.0.0.1:${otherPort}/`);
await sleep(1000);

proc.kill();
desk.close(); other.close();
browser.close();

const sessionCalls = reached.filter((r) => r.startsWith('state:')).length;
const result = {
  desk: `127.0.0.1:${deskPort}`, other: `127.0.0.1:${otherPort}`,
  signedIn: { ...signedIn, session: '(withheld)' }, deskCallsWithSession: sessionCalls,
  otherReceived: otherSeen.map((s) => ({ path: s.path, cookie: s.cookie ?? null, authorization: s.authorization ?? null })),
  crossOriginAttempt: attempt,
  deskRequestsFromOtherOrigin: deskSeen.filter((s) => s.origin === `http://127.0.0.1:${otherPort}`),
};
const checks = {
  'the link left the address bar': !/#login=/.test(signedIn.url),
  'signed in: the tab holds a session and the desk answered with it': signedIn.sessionInTab && sessionCalls > 0,
  'no cookie on the desk origin after sign-in': signedIn.cookieOnDesk === '',
  'control: the browser did carry a desk-origin cookie to the other port': otherSeen.some((s) => (s.cookie ?? '').includes('port_probe=1')),
  'the other service never received the session token': !JSON.stringify(otherSeen).includes(signedIn.session) && !JSON.stringify(attempt).includes(signedIn.session),
  'the other page could not read the desk state': !!attempt && Object.entries(attempt as Record<string, string>).filter(([k]) => k !== 'cookieHere').every(([, v]) => !/status 200/.test(String(v))),
};
console.log(JSON.stringify({ ...result, checks }, null, 2));
const out = process.env.OUT;
if (out) writeFileSync(out, JSON.stringify({ ranAt: new Date().toISOString(), browser: chrome.split('/').slice(-3).join('/'), ...result, checks }, null, 2) + '\n');
if (Object.values(checks).some((v) => !v)) { console.error('FAILED'); process.exit(1); }
console.log('all checks hold');
