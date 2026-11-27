// Gate 1: a fully reconciled exit, on a pinned fork of HSK testnet through the real HSKSwap position manager
// (0x73dE…20e8) and router. One fresh vault: the desk quotes (real mint), one real mainnet swap fills against
// it, an out-of-mandate order is refused, the agent pulls all liquidity (principal and fees reported apart)
// and sells to USDT, reopening stays blocked, and every token the vault holds is matched to receipts.
// Writes runs/gate1.json with the fork block and the replay command.
//   FORK_BLOCK=36282525 npx hardhat node --port 8545
//   RPC_URL=http://127.0.0.1:8545 npx tsx --test test/gate1.test.ts
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { before, describe, it } from 'node:test';
import { keccak256, parseAbiItem, parseEventLogs, toBytes, type Address, type Hex, type Log } from 'viem';
import { erc20Abi, npmAbi, poolAbi, vaultArtifact } from '../src/abi.js';
import { Desk, type Snapshot } from '../src/desk.js';
import { Ledger } from '../src/ledger.js';
import { ReplayFeed } from '../src/market.js';
import { DEFAULT_SETTINGS } from '../src/policy.js';
import { DEMO_DEFAULTS, Tx, deployDemo, takerReplay, type World } from '../src/setup.js';
import { agentGasOnChain, forkClients, reverts, warp } from './helpers.js';

const c = await forkClients();
const tx = new Tx(c, true);
const V = vaultArtifact().abi;
const FAIR = 0.08;
const NOTE: Hex = `0x${'47'.repeat(32)}`;
const transfer = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');
const tape = JSON.parse(readFileSync('demo/tape.json', 'utf8'));
let w: World;
let fromBlock: bigint;
let desk: Desk;
let beforePull: Snapshot;
let tokenId: bigint;
const report: Record<string, unknown> = {};

const read = <T>(address: Address, abi: any, functionName: string, args: unknown[] = []) => c.pub.readContract({ address, abi, functionName, args }) as Promise<T>;
const bal = (t: Address) => read<bigint>(t, erc20Abi, 'balanceOf', [w.vault]);
const sim = async (role: 'agent' | 'keeper', functionName: string, args: unknown[] = []) =>
  c.pub.simulateContract({ address: w.vault, abi: V, functionName, args, account: await c.account(role) });
async function agentSend(functionName: string, args: unknown[]) {
  const r = await tx.send('agent', functionName, { address: w.vault, abi: V, functionName, args });
  return c.pub.getTransactionReceipt({ hash: r.hash });
}

