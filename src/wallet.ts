// Keys. Either one per role in the environment (OWNER_KEY, AGENT_KEY, ...), or one secret seed read from
// stdin (STDIN_SECRETS=seed) from which each role's key is derived as keccak256(seed + ":" + role).
// Keys are never printed or written to disk.
import { createPublicClient, createWalletClient, http, keccak256, toBytes, type Hex, type PublicClient, type WalletClient, type Account, type Chain, type Transport } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { secret } from './secrets.js';
import { chainOf, type NetworkConfig } from './config.js';

export type Role = 'owner' | 'agent' | 'keeper' | 'taker' | 'lp';

export async function keyFor(role: Role): Promise<Hex> {
  const env = process.env[`${role.toUpperCase()}_KEY`];
  if (env) return env as Hex;
  const s = await secret('seed');
  if (s) return role === 'owner' ? keccak256(toBytes(s)) : keccak256(toBytes(`${s}:${role}`));
  throw new Error(`no key for ${role}: set ${role.toUpperCase()}_KEY or STDIN_SECRETS=seed`);
}

export interface Clients {
  net: NetworkConfig;
  pub: PublicClient<Transport, Chain>;
  wallet: (role: Role) => Promise<WalletClient<Transport, Chain, Account>>;
  account: (role: Role) => Promise<Account>;
}

export function clients(net: NetworkConfig): Clients {
  const chain = chainOf(net);
  const pub = createPublicClient({ chain, transport: http(net.rpc, { timeout: 60_000, retryCount: 5 }) }) as PublicClient<Transport, Chain>;
  const cache = new Map<Role, WalletClient<Transport, Chain, Account>>();
  const account = async (role: Role) => privateKeyToAccount(await keyFor(role));
  return {
    net, pub, account,
    wallet: async (role) => {
      if (!cache.has(role)) cache.set(role, createWalletClient({ chain, transport: http(net.rpc, { timeout: 60_000, retryCount: 5 }), account: await account(role) }));
      return cache.get(role)!;
    },
  };
}
