// One desk tick: read the vault and the market, decide (policy.ts, deterministic), execute, record.
import { keccak256, toBytes, type Address, type Hex } from 'viem';
import { erc20Abi, npmAbi, poolAbi, vaultArtifact } from './abi.js';
import { type NetworkConfig } from './config.js';
import { Ledger, type Pnl } from './ledger.js';
import { utc, type FairFeed, type FairQuote } from './market.js';
import { decide, type Action, type DeskState, type Mandate, type Settings } from './policy.js';
import { amountsForLiquidity, priceFromSqrt, sqrtPriceAtTick } from './v3math.js';
import type { Clients } from './wallet.js';
import { classify, CodedError } from './errors.js';
import type { Tx } from './setup.js';
import { checkSettings, type SettingsStore } from './settings.js';

export interface DeskConfig {
  vault: Address;
  hskIsToken0: boolean;
  start: { amount0: bigint; amount1: bigint }; // what the owner deposited: the "just hold" benchmark
  startFair: number; // the exchange price when it was deposited: the "start" benchmark
}

/// Gas an exit takes at most (pull + one sale; testnet-2 used 365k + 172k), with room: kept in reserve.
export const EXIT_GAS_UNITS = 1_200_000n;
/// The gas limit every rebalance is sent with (testnet-2's largest used 803k), so its cost is bounded.
export const REBALANCE_GAS_LIMIT = 1_200_000n;

/// The fee cap a tick prices its sends at; a send never pays more per gas than this.
export interface FeeCap { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }

export interface Snapshot extends Pnl { state: DeskState; tokenId: bigint; fees: FeeCap }

type Sent = { label: string; hash: string; link: string; gasWei: string };

export class Desk {
  private vaultAbi = vaultArtifact().abi;
  /// The last quote the feed gave, with the exchange's own time (marks between ticks carry that time).
  lastQuote: FairQuote | null = null;
  constructor(private c: Clients, public cfg: DeskConfig, public feed: FairFeed, public ledger: Ledger, public settings: Settings, private tx: Tx,
    private store?: SettingsStore) {}

  /// A new quote from the feed; it refuses one that is stale or malformed (market.ts).
  async quote(): Promise<FairQuote> {
    const q = await this.feed.next();
    this.lastQuote = q;
    return q;
  }

  /// The only way settings change: checked whole, applied, and saved (when the desk has a store) at once.
  applySettings(next: Settings): void {
    const s = checkSettings(next);
    this.store?.save(s);
    this.settings = s;
  }

  get net(): NetworkConfig { return this.c.net; }

  private async read<T>(address: Address, abi: any, functionName: string, args: unknown[] = []): Promise<T> {
    return (await this.c.pub.readContract({ address, abi, functionName, args })) as T;
  }

  /// The agent key's network fees so far: every agent receipt in the transaction journal, once each
  /// (its decisions and the refused orders it was made to try; they cost gas too).
  private gasWeiSpent(): bigint { return this.tx.journal.gasWei(this.c.net.chainId, ['agent']); }

