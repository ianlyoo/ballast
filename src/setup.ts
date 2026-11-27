// Building the world the desk runs in, through the real HSKSwap contracts:
//  - demo: a disclosed mock WHSK/USDT pair (18 and 6 decimals, WHSK as token0 like the mainnet pool), a fresh
//    HSKSwap pool opened off the exchange price, background liquidity from a separate LP, and a BallastVault
//    funded by the owner. Used on testnet and on a local fork.
//  - mainnet: a BallastVault on the real HSKSwap WHSK/USDT pool (tested on a mainnet fork; the real run waits
//    for the owner's gas card).
import { getContractAddress, maxUint256, parseUnits, TransactionReceiptNotFoundError, type Abi, type Address, type Hex, type TransactionReceipt } from 'viem';
import { erc20Abi, factoryAbi, npmAbi, poolAbi, routerAbi, tokenArtifact, vaultArtifact } from './abi.js';
import { txLink, type NetworkConfig } from './config.js';
import { classify, CodedError, type Failure } from './errors.js';
import { TxJournal, type JournalLine } from './journal.js';
import type { Mandate } from './policy.js';
import { alignTick, sqrtPriceAtTick, sqrtPriceFromPrice, tickAtPrice } from './v3math.js';
import type { Clients, Role } from './wallet.js';

export interface TxRecord { label: string; hash: Hex; link: string; gasUsed: bigint; gasWei: bigint; role: Role; error?: string }

type Call = { address: Address; abi: Abi | readonly unknown[]; functionName: string; args?: readonly unknown[]; value?: bigint;
  gas?: bigint; maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint }; // a bounded send: at most gas × maxFeePerGas

/// Sends as a role and journals each transaction: its hash and nonce before waiting, its receipt after.
/// A receipt timeout leaves the transaction `submitted` in the journal; `reconcile()` settles it later.
export class Tx {
  log: TxRecord[] = [];
  constructor(private c: Clients, private quiet = false, public journal = new TxJournal(), private receiptTimeoutMs = 120_000) {}
  get gas(): bigint { return this.log.reduce((a, r) => a + r.gasUsed, 0n); }

  /// Picks the nonce, sends, and journals the hash before anything can go wrong while waiting.
  private async submit(role: Role, label: string, send: (nonce: number) => Promise<Hex>, refusal?: string): Promise<Hex> {
    const from = (await this.c.account(role)).address;
    const nonce = await this.c.pub.getTransactionCount({ address: from, blockTag: 'pending' });
    const hash = await send(nonce);
    this.journal.add({ chainId: this.c.net.chainId, hash, role, label, nonce, from, status: 'submitted', ...(refusal ? { refusal } : {}) });
    return hash;
  }

  async send(role: Role, label: string, req: Call): Promise<TxRecord> {
    const w = await this.c.wallet(role);
    const hash = await this.submit(role, label, (nonce) => w.writeContract({ ...req, args: req.args ?? [], nonce } as any));
    return this.wait(role, label, hash);
  }
  /// Send a call the vault must refuse, so the refusal has its own receipt on chain (a failed transaction).
  /// The expected refusal comes from a simulation first; a node or network failure there is not a refusal.
  async refused(role: Role, label: string, req: Call): Promise<TxRecord> {
    let f: Failure | null = null;
    try { await this.c.pub.simulateContract({ ...req, args: req.args ?? [], account: await this.c.account(role) } as any); } catch (e) { f = classify(e); }
    if (!f) throw new CodedError('expected_refusal_but_would_succeed');
    if (f.kind !== 'refusal') throw new CodedError(f.code);
    const w = await this.c.wallet(role);
    const full = `${label} → refused: ${f.name}`;
    const hash = await this.submit(role, full, (nonce) => w.writeContract({ ...req, args: req.args ?? [], gas: 600_000n, nonce } as any), f.name); // fixed gas: no estimate, so it is sent
    return this.wait(role, full, hash, f.name);
  }
  async deploy(role: Role, label: string, art: { abi: Abi; bytecode: Hex }, args: unknown[]): Promise<{ address: Address; rec: TxRecord }> {
    const w = await this.c.wallet(role);
    const hash = await this.submit(role, label, (nonce) => w.deployContract({ abi: art.abi, bytecode: art.bytecode, args, nonce } as any));
    const rec = await this.wait(role, label, hash);
    const rc = await this.c.pub.getTransactionReceipt({ hash });
    return { address: rc.contractAddress!, rec };
  }
  async pay(role: Role, label: string, to: Address, value: bigint): Promise<TxRecord> {
    const w = await this.c.wallet(role);
    return this.wait(role, label, await this.submit(role, label, (nonce) => w.sendTransaction({ to, value, nonce } as any)));
  }

