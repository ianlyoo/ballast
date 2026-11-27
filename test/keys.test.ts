// Keys come only through src/secrets.ts; upstream error text never reaches a log, a reply or the ledger.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { keccak256, toBytes } from 'viem';
import { clients, seedKeys } from '../src/wallet.js';
import { GeminiParser } from '../src/intent.js';
import { networkFromEnv } from '../src/config.js';

describe('keys and error text', () => {
  it('ignores a role key in the environment: with no seed on stdin there is no key at all', async () => {
    const planted = keccak256(toBytes('planted'));
    for (const r of ['OWNER', 'AGENT', 'KEEPER']) process.env[`${r}_KEY`] = planted;
    delete process.env.STDIN_SECRETS;
    process.env.BALLAST_NETWORK = 'fork';
    await assert.rejects(seedKeys('owner'), (e: any) => e.code === 'no_seed' && !String(e.message).includes(planted));
    await assert.rejects(clients(networkFromEnv()).account('agent'), (e: any) => e.code === 'no_seed');
    for (const r of ['OWNER', 'AGENT', 'KEEPER']) delete process.env[`${r}_KEY`];
  });

  it('a model HTTP error becomes a code; the response body is not kept', async () => {
    const body = 'echo of request with key=SENTINEL-NOT-A-REAL-KEY';
    const real = globalThis.fetch;
    globalThis.fetch = (async () => new Response(body, { status: 403 })) as typeof fetch;
    try {
      const p = await new GeminiParser('gemini-x', 'SENTINEL-NOT-A-REAL-KEY').parseChat('pause');
      assert.equal(p.by, 'rules');
      assert.deepEqual(p.intent, { kind: 'pause' });
      assert.equal(p.note, 'model:http_403');
      assert.ok(!JSON.stringify(p).includes('SENTINEL'));
    } finally { globalThis.fetch = real; }
  });

  it('no model key and no cached answer is a code, not a sentence', async () => {
    const p = await new GeminiParser('gemini-x', undefined).parseChat('pause');
    assert.equal(p.note, 'model:no_key');
  });
});