  async snapshot(fair: number, priceAt = Math.floor(Date.now() / 1000)): Promise<Snapshot> {
    const v = this.cfg.vault;
    const [pool, npm, token0, token1, tokenId, stopped, paused, last] = await Promise.all([
      this.read<Address>(v, this.vaultAbi, 'pool'), this.read<Address>(v, this.vaultAbi, 'positionManager'),
      this.read<Address>(v, this.vaultAbi, 'token0'), this.read<Address>(v, this.vaultAbi, 'token1'),
      this.read<bigint>(v, this.vaultAbi, 'tokenId'), this.read<boolean>(v, this.vaultAbi, 'stopped'),
      this.read<boolean>(v, this.vaultAbi, 'paused'), this.read<bigint>(v, this.vaultAbi, 'lastRebalance'),
    ]);
    const m = await this.read<any>(v, this.vaultAbi, 'getMandate');
    const mandate: Mandate = {
      maxAmount0: m.maxAmount0, maxAmount1: m.maxAmount1, maxSwapIn0: m.maxSwapIn0, maxSwapIn1: m.maxSwapIn1,
      minWidth: m.minWidth, maxWidth: m.maxWidth, maxSpotTwapGap: m.maxSpotTwapGap, maxSwapMove: m.maxSwapMove,
      stopLower: m.stopLower, stopUpper: m.stopUpper, minInterval: m.minInterval, twapWindow: m.twapWindow,
    };
    const agent = (await this.c.account('agent')).address;
    const [slot0, twapTick, dec0, dec1, spacing, fee, bal0, bal1, block, gasLeftWei, fees, earned0, earned1] = await Promise.all([
      this.read<any>(pool, poolAbi, 'slot0'), this.read<number>(v, this.vaultAbi, 'twapTick'),
      this.read<number>(token0, erc20Abi, 'decimals'), this.read<number>(token1, erc20Abi, 'decimals'),
      this.read<number>(pool, poolAbi, 'tickSpacing'), this.read<number>(pool, poolAbi, 'fee'),
      this.read<bigint>(token0, erc20Abi, 'balanceOf', [v]), this.read<bigint>(token1, erc20Abi, 'balanceOf', [v]),
      this.c.pub.getBlock(), this.c.pub.getBalance({ address: agent }), this.c.pub.estimateFeesPerGas() as Promise<FeeCap>,
      this.read<bigint>(v, this.vaultAbi, 'feesEarned0'), this.read<bigint>(v, this.vaultAbi, 'feesEarned1'),
    ]);
    const sqrtP: bigint = slot0[0];
    const p01 = priceFromSqrt(sqrtP, dec0, dec1); // token1 per token0
    const poolPrice = this.cfg.hskIsToken0 ? p01 : 1 / p01;

    let position: DeskState['position'] = null;
    if (tokenId !== 0n) {
      const pos = await this.read<any>(npm, npmAbi, 'positions', [tokenId]);
      const [a0, a1] = amountsForLiquidity(sqrtP, sqrtPriceAtTick(pos[5]), sqrtPriceAtTick(pos[6]), pos[7]);
      // fees owed: simulate collect() as the vault (an eth_call, nothing is sent)
      const { result } = await this.c.pub.simulateContract({ address: npm, abi: npmAbi, functionName: 'collect', account: v,
        args: [{ tokenId, recipient: v, amount0Max: 2n ** 128n - 1n, amount1Max: 2n ** 128n - 1n }] });
      position = { tickLower: pos[5], tickUpper: pos[6], amount0: a0, amount1: a1, fees0: result[0], fees1: result[1], liquidity: pos[7] };
    }
    // every figure in USDT at one exchange price
    const hskOf = (x0: bigint, x1: bigint) => (this.cfg.hskIsToken0 ? Number(x0) / 10 ** dec0 : Number(x1) / 10 ** dec1);
    const usdOf = (x0: bigint, x1: bigint) => (this.cfg.hskIsToken0 ? Number(x1) / 10 ** dec1 : Number(x0) / 10 ** dec0);
    const at = (price: number) => (x0: bigint, x1: bigint) => hskOf(x0, x1) * price + usdOf(x0, x1);
    const usd = at(fair);
    const owed0 = position?.fees0 ?? 0n, owed1 = position?.fees1 ?? 0n;
    // collected fees sit in the idle balances already; principal is everything that is not a fee
    const navUsd = usd(bal0 + (position?.amount0 ?? 0n) + owed0, bal1 + (position?.amount1 ?? 0n) + owed1);
    const feesUsd = usd(earned0 + owed0, earned1 + owed1);
    const startUsd = at(this.cfg.startFair)(this.cfg.start.amount0, this.cfg.start.amount1);
    const holdUsd = usd(this.cfg.start.amount0, this.cfg.start.amount1);
    const gasUsd = (Number(this.gasWeiSpent()) / 1e18) * fair; // HSK gas valued at the same price
    const vsHoldUsd = navUsd - gasUsd - holdUsd;
    const vsHoldPct = holdUsd > 0 ? (vsHoldUsd / holdUsd) * 100 : 0;
    const riskUsd = hskOf(bal0, bal1) * fair;
    const state: DeskState = {
      fair, spotTick: slot0[1], twapTick, poolPrice, hskIsToken0: this.cfg.hskIsToken0, dec0, dec1, spacing,
      feeBps: fee / 100, bal0, bal1, position, lossVsHoldPct: -vsHoldPct, mandate, stopped, paused,
      secondsSinceRebalance: Number(block.timestamp - last),
      gasLeftWei, gasReserveWei: EXIT_GAS_UNITS * fees.maxFeePerGas, sendCostWei: REBALANCE_GAS_LIMIT * fees.maxFeePerGas, riskUsd,
    };
    return {
      state, tokenId, fees, fair, priceAt, navUsd, principalUsd: navUsd - feesUsd, feesUsd, startUsd, holdUsd, gasUsd,
      vsStartUsd: navUsd - gasUsd - startUsd, vsHoldUsd, vsHoldPct,
    };
  }

