// BallastVault against the real HSKSwap V3 contracts on a fork of HSK testnet (chain 133):
// a fresh pool through the real factory/position manager, positions minted, collected and burned by the
// real NonfungiblePositionManager, swaps through the real SwapRouter02.
// Run: npx hardhat node (forks testnet) in one shell, then `npm test`.
import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { parseEventLogs, parseUnits, type Address } from 'viem';
import { erc20Abi, npmAbi, poolAbi, vaultArtifact } from '../src/abi.js';
import { Desk } from '../src/desk.js';
import { Ledger } from '../src/ledger.js';
import { ReplayFeed } from '../src/market.js';
import { RulesAdvisor } from '../src/advisor.js';
import { DEFAULT_SETTINGS, type Mandate } from '../src/policy.js';
import { DEMO_DEFAULTS, Tx, deployDemo, takerMoveTo, takerRoundTrip, type World } from '../src/setup.js';
import { addrOf, forkClients, revertTo, reverts, snapshot, warp } from './helpers.js';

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
  return new Desk(c, { vault: w.vault, hskIsToken0: w.hskIsToken0, start: { amount0: BigInt(w.start.amount0), amount1: BigInt(w.start.amount1) } },
    new ReplayFeed(path.map((price) => ({ price })), Array(30).fill(FAIR)), new Ledger('/tmp/ballast-test-ledger.jsonl'), new RulesAdvisor(), { ...DEFAULT_SETTINGS }, tx);
}

describe('BallastVault on an HSK testnet fork', () => {
  before(async () => {
    w = await deployDemo(c, tx, DEMO_DEFAULTS(FAIR));
    m = (await read<any>(w.vault, V, 'getMandate')) as Mandate;
    await warp(c, 120); // let the pool's TWAP cover the window
  });

  it('opens the pool stale, 5% under the exchange price', async () => {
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

  it('first tick: trades the stale pool back to fair, then quotes a range around it (real NPM mint)', async () => {
    const d = desk([FAIR]);
    const { action, entry } = await d.tick();
    assert.equal(action.kind, 'rebalance');
    assert.ok(action.kind === 'rebalance' && action.swap && action.mint);
    const p = await usdPerHsk();
    assert.ok(Math.abs(p / FAIR - 1) < 0.004, `pool after arbitrage ${p}`);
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
    const h = await (await c.wallet('owner')).writeContract({ address: w.vault, abi: V, functionName: 'ownerClose', args: [] } as any);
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

  it("agent's own stop (exitToBase): only the agent; closes, sells toward USDT, stops the vault", async () => {
    const snap = await snapshot(c);
    await reverts(sim('keeper', 'exitToBase', [`0x${'33'.repeat(32)}`]), 'NotAgent');
    const h = await (await c.wallet('agent')).writeContract({ address: w.vault, abi: V, functionName: 'exitToBase', args: [`0x${'33'.repeat(32)}`] } as any);
    const rc = await c.pub.waitForTransactionReceipt({ hash: h });
    const ev = parseEventLogs({ abi: V, logs: rc.logs, eventName: 'StoppedOut' })[0] as any;
    assert.equal(ev.args.byBand, false);
    assert.equal(await read<bigint>(w.vault, V, 'tokenId'), 0n);
    assert.equal(await read<boolean>(w.vault, V, 'stopped'), true);
    await revertTo(c, snap);
    assert.equal(await read<boolean>(w.vault, V, 'stopped'), false);
  });

  it('stop-out: refused inside the band; after a crash anyone (a keeper) can close and exit to USDT', async () => {
    await warp(c, 120);
    await reverts(sim('keeper', 'stopOut'), 'InsideStopBand');
    await takerMoveTo(c, tx, w, FAIR * 0.84, 'crash -16%');
    await warp(c, 120); // TWAP catches up, now below the -12% stop line
    const hskBefore = await read<bigint>(w.hsk, erc20Abi, 'balanceOf', [w.vault]);
    const h = await (await c.wallet('keeper')).writeContract({ address: w.vault, abi: V, functionName: 'stopOut', args: [] } as any);
    const rc = await c.pub.waitForTransactionReceipt({ hash: h });
    assert.equal(rc.status, 'success');
    const ev = parseEventLogs({ abi: V, logs: rc.logs, eventName: 'StoppedOut' })[0] as any;
    assert.equal(ev.args.byBand, true);
    assert.equal(await read<boolean>(w.vault, V, 'stopped'), true);
    assert.equal(await read<bigint>(w.vault, V, 'tokenId'), 0n);
    // it sells dHSK for dUSDT, but only down to maxSwapMove below the TWAP (the rest stays as dHSK)
    const sw = parseEventLogs({ abi: V, logs: rc.logs, eventName: 'Swapped' })[0] as any;
    assert.ok(sw, 'a sale happened');
    assert.equal(sw.args.zeroForOne, w.hskIsToken0, 'sold dHSK, not dUSDT');
    assert.ok(sw.args.amountOut > 0n);
    void hskBefore;
    await reverts(sim('agent', 'logDecision', [`0x${'22'.repeat(32)}`]), 'IsStopped');
    await reverts(sim('keeper', 'stopOut'), 'NothingToSell'); // the sale already ran to its bound
  });

  it('staged unwind: once the TWAP follows the price lower, anyone may sell the rest within the bound', async () => {
    const left = await read<bigint>(w.hsk, erc20Abi, 'balanceOf', [w.vault]);
    await takerMoveTo(c, tx, w, FAIR * 0.8, 'crash further -20%');
    await warp(c, 120);
    const h = await (await c.wallet('keeper')).writeContract({ address: w.vault, abi: V, functionName: 'stopOut', args: [] } as any);
    await c.pub.waitForTransactionReceipt({ hash: h });
    const now = await read<bigint>(w.hsk, erc20Abi, 'balanceOf', [w.vault]);
    assert.ok(left === 0n || now < left, `sold more: ${left} -> ${now}`);
  });

  it('stop-out still works when the spot has crashed past the sell limit (closes, sells nothing)', async () => {
    await (await c.wallet('owner')).writeContract({ address: w.vault, abi: V, functionName: 'resume', args: [] } as any);
    // the TWAP sits at -20%. Crash the spot to -40% in one go:
    await takerMoveTo(c, tx, w, FAIR * 0.6, 'crash to -40%');
    await warp(c, 5);
    const h = await (await c.wallet('keeper')).writeContract({ address: w.vault, abi: V, functionName: 'stopOut', args: [] } as any);
    const rc = await c.pub.waitForTransactionReceipt({ hash: h });
    assert.equal(rc.status, 'success');
    assert.equal(parseEventLogs({ abi: V, logs: rc.logs, eventName: 'Swapped' }).length, 0);
    assert.equal(await read<boolean>(w.vault, V, 'stopped'), true);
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
