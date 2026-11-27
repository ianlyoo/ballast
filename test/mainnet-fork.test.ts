// The mainnet path, on a fork of HSK Chain mainnet (chain 177): the real deploy script puts a vault on the
// real HSKSwap WHSK/USDT pool; the agent quotes liquidity there, pulls it and sells to USDT; the owner withdraws.
// Run against `FORK_URL=https://mainnet.hsk.xyz FORK_CHAIN=177 npx hardhat node --port 8546`:
//   FORK_CHAIN=177 RPC_URL=http://127.0.0.1:8546 npx tsx --test test/mainnet-fork.test.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, describe, it } from 'node:test';
import { maxUint256, parseEther, parseEventLogs, type Address } from 'viem';
import { erc20Abi, npmAbi, poolAbi, routerAbi, vaultArtifact } from '../src/abi.js';
import { MAINNET_WHSK_USDT } from '../src/config.js';
import { Desk } from '../src/desk.js';
import { Ledger } from '../src/ledger.js';
import { ReplayFeed } from '../src/market.js';
import { DEFAULT_SETTINGS } from '../src/policy.js';
import { Tx, ownerDeposit } from '../src/setup.js';
import { TEST_SEED, addrOf, forkClients, reverts } from './helpers.js';

process.env.FORK_CHAIN = '177';
process.env.RPC_URL ??= 'http://127.0.0.1:8546';
const c = await forkClients();
const tx = new Tx(c, true);
const V = vaultArtifact().abi;
const { pool, usdt } = MAINNET_WHSK_USDT;
const whsk = c.net.whsk;
let vault: Address;

const read = <T>(address: Address, abi: any, functionName: string, args: unknown[] = []) => c.pub.readContract({ address, abi, functionName, args }) as Promise<T>;
const bal = (t: Address, who: Address) => read<bigint>(t, erc20Abi, 'balanceOf', [who]);

// the real deploy script, one journal for the whole file (as a key's journal persists across runs)
const deployJournal = join(mkdtempSync(join(tmpdir(), 'ballast-deploy-')), 'journal.jsonl');
const deploy = (env: Record<string, string> = {}) => execFileSync('npx', ['tsx', 'scripts/deploy-mainnet.ts'],
  { env: { ...process.env, BALLAST_NETWORK: 'fork', STDIN_SECRETS: 'seed', DEPLOY_JOURNAL: deployJournal, ...env }, input: `${TEST_SEED}\n`, encoding: 'utf8', stdio: 'pipe' });

