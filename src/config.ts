// Network and contract configuration. Every HSKSwap address below was read on chain
// (router.factory(), router.WETH9(), router.positionManager(), positionManager.factory()).
import { defineChain, type Address } from 'viem';

export type NetworkName = 'testnet' | 'mainnet' | 'fork';

export interface NetworkConfig {
  name: NetworkName;
  chainId: number;
  rpc: string;
  explorer: string; // base URL; tx links are `${explorer}/tx/${hash}`
  factory: Address;
  router: Address; // SwapRouter02
  quoter: Address; // QuoterV2
  positionManager: Address; // NonfungiblePositionManager
  whsk: Address;
}

export const TESTNET: NetworkConfig = {
  name: 'testnet',
  chainId: 133,
  rpc: 'https://testnet.hsk.xyz',
  explorer: 'https://testnet-explorer.hskchain.net',
  factory: '0x2dC2c21D1049F786C535bF9d45F999dB5474f3A0',
  router: '0xa6914E66690c6794244B5f66a09eAEbf66254237',
  quoter: '0x73820d9eE5Bf1BfcD429580320FC7A374E8fa1cC',
  positionManager: '0x73dEc6bfa6751509b08480bd97f54b874E3b20e8',
  whsk: '0xCA8aAceEC5Db1e91B9Ed3a344bA026c4a2B3ebF6',
};

export const MAINNET: NetworkConfig = {
  name: 'mainnet',
  chainId: 177,
  rpc: 'https://mainnet.hsk.xyz',
  explorer: 'https://hashkey.blockscout.com',
  factory: '0x972cA9D1662F5e029cD18327D29026532E84c742',
  router: '0x2c16f75b95Cf1390c328aB70e2CEE7f4b80bD8F3',
  quoter: '0x603f70466fDdbE3F238220B9a74FFF419a2BbFDD',
  positionManager: '0xDF0A9b833Db0E4CeEa103A4408f3B68e7FC0cad5',
  whsk: '0xB210D2120d57b758EE163cFfb43e73728c471Cf1',
};

/// The one real pool Ballast targets on mainnet: HSKSwap WHSK/USDT, fee 0.3%, tick spacing 60.
export const MAINNET_WHSK_USDT = {
  pool: '0x4ff515761864e7838b0adb8b5b2b8b7a068905dc' as Address,
  usdt: '0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029' as Address,
};

export function networkFromEnv(): NetworkConfig {
  const n = (process.env.BALLAST_NETWORK || 'testnet') as NetworkName;
  if (n === 'mainnet') return { ...MAINNET, rpc: process.env.RPC_URL || MAINNET.rpc };
  if (n === 'fork') {
    const base = (process.env.FORK_CHAIN || '133') === '177' ? MAINNET : TESTNET;
    return { ...base, name: 'fork', rpc: process.env.RPC_URL || 'http://127.0.0.1:8545' };
  }
  return { ...TESTNET, rpc: process.env.RPC_URL || TESTNET.rpc };
}

export function chainOf(net: NetworkConfig) {
  return defineChain({
    id: net.chainId,
    name: `HSK Chain ${net.name}`,
    nativeCurrency: { name: 'HSK', symbol: 'HSK', decimals: 18 },
    rpcUrls: { default: { http: [net.rpc] } },
    blockExplorers: { default: { name: 'explorer', url: net.explorer } },
  });
}

export function txLink(net: NetworkConfig, hash: string): string {
  return net.name === 'fork' ? `fork:${hash}` : `${net.explorer}/tx/${hash}`;
}

export function addressLink(net: NetworkConfig, addr: string): string {
  return net.name === 'fork' ? `fork:${addr}` : `${net.explorer}/address/${addr}`;
}
