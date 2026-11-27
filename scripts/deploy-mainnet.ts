// Deploys a BallastVault on the real HSKSwap WHSK/USDT pool (HSK Chain mainnet, chain 177).
// Mainnet needs real gas, so this waits for the owner's go-ahead. Tested end to end on a mainnet fork:
//   npx hardhat node --port 8546   (with FORK_URL=https://mainnet.hsk.xyz FORK_CHAIN=177)
//   BALLAST_NETWORK=fork FORK_CHAIN=177 RPC_URL=http://127.0.0.1:8546 npx tsx --test test/mainnet-fork.test.ts
// DRY_RUN=1 prints the gas and HSK the deployment needs at today's gas price, and sends nothing.
//   BALLAST_NETWORK=mainnet DRY_RUN=1 OWNER_ADDRESS=0x... npx tsx scripts/deploy-mainnet.ts
import { writeFileSync } from 'node:fs';
import { formatEther, formatGwei, getAddress, parseUnits, encodeDeployData, keccak256, stringToHex, type Address } from 'viem';
import { poolAbi, vaultArtifact } from '../src/abi.js';
import { MAINNET_WHSK_USDT, networkFromEnv, addressLink } from '../src/config.js';
import { LiveFeed } from '../src/market.js';
import { TxJournal } from '../src/journal.js';
import { Tx, mandateFor } from '../src/setup.js';
import { clients } from '../src/wallet.js';

const net = networkFromEnv();
if (net.chainId !== 177) throw new Error(`this script is for chain 177 (mainnet or a mainnet fork), got ${net.chainId}`);
const c = clients(net);
const pool = MAINNET_WHSK_USDT.pool;
const [t0, t1, spacing] = await Promise.all([
  c.pub.readContract({ address: pool, abi: poolAbi, functionName: 'token0' }),
  c.pub.readContract({ address: pool, abi: poolAbi, functionName: 'token1' }),
  c.pub.readContract({ address: pool, abi: poolAbi, functionName: 'tickSpacing' }),
]) as [Address, Address, number];
const hskIsToken0 = t0.toLowerCase() === net.whsk.toLowerCase();
if (!hskIsToken0 && t1.toLowerCase() !== net.whsk.toLowerCase()) throw new Error('pool is not WHSK/USDT');
const w = { hskIsToken0, dec0: hskIsToken0 ? 18 : 6, dec1: hskIsToken0 ? 6 : 18, spacing };
const feed = new LiveFeed();
const fair = (await feed.next()).price;
const limits = {
  stopDownPct: Number(process.env.STOP_DOWN_PCT ?? 15), stopUpPct: Number(process.env.STOP_UP_PCT ?? 30),
  maxHsk: parseUnits(process.env.MAX_HSK ?? '2000', 18), maxUsd: parseUnits(process.env.MAX_USDT ?? '160', 6),
  maxSwapHsk: parseUnits(process.env.MAX_SWAP_HSK ?? '1000', 18), maxSwapUsd: parseUnits(process.env.MAX_SWAP_USDT ?? '80', 6),
  minInterval: 300, twapWindow: 300, maxSpotTwapGap: 150, maxSwapMove: 300, maxWidthTicks: 4000,
};
const mandate = mandateFor(w, fair, limits);
// validated and in checksum form, so one address is one argument however it was spelled (and the intent below
// hashes exactly as before for every input already in that form, as a key's own address is)
const owner = getAddress(process.env.OWNER_ADDRESS ?? (await c.account('owner')).address);
const agent = getAddress(process.env.AGENT_ADDRESS ?? (await c.account('agent')).address);
const art = vaultArtifact();
const args = [pool, net.positionManager, net.router, !hskIsToken0, agent, mandate] as const;
console.log(`HSKSwap WHSK/USDT ${pool} · fair ${fair} USDT/HSK (exchanges) · stop band ticks ${mandate.stopLower}..${mandate.stopUpper}`);

if (process.env.DRY_RUN === '1') {
  const gas = await c.pub.estimateGas({ account: owner, data: encodeDeployData({ abi: art.abi, bytecode: art.bytecode, args: args as any }) });
  const price = await c.pub.getGasPrice();
  console.log(`deploy gas ${gas} at ${formatGwei(price)} gwei = ${formatEther(gas * price)} HSK (owner ${owner}; nothing sent)`);
  if (net.chainId === 177) writeFileSync('runs/mainnet-deploy-estimate.json', JSON.stringify({
    at: new Date().toISOString(), block: Number(await c.pub.getBlockNumber()), gas: gas.toString(), gasPriceWei: price.toString(), hsk: formatEther(gas * price),
    creationCodeHash: keccak256(art.bytecode) }, null, 1) + '\n'); // the build this estimate is for
  process.exit(0);
}
// one journal per chain and signing key, kept across runs: a run that exits after broadcasting leaves the
// record the next run recovers the vault from (Tx.deploy), instead of deploying and paying a second time
const signer = (await c.account('owner')).address;
// (DEPLOY_JOURNAL: elsewhere, for a fork that lives only as long as its node)
const tx = new Tx(c, false, new TxJournal(process.env.DEPLOY_JOURNAL ?? `runs/deploy-journal-${net.name}-${net.chainId}-${signer.toLowerCase()}.jsonl`));
// what this deployment is for: the build, every argument but the stop band's centre (the live price, which
// moves between runs), and the limits. A retry of the same request recovers its vault; any other is refused.
const intent = keccak256(stringToHex(JSON.stringify({ build: keccak256(art.bytecode), args: args.slice(0, 5), limits },
  (_k, v) => (typeof v === 'bigint' ? v.toString() : v))));
const { address } = await tx.deploy('owner', 'deploy BallastVault on HSKSwap WHSK/USDT', art, [...args], intent);
console.log(`vault ${address} ${addressLink(net, address)} · gas used ${tx.gas}`);
process.exit(0);