describe('mainnet fork: Ballast on the real HSKSwap WHSK/USDT pool', () => {
  before(async () => {
    assert.equal(await c.pub.getChainId(), 177);
    vault = deploy().match(/vault (0x[0-9a-fA-F]{40})/)![1] as Address;
  });

  it('a second deploy run on the same journal: the same parameters recover that vault; others are refused, naming it', async () => {
    const owner = await addrOf(c, 'owner'), nonce = await c.pub.getTransactionCount({ address: owner });
    assert.match(deploy(), new RegExp(`vault ${vault}`), 'the same request: the same vault');
    const agent = await addrOf(c, 'agent');
    assert.ok(agent !== agent.toLowerCase());
    assert.match(deploy({ AGENT_ADDRESS: agent.toLowerCase() }), new RegExp(`vault ${vault}`), 'the same agent, spelled in lowercase: the same vault');
    const other = (() => { try { deploy({ AGENT_ADDRESS: owner }); return 'succeeded'; } catch (e: any) { return String(e.stderr); } })();
    assert.match(other, /deploy:exists/);
    assert.ok(other.includes(vault), 'the refusal names the vault already deployed');
    assert.equal(await c.pub.getTransactionCount({ address: owner }), nonce, 'nothing was sent');
  });

  it('the deploy script bound the vault to the real pool and set the agent', async () => {
    assert.equal((await read<Address>(vault, V, 'pool')).toLowerCase(), pool.toLowerCase());
    assert.equal((await read<Address>(vault, V, 'agent')).toLowerCase(), (await addrOf(c, 'agent')).toLowerCase());
    assert.equal(await read<boolean>(vault, V, 'baseIsToken0'), false); // token0 WHSK, token1 USDT: exits go to USDT
  });

  it('owner funds it with WHSK and USDT bought on HSKSwap itself', async () => {
    const owner = await addrOf(c, 'owner');
    await tx.send('owner', 'wrap HSK', { address: whsk, abi: erc20Abi, functionName: 'deposit', value: parseEther('3000') });
    await tx.send('owner', 'approve router', { address: whsk, abi: erc20Abi, functionName: 'approve', args: [c.net.router, maxUint256] });
    await tx.send('owner', 'buy USDT', { address: c.net.router, abi: routerAbi, functionName: 'exactInputSingle', args: [{
      tokenIn: whsk, tokenOut: usdt, fee: 3000, recipient: owner, amountIn: parseEther('1000'), amountOutMinimum: 0n, sqrtPriceLimitX96: 0n }] });
    const u = await bal(usdt, owner);
    assert.ok(u > 50_000_000n, `bought ${u}`);
    await ownerDeposit(tx, vault, whsk, parseEther('2000'), 'WHSK');
    await ownerDeposit(tx, vault, usdt, u, 'USDT');
  });

  it('the agent quotes liquidity around the price on the real pool (real NPM mint)', async () => {
    const s0 = await read<readonly [bigint, number]>(pool, poolAbi, 'slot0');
    const poolUsd = 1.0001 ** s0[1] * 1e12; // token0 WHSK (18), token1 USDT (6)
    const desk = new Desk(c, { vault, hskIsToken0: true }, new ReplayFeed([{ price: poolUsd }]),
      new Ledger(`/tmp/ballast-mainnet-fork-${Date.now()}.jsonl`), { ...DEFAULT_SETTINGS }, tx);
    const { action } = await desk.tick();
    assert.equal(action.kind, 'rebalance');
    const id = await read<bigint>(vault, V, 'tokenId');
    assert.ok(id > 0n);
    const pos = await read<any>(c.net.positionManager, npmAbi, 'positions', [id]);
    assert.ok(pos[5] <= s0[1] && s0[1] < pos[6], 'range straddles the price');
    assert.ok(pos[7] > 0n);
  });

  it('nobody can stop it out while the price is inside the band', async () => {
    await reverts(c.pub.simulateContract({ address: vault, abi: V, functionName: 'stopOut', account: await c.account('keeper') }), 'InsideStopBand');
  });

  it('the agent pulls all liquidity and sells the WHSK to USDT on the real pool', async () => {
    const note = `0x${'51'.repeat(32)}` as const;
    const id = await read<bigint>(vault, V, 'tokenId');
    await tx.send('agent', 'pull', { address: vault, abi: V, functionName: 'pullLiquidity', args: [note] });
    assert.equal((await read<any>(c.net.positionManager, npmAbi, 'positions', [id]))[7], 0n, 'zero liquidity');
    const r = await tx.send('agent', 'exit swap', { address: vault, abi: V, functionName: 'exitSwap', args: [note] });
    const rc = await c.pub.getTransactionReceipt({ hash: r.hash });
    const sw = parseEventLogs({ abi: V, logs: rc.logs, eventName: 'Swapped' })[0] as any;
    assert.equal(sw.args.zeroForOne, true, 'sold WHSK for USDT (real USDT, through SafeERC20)');
    assert.ok(sw.args.amountOut > 0n);
  });

  it('owner withdraws every token', async () => {
    const owner = await addrOf(c, 'owner');
    for (const t of [whsk, usdt]) {
      const b = await bal(t, vault);
      if (b > 0n) await tx.send('owner', 'withdraw', { address: vault, abi: V, functionName: 'withdraw', args: [t, owner, b] });
      assert.equal(await bal(t, vault), 0n);
    }
  });
});