describe('Gate 1: reconciled exit on a pinned testnet fork', () => {
  before(async () => {
    fromBlock = (await c.pub.getBlockNumber()) + 1n;
    w = await deployDemo(c, tx, DEMO_DEFAULTS(FAIR));
    await warp(c, 120); // the new pool's TWAP needs one window of history
    desk = new Desk(c, { vault: w.vault, hskIsToken0: w.hskIsToken0 },
      new ReplayFeed([{ price: FAIR }, { price: FAIR }]), new Ledger(`/tmp/ballast-gate1-${Date.now()}.jsonl`), { ...DEFAULT_SETTINGS }, tx);
  });

  it('the desk quotes through the real position manager (one inventory trade, one mint)', async () => {
    const { action, entry } = await desk.tick();
    assert.equal(action.kind, 'rebalance');
    // the ledger keeps the exact note signed into the decision: its JSON, as stored, hashes to noteHash
    const stored = JSON.parse(readFileSync(desk.ledger.file, 'utf8').trim().split('\n').at(-1)!);
    assert.equal(keccak256(toBytes(JSON.stringify(stored.note))), stored.noteHash);
    assert.equal(stored.noteHash, entry.noteHash);
    const onChain = await agentGasOnChain(c, tx);
    assert.ok(onChain > 0n);
    assert.ok(Math.abs(entry.nav!.gasUsd - (Number(onChain) / 1e18) * FAIR) < 1e-12, 'the mark after the quote counts its own receipt');
    tokenId = await read<bigint>(w.vault, V, 'tokenId');
    assert.ok(tokenId > 0n);
  });

  it('one real mainnet swap fills against the quote and pays it a fee', async () => {
    const sw = tape.excerpt.swaps.find((s: any) => BigInt(s.amount1) > 0n); // a real buy of WHSK, at its real size
    await takerReplay(c, tx, w, sw);
    report.fill = { mainnetBlock: sw.block, mainnetTx: sw.link, usdtIn: Number(sw.amount1) / 1e6 };
    beforePull = await desk.snapshot(FAIR);
    assert.ok(beforePull.state.position!.fees0 + beforePull.state.position!.fees1 > 0n, 'fees owed after the fill');
  });

  it('an out-of-mandate order is refused on chain (range narrower than the mandate)', async () => {
    await warp(c, 61);
    const lo = Math.floor(beforePull.state.twapTick! / 60) * 60;
    const p = { closeCurrent: true, swapAmountIn: 0n, zeroForOne: false, swapLimitTick: 0, swapMinOut: 0n, mintNew: true, tickLower: lo, tickUpper: lo + 60,
      amount0Desired: 1n, amount1Desired: 1n, amount0Min: 0n, amount1Min: 0n, noteHash: NOTE };
    const r = await tx.refused('agent', 'narrow range', { address: w.vault, abi: V, functionName: 'rebalance', args: [p] });
    assert.equal(r.error, 'BadRange');
    assert.equal(await read<bigint>(w.vault, V, 'tokenId'), tokenId, 'the refused order changed nothing');
  });

  it('the desk\'s loss limit pulls with no TWAP readable; the pull returns principal and fees apart and leaves zero liquidity', async () => {
    await reverts(sim('keeper', 'pullLiquidity', [NOTE]), 'NotAgent');
    await reverts(sim('agent', 'exitSwap', [NOTE]), 'NotStopped'); // the sale comes only after the pull
    // neither the pull nor the desk's way to it reads an oracle: a TWAP window longer than the pool's history
    const m = await read<any>(w.vault, V, 'getMandate');
    const ownerSend = (args: unknown[]) => tx.send('owner', 'set mandate', { address: w.vault, abi: V, functionName: 'setMandate', args });
    await ownerSend([{ ...m, twapWindow: 30 * 86400 }]);
    await assert.rejects(read(w.vault, V, 'twapTick'), 'the window is past the pool history');
    // the desk's own tick, its loss limit set so that any position is past it (this drives the branch, not a market)
    const marks: Snapshot[] = [];
    const snapshot = desk.snapshot.bind(desk);
    desk.snapshot = async (...a) => { const s = await snapshot(...a); marks.push(s); return s; };
    desk.settings = { ...DEFAULT_SETTINGS, lossLimitPct: -100 };
    const { action, entry } = await desk.tick();
    desk.settings = { ...DEFAULT_SETTINGS };
    desk.snapshot = snapshot;
    assert.equal(action.kind, 'exit');
    assert.equal(marks[0].state.twapTick, null, 'the decision was made with no TWAP');
    assert.deepEqual(entry.txs!.map((t) => t.label), ['pull liquidity (agent loss limit)'], 'pulled; the sale, which needs the TWAP, was not sent');
    await ownerSend([m]);
    const mark = marks[0]; // the decision's mark, pinned to the block the pull executed on top of
    const rc = await c.pub.getTransactionReceipt({ hash: entry.txs![0].hash as Hex });
    assert.equal(rc.status, 'success');
    assert.equal(BigInt(mark.block!), rc.blockNumber - 1n);
    const ev = parseEventLogs({ abi: V, logs: rc.logs, eventName: 'PositionClosed' })[0] as any;
    // the fees booked are exactly what the position owed before the pull (simulated collect, same state)
    assert.equal(ev.args.fees0, beforePull.state.position!.fees0);
    assert.equal(ev.args.fees1, beforePull.state.position!.fees1);
    assert.ok(ev.args.principal0 + ev.args.principal1 > 0n);
    // the mark's principal and fees are what the position manager then paid out, to the unit (eth_call valuation)
    assert.deepEqual([ev.args.principal0, ev.args.principal1, ev.args.fees0, ev.args.fees1],
      [mark.state.position!.amount0, mark.state.position!.amount1, mark.state.position!.fees0, mark.state.position!.fees1]);
    const pos = await read<any>(c.net.positionManager, npmAbi, 'positions', [tokenId]);
    assert.equal(pos[7], 0n, 'zero liquidity left');
    assert.equal(pos[10] + pos[11], 0n, 'nothing left owed');
    assert.equal(await read<bigint>(w.vault, V, 'tokenId'), 0n);
    assert.equal(await read<boolean>(w.vault, V, 'stopped'), true);
    report.pull = { tx: rc.transactionHash, principal0: ev.args.principal0, principal1: ev.args.principal1, fees0: ev.args.fees0, fees1: ev.args.fees1 };
  });

  it('the exit swap sells the risk token for USDT within the TWAP bound', async () => {
    const before = await bal(w.hsk);
    assert.ok(before > 0n, 'precondition: risk inventory to sell');
    const twap = await read<number>(w.vault, V, 'twapTick'); // the next block's TWAP: no time passes in between on the fork
    const move = (await read<any>(w.vault, V, 'getMandate')).maxSwapMove as number;
    const rc = await agentSend('exitSwap', [NOTE]);
    const sw = parseEventLogs({ abi: V, logs: rc.logs, eventName: 'Swapped' })[0] as any;
    assert.equal(sw.args.zeroForOne, true, 'sold WHSK (token0) for USDT');
    assert.equal(sw.args.limitTick, twap - move, 'the signed limit is maxSwapMove below the TWAP');
    const spot = (await read<readonly [bigint, number]>(w.pool, poolAbi, 'slot0'))[1];
    assert.ok(spot >= twap - move, `the pool ended at or above the limit (spot ${spot}, limit ${twap - move})`);
    const after = await bal(w.hsk);
    assert.equal(before - after, sw.args.amountIn, 'the event reports what actually left the vault');
    // the bound, not the inventory, ended the sale: a full liquidation would pass every check above
    assert.ok(sw.args.amountIn > 0n && sw.args.amountIn < before, `a partial sale (spent ${sw.args.amountIn} of ${before})`);
    report.exitLimit = { twap, limitTick: twap - move, endSpot: spot, requested: before, spent: sw.args.amountIn };
    report.exitSwap = { tx: rc.transactionHash, whskIn: sw.args.amountIn, usdtOut: sw.args.amountOut };
  });

  it('reopening stays blocked after the stop, even with inventory left', async () => {
    assert.ok((await bal(w.hsk)) > 0n, 'precondition: risk inventory left in the vault (USDT alone would not test a reopening with risk)');
    const p = { closeCurrent: false, swapAmountIn: 0n, zeroForOne: false, swapLimitTick: 0, swapMinOut: 0n, mintNew: true, tickLower: -60, tickUpper: 60,
      amount0Desired: 1n, amount1Desired: 1n, amount0Min: 0n, amount1Min: 0n, noteHash: NOTE };
    await reverts(sim('agent', 'rebalance', [p]), 'IsStopped');
    await reverts(sim('agent', 'logDecision', [NOTE]), 'IsStopped');
    const { action } = await desk.tick(); // the desk itself does not try: it holds, or keeps selling within the bound
    assert.ok(action.kind === 'hold' || action.kind === 'exit');
  });

  it('every token in the vault matches its receipts (deposits, mint, pull, swaps), to the wei', async () => {
    const logs = await c.pub.getLogs({ address: w.vault, fromBlock });
    const ev = parseEventLogs({ abi: V, logs: logs as Log[] }) as any[];
    const sum = { minted: [0n, 0n], principal: [0n, 0n], fees: [0n, 0n], swappedIn: [0n, 0n], swappedOut: [0n, 0n] };
    for (const e of ev) {
      if (e.eventName === 'PositionOpened') { sum.minted[0] += e.args.amount0; sum.minted[1] += e.args.amount1; }
      if (e.eventName === 'PositionClosed') { sum.principal[0] += e.args.principal0; sum.principal[1] += e.args.principal1; sum.fees[0] += e.args.fees0; sum.fees[1] += e.args.fees1; }
      if (e.eventName === 'Swapped') { const i = e.args.zeroForOne ? 0 : 1; sum.swappedIn[i] += e.args.amountIn; sum.swappedOut[1 - i] += e.args.amountOut; }
    }
    // the token contracts' own Transfer logs, in and out of the vault
    const moved = async (t: Address, dir: 'from' | 'to') =>
      (await c.pub.getLogs({ address: t, event: transfer, args: { [dir]: w.vault }, fromBlock })).reduce((a, l) => a + l.args.value!, 0n);
    const tokens = [w.token0, w.token1];
    const transfersIn = await Promise.all(tokens.map((t) => moved(t, 'to')));
    const transfersOut = await Promise.all(tokens.map((t) => moved(t, 'from')));
    const ownerDeposits = [await read<bigint>(w.vault, V, 'deposited0'), await read<bigint>(w.vault, V, 'deposited1')]; // counted by the vault's deposit()
    const held = [await bal(w.token0), await bal(w.token1)];
    for (const i of [0, 1]) {
      // in = the owner's deposit + what pulls returned (principal + fees) + what swaps bought
      assert.equal(transfersIn[i], ownerDeposits[i] + sum.principal[i] + sum.fees[i] + sum.swappedOut[i], `token${i}: transfers in = deposit + pulls + swap outputs`);
      // out = what mints took + what swaps sold
      assert.equal(transfersOut[i], sum.minted[i] + sum.swappedIn[i], `token${i}: transfers out = mints + swap inputs`);
      assert.equal(held[i], transfersIn[i] - transfersOut[i], `token${i}: balance = receipts, to the wei`);
    }
    const snap = await desk.snapshot(FAIR);
    // the gas in the final mark: every agent send in this gate (the desk's quote and the direct pull/sale), once each
    const agentWei = await agentGasOnChain(c, tx);
    assert.ok(Math.abs(snap.gasUsd - (Number(agentWei) / 1e18) * FAIR) < 1e-12, 'final mark gas = agent receipts on chain');
    report.agentGasWei = agentWei;
    report.reconciliation = { deposits: ownerDeposits, ...sum, transfersIn, transfersOut, held };
    // what the exit could not sell inside the bound stays as inventory: counted, valued, reported
    report.riskLeft = { whsk: held[0], usd: snap.state.riskUsd };
    report.pnl = { fair: FAIR, navUsd: snap.navUsd, principalUsd: snap.principalUsd, feesUsd: snap.feesUsd, gasUsd: snap.gasUsd,
      capitalUsd: snap.capitalUsd, holdUsd: snap.holdUsd, vsHoldUsd: snap.vsHoldUsd, vsCapitalUsd: snap.vsCapitalUsd };
  });

  it('no allowance outlives the call that used it (mint, swaps, the exit sale)', async () => {
    for (const t of [w.token0, w.token1]) for (const spender of [c.net.positionManager, c.net.router])
      assert.equal(await read<bigint>(t, erc20Abi, 'allowance', [w.vault, spender]), 0n);
  });

  it('the owner withdraws exactly the reconciled balances', async () => {
    const owner = (await c.account('owner')).address;
    for (const t of [w.token0, w.token1]) {
      const b = await bal(t);
      if (b > 0n) await tx.send('owner', 'withdraw', { address: w.vault, abi: V, functionName: 'withdraw', args: [t, owner, b] });
      assert.equal(await bal(t), 0n);
    }
    const meta = (await c.pub.request({ method: 'hardhat_metadata' as any, params: [] as any })) as any;
    const out = {
      gate: 'Gate 1 (verdict 2026-11-27): reconciled exit on a pinned fork through the testnet position manager',
      ranAt: new Date().toISOString(), fork: { chainId: meta.forkedNetwork?.chainId, block: meta.forkedNetwork?.forkBlockNumber, url: 'https://testnet.hsk.xyz' },
      positionManager: c.net.positionManager, router: c.net.router, vault: w.vault, pool: w.pool,
      replay: `FORK_BLOCK=${meta.forkedNetwork?.forkBlockNumber} npx hardhat node --port 8545 & RPC_URL=http://127.0.0.1:8545 npx tsx --test test/gate1.test.ts`,
      ...report,
    };
    mkdirSync('runs', { recursive: true });
    writeFileSync('runs/gate1.json', JSON.stringify(out, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 1));
  });
});
