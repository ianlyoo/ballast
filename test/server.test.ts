// The owner-signing boundary, end to end over HTTP: the real server app and the real Chat, with a stub signer
// that records every send. No chain is needed. Untrusted requests must be refused before Chat parses them
// and before the signer is reached; a confirmation must name the exact action previewed in the same session.
import assert from 'node:assert/strict';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { chatApi, createApp } from '../server/app.js';
import { missingVaultFunctions } from '../src/abi.js';
import { completedWorld, recordCompletedWorld } from '../src/worlds.js';
import { Chat, PENDING_TTL_MS } from '../src/chat.js';
import { Desk } from '../src/desk.js';
import { SettingsStore } from '../src/settings.js';
import { RulesParser, type Parsed } from '../src/intent.js';
import { Ledger } from '../src/ledger.js';
import { replayQuote, type FairQuote } from '../src/market.js';
import { DEFAULT_SETTINGS, type Mandate } from '../src/policy.js';
import type { Tx, World } from '../src/setup.js';
import type { Clients } from '../src/wallet.js';

const W = {
  vault: '0x00000000000000000000000000000000000000a1', pool: '0x00000000000000000000000000000000000000b2',
  hsk: '0x00000000000000000000000000000000000000c3', usd: '0x00000000000000000000000000000000000000d4',
  owner: '0x00000000000000000000000000000000000000e5', hskIsToken0: true, dec0: 18, dec1: 6,
} as unknown as World;

class SpyParser extends RulesParser {
  calls = 0;
  override async parseChat(text: string): Promise<Parsed> { this.calls++; return super.parseChat(text); }
}

type Send = { role: string; fn: string; args: readonly unknown[] };

function harness(settingsFile = join(mkdtempSync(join(tmpdir(), 'ballast-set-')), 'settings.json')) {
  const sends: Send[] = [];
  let mandate: Mandate = { maxAmount0: 10n ** 24n, maxAmount1: 10n ** 12n, maxSwapIn0: 10n ** 24n, maxSwapIn1: 10n ** 12n, minWidth: 120, maxWidth: 2000,
    maxSpotTwapGap: 400, maxSwapMove: 800, stopLower: -27000, stopUpper: -24000, minInterval: 60, twapWindow: 60 };
  let now = Date.now();
  // the vault as the stub chain shows it
  const v = { paused: false, stopped: false, stopCount: 0, tokenId: 0n, bal: { [W.hsk]: 0n, [W.usd]: 0n } as Record<string, bigint>, position: null as null | { amount0: bigint; amount1: bigint; fees0: bigint; fees1: bigint } };
  const c = { net: { chainId: 133 }, pub: { readContract: async ({ functionName, address }: { functionName: string; address: string }) =>
    (functionName === 'getMandate' ? mandate : functionName === 'balanceOf' ? v.bal[address] : functionName in v ? (v as any)[functionName] : 0n) } } as unknown as Clients;
  // what the sender's recovery reports as stuck, and the cancellations confirmed to it
  const stuck: any[] = [], cancels: any[] = [];
  const tx = { stuck: async () => stuck.map((x) => ({ ...x })), cancelStuck: async (x: any) => { cancels.push(x); return { label: 'cancel', hash: '0x01', link: 'stub', gasUsed: 0n, gasWei: 0n, role: x.role }; },
    send: async (role: string, label: string, call: { functionName: string; args?: readonly unknown[]; notAfter?: number }) => {
    sends.push({ role, fn: call.functionName, args: call.args ?? [], ...(call.notAfter !== undefined ? { notAfter: call.notAfter } : {}) });
    return { label, hash: `0x${String(sends.length).padStart(64, '0')}`, link: 'stub', gasUsed: 0n, gasWei: 0n, role };
  } } as unknown as Tx;
  const store = new SettingsStore(settingsFile, 133, W.vault);
  // the real Desk (only its settings and ledger are used here; nothing reads the chain)
  const desk = new Desk(c, { vault: W.vault, hskIsToken0: true }, null as never,
    new Ledger(join(mkdtempSync(join(tmpdir(), 'ballast-srv-')), 'l.jsonl')), store.load() ?? { ...DEFAULT_SETTINGS }, tx, store);
  const parser = new SpyParser();
  let quote: FairQuote = replayQuote(0.08);
  const chat = new Chat(c, tx, desk, W, parser, async () => quote, () => now);
  return { sends, stuck, cancels, desk, parser, chat, settingsFile, v, setQuote: (q: FairQuote) => { quote = q; }, setMandate: (m: Partial<Mandate>) => { mandate = { ...mandate, ...m }; }, advance: (ms: number) => { now += ms; } };
}

