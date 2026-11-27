// Read-only opportunity screen on HSK Chain mainnet: every few minutes, compare the real HSKSwap WHSK/USDT
// pool with the exchange price and write down whether an inventory trade of a fixed size would have an edge
// after its fee and gas, with every input. It is NOT the desk's decision: it shares only the desk's gap
// threshold (fee + buffer); the desk also weighs its inventory, risk settings and mandate, so an OPPORTUNITY
// row does not show that the desk would trade. Nothing is sent and no key is used. Each line can be checked
// later: the block number pins the pool state, the exchange price carries its own timestamp.
//   npx tsx scripts/mainnet-watch.ts              (loops; WATCH_EVERY_SEC=300, WATCH_ONCE=1 for one line)
import { errorCode } from '../src/errors.js';
import { appendFileSync, mkdirSync } from 'node:fs';
import { createPublicClient, http, parseAbi, type Address } from 'viem';
import { poolAbi } from '../src/abi.js';
import { chainOf, MAINNET, MAINNET_WHSK_USDT } from '../src/config.js';
import { LiveFeed } from '../src/market.js';
import { DEFAULT_SETTINGS } from '../src/policy.js';

const quoterAbi = parseAbi([
  'struct QuoteExactInputSingleParams { address tokenIn; address tokenOut; uint256 amountIn; uint24 fee; uint160 sqrtPriceLimitX96; }',
  'function quoteExactInputSingle(QuoteExactInputSingleParams params) returns (uint256 amountOut,uint160,uint32,uint256 gasEstimate)',
]);

const net = { ...MAINNET, rpc: process.env.RPC_URL || MAINNET.rpc };
const pub = createPublicClient({ chain: chainOf(net), transport: http(net.rpc) });
const { pool, usdt } = MAINNET_WHSK_USDT;
const whsk = net.whsk;
const SIZE_USD = Number(process.env.WATCH_SIZE_USD ?? 100); // the desk's trade size for the executable quote
const TWAP_SEC = 300;
const dir = process.env.WATCH_DIR ?? 'runs/mainnet-watch';
mkdirSync(dir, { recursive: true });
const feed = new LiveFeed();

async function quote(tokenIn: Address, tokenOut: Address, amountIn: bigint, blockNumber: bigint) {
  const { result } = await pub.simulateContract({ address: net.quoter, abi: quoterAbi, functionName: 'quoteExactInputSingle', blockNumber,
    args: [{ tokenIn, tokenOut, amountIn, fee: 3000, sqrtPriceLimitX96: 0n }] });
  return { out: result[0], gas: result[3] };
}

async function once() {
  const block = await pub.getBlock();
  const at = { blockNumber: block.number };
  const q = await feed.next();
  const [slot0, fee, liquidity, obs, gasPrice] = await Promise.all([
    pub.readContract({ address: pool, abi: poolAbi, functionName: 'slot0', ...at }),
    pub.readContract({ address: pool, abi: poolAbi, functionName: 'fee', ...at }),
    pub.readContract({ address: pool, abi: poolAbi, functionName: 'liquidity', ...at }),
    pub.readContract({ address: pool, abi: poolAbi, functionName: 'observe', args: [[TWAP_SEC, 0]], ...at }),
    pub.getGasPrice(),
  ]);
  // token0 WHSK (18 dp), token1 USDT (6 dp): price = 1.0001^tick * 1e12 USDT per WHSK
  const usdAt = (tick: number) => 1.0001 ** tick * 1e12;
  const spot = usdAt(slot0[1]);
  const twapTick = Math.floor(Number(obs[0][1] - obs[0][0]) / TWAP_SEC);
  // executable prices for the desk's size, fee included: buy WHSK with SIZE_USD, sell the same value of WHSK
  const usdIn = BigInt(Math.round(SIZE_USD * 1e6));
  const whskIn = BigInt(Math.round((SIZE_USD / q.price) * 1e18));
  const [buy, sell] = await Promise.all([quote(usdt, whsk, usdIn, block.number), quote(whsk, usdt, whskIn, block.number)]);
  const buyPx = SIZE_USD / (Number(buy.out) / 1e18); // USDT paid per WHSK
  const sellPx = Number(sell.out) / 1e6 / (Number(whskIn) / 1e18); // USDT received per WHSK
  const feeBps = fee / 100;
  const gapBps = Math.round(((q.price - spot) / q.price) * 10000); // > 0: pool cheaper than exchanges
  const edgeBps = feeBps + DEFAULT_SETTINGS.tradeBufferBps;
  // the direction the gap points to, and that direction's own gas estimate
  const side = gapBps > 0 ? 'buy WHSK' : 'sell WHSK';
  const gasUnits = gapBps > 0 ? buy.gas : sell.gas;
  const gasUsd = (Number(gasUnits) * Number(gasPrice)) / 1e18 * q.price;
  // the screen: a gap past fee + buffer (the desk's threshold), then the edge at this size after gas
  const execEdgeUsd = gapBps > 0 ? (q.price - buyPx) * (SIZE_USD / buyPx) : (sellPx - q.price) * (SIZE_USD / q.price);
  const screen = Math.abs(gapBps) <= edgeBps ? 'NONE' : execEdgeUsd - gasUsd > 0 ? 'OPPORTUNITY' : 'NONE';
  const why = Math.abs(gapBps) <= edgeBps
    ? `pool is ${Math.abs(gapBps)} bps ${gapBps > 0 ? 'below' : 'above'} exchanges, inside fee ${feeBps} + buffer ${DEFAULT_SETTINGS.tradeBufferBps} bps`
    : `gap ${Math.abs(gapBps)} bps beats fee + buffer; an inventory trade (${side}, ${SIZE_USD} USDT, fee included) marks ${execEdgeUsd >= 0 ? "+" : ""}${execEdgeUsd.toFixed(3)} USDT at the exchange price, against gas ${gasUsd.toFixed(4)} USDT`;
  const row = {
    t: new Date().toISOString(), chainId: 177, block: Number(block.number), blockTime: Number(block.timestamp), pool,
    exchange: { price: q.price, source: q.source, bid: q.bid, ask: q.ask, at: q.at },
    pool_: { spot, spotTick: slot0[1], twapTick, twap: usdAt(twapTick), liquidity: liquidity.toString(), feeBps },
    atSize: { usd: SIZE_USD, side, buyPx, sellPx, gasUnits: Number(gasUnits), gasPriceGwei: Number(gasPrice) / 1e9, gasUsd },
    gapBps, edgeBps, screen, why,
  };
  appendFileSync(`${dir}/${new Date().toISOString().slice(0, 10)}.jsonl`, JSON.stringify(row) + '\n');
  console.log(`${row.t} block ${row.block} exch ${q.price} pool ${spot.toFixed(5)} gap ${gapBps} bps -> ${screen}: ${why}`);
}

const every = Number(process.env.WATCH_EVERY_SEC ?? 300) * 1000;
for (;;) {
  try { await once(); } catch (e) { console.error(`${new Date().toISOString()} skipped: ${errorCode(e)}`); }
  if (process.env.WATCH_ONCE === '1') break;
  await new Promise((r) => setTimeout(r, every));
}
