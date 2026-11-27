// Every intent is validated whole before anything is applied; a model answer that fails falls back to the rules.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GeminiParser, validateIntent } from '../src/intent.js';

const refused = (x: unknown) => assert.throws(() => validateIntent(x), (e: any) => e.code === 'intent_invalid', JSON.stringify(x));

describe('intent validation', () => {
  it('accepts each well-formed variant', () => {
    assert.deepEqual(validateIntent({ kind: 'settings', changes: { sizePct: 40, intervalSec: 300, risk: 'low', lossLimitPct: 1 } }).kind, 'settings');
    assert.deepEqual(validateIntent({ kind: 'stopBand', lowerPct: 8, upperPct: 25 }), { kind: 'stopBand', lowerPct: 8, upperPct: 25 });
    assert.deepEqual(validateIntent({ kind: 'assets', pair: 'weth/usdt' }), { kind: 'assets', pair: 'WETH/USDT' });
    for (const k of ['pause', 'resume', 'status', 'explain', 'withdraw', 'unstick', 'unknown']) assert.deepEqual(validateIntent({ kind: k }), { kind: k });
  });
  it('refuses wrong kinds, extra keys, bad enums, non-finite or fractional numbers', () => {
    refused(null); refused([]); refused({ kind: 'trade' }); refused({ kind: 'pause', amount: 1 });
    refused({ kind: 'settings', changes: {} });
    refused({ kind: 'settings', changes: { risk: 'yolo' } });
    refused({ kind: 'settings', changes: { sizePct: '40' } });
    refused({ kind: 'settings', changes: { sizePct: Number.NaN } });
    refused({ kind: 'settings', changes: { intervalSec: 1e12 } }, );
    refused({ kind: 'settings', changes: { intervalSec: 1.5 } });
    refused({ kind: 'settings', changes: { gasPrice: 1 } });
    refused({ kind: 'stopBand', lowerPct: 100, upperPct: 10 });
    refused({ kind: 'stopBand', lowerPct: 5 });
    refused({ kind: 'assets', pair: 'x'.repeat(40) });
  });
  it('a cached or fresh model answer that fails validation is not applied: the rules parse the text', async () => {
    const p = new GeminiParser('test-model', undefined);
    for (const [answer, note] of [['{"kind":"settings","changes":{"risk":"yolo","intervalSec":99999999999}}', 'intent_invalid'], ['not json', 'model_not_json'], ['{"kind":"withdraw","to":"0xabc"}', 'intent_invalid']]) {
      (p as any).ask = async () => answer;
      const r = await p.parseChat('Use 40% of the funds');
      assert.equal(r.by, 'rules');
      assert.equal(r.note, note);
      assert.deepEqual(r.intent, { kind: 'settings', changes: { sizePct: 40 } });
    }
    (p as any).ask = async () => '{"kind":"status"}';
    assert.deepEqual(await p.parseChat('how am I doing'), { intent: { kind: 'status' }, by: 'test-model' });
  });
});