  private settle(line: Pick<JournalLine, 'hash' | 'role' | 'label'>, rc: TransactionReceipt): JournalLine {
    return this.journal.add({ chainId: this.c.net.chainId, hash: line.hash, role: line.role, label: line.label, status: rc.status === 'success' ? 'success' : 'reverted',
      gasUsed: rc.gasUsed.toString(), gasWei: (rc.gasUsed * rc.effectiveGasPrice).toString(), block: rc.blockNumber.toString() });
  }

  private async wait(role: Role, label: string, hash: Hex, expectError?: string): Promise<TxRecord> {
    const rc = await this.c.pub.waitForTransactionReceipt({ hash, timeout: this.receiptTimeoutMs });
    this.settle({ hash, role, label }, rc); // journaled whatever the outcome, so its gas is never lost
    if ((rc.status === 'success') !== !expectError) throw new CodedError(expectError ? 'refusal_expected_but_mined' : 'reverted_on_chain');
    const rec = { label, hash, link: txLink(this.c.net, hash), gasUsed: rc.gasUsed, gasWei: rc.gasUsed * rc.effectiveGasPrice, role, ...(expectError ? { error: expectError } : {}) };
    this.log.push(rec);
    if (!this.quiet) console.log(`  ${label.padEnd(44)} ${rec.link}`);
    return rec;
  }

  /// Settle every journaled transaction still marked submitted on this chain: by its receipt, or as
  /// replaced once its nonce is used by something else. Returns those still waiting; nothing new should
  /// be sent while any is.
  async reconcile(): Promise<JournalLine[]> {
    const open: JournalLine[] = [];
    for (const l of this.journal.pending(this.c.net.chainId)) {
      const rc = await this.c.pub.getTransactionReceipt({ hash: l.hash as Hex }).catch((e) => {
        if (e instanceof TransactionReceiptNotFoundError) return null;
        throw e;
      });
      if (rc) { this.settle(l, rc); continue; }
      if (l.from && l.nonce !== undefined && (await this.c.pub.getTransactionCount({ address: l.from as Address, blockTag: 'latest' })) > l.nonce) {
        this.journal.add({ chainId: l.chainId, hash: l.hash, role: l.role, label: l.label, status: 'replaced' });
        continue;
      }
      open.push(l);
    }
    return open;
  }
}

export interface World {
  network: string;
  pool: Address; vault: Address; token0: Address; token1: Address;
  hsk: Address; usd: Address; hskIsToken0: boolean;
  dec0: number; dec1: number; fee: number; spacing: number;
  agent: Address; owner: Address;
}

export const tokenOrder = (a: Address, b: Address) => (BigInt(a) < BigInt(b) ? [a, b] : [b, a]) as [Address, Address];

