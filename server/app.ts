// The desk's HTTP surface, apart from its wiring so it can be tested with a stub signer.
// The server holds the owner key, so every request is treated as untrusted until it proves otherwise:
//  - Host must be this loopback listener (defeats DNS rebinding);
//  - a session exists only after the operator opens the one-time login link the server writes to a
//    0600 file on this machine; the session cookie is HttpOnly and SameSite=Strict;
//  - every write must also carry a same-origin Origin, a JSON content type and the session's CSRF token
//    in a header, which a page on another origin can neither read nor set;
//  - an on-chain confirmation names the exact pending action (id + digest), which Chat binds to the session.
// A request that fails any check is refused before chat or the signer is reached.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Chat } from '../src/chat.js';
import { CodedError, errorCode } from '../src/errors.js';

export interface DeskApi {
  state(session: string): Promise<unknown>;
  chat(session: string, text: string): Promise<unknown>;
  confirm(session: string, id: string, digest: string): Promise<unknown>;
  cancel(session: string, id: string): Promise<unknown>;
}

/// The desk's chat behind the HTTP surface. `exclusive` serialises everything that may sign with the loop's ticks.
export function chatApi(chat: Chat, o: { state(session: string): Promise<unknown>; fair(): number; exclusive<T>(f: () => Promise<T>): Promise<T> }): DeskApi {
  return {
    state: (sid) => o.state(sid),
    chat: (sid, text) => o.exclusive(() => chat.handle(sid, text, o.fair())),
    confirm: async (sid, id, digest) => {
      const txs = await o.exclusive(() => chat.confirm(sid, id, digest));
      return { txs: txs.map((t) => ({ label: t.label, link: t.link })) };
    },
    cancel: async (sid, id) => { chat.cancel(sid, id); return { ok: true }; },
  };
}

export interface AppOptions {
  port: number;
  page: () => string;
  /// called with each new one-time login link (the caller writes it where only the operator can read it)
  onLoginLink: (url: string) => void;
}

const MAX_BODY = 10_000;
const token = () => randomBytes(32).toString('base64url');
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

class Refused extends Error { constructor(public status: number, public code: string) { super(code); } }

export function createApp(api: DeskApi, o: AppOptions) {
  const hosts = [`127.0.0.1:${o.port}`, `localhost:${o.port}`];
  const origins = hosts.map((h) => `http://${h}`);
  const sessions = new Map<string, { csrf: string }>(); // session id -> CSRF token
  let login = token();
  const newLogin = () => { login = token(); o.onLoginLink(`http://127.0.0.1:${o.port}/login?t=${login}`); };
  newLogin();

  function cookie(req: IncomingMessage, name: string): string | undefined {
    for (const part of (req.headers.cookie ?? '').split(';')) {
      const [k, ...v] = part.trim().split('=');
      if (k === name) return v.join('=');
    }
    return undefined;
  }

  function session(req: IncomingMessage): { sid: string; csrf: string } {
    const sid = cookie(req, 'ballast_sid');
    const s = sid ? sessions.get(sid) : undefined;
    if (!sid || !s) throw new Refused(401, 'no_session');
    return { sid, csrf: s.csrf };
  }

  /// Every check a write must pass, in order, before its body is even read.
  function writeGuard(req: IncomingMessage): string {
    const origin = req.headers.origin;
    if (!origin || !origins.includes(origin)) throw new Refused(403, 'bad_origin');
    if (!/^application\/json(;|$)/i.test(req.headers['content-type'] ?? '')) throw new Refused(415, 'json_only');
    const s = session(req);
    const sent = req.headers['x-csrf-token'];
    if (typeof sent !== 'string' || !same(sent, s.csrf)) throw new Refused(403, 'bad_csrf');
    return s.sid;
  }

  async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
    let b = '';
    for await (const ch of req) { b += ch; if (b.length > MAX_BODY) throw new Refused(413, 'body_too_large'); }
    let j: unknown;
    try { j = JSON.parse(b); } catch { throw new Refused(400, 'bad_json'); }
    if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Refused(400, 'bad_json');
    return j as Record<string, unknown>;
  }
  const str = (j: Record<string, unknown>, k: string, max: number) => {
    const v = j[k];
    if (typeof v !== 'string' || !v.trim() || v.length > max) throw new Refused(400, `bad_${k}`);
    return v;
  };

  function send(res: ServerResponse, code: number, data: unknown, type = 'application/json', extra: Record<string, string> = {}) {
    res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'", ...extra });
    res.end(type === 'application/json' ? JSON.stringify(data, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)) : (data as string));
  }

  async function handler(req: IncomingMessage, res: ServerResponse) {
    try {
      if (!hosts.includes(req.headers.host ?? '')) throw new Refused(421, 'bad_host');
      const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) return send(res, 200, o.page(), 'text/html; charset=utf-8');
      if (req.method === 'GET' && url.pathname === '/login') {
        const t = url.searchParams.get('t') ?? '';
        if (!same(t, login)) throw new Refused(403, 'bad_login');
        newLogin(); // one use only
        const sid = token();
        sessions.set(sid, { csrf: token() });
        return send(res, 303, '', 'text/plain', { location: '/', 'set-cookie': `ballast_sid=${sid}; HttpOnly; SameSite=Strict; Path=/` });
      }
      if (req.method === 'GET' && url.pathname === '/api/session') return send(res, 200, { csrf: session(req).csrf });
      if (req.method === 'GET' && url.pathname === '/api/state') return send(res, 200, await api.state(session(req).sid));
      if (req.method === 'POST' && ['/api/chat', '/api/confirm', '/api/cancel'].includes(url.pathname)) {
        const sid = writeGuard(req);
        const j = await body(req);
        if (url.pathname === '/api/chat') return send(res, 200, await api.chat(sid, str(j, 'text', 500)));
        if (url.pathname === '/api/confirm') return send(res, 200, await api.confirm(sid, str(j, 'id', 64), str(j, 'digest', 128)));
        return send(res, 200, await api.cancel(sid, str(j, 'id', 64)));
      }
      throw new Refused(404, 'not_found');
    } catch (e) {
      if (e instanceof Refused) return send(res, e.status, { error: e.code });
      if (e instanceof CodedError) return send(res, 409, { error: e.code });
      send(res, 500, { error: errorCode(e) });
    }
  }
  return { handler, sessionCount: () => sessions.size };
}