  /// One tick. Returns the ledger entry. Nothing is sent while an earlier transaction has no receipt; each
  /// receipt is in the journal the moment it exists, and the decision's entry keeps every leg that went out
  /// even when a later leg or the closing mark fails (the failure is then rethrown as a code).
  async tick(): Promise<{ action: Action; entry: ReturnType<Ledger['add']> }> {
    const open = await this.tx.reconcile();
    if (open.length) {
      const action: Action = { kind: 'hold', reason: `Waiting: ${open.length} sent transaction(s) still without a receipt (${open.map((l) => l.hash.slice(0, 10)).join(', ')}); not sending another.`, facts: { pending: open.map((l) => l.hash) } };
      return { action, entry: this.ledger.add({ kind: 'hold', reason: action.reason, facts: action.facts }) };
    }
    let q: FairQuote;
    try { q = await this.quote(); } catch (e) {
      const code = classify(e).code, last = this.lastQuote;
      const action: Action = { kind: 'hold', reason: `No fresh exchange price (${code})${last ? `; the last was ${last.price} at ${utc(last)}` : ''}. Not acting on it; the vault's band stop does not depend on this price.`, facts: { error: code } };
      return { action, entry: this.ledger.add({ kind: 'hold', reason: action.reason, facts: action.facts }) };
    }
    const snap = await this.snapshot(q.price, q.at);
    let action = decide(snap.state, this.settings);
    const note = { at: q.at, fair: q.price, source: q.source, bid: q.bid, ask: q.ask, action: action.kind, reason: action.reason, facts: action.facts };
    const noteHash = keccak256(toBytes(JSON.stringify(note, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))));
    const txs: Sent[] = [];
    let reason: string | undefined, error: string | undefined;
    try { reason = await this.execute(action, noteHash, snap.fees, txs); } catch (e) { error = classify(e).code; }
    if (action.kind === 'exit' && txs.length === 0 && !error) action = { kind: 'hold', reason: reason ?? action.reason, facts: action.facts };
    let after: Snapshot | null = snap;
    if (txs.length) after = await this.snapshot(q.price, q.at).catch((e) => { error ??= classify(e).code; return null; });
    const nav = after ? (({ state: _s, tokenId: _t, fees: _f, ...n }) => n)(after) : undefined;
    const entry = this.ledger.add({
      kind: action.kind, reason: `${reason ?? action.reason}${error ? ` Interrupted: ${error}.` : ''}`, noteHash, txs, nav,
      facts: { ...action.facts, quote: q, ...(error ? { error } : {}) },
    });
    if (error) throw new CodedError(error);
    return { action, entry };
  }

  private async send(label: string, functionName: string, args: unknown[], bound?: { gas: bigint } & FeeCap): Promise<Sent> {
    const r = await this.tx.send('agent', label, { address: this.cfg.vault, abi: this.vaultAbi, functionName, args, ...bound });
    return { label: r.label, hash: r.hash, link: r.link, gasWei: r.gasWei.toString() };
  }

  /// The name of the custom error a call would revert with, or null if it would succeed. A node or network
  /// failure is not a refusal: it is thrown.
  private async wouldRevert(functionName: string, args: unknown[]): Promise<string | null> {
    try {
      await this.c.pub.simulateContract({ address: this.cfg.vault, abi: this.vaultAbi, functionName, args, account: await this.c.account('agent') });
      return null;
    } catch (e) {
      const f = classify(e);
      if (f.kind !== 'refusal') throw e;
      return f.name;
    }
  }

  /// Sends the action's legs, pushing each into `txs` as its receipt arrives. A hold sends nothing: its reason
  /// and inputs are recorded in the desk's ledger only. Returns a replacement reason, if any.
  private async execute(a: Action, noteHash: Hex, fees: FeeCap, txs: Sent[]): Promise<string | undefined> {
    if (a.kind === 'hold') return undefined;
    if (a.kind === 'exit') {
      // exit = two receipts: pull all liquidity (the vault stops), then sell the risk token within the TWAP bound
      if (a.pull) txs.push(await this.send('pull liquidity (agent loss limit)', 'pullLiquidity', [noteHash]));
      const why = await this.wouldRevert('exitSwap', [noteHash]);
      if (why === null) txs.push(await this.send('exit swap to USDT', 'exitSwap', [noteHash]));
      return why === 'NothingToSell' ? `${a.reason} Nothing sold: the pool is already past the bound (maxSwapMove from the TWAP); waiting.`
        : why ? `${a.reason} Exit swap not sent (${why}).` : undefined;
    }
    const p = {
      closeCurrent: a.close,
      swapAmountIn: a.swap?.amountIn ?? 0n, zeroForOne: a.swap?.zeroForOne ?? false, swapLimitTick: a.swap?.limitTick ?? 0, swapMinOut: 0n,
      mintNew: !!a.mint, tickLower: a.mint?.tickLower ?? 0, tickUpper: a.mint?.tickUpper ?? 0,
      amount0Desired: a.mint?.amount0 ?? 0n, amount1Desired: a.mint?.amount1 ?? 0n, amount0Min: 0n, amount1Min: 0n,
      noteHash,
    };
    const label = [a.close ? 'close' : null, a.swap ? 'inventory trade' : null, a.mint ? 'quote liquidity' : null].filter(Boolean).join(' + ');
    // sent at the gas limit and fee cap the budget check priced, so it cannot eat into the exit reserve
    txs.push(await this.send(label, 'rebalance', [p], { gas: REBALANCE_GAS_LIMIT, ...fees }));
    return undefined;
  }
}