/// Mandate from percentages around the fair price; ticks follow the pool's token order.
export function mandateFor(w: Pick<World, 'hskIsToken0' | 'dec0' | 'dec1' | 'spacing'>, fair: number, o: {
  stopDownPct: number; stopUpPct: number; maxHsk: bigint; maxUsd: bigint; maxSwapHsk: bigint; maxSwapUsd: bigint;
  minWidthTicks?: number; maxWidthTicks?: number; maxSpotTwapGap?: number; maxSwapMove?: number; minInterval?: number; twapWindow?: number;
}): Mandate {
  const tick = (usd: number) => (w.hskIsToken0 ? tickAtPrice(usd, w.dec0, w.dec1) : tickAtPrice(1 / usd, w.dec0, w.dec1));
  const a = tick(fair * (1 - o.stopDownPct / 100)), b = tick(fair * (1 + o.stopUpPct / 100));
  return {
    maxAmount0: w.hskIsToken0 ? o.maxHsk : o.maxUsd, maxAmount1: w.hskIsToken0 ? o.maxUsd : o.maxHsk,
    maxSwapIn0: w.hskIsToken0 ? o.maxSwapHsk : o.maxSwapUsd, maxSwapIn1: w.hskIsToken0 ? o.maxSwapUsd : o.maxSwapHsk,
    minWidth: o.minWidthTicks ?? 2 * w.spacing, maxWidth: o.maxWidthTicks ?? 2000,
    maxSpotTwapGap: o.maxSpotTwapGap ?? 400, maxSwapMove: o.maxSwapMove ?? 800,
    stopLower: Math.min(a, b), stopUpper: Math.max(a, b), minInterval: o.minInterval ?? 60, twapWindow: o.twapWindow ?? 60,
  };
}

export const mandateArgs = (m: Mandate) => ({ ...m });

export interface DemoOpts {
  fair: number; // USDT per HSK at the start
  staleBy: number; // pool opens at fair * (1 - staleBy): the gap the first inventory trade closes
  owner: { hsk: bigint; usd: bigint }; // owner's deposit into the vault
  lp: { hsk: bigint; usd: bigint; widthPct: number }; // background liquidity around the stale price
  taker: { hsk: bigint; usd: bigint };
  gas: Record<'agent' | 'keeper' | 'taker' | 'lp', bigint>; // native HSK the owner tops each role up to, for gas
  mandate: Omit<Parameters<typeof mandateFor>[2], never>;
}

