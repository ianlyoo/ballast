// Fork-test plumbing: Hardhat's well-known dev keys (public, hold nothing), time travel, revert matching.
import assert from 'node:assert/strict';
import { type Address } from 'viem';
import { networkFromEnv } from '../src/config.js';
import type { Tx } from '../src/setup.js';
import { clients, keysFromSeed, type Clients } from '../src/wallet.js';

const ROLES = ['owner', 'agent', 'keeper', 'taker', 'lp'] as const;

/// A public test seed (its keys hold nothing anywhere real), derived exactly as the stdin seed is; injected as
/// the clients' key source here, and fed on stdin to a script a test runs. The fork funds the keys with gas.
export const TEST_SEED = 'ballast-fork-test';
export const testKeys = keysFromSeed(TEST_SEED);

export async function forkClients(): Promise<Clients> {
  process.env.BALLAST_NETWORK = 'fork';
  const c = clients(networkFromEnv(), testKeys);
  for (const r of ROLES) await c.pub.request({ method: 'hardhat_setBalance' as any, params: [(await c.account(r)).address, '0x21E19E0C9BAB2400000'] as any });
  return c;
}

export async function warp(c: Clients, seconds: number) {
  await c.pub.request({ method: 'evm_increaseTime' as any, params: [seconds] as any });
  await c.pub.request({ method: 'evm_mine' as any, params: [] as any });
}

/// Asserts that `p` reverts with the named custom error (or a message containing it).
export async function reverts(p: Promise<unknown>, name: string) {
  try { await p; } catch (e: any) {
    const seen: string[] = [];
    for (let x = e; x; x = x.cause) { if (x.data?.errorName) seen.push(x.data.errorName); if (x.shortMessage) seen.push(x.shortMessage); if (x.message) seen.push(x.message); }
    assert.ok(seen.some((s) => s.includes(name)), `expected ${name}, got: ${seen.join(' | ').slice(0, 400)}`);
    return;
  }
  assert.fail(`expected revert ${name}, but it succeeded`);
}

/// The agent key's network fees, priced independently from each agent receipt on chain (hashes from the journal).
export async function agentGasOnChain(c: Clients, tx: Tx): Promise<bigint> {
  let g = 0n;
  for (const l of tx.journal.latest().filter((x) => x.role === 'agent' && x.status !== 'submitted')) {
    const rc = await c.pub.getTransactionReceipt({ hash: l.hash as `0x${string}` });
    g += rc.gasUsed * rc.effectiveGasPrice;
  }
  return g;
}

export const addrOf = async (c: Clients, r: Parameters<Clients['account']>[0]): Promise<Address> => (await c.account(r)).address;