type Res = { status: number; body: any; headers: Record<string, string | string[] | undefined> };

describe('desk server: owner-signing boundary', () => {
  let server: Server, port = 0, host = '';
  let h: ReturnType<typeof harness>;
  let loginUrl = '';

  function call(method: string, path: string, o: { headers?: Record<string, string>; body?: string } = {}): Promise<Res> {
    return new Promise((resolve, reject) => {
      const r = request({ host: '127.0.0.1', port, method, path, headers: { host, ...o.headers } }, (res) => {
        let b = '';
        res.on('data', (d) => (b += d));
        if (res.headers['set-cookie']) cookies.push(res.headers['set-cookie']);
        res.on('end', () => { let j: unknown = b; try { j = JSON.parse(b); } catch { /* not json */ } resolve({ status: res.statusCode ?? 0, body: j, headers: res.headers }); });
      });
      r.on('error', reject);
      r.end(o.body);
    });
  }
  const cookies: unknown[] = []; // every Set-Cookie any response ever carried
  const loginToken = (u = loginUrl) => /^#login=(.+)$/.exec(new URL(u).hash)![1];
  const json = { origin: '', 'content-type': 'application/json' };
  async function login(): Promise<{ sid: string }> {
    const r = await post('/api/login', { ...json, origin: `http://${host}` }, { token: loginToken() });
    assert.equal(r.status, 200);
    assert.match(r.body.session, /^[A-Za-z0-9_-]{43}$/);
    return { sid: r.body.session };
  }
  const bearer = (a: { sid: string }) => ({ authorization: `Bearer ${a.sid}` });
  const trusted = (a: { sid: string }) => ({ ...bearer(a), origin: `http://${host}`, 'content-type': 'application/json' });
  const post = (path: string, headers: Record<string, string>, data: unknown) => call('POST', path, { headers, body: JSON.stringify(data) });

  before(async () => {
    server = createServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port; host = `127.0.0.1:${port}`;
  });
  beforeEach(() => {
    h = harness();
    server.removeAllListeners('request');
    const app = createApp(chatApi(h.chat, { state: async (sid) => ({ pending: h.chat.pendingFor(sid) }), exclusive: (f) => f() }),
      { port, page: () => '<html></html>', onLoginLink: (u) => { loginUrl = u; } });
    server.on('request', app.handler);
  });
  after(() => new Promise<void>((r) => server.close(() => r())));
  after(() => assert.deepEqual(cookies, [], 'no response in this file ever set a cookie'));

  it('refuses every untrusted write before chat or the signer', async () => {
    const a = await login();
    const ok = trusted(a);
    const cases: [string, Record<string, string>, number, string][] = [
      ['no session', { origin: ok.origin, 'content-type': ok['content-type'] }, 401, 'no_session'],
      ['unknown session', { ...ok, authorization: `Bearer ${'A'.repeat(43)}` }, 401, 'no_session'],
      ['the session as a cookie (browsers send cookies to every port of a host)', { origin: ok.origin, 'content-type': ok['content-type'], cookie: `ballast_sid=${a.sid}; session=${a.sid}` }, 401, 'no_session'],
      ['foreign Host (DNS rebinding)', { ...ok, host: `evil.example:${port}` }, 421, 'bad_host'],
      ['foreign Origin', { ...ok, origin: 'http://evil.example' }, 403, 'bad_origin'],
      ['no Origin', { authorization: ok.authorization, 'content-type': ok['content-type'] }, 403, 'bad_origin'],
      ['Origin on another port', { ...ok, origin: `http://127.0.0.1:${port + 1}` }, 403, 'bad_origin'],
      ['form content type', { ...ok, 'content-type': 'text/plain' }, 415, 'json_only'],
    ];
    for (const [name, headers, status, code] of cases) {
      for (const [path, data] of [['/api/chat', { text: 'Pause' }], ['/api/confirm', { id: 'a', digest: 'b' }], ['/api/cancel', { id: 'a' }]] as const) {
        const r = await post(path, headers, data);
        assert.equal(r.status, status, `${name} ${path}`);
        assert.deepEqual(r.body, { error: code }, `${name} ${path}`);
      }
    }
    assert.equal(h.parser.calls, 0, 'chat never parsed an untrusted request');
    assert.equal(h.sends.length, 0, 'the signer was never reached');
    assert.equal(h.desk.ledger.all().length, 0);
    assert.equal((await call('GET', '/api/state')).status, 401, 'state needs a session');
    assert.equal((await call('GET', '/api/state', { headers: { cookie: `ballast_sid=${a.sid}` } })).status, 401, 'a cookie reads nothing either');
    assert.equal((await call('GET', '/api/state', { headers: { host: `evil.example:${port}`, ...bearer(a) } })).status, 421);
    assert.equal((await call('GET', '/api/state', { headers: bearer(a) })).status, 200);
  });

  it('the login link works once and only with its exact token, from this origin, and sets no cookie', async () => {
    const used = loginUrl;
    assert.match(used, new RegExp(`^http://127\\.0\\.0\\.1:${port}/#login=`), 'the token is in the fragment, which browsers never send');
    const foreign = await post('/api/login', { ...json, origin: `http://127.0.0.1:${port + 1}` }, { token: loginToken() });
    assert.deepEqual([foreign.status, foreign.body], [403, { error: 'bad_origin' }], 'another local port cannot redeem it');
    assert.equal(loginUrl, used, 'a refused attempt does not burn the link');
    const a = await login();
    assert.equal((await post('/api/login', { ...json, origin: `http://${host}` }, { token: loginToken(used) })).status, 403, 'a used link is refused');
    assert.equal((await post('/api/login', { ...json, origin: `http://${host}` }, { token: 'A'.repeat(43) })).status, 403);
    assert.notEqual(loginUrl, used, 'a fresh link was issued');
    assert.equal((await call('GET', '/api/state', { headers: bearer(a) })).status, 200);
  });

  it('a trusted session changes settings and previews an action without signing', async () => {
    const a = await login();
    const r = await post('/api/chat', trusted(a), { text: 'Use 40% of the funds' });
    assert.equal(r.status, 200);
    assert.equal(h.desk.settings.sizePct, 40);
    const p = await post('/api/chat', trusted(a), { text: 'Pause' });
    assert.match(p.body.pending.id, /^[0-9a-f]{32}$/);
    assert.match(p.body.pending.digest, /^[0-9a-f]{64}$/);
    assert.equal(h.sends.length, 0, 'a preview signs nothing');
  });

  it('a confirmation is bound to its session and its exact action, and runs once', async () => {
    const a = await login(), b = await login();
    const { pending } = (await post('/api/chat', trusted(a), { text: 'Pause' })).body;
    const other = await post('/api/confirm', trusted(b), { id: pending.id, digest: pending.digest });
    assert.deepEqual([other.status, other.body], [409, { error: 'no_pending' }], 'another session cannot confirm it');
    const wrong = await post('/api/confirm', trusted(a), { id: pending.id, digest: '0'.repeat(64) });
    assert.deepEqual([wrong.status, wrong.body], [409, { error: 'action_mismatch' }]);
    assert.equal(h.sends.length, 0);
    const okc = await post('/api/confirm', trusted(a), { id: pending.id, digest: pending.digest });
    assert.equal(okc.status, 200);
    assert.deepEqual(h.sends, [{ role: 'owner', fn: 'setPaused', args: [true] }]);
    const again = await post('/api/confirm', trusted(a), { id: pending.id, digest: pending.digest });
    assert.deepEqual([again.status, again.body], [409, { error: 'no_pending' }], 'single use');
    assert.equal(h.sends.length, 1);
  });

  it('a new preview replaces the old one, and an expired one is refused', async () => {
    const a = await login();
    const first = (await post('/api/chat', trusted(a), { text: 'Set my stop 8% below and 25% above' })).body.pending;
    const second = (await post('/api/chat', trusted(a), { text: 'Set my stop 5% below and 20% above' })).body.pending;
    assert.notEqual(first.digest, second.digest, 'the digest names the exact band');
    assert.equal((await post('/api/confirm', trusted(a), { id: first.id, digest: first.digest })).body.error, 'no_pending');
    h.advance(PENDING_TTL_MS + 1);
    assert.equal((await post('/api/confirm', trusted(a), { id: second.id, digest: second.digest })).body.error, 'expired');
    assert.equal(h.sends.length, 0);
  });

  it('cancel removes that exact action: it cannot be confirmed afterwards', async () => {
    const a = await login(), b = await login();
    const { pending } = (await post('/api/chat', trusted(a), { text: 'Pause' })).body;
    assert.equal((await post('/api/cancel', trusted(b), { id: pending.id })).body.error, 'no_pending', 'another session cannot cancel it');
    assert.equal((await call('GET', '/api/state', { headers: bearer(a) })).body.pending.id, pending.id);
    assert.deepEqual((await post('/api/cancel', trusted(a), { id: pending.id })).body, { ok: true });
    assert.equal((await call('GET', '/api/state', { headers: bearer(a) })).body.pending, null);
    assert.equal((await post('/api/confirm', trusted(a), { id: pending.id, digest: pending.digest })).body.error, 'no_pending');
    assert.equal(h.sends.length, 0);
  });

  it('a band change writes only the band, so a limit changed after the preview cannot be written back', async () => {
    const a = await login();
    const { pending } = (await post('/api/chat', trusted(a), { text: 'Set my stop 8% below and 25% above' })).body;
    assert.deepEqual(pending.calls.map((c: any) => [c.fn, c.args.length]), [['setStopBand', 2]], 'the preview names the exact call');
    h.setMandate({ maxAmount0: 1n }); // the owner tightened a limit elsewhere after the preview (even if mined first)
    const r = await post('/api/confirm', trusted(a), { id: pending.id, digest: pending.digest });
    assert.equal(r.status, 200);
    assert.deepEqual(h.sends.map((x) => x.fn), ['setStopBand']);
    assert.deepEqual(h.sends[0].args, pending.calls[0].args, 'exactly the previewed band, and nothing else');
  });

  it('a band preview lives only as long as the quote it was priced from', async () => {
    const a = await login();
    h.setQuote({ ...replayQuote(0.08), at: Math.floor(Date.now() / 1000) - 20 });
    const { pending } = (await post('/api/chat', trusted(a), { text: 'Set my stop 8% below and 25% above' })).body;
    assert.ok(pending.expiresAt <= Date.now() + 10_500, 'expires when its quote turns 30s old, not after five minutes');
    h.advance(11_000);
    assert.equal((await post('/api/confirm', trusted(a), { id: pending.id, digest: pending.digest })).body.error, 'expired');
    assert.equal(h.sends.length, 0);
    // confirmed in time, the send itself carries that expiry into signing (Tx checks it after preparing)
    h.setQuote({ ...replayQuote(0.08), at: Math.floor(Date.now() / 1000) + 11 - 20 });
    const again = (await post('/api/chat', trusted(a), { text: 'Set my stop 8% below and 25% above' })).body.pending;
    await post('/api/confirm', trusted(a), { id: again.id, digest: again.digest });
    assert.deepEqual(h.sends.map((x: any) => [x.fn, x.notAfter]), [['setStopBand', again.expiresAt]]);
  });

  it('resume names the stop it lifts: previewed calls are re-resolved at confirmation, and a newer stop needs a new preview', async () => {
    const a = await login();
    Object.assign(h.v, { paused: true, stopped: true, stopCount: 3 });
    const { pending } = (await post('/api/chat', trusted(a), { text: 'resume' })).body;
    assert.deepEqual(pending.calls.map((c: any) => [c.fn, c.args]), [['setPaused', [false]], ['resume', [3]]]);
    h.v.stopCount = 4; // stopped again (a keeper) after the preview
    const r = await post('/api/confirm', trusted(a), { id: pending.id, digest: pending.digest });
    assert.deepEqual([r.status, r.body], [409, { error: 'action_changed' }]);
    assert.equal(h.sends.length, 0);
    const again = (await post('/api/chat', trusted(a), { text: 'resume' })).body.pending;
    assert.equal((await post('/api/confirm', trusted(a), { id: again.id, digest: again.digest })).status, 200);
    assert.deepEqual(h.sends.map((x) => [x.fn, x.args]), [['setPaused', [false]], ['resume', [4]]]);
  });

  it('with a position open, withdraw previews pausing the agent and closing that position by its id, and sends exactly that', async () => {
    const a = await login();
    Object.assign(h.v, { tokenId: 7n, position: { amount0: 5n * 10n ** 18n, amount1: 300_000n, fees0: 10n ** 17n, fees1: 1_000n } });
    h.v.bal[W.hsk] = 10n ** 18n; h.v.bal[W.usd] = 2_000_000n;
    const { pending, reply } = (await post('/api/chat', trusted(a), { text: 'withdraw everything' })).body;
    assert.deepEqual(pending.calls.map((c: any) => [c.fn, ...c.args.map(String)]), [['setPaused', 'true'], ['ownerClose', '7']]);
    assert.match(reply, /position #7/);
    assert.equal((await post('/api/confirm', trusted(a), { id: pending.id, digest: pending.digest })).status, 200);
    assert.deepEqual(h.sends.map((x) => [x.fn, ...x.args.map(String)]), [['setPaused', 'true'], ['ownerClose', '7']]);
  });

  it('with no position, withdraw previews the exact idle balances and sends exactly them', async () => {
    const a = await login();
    Object.assign(h.v, { paused: true });
    h.v.bal[W.hsk] = 10n ** 18n; h.v.bal[W.usd] = 2_000_000n;
    const { pending } = (await post('/api/chat', trusted(a), { text: 'withdraw everything' })).body;
    const want = [['withdraw', W.hsk, W.owner, String(10n ** 18n)], ['withdraw', W.usd, W.owner, '2000000']];
    assert.deepEqual(pending.calls.map((c: any) => [c.fn, ...c.args.map(String)]), want);
    assert.equal((await post('/api/confirm', trusted(a), { id: pending.id, digest: pending.digest })).status, 200);
    assert.deepEqual(h.sends.map((x) => [x.fn, ...x.args.map(String)]), want);
  });

  it('the withdraw preview shows each amount exactly, from one base unit to above the safe-integer range', async () => {
    const a = await login();
    Object.assign(h.v, { paused: true });
    h.v.bal[W.hsk] = 123_456_789_012_345_678_901n; h.v.bal[W.usd] = 1n; // (Number() of the first loses its last digits)
    const { pending, reply } = (await post('/api/chat', trusted(a), { text: 'withdraw everything' })).body;
    assert.match(reply, /^Withdraw 123\.456789012345678901 WHSK and 0\.000001 USDT to /);
    assert.deepEqual(pending.calls.map((c: any) => String(c.args[2])), ['123456789012345678901', '1']);
    h.v.bal[W.hsk] = 0n; h.v.bal[W.usd] = 2_500_000n;
    assert.match((await post('/api/chat', trusted(a), { text: 'withdraw everything' })).body.reply, /^Withdraw 2\.5 USDT to /);
  });

  it('any input a withdraw preview read that differs at the confirmation refuses it, and nothing is sent', async () => {
    const a = await login();
    const pos = (id: bigint) => Object.assign(h.v, { tokenId: id, position: id ? { amount0: 10n ** 18n, amount1: 1n, fees0: 0n, fees1: 0n } : null });
    const refused = async (change: () => void) => {
      const { pending } = (await post('/api/chat', trusted(a), { text: 'withdraw everything' })).body;
      change();
      return (await post('/api/confirm', trusted(a), { id: pending.id, digest: pending.digest })).body.error;
    };
    pos(7n);
    assert.equal(await refused(() => pos(8n)), 'action_changed', 'the close was previewed for #7; the vault now holds #8');
    pos(7n);
    assert.equal(await refused(() => pos(0n)), 'action_changed', 'the position closed meanwhile');
    pos(0n); h.v.bal[W.hsk] = 10n ** 18n;
    assert.equal(await refused(() => { h.v.bal[W.hsk] += 1n; }), 'action_changed', 'more arrived than the preview shows');
    assert.equal(await refused(() => { h.v.bal[W.hsk] -= 2n; }), 'action_changed', 'less is there than the preview shows');
    assert.equal(h.sends.length, 0);
  });

  it('a band preview is refused if the band it was compared with changed (the summary says whether it loosens)', async () => {
    const a = await login();
    const { pending } = (await post('/api/chat', trusted(a), { text: 'Set my stop 8% below and 25% above' })).body;
    h.setMandate({ stopLower: -30000 });
    assert.equal((await post('/api/confirm', trusted(a), { id: pending.id, digest: pending.digest })).body.error, 'action_changed');
    assert.equal(h.sends.length, 0);
  });

  it('a stuck send is cancelled only after the owner confirms its sender, nonce and fee ceiling; a change in between refuses it', async () => {
    const a = await login();
    const one = { role: 'agent', from: '0x00000000000000000000000000000000000000f1', nonce: 5, label: 'pull liquidity (agent loss limit)', hashes: ['0x11'], maxFeePerGas: 4_000_000_000n, maxPriorityFeePerGas: 2_000_000_000n };
    assert.match((await post('/api/chat', trusted(a), { text: 'cancel the stuck transaction' })).body.reply, /Nothing is stuck/);
    h.stuck.push(one);
    const { pending, reply } = (await post('/api/chat', trusted(a), { text: 'cancel the stuck transaction' })).body;
    assert.deepEqual(pending.calls.map((c: any) => [c.fn, ...c.args.map(String)]), [['cancelStuck', 'agent', one.from, '5', '4000000000', '2000000000']]);
    assert.match(reply, /nonce 5.*21,000 gas × 4 gwei = 0\.000084 HSK, paid by that key/);
    assert.deepEqual(h.cancels, [], 'nothing before the confirmation');
    h.stuck[0] = { ...one, maxFeePerGas: 8_000_000_000n }; // another stuck send at that nonce, higher priced, since the preview
    assert.equal((await post('/api/confirm', trusted(a), { id: pending.id, digest: pending.digest })).body.error, 'action_changed');
    h.stuck[0] = one;
    const again = (await post('/api/chat', trusted(a), { text: 'cancel the stuck transaction' })).body.pending;
    assert.equal((await post('/api/confirm', trusted(a), { id: again.id, digest: again.digest })).status, 200);
    assert.deepEqual(h.cancels, [{ role: 'agent', from: one.from, nonce: 5, maxFeePerGas: 4_000_000_000n, maxPriorityFeePerGas: 2_000_000_000n }]);
    assert.deepEqual(h.sends, []);
  });

  it('settings confirmed in chat survive a restart (the 1% loss limit stays 1%)', async () => {
    const a = await login();
    assert.equal(h.desk.settings.lossLimitPct, 3);
    await post('/api/chat', trusted(a), { text: 'Set my loss limit to 1% against holding' });
    await post('/api/chat', trusted(a), { text: 'Use 40% of the funds' });
    const restarted = harness(h.settingsFile); // a new process on the same file
    assert.equal(restarted.desk.settings.lossLimitPct, 1);
    assert.equal(restarted.desk.settings.sizePct, 40);
    assert.equal(new SettingsStore(h.settingsFile, 177, W.vault).load(), null, 'another chain has its own settings');
    const bad = await post('/api/chat', trusted(a), { text: 'Set my loss limit to 50%' });
    assert.match(bad.body.reply, /Not changed/);
    assert.equal(harness(h.settingsFile).desk.settings.lossLimitPct, 1, 'a refused change is not saved');
  });

  it('a stop band is not priced from a stale exchange quote', async () => {
    const a = await login();
    h.setQuote({ ...replayQuote(0.08), at: Math.floor(Date.now() / 1000) - 120 });
    const r = await post('/api/chat', trusted(a), { text: 'Set my stop 8% below and 25% above' });
    assert.match(r.body.reply, /No exchange price newer than 30s/);
    assert.equal(r.body.pending, undefined, 'nothing to confirm');
    h.setQuote(replayQuote(0.08));
    assert.ok((await post('/api/chat', trusted(a), { text: 'Set my stop 8% below and 25% above' })).body.pending, 'fresh again: previewed');
  });

  it('a server failure answers with a code, never upstream text', async () => {
    const a = await login();
    h.chat.parser.parseChat = async () => { throw new Error('upstream said: https://rpc.example/?apikey=SHOULD-NOT-LEAK'); };
    const r = await post('/api/chat', trusted(a), { text: 'status' });
    assert.deepEqual([r.status, r.body], [500, { error: 'internal' }]);
  });
});

describe('server start: the world must match this build', () => {
  const fixture = (r: string) => JSON.parse(readFileSync(`test/fixtures/vault-code-${r}.json`, 'utf8')).code;
  it('a vault from this build answers every function; the published testnet-2 and testnet-3 vaults do not', () => {
    const built = JSON.parse(readFileSync('artifacts/contracts/BallastVault.sol/BallastVault.json', 'utf8')).deployedBytecode;
    assert.deepEqual(missingVaultFunctions(built), []);
    assert.ok(missingVaultFunctions(fixture('testnet-2')).includes('deposited0'), 'testnet-2 predates the capital counters');
    const t3 = missingVaultFunctions(fixture('testnet-3'));
    assert.ok(t3.includes('setStopBand') && t3.includes('stopCount'), `testnet-3 predates the band-only setter and the stop count (${t3})`);
    assert.deepEqual(missingVaultFunctions('0x'), missingVaultFunctions(undefined));
  });

  it('the default world is the last demo run that completed, whatever its directory is called', () => {
    const runs = mkdtempSync(join(tmpdir(), 'ballast-runs-'));
    assert.throws(() => completedWorld('testnet', runs), /no completed testnet demo run/);
    // an older numbered world, then a run under the demo's default timestamped name that completes
    recordCompletedWorld('testnet', join(runs, 'testnet-3'), '0x3', runs);
    recordCompletedWorld('testnet', join(runs, 'testnet-2026-12-01T03-00-00'), '0x4', runs);
    // a later run that stopped part-way records nothing; another network's record is its own
    recordCompletedWorld('fork', join(runs, 'fork-9'), '0xf', runs);
    assert.equal(completedWorld('testnet', runs), join(runs, 'testnet-2026-12-01T03-00-00'));
  });
});