export async function deployDemo(c: Clients, tx: Tx, o: DemoOpts): Promise<World> {
  const net = c.net;
  const owner = (await c.account('owner')).address;
  const addr = Object.fromEntries(await Promise.all((['agent', 'keeper', 'taker', 'lp'] as Role[]).map(async (r) => [r, (await c.account(r)).address]))) as Record<string, Address>;
  for (const r of ['agent', 'keeper', 'taker', 'lp'] as const) {
    const bal = await c.pub.getBalance({ address: addr[r] });
    if (bal < o.gas[r]) await tx.pay('owner', `gas for the ${r} key`, addr[r], o.gas[r] - bal);
  }
  const art = tokenArtifact();
  // mainnet's WHSK/USDT pool has WHSK as token0; deploy in the order that gives the mock pair the same order
  const nonce = BigInt(await c.pub.getTransactionCount({ address: owner }));
  const whskFirst = BigInt(getContractAddress({ from: owner, nonce })) < BigInt(getContractAddress({ from: owner, nonce: nonce + 1n }));
  const deployWhsk = () => tx.deploy('owner', 'deploy mWHSK (mock WHSK, 18 dp)', art, ['Mock WHSK (Ballast demo)', 'mWHSK', 18]);
  const deployUsdt = () => tx.deploy('owner', 'deploy mUSDT (mock USDT, 6 dp)', art, ['Mock USDT (Ballast demo)', 'mUSDT', 6]);
  let hsk: Address, usd: Address;
  if (whskFirst) { hsk = (await deployWhsk()).address; usd = (await deployUsdt()).address; }
  else { usd = (await deployUsdt()).address; hsk = (await deployWhsk()).address; }
  const [token0, token1] = tokenOrder(hsk, usd);
  const hskIsToken0 = token0 === hsk;
  if (!hskIsToken0) throw new Error('mock pair came out in the wrong token order');
  const dec0 = hskIsToken0 ? 18 : 6, dec1 = hskIsToken0 ? 6 : 18;
  const fee = 3000, spacing = 60;
  const stale = o.fair * (1 - o.staleBy);
  const p01 = (usdPerHsk: number) => (hskIsToken0 ? usdPerHsk : 1 / usdPerHsk);
  await tx.send('owner', 'open HSKSwap pool mWHSK/mUSDT 0.3% (off the exchange price)', { address: net.positionManager, abi: npmAbi, functionName: 'createAndInitializePoolIfNecessary', args: [token0, token1, fee, sqrtPriceFromPrice(p01(stale), dec0, dec1)] });
  const pool = (await c.pub.readContract({ address: net.factory, abi: factoryAbi, functionName: 'getPool', args: [token0, token1, fee] })) as Address;
  await tx.send('owner', 'raise pool TWAP memory (observations)', { address: pool, abi: poolAbi, functionName: 'increaseObservationCardinalityNext', args: [100] });

  const mint = (to: Address, t: Address, amt: bigint, who: string) => tx.send('owner', `mint ${who}`, { address: t, abi: erc20Abi, functionName: 'mint', args: [to, amt] });
  await mint(addr.lp, hsk, o.lp.hsk, 'mWHSK to the background LP');
  await mint(addr.lp, usd, o.lp.usd, 'mUSDT to the background LP');
  await mint(addr.taker, hsk, o.taker.hsk, 'mWHSK to the taker');
  await mint(addr.taker, usd, o.taker.usd, 'mUSDT to the taker');
  await mint(owner, hsk, o.owner.hsk, 'mWHSK to the owner');
  await mint(owner, usd, o.owner.usd, 'mUSDT to the owner');

  for (const t of [hsk, usd]) {
    await tx.send('lp', 'LP approves the position manager', { address: t, abi: erc20Abi, functionName: 'approve', args: [net.positionManager, maxUint256] });
    await tx.send('taker', 'taker approves the router', { address: t, abi: erc20Abi, functionName: 'approve', args: [net.router, maxUint256] });
  }
  const tA = tickAtPrice(p01(stale * (1 - o.lp.widthPct / 100)), dec0, dec1), tB = tickAtPrice(p01(stale * (1 + o.lp.widthPct / 100)), dec0, dec1);
  await tx.send('lp', `background LP: ±${o.lp.widthPct}% around the stale price`, {
    address: net.positionManager, abi: npmAbi, functionName: 'mint', args: [{
      token0, token1, fee, tickLower: alignTick(Math.min(tA, tB), spacing, 'down'), tickUpper: alignTick(Math.max(tA, tB), spacing, 'up'),
      amount0Desired: hskIsToken0 ? o.lp.hsk : o.lp.usd, amount1Desired: hskIsToken0 ? o.lp.usd : o.lp.hsk, amount0Min: 0n, amount1Min: 0n,
      recipient: addr.lp, deadline: maxUint256,
    }],
  });

  const w0 = { hskIsToken0, dec0, dec1, spacing };
  const mandate = mandateFor(w0, o.fair, o.mandate);
  const vault = (await tx.deploy('owner', 'deploy BallastVault (owner = this key)', vaultArtifact(), [pool, net.positionManager, net.router, !hskIsToken0, addr.agent, mandate])).address;
  await ownerDeposit(tx, vault, hsk, o.owner.hsk, 'mWHSK');
  await ownerDeposit(tx, vault, usd, o.owner.usd, 'mUSDT');
  return { network: net.name, pool, vault, token0, token1, hsk, usd, hskIsToken0, dec0, dec1, fee, spacing, agent: addr.agent, owner };
}

/// Capital goes in through deposit(), which the vault counts (an approval of exactly the amount, used up by it).
export async function ownerDeposit(tx: Tx, vault: Address, token: Address, amount: bigint, name: string) {
  await tx.send('owner', `owner approves the vault for ${name}`, { address: token, abi: erc20Abi, functionName: 'approve', args: [vault, amount] });
  await tx.send('owner', `owner deposits ${name} into the vault`, { address: vault, abi: vaultArtifact().abi, functionName: 'deposit', args: [token, amount] });
}

export const DEMO_DEFAULTS = (fair: number): DemoOpts => ({
  fair, staleBy: 0.05,
  owner: { hsk: parseUnits('20000', 18), usd: parseUnits('1600', 6) },
  // background LP three times the vault, like a real pool that is much deeper than one vault
  lp: { hsk: parseUnits('60000', 18), usd: parseUnits('4800', 6), widthPct: 30 },
  taker: { hsk: parseUnits('600000', 18), usd: parseUnits('60000', 6) },
  // measured on a fork run: a taker swap ~120k gas, an agent rebalance ~600k; at ~1 gwei
  gas: { agent: parseUnits('0.008', 18), keeper: parseUnits('0.002', 18), taker: parseUnits('0.015', 18), lp: parseUnits('0.002', 18) },
  mandate: { stopDownPct: 12, stopUpPct: 25, maxHsk: parseUnits('40000', 18), maxUsd: parseUnits('3200', 6), maxSwapHsk: parseUnits('20000', 18), maxSwapUsd: parseUnits('1600', 6) },
});

