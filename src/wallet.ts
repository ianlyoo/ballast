// Keys. Real keys come only from src/secrets.ts: one seed read from stdin (STDIN_SECRETS=seed), from which each
// role's key is keccak256(seed) for the owner and keccak256(seed + ":" + role) for the others. There is no
// environment-variable path. Tests pass their own key source to clients() (test plumbing, public test keys).
// Keys are never printed or written to disk.
import { createPublicClient, createWalletClient, http, keccak256, toBytes, type Hex, type PublicClient, type WalletClient, type Account, type Chain, type Transport } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { CodedError } from './errors.js';
import { secret } from './secrets.js';
import { chainOf, type NetworkConfig } from './config.js';

export type Role = 'owner' | 'agent' | 'keeper' | 'taker' | 'lp';
export type KeySource = (role: Role) => Promise<Hex>;

/// Every role's key from one seed.
export const keysFromSeed = (s: string): KeySource => async (role) => (role === 'owner' ? keccak256(toBytes(s)) : keccak256(toBytes(`${s}:${role}`)));

/// The production key source: the stdin seed, through secrets.ts only.
export const seedKeys: KeySource = async (role) => {
  const s = await secret('seed');
  if (!s) throw new CodedError('no_seed'); // run under `company secret feed ... -- env STDIN_SECRETS=seed ...`
  return keysFromSeed(s)(role);
};

export interface Clients {
  net: NetworkConfig;
  pub: PublicClient<Transport, Chain>;
  wallet: (role: Role) => Promise<WalletClient<Transport, Chain, Account>>;
  account: (role: Role) => Promise<Account>;
}

export function clients(net: NetworkConfig, keys: KeySource = seedKeys): Clients {
  const chain = chainOf(net);
  const pub = createPublicClient({ chain, transport: http(net.rpc, { timeout: 60_000, retryCount: 5 }) }) as PublicClient<Transport, Chain>;
  const cache = new Map<Role, WalletClient<Transport, Chain, Account>>();
  const account = async (role: Role) => privateKeyToAccount(await keys(role));
  return {
    net, pub, account,
    wallet: async (role) => {
      if (!cache.has(role)) cache.set(role, createWalletClient({ chain, transport: http(net.rpc, { timeout: 60_000, retryCount: 5 }), account: await account(role) }));
      return cache.get(role)!;
    },
  };
}
