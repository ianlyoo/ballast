// BallastVault against the real HSKSwap V3 contracts on a fork of HSK testnet (chain 133):
// a fresh pool through the real factory/position manager, positions minted and collected by the real
// NonfungiblePositionManager, swaps through the real SwapRouter02. The two-step exit and the reconciled
// accounting are in gate1.test.ts.
// Run: npx hardhat node (forks testnet) in one shell, then `npm test`.
import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { parseEventLogs, parseUnits, type Address } from 'viem';
import { erc20Abi, npmAbi, poolAbi, vaultArtifact } from '../src/abi.js';
import { Desk } from '../src/desk.js';
import { Ledger } from '../src/ledger.js';
import { ReplayFeed } from '../src/market.js';
import { DEFAULT_SETTINGS, type Mandate } from '../src/policy.js';
import { DEMO_DEFAULTS, Tx, deployDemo, ownerDeposit, takerMoveTo, takerRoundTrip, type World } from '../src/setup.js';
import { addrOf, forkClients, reverts, warp } from './helpers.js';
import { runKeeper } from '../src/keeper.js';

const c = await forkClients();
const tx = new Tx(c, true);
const V = vaultArtifact().abi;
const FAIR = 0.08;
let w: World;
let m: Mandate;

const read = <T>(address: Address, abi: any, functionName: string, args: unknown[] = []) => c.pub.readContract({ address, abi, functionName, args }) as Promise<T>;
const sim = async (role: 'owner' | 'agent' | 'keeper' | 'taker', functionName: string, args: unknown[] = []) =>
  c.pub.simulateContract({ address: w.vault, abi: V, functionName, args, account: await c.account(role) });
const noop = (o: Partial<Record<string, unknown>> = {}) => ({
  closeCurrent: false, swapAmountIn: 0n, zeroForOne: false, swapLimitTick: 0, swapMinOut: 0n, mintNew: false,
  tickLower: 0, tickUpper: 0, amount0Desired: 0n, amount1Desired: 0n, amount0Min: 0n, amount1Min: 0n, noteHash: `0x${'00'.repeat(32)}`, ...o,
});
const usdPerHsk = async () => {
  const s = await read<readonly [bigint, number]>(w.pool, poolAbi, 'slot0');
  const p = 1.0001 ** s[1] * 10 ** (w.dec0 - w.dec1);
  return w.hskIsToken0 ? p : 1 / p;
};
function desk(path: number[]) {
  return new Desk(c, { vault: w.vault, hskIsToken0: w.hskIsToken0 },
    new ReplayFeed(path.map((price) => ({ price }))), new Ledger('/tmp/ballast-test-ledger.jsonl'), { ...DEFAULT_SETTINGS }, tx);
}