// ---------------------------------------------------------------- the market around the desk (demo takers)

/// The taker trades the pool to a target USDT/HSK price (what other traders do when exchanges move).
export async function takerMoveTo(c: Clients, tx: Tx, w: World, usdPerHsk: number, label: string): Promise<TxRecord | null> {
  const slot0 = (await c.pub.readContract({ address: w.pool, abi: poolAbi, functionName: 'slot0' })) as readonly [bigint, number, ...unknown[]];
  const target = sqrtPriceFromPrice(w.hskIsToken0 ? usdPerHsk : 1 / usdPerHsk, w.dec0, w.dec1);
  if (target === slot0[0]) return null;
  const zeroForOne = target < slot0[0];
  const tokenIn = zeroForOne ? w.token0 : w.token1;
  const bal = (await c.pub.readContract({ address: tokenIn, abi: erc20Abi, functionName: 'balanceOf', args: [(await c.account('taker')).address] })) as bigint;
  return tx.send('taker', label, { address: c.net.router, abi: routerAbi, functionName: 'exactInputSingle', args: [{
    tokenIn, tokenOut: zeroForOne ? w.token1 : w.token0, fee: w.fee, recipient: (await c.account('taker')).address,
    amountIn: bal / 2n, amountOutMinimum: 0n, sqrtPriceLimitX96: target,
  }] });
}

/// One real mainnet swap, replayed at its real size and direction (amounts as in the pool's Swap event:
/// the positive side is what went into the pool).
export async function takerReplay(c: Clients, tx: Tx, w: World, sw: { amount0: string; amount1: string; block: number }): Promise<TxRecord> {
  const me = (await c.account('taker')).address;
  const sellWhsk = BigInt(sw.amount0) > 0n; // token0 is WHSK on mainnet and in the mock pair
  const amountIn = sellWhsk ? BigInt(sw.amount0) : BigInt(sw.amount1);
  return tx.send('taker', `mainnet flow, block ${sw.block}: ${sellWhsk ? 'sell' : 'buy'} WHSK`, { address: c.net.router, abi: routerAbi, functionName: 'exactInputSingle', args: [{
    tokenIn: sellWhsk ? w.hsk : w.usd, tokenOut: sellWhsk ? w.usd : w.hsk, fee: w.fee, recipient: me, amountIn, amountOutMinimum: 0n, sqrtPriceLimitX96: 0n }] });
}

/// Two-way flow that leaves the price where it was: buy HSK with `usd` mUSDT, then sell back what was bought.
export async function takerRoundTrip(c: Clients, tx: Tx, w: World, usd: bigint, label: string): Promise<TxRecord[]> {
  const me = (await c.account('taker')).address;
  const before = (await c.pub.readContract({ address: w.hsk, abi: erc20Abi, functionName: 'balanceOf', args: [me] })) as bigint;
  const buy = await tx.send('taker', `${label}: buy`, { address: c.net.router, abi: routerAbi, functionName: 'exactInputSingle', args: [{
    tokenIn: w.usd, tokenOut: w.hsk, fee: w.fee, recipient: me, amountIn: usd, amountOutMinimum: 0n, sqrtPriceLimitX96: 0n }] });
  const got = ((await c.pub.readContract({ address: w.hsk, abi: erc20Abi, functionName: 'balanceOf', args: [me] })) as bigint) - before;
  const sell = await tx.send('taker', `${label}: sell`, { address: c.net.router, abi: routerAbi, functionName: 'exactInputSingle', args: [{
    tokenIn: w.hsk, tokenOut: w.usd, fee: w.fee, recipient: me, amountIn: got, amountOutMinimum: 0n, sqrtPriceLimitX96: 0n }] });
  return [buy, sell];
}

export { sqrtPriceAtTick };
