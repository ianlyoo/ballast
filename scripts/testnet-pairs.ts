// Why the demo uses a mock pair: read testnet's own WHSK/USDT pools at one block and write their prices to
// runs/testnet-pairs.json (read-only, no key). The README quotes them from that file.
//   npx tsx scripts/testnet-pairs.ts
import { writeFileSync } from 'node:fs';
import { createPublicClient, http, parseAbi, type Address } from 'viem';
import { chainOf, TESTNET } from '../src/config.js';

const USDT: Address = '0x98b6173a8b7dfc52ce8bc88f1184a918a1ccaa4f'; // testnet USDT used by HSKSwap's testnet pools
const pub = createPublicClient({ chain: chainOf(TESTNET), transport: http(process.env.RPC_URL || TESTNET.rpc) });
const factory = parseAbi(['function getPool(address,address,uint24) view returns (address)']);
const pool = parseAbi(['function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)', 'function token0() view returns (address)', 'function liquidity() view returns (uint128)']);
const erc20 = parseAbi(['function decimals() view returns (uint8)']);
const blockNumber = await pub.getBlockNumber();
const at = { blockNumber };
const dUsdt = await pub.readContract({ address: USDT, abi: erc20, functionName: 'decimals', ...at });
const pools = [];
for (const fee of [500, 3000, 10000]) {
  const address = await pub.readContract({ address: TESTNET.factory, abi: factory, functionName: 'getPool', args: [TESTNET.whsk, USDT, fee], ...at });
  if (/^0x0+$/.test(address)) continue;
  const [s, t0, liquidity] = await Promise.all([
    pub.readContract({ address, abi: pool, functionName: 'slot0', ...at }), pub.readContract({ address, abi: pool, functionName: 'token0', ...at }),
    pub.readContract({ address, abi: pool, functionName: 'liquidity', ...at }),
  ]);
  const whskIs0 = t0.toLowerCase() === TESTNET.whsk.toLowerCase();
  const raw = 1.0001 ** s[1] * 10 ** (whskIs0 ? 18 - dUsdt : dUsdt - 18);
  pools.push({ fee, address, tick: s[1], liquidity: liquidity.toString(), usdtPerWhsk: whskIs0 ? raw : 1 / raw });
}
const out = { chainId: TESTNET.chainId, block: Number(blockNumber), readAt: new Date().toISOString(), whsk: TESTNET.whsk, usdt: USDT, pools };
writeFileSync('runs/testnet-pairs.json', JSON.stringify(out, null, 1) + '\n');
console.log(pools.map((p) => `${p.fee / 10000}%: ${p.usdtPerWhsk.toFixed(2)} USDT/WHSK (liquidity ${p.liquidity})`).join('\n'));
