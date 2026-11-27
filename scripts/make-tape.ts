// The demo's two-way flow is real: the latest swaps on the HSKSwap WHSK/USDT mainnet pool, replayed at their
// real sizes and directions against the demo pool. This script reads them (read-only) and pins them in
// demo/tape.json with their blocks and mainnet transaction links. It also counts who sent the week's swaps.
//   npx tsx scripts/make-tape.ts            (TAPE_N=30 swaps for the excerpt; TAPE_DAYS=7 for the sender count)
import { writeFileSync } from 'node:fs';
import { createPublicClient, http, parseAbiItem, type Hex } from 'viem';
import { chainOf, MAINNET, MAINNET_WHSK_USDT } from '../src/config.js';

const net = { ...MAINNET, rpc: process.env.RPC_URL || MAINNET.rpc };
const pub = createPublicClient({ chain: chainOf(net), transport: http(net.rpc, { retryCount: 5 }) });
const swapEvent = parseAbiItem('event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)');
const N = Number(process.env.TAPE_N ?? 30);
const DAYS = Number(process.env.TAPE_DAYS ?? 7);
const CHUNK = 3_000n; // the public RPC refuses wider eth_getLogs ranges

const head = await pub.getBlock();
const back = await pub.getBlock({ blockNumber: head.number - 100_000n });
const blockSec = Number(head.timestamp - back.timestamp) / 100_000;
const weekFrom = head.number - BigInt(Math.ceil((DAYS * 86400) / blockSec));

const ranges: [bigint, bigint][] = [];
for (let to = head.number; to > weekFrom; to -= CHUNK) ranges.push([to - CHUNK + 1n > weekFrom ? to - CHUNK + 1n : weekFrom, to]);
const parts: Awaited<ReturnType<typeof pub.getLogs<typeof swapEvent>>>[] = [];
for (let i = 0; i < ranges.length; i += 8)
  parts.push(...(await Promise.all(ranges.slice(i, i + 8).map(([fromBlock, toBlock]) => pub.getLogs({ address: MAINNET_WHSK_USDT.pool, event: swapEvent, fromBlock, toBlock })))));
const logs = parts.flat().sort((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex);

// who sent them (the pool's direct caller is a router or a bot contract; the trader is the transaction's sender)
const senders = new Map<string, number>();
const fromOf = new Map<Hex, string>();
const hashes = [...new Set(logs.map((l) => l.transactionHash))];
for (let i = 0; i < hashes.length; i += 20) {
  await Promise.all(hashes.slice(i, i + 20).map(async (h) => { const t = await pub.getTransaction({ hash: h }); fromOf.set(h, t.from.toLowerCase()); }));
}
for (const l of logs) { const f = fromOf.get(l.transactionHash)!; senders.set(f, (senders.get(f) ?? 0) + 1); }
const top = [...senders.entries()].sort((a, b) => b[1] - a[1]);
const usdVolume = logs.reduce((a, l) => a + Math.abs(Number(l.args.amount1!)) / 1e6, 0);

const excerpt = logs.slice(-N);
const firstBlock = await pub.getBlock({ blockNumber: excerpt[0].blockNumber });
const lastBlock = await pub.getBlock({ blockNumber: excerpt[excerpt.length - 1].blockNumber });
const tape = {
  source: 'HSKSwap WHSK/USDT 0.3% on HSK Chain mainnet (chain 177)', pool: MAINNET_WHSK_USDT.pool,
  fetchedAt: new Date().toISOString(),
  excerpt: {
    fromBlock: Number(excerpt[0].blockNumber), toBlock: Number(excerpt[excerpt.length - 1].blockNumber),
    from: new Date(Number(firstBlock.timestamp) * 1000).toISOString(), to: new Date(Number(lastBlock.timestamp) * 1000).toISOString(),
    // amount0 = WHSK into the pool (> 0: someone sold WHSK), amount1 = USDT into the pool (> 0: someone bought WHSK)
    swaps: excerpt.map((l) => ({ block: Number(l.blockNumber), tx: l.transactionHash, link: `${net.explorer}/tx/${l.transactionHash}`,
      amount0: l.args.amount0!.toString(), amount1: l.args.amount1!.toString(), from: fromOf.get(l.transactionHash) })),
  },
  week: {
    days: DAYS, fromBlock: Number(weekFrom), toBlock: Number(head.number), swaps: logs.length, usdVolume: Math.round(usdVolume),
    distinctSenders: senders.size, topSenders: top.slice(0, 5).map(([from, n]) => ({ from, swaps: n, share: Number((n / logs.length).toFixed(3)) })),
  },
};
writeFileSync('demo/tape.json', JSON.stringify(tape, null, 1));
console.log(`week: ${logs.length} swaps, ~${tape.week.usdVolume} USDT, ${senders.size} senders; top ${top[0]?.[0]} sent ${top[0]?.[1]} (${tape.week.topSenders[0]?.share})`);
console.log(`excerpt: ${excerpt.length} swaps, blocks ${tape.excerpt.fromBlock}–${tape.excerpt.toBlock} (${tape.excerpt.from} – ${tape.excerpt.to})`);
