// Failures become short codes, and a node failure is never mistaken for a contract refusal.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HttpRequestError, TimeoutError } from 'viem';
import { classify, CodedError } from '../src/errors.js';
import { Tx } from '../src/setup.js';
import type { Clients } from '../src/wallet.js';

describe('error codes', () => {
  it('RPC failures are rpc codes without the URL or body', () => {
    const e = new HttpRequestError({ url: 'https://rpc.example/?apikey=SHOULD-NOT-LEAK', status: 502, body: { secret: 'x' } });
    assert.deepEqual(classify(e), { kind: 'rpc', code: 'rpc:http_502' });
    assert.equal(classify(new TimeoutError({ body: {}, url: 'https://rpc.example/?k=1' })).code, 'rpc:timeout');
    assert.equal(classify(new Error('provider said: key=abc')).code, 'internal');
    assert.equal(classify(new CodedError('no_pending')).code, 'no_pending');
  });

  it('a deliberately refused order is not sent when the simulation failed for RPC reasons', async () => {
    let sent = 0;
    const c = {
      net: { chainId: 133 },
      account: async () => ({ address: '0x0000000000000000000000000000000000000001' }),
      wallet: async () => ({ writeContract: async () => { sent++; return '0x'; } }),
      pub: { simulateContract: async () => { throw new HttpRequestError({ url: 'https://rpc.example', status: 503 }); } },
    } as unknown as Clients;
    await assert.rejects(new Tx(c, true).refused('agent', 'narrow range', { address: '0x0000000000000000000000000000000000000002', abi: [], functionName: 'rebalance' }),
      (e) => e instanceof CodedError && e.code === 'rpc:http_503');
    assert.equal(sent, 0);
  });
});