describe('BallastVault on an HSK testnet fork', () => {
  before(async () => {
    w = await deployDemo(c, tx, DEMO_DEFAULTS(FAIR));
    m = (await read<any>(w.vault, V, 'getMandate')) as Mandate;
    await warp(c, 120); // let the pool's TWAP cover the window
  });

  it('mock pair in mainnet order (WHSK token0, 18/6 decimals); pool opens 5% under the exchange price', async () => {
    assert.equal(w.hskIsToken0, true);
    assert.deepEqual([w.dec0, w.dec1], [18, 6]);
    const p = await usdPerHsk();
    assert.ok(Math.abs(p / (FAIR * 0.95) - 1) < 0.001, `pool ${p}`);
  });

  it('only the agent may rebalance, and the agent can never withdraw', async () => {
    await reverts(sim('taker', 'rebalance', [noop()]), 'NotAgent');
    await reverts(sim('agent', 'withdraw', [w.hsk, await addrOf(c, 'agent'), 1n]), 'NotOwner');
    await reverts(sim('agent', 'setMandate', [m]), 'NotOwner');
    await reverts(sim('agent', 'setAgent', [await addrOf(c, 'agent')]), 'NotOwner');
  });

  it('enforces the mandate: swap caps, swap distance from TWAP, range width, stop band, position caps', async () => {
    const twap = await read<number>(w.vault, V, 'twapTick');
    await reverts(sim('agent', 'rebalance', [noop({ swapAmountIn: m.maxSwapIn0 + 1n, zeroForOne: true, swapLimitTick: twap - 10 })]), 'SwapTooLarge');
    await reverts(sim('agent', 'rebalance', [noop({ swapAmountIn: 1n, zeroForOne: true, swapLimitTick: twap - m.maxSwapMove - 1 })]), 'SwapMoveTooFar');
    const lo = Math.ceil(twap / 60) * 60;
    await reverts(sim('agent', 'rebalance', [noop({ mintNew: true, tickLower: lo, tickUpper: lo + 60 })]), 'BadRange');
    await reverts(sim('agent', 'rebalance', [noop({ mintNew: true, tickLower: lo - 1980, tickUpper: lo + 60 })]), 'BadRange');
    await reverts(sim('agent', 'rebalance', [noop({ mintNew: true, tickLower: Math.floor(m.stopLower / 60) * 60 - 60, tickUpper: Math.floor(m.stopLower / 60) * 60 + 600 })]), 'OutsideStopBand');
    await reverts(sim('agent', 'rebalance', [noop({ mintNew: true, tickLower: lo - 300, tickUpper: lo + 300, amount0Desired: m.maxAmount0 + 1n })]), 'AmountTooLarge');
  });

  it('first tick: one inventory trade toward the exchange price, then a quote around it (real NPM mint)', async () => {
    const d = desk([FAIR]);
    const { action, entry } = await d.tick();
    assert.equal(action.kind, 'rebalance');
    assert.ok(action.kind === 'rebalance' && action.swap && action.mint);
    const p = await usdPerHsk();
    assert.ok(Math.abs(p / FAIR - 1) < 0.004, `pool after the inventory trade ${p}`);
    const id = await read<bigint>(w.vault, V, 'tokenId');
    assert.ok(id > 0n);
    const pos = await read<any>(c.net.positionManager, npmAbi, 'positions', [id]);
    assert.ok(pos[7] > 0n, 'liquidity');
    const ownerOfAbi = [{ type: 'function', name: 'ownerOf', stateMutability: 'view', inputs: [{ type: 'uint256' }], outputs: [{ type: 'address' }] }] as const;
    assert.equal((await read<Address>(c.net.positionManager, ownerOfAbi, 'ownerOf', [id])).toLowerCase(), w.vault.toLowerCase());
    assert.equal(entry.txs?.length, 1);
  });

  it('frequency cap: a second move inside minInterval reverts TooSoon', async () => {
    await reverts(sim('agent', 'rebalance', [noop()]), 'TooSoon');
  });

  it('earns fees from two-way flow and books them separately from principal on close', async () => {
    for (let i = 0; i < 4; i++) await takerRoundTrip(c, tx, w, parseUnits('150', 6), `flow ${i}`);
    const d = desk([FAIR]);
    const snap = await d.snapshot(FAIR, 0.002);
    assert.ok(snap.feesUsd > 0.5, `fees owed ${snap.feesUsd}`);
    await warp(c, 61);
    const id = await read<bigint>(w.vault, V, 'tokenId');
    await reverts(sim('owner', 'ownerClose', [id + 1n]), 'PositionChanged'); // a close previewed against another position
    const h = await (await c.wallet('owner')).writeContract({ address: w.vault, abi: V, functionName: 'ownerClose', args: [id] } as any);
    const rc = await c.pub.waitForTransactionReceipt({ hash: h });
    const ev = parseEventLogs({ abi: V, logs: rc.logs, eventName: 'PositionClosed' })[0] as any;
    assert.equal(ev.args.tokenId, id);
    assert.ok(ev.args.fees0 + ev.args.fees1 > 0n);
    assert.ok(ev.args.principal0 + ev.args.principal1 > 0n);
    assert.equal(await read<bigint>(w.vault, V, 'tokenId'), 0n);
    assert.ok((await read<bigint>(w.vault, V, 'feesEarned0')) + (await read<bigint>(w.vault, V, 'feesEarned1')) > 0n);
  });

  it('re-quotes after close; TWAP guard refuses to act right after a price spike', async () => {
    await warp(c, 61);
    const d = desk([FAIR]);
    const r = await d.tick();
    assert.equal(r.action.kind, 'rebalance');
    await warp(c, 61);
    await takerMoveTo(c, tx, w, FAIR * 1.1, 'spike +10%');
    await reverts(sim('agent', 'rebalance', [noop()]), 'PriceManipulated');
    const r2 = await desk([FAIR * 1.1]).tick(); // the policy sees the same gap and holds
    assert.equal(r2.action.kind, 'hold');
    await takerMoveTo(c, tx, w, FAIR, 'back to fair');
  });

  it('owner pause stops the agent; resume lets it act again', async () => {
    await (await c.wallet('owner')).writeContract({ address: w.vault, abi: V, functionName: 'setPaused', args: [true] } as any);
    await reverts(sim('agent', 'logDecision', [`0x${'11'.repeat(32)}`]), 'IsPaused');
    await (await c.wallet('owner')).writeContract({ address: w.vault, abi: V, functionName: 'setPaused', args: [false] } as any);
    await sim('agent', 'logDecision', [`0x${'11'.repeat(32)}`]);
  });

  it('stop-out: refused inside the band; after a crash anyone (a keeper) can close and exit to USDT', async () => {
    await warp(c, 120);
    await reverts(sim('keeper', 'stopOut'), 'InsideStopBand');
    await takerMoveTo(c, tx, w, FAIR * 0.84, 'crash -16%');
    await warp(c, 120); // TWAP catches up, now below the -12% stop line
    const h = await (await c.wallet('keeper')).writeContract({ address: w.vault, abi: V, functionName: 'stopOut', args: [] } as any);
    const rc = await c.pub.waitForTransactionReceipt({ hash: h });
    assert.equal(rc.status, 'success');
    const ev = parseEventLogs({ abi: V, logs: rc.logs, eventName: 'StoppedOut' })[0] as any;
    assert.equal(ev.args.byBand, true);
    assert.equal(await read<boolean>(w.vault, V, 'stopped'), true);
    assert.equal(await read<bigint>(w.vault, V, 'tokenId'), 0n);
    // it sells mWHSK for mUSDT, but only down to maxSwapMove below the TWAP (the rest stays as mWHSK)
    const sw = parseEventLogs({ abi: V, logs: rc.logs, eventName: 'Swapped' })[0] as any;
    assert.ok(sw, 'a sale happened');
    assert.equal(sw.args.zeroForOne, w.hskIsToken0, 'sold mWHSK, not mUSDT');
    assert.ok(sw.args.amountOut > 0n);
    await reverts(sim('agent', 'logDecision', [`0x${'22'.repeat(32)}`]), 'IsStopped');
    await reverts(sim('keeper', 'stopOut'), 'NothingToSell'); // the sale already ran to its bound
  });

  it('staged unwind: once the TWAP follows the price lower, anyone may sell the rest within the bound', async () => {
    const left = await read<bigint>(w.hsk, erc20Abi, 'balanceOf', [w.vault]);
    await takerMoveTo(c, tx, w, FAIR * 0.8, 'crash further -20%');
    await warp(c, 120);
    const lines: string[] = [];
    const k = await runKeeper(c, tx, w.vault, { intervalMs: 0, rounds: 2, log: (l) => lines.push(l) }); // the standing keeper loop (scripts/keeper.ts)
    assert.equal(k.fired, 1, lines.join(' | '));
    assert.match(lines[1], /no action \(stopped; nothing left to sell within the bound\)/);
    const now = await read<bigint>(w.hsk, erc20Abi, 'balanceOf', [w.vault]);
    assert.ok(left === 0n || now < left, `sold more: ${left} -> ${now}`);
  });

  it('a resume names the stop it lifts (a stale one is refused); a band change writes only the band', async () => {
    const owner = async (functionName: string, args: unknown[] = []) => tx.send('owner', functionName, { address: w.vault, abi: V, functionName, args });
    const n = await read<number>(w.vault, V, 'stopCount');
    assert.equal(n, 1, 'one stop so far: the staged sales while stopped did not count again');
    await reverts(sim('owner', 'resume', [n - 1]), 'StaleStop'); // a resume previewed before the latest stop
    await reverts(sim('agent', 'setStopBand', [0, 60]), 'NotOwner');
    await reverts(sim('owner', 'setStopBand', [60, 60]), 'BadMandate');
    const before = (await read<any>(w.vault, V, 'getMandate')) as Mandate;
    await owner('setStopBand', [before.stopLower - 60, before.stopUpper + 60]);
    const after = (await read<any>(w.vault, V, 'getMandate')) as Mandate;
    assert.deepEqual([after.stopLower, after.stopUpper], [before.stopLower - 60, before.stopUpper + 60]);
    assert.deepEqual({ ...after, stopLower: 0, stopUpper: 0 }, { ...before, stopLower: 0, stopUpper: 0 }, 'every other limit unchanged');
    await owner('setStopBand', [before.stopLower, before.stopUpper]);
  });

  it('stop-out pulls an open position even when the spot has crashed past the sell limit (closes, sells nothing)', async () => {
    const owner = async (functionName: string, args: unknown[] = []) => tx.send('owner', functionName, { address: w.vault, abi: V, functionName, args });
    await owner('resume', [await read<number>(w.vault, V, 'stopCount')]);
    // arrange an open position: widen the band so a range around today's -20% price is allowed, mint, restore the band
    const band = (await read<any>(w.vault, V, 'getMandate')) as Mandate;
    await owner('setMandate', [{ ...band, stopLower: band.stopLower - 6000 }]);
    await warp(c, Number(band.minInterval) + 1);
    const twap = await read<number>(w.vault, V, 'twapTick');
    const mid = Math.floor(twap / w.spacing) * w.spacing;
    const [b0, b1] = [await read<bigint>(w.token0, erc20Abi, 'balanceOf', [w.vault]), await read<bigint>(w.token1, erc20Abi, 'balanceOf', [w.vault])];
    const min = (a: bigint, b: bigint) => (a < b ? a : b);
    await tx.send('agent', 'mint around the crashed price', { address: w.vault, abi: V, functionName: 'rebalance', args: [noop({
      mintNew: true, tickLower: mid - 10 * w.spacing, tickUpper: mid + 10 * w.spacing,
      amount0Desired: min(b0, BigInt(band.maxAmount0)), amount1Desired: min(b1, BigInt(band.maxAmount1)) })] });
    await owner('setMandate', [band]);
    const id = await read<bigint>(w.vault, V, 'tokenId');
    assert.ok(id > 0n, 'precondition: a position is open');
    assert.ok((await read<any>(c.net.positionManager, npmAbi, 'positions', [id]))[7] > 0n, 'precondition: it holds liquidity');
    // the TWAP sits at -20%. Crash the spot to -40% in one go, past maxSwapMove below the TWAP:
    await takerMoveTo(c, tx, w, FAIR * 0.6, 'crash to -40%');
    await warp(c, 5);
    const h = await (await c.wallet('keeper')).writeContract({ address: w.vault, abi: V, functionName: 'stopOut', args: [] } as any);
    const rc = await c.pub.waitForTransactionReceipt({ hash: h });
    assert.equal(rc.status, 'success');
    const closed = parseEventLogs({ abi: V, logs: rc.logs, eventName: 'PositionClosed' })[0] as any;
    assert.ok(closed && closed.args.principal0 + closed.args.principal1 > 0n, 'the open position was pulled');
    assert.equal((await read<any>(c.net.positionManager, npmAbi, 'positions', [id]))[7], 0n, 'zero liquidity left');
    assert.equal(parseEventLogs({ abi: V, logs: rc.logs, eventName: 'Swapped' }).length, 0, 'nothing sold past the limit');
    assert.equal(await read<bigint>(w.vault, V, 'tokenId'), 0n);
    assert.equal(await read<boolean>(w.vault, V, 'stopped'), true);
    await reverts(sim('agent', 'rebalance', [noop({ mintNew: true, tickLower: mid - 600, tickUpper: mid + 600, amount0Desired: 1n, amount1Desired: 1n })]), 'IsStopped');
  });

  it('capital flows: a flat-price withdrawal or deposit moves neither benchmark; each flow keeps its own price', async () => {
    const d = desk([FAIR]);
    const owner = await addrOf(c, 'owner');
    const near = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 1e-9, `${what}: ${a} vs ${b}`);
    const before = await d.snapshot(FAIR);
    const out = (await read<bigint>(w.usd, erc20Abi, 'balanceOf', [w.vault])) / 2n;
    assert.ok(out > 0n);
    await tx.send('owner', 'withdraw half the USDT', { address: w.vault, abi: V, functionName: 'withdraw', args: [w.usd, owner, out] });
    const after = await d.snapshot(FAIR);
    near(before.navUsd - after.navUsd, Number(out) / 10 ** (w.hskIsToken0 ? w.dec1 : w.dec0), 'value left the vault');
    near(after.vsHoldUsd, before.vsHoldUsd, 'vs hold after withdrawal');
    near(after.vsCapitalUsd, before.vsCapitalUsd, 'vs capital after withdrawal');
    await ownerDeposit(tx, w.vault, w.usd, out, 'USDT');
    const back = await d.snapshot(FAIR);
    near(back.vsHoldUsd, before.vsHoldUsd, 'a deposit is not profit (hold)');
    near(back.vsCapitalUsd, before.vsCapitalUsd, 'a deposit is not profit (capital)');
    // once valued, a flow keeps its price: a later mark at another price values capital the same
    assert.ok(d.flows.record(back.counters, back.block!, FAIR, 0));
    const later = await d.snapshot(FAIR * 1.5);
    near(later.capitalUsd, back.capitalUsd, 'capital at the flow-time price');
    assert.ok(Math.abs(later.holdUsd - back.holdUsd) > 1, 'hold is at today\'s price');
    await reverts(sim('owner', 'deposit', [w.pool, 1n]), 'NotPoolToken');
  });

  it('owner withdraws everything', async () => {
    const owner = await addrOf(c, 'owner');
    for (const t of [w.hsk, w.usd]) {
      const bal = await read<bigint>(t, erc20Abi, 'balanceOf', [w.vault]);
      if (bal > 0n) await (await c.wallet('owner')).writeContract({ address: w.vault, abi: V, functionName: 'withdraw', args: [t, owner, bal] } as any);
      assert.equal(await read<bigint>(t, erc20Abi, 'balanceOf', [w.vault]), 0n);
    }
  });
});
