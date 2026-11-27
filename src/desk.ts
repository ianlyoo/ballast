// One desk tick: read the vault and the market, decide (policy.ts, deterministic), execute, record.
import { decodeFunctionResult, encodeFunctionData, keccak256, toBytes, type Address, type Hex } from 'viem';
import { erc20Abi, npmAbi, poolAbi, vaultArtifact } from './abi.js';
import { type NetworkConfig } from './config.js';
import { Ledger, type Pnl } from './ledger.js';
import { isFresh, MAX_QUOTE_AGE_S, utc, type FairFeed, type FairQuote } from './market.js';
import { decide, type Action, type DeskState, type Mandate, type Settings } from './policy.js';
import { priceFromSqrt } from './ticks.js';
import type { Clients } from './wallet.js';
import { classify, CodedError } from './errors.js';
import type { Tx } from './setup.js';
import { checkSettings, type SettingsStore } from './settings.js';
import { FlowBook, type Counters } from './flows.js';

export interface DeskConfig {
  vault: Address;
  hskIsToken0: boolean;
  flowsFile?: string; // where the owner's capital flows are valued (flows.ts); in memory if absent
}

/// Gas an exit takes at most (pull + one sale; testnet-2 used 365k + 172k), with room: kept in reserve.
export const EXIT_GAS_UNITS = 1_200_000n;
/// The gas limit every rebalance is sent with (testnet-2's largest used 803k), so its cost is bounded.
export const REBALANCE_GAS_LIMIT = 1_200_000n;

/// The fee cap a tick prices its sends at; a send never pays more per gas than this.
export interface FeeCap { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }

export interface Snapshot extends Pnl { state: DeskState; tokenId: bigint; fees: FeeCap; counters: Counters }

type Sent = { label: string; hash: string; link: string; gasWei: string };

export class Desk {
  private vaultAbi = vaultArtifact().abi;
  /// The last quote the feed gave, with the exchange's own time (marks between ticks carry that time).
  lastQuote: FairQuote | null = null;
  readonly flows: FlowBook;
  constructor(private c: Clients, public cfg: DeskConfig, public feed: FairFeed, public ledger: Ledger, public settings: Settings, private tx: Tx,
    private store?: SettingsStore) { this.flows = new FlowBook(cfg.flowsFile, c.net.chainId, cfg.vault); }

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

  /// The agent key's network fees so far: every agent receipt in the transaction journal, once each
  /// (its decisions and the refused orders it was made to try; they cost gas too).
  private gasWeiSpent(atBlock: bigint): bigint { return this.tx.journal.gasWei(this.c.net.chainId, ['agent'], atBlock); }

  /// Every chain read and simulation of one mark at one block, so a mark can never mix the state before and
  /// after a transaction. The position is valued the way the position manager itself would pay it out: an
  /// eth_call of multicall(decreaseLiquidity(all), collect(all)) as the vault. Principal is what the decrease
  /// returns; owed fees are what collect returns beyond it. No off-chain liquidity math.
  async snapshot(fair: number, priceAt = Math.floor(Date.now() / 1000)): Promise<Snapshot> {
    const v = this.cfg.vault;
    const blockNumber = await this.c.pub.getBlockNumber({ cacheTime: 0 }); // viem caches it for 4 s otherwise: a mark must see the latest block
    const read = <T>(address: Address, abi: any, functionName: string, args: unknown[] = []) =>
      this.c.pub.readContract({ address, abi, functionName, args, blockNumber }) as Promise<T>;
    const [d0, d1, w0, w1] = await Promise.all(['deposited0', 'deposited1', 'withdrawn0', 'withdrawn1'].map((f) => read<bigint>(v, this.vaultAbi, f)));
    const counters: Counters = { deposited0: d0, deposited1: d1, withdrawn0: w0, withdrawn1: w1 };
    const [pool, npm, token0, token1, tokenId, stopped, paused, last, m] = await Promise.all([
      read<Address>(v, this.vaultAbi, 'pool'), read<Address>(v, this.vaultAbi, 'positionManager'),
      read<Address>(v, this.vaultAbi, 'token0'), read<Address>(v, this.vaultAbi, 'token1'),
      read<bigint>(v, this.vaultAbi, 'tokenId'), read<boolean>(v, this.vaultAbi, 'stopped'),
      read<boolean>(v, this.vaultAbi, 'paused'), read<bigint>(v, this.vaultAbi, 'lastRebalance'), read<any>(v, this.vaultAbi, 'getMandate'),
    ]);
    const mandate: Mandate = {
      maxAmount0: m.maxAmount0, maxAmount1: m.maxAmount1, maxSwapIn0: m.maxSwapIn0, maxSwapIn1: m.maxSwapIn1,
      minWidth: m.minWidth, maxWidth: m.maxWidth, maxSpotTwapGap: m.maxSpotTwapGap, maxSwapMove: m.maxSwapMove,
      stopLower: m.stopLower, stopUpper: m.stopUpper, minInterval: m.minInterval, twapWindow: m.twapWindow,
    };
    const agent = (await this.c.account('agent')).address;
    // the pool's TWAP over the mandate's window; a pool younger than the window has none (the vault refuses the
    // read), and the mark, the loss limit and the pull do not need it: only planning a trade does (policy.ts)
    const twap = read<number>(v, this.vaultAbi, 'twapTick').catch((e) => { if (classify(e).kind === 'refusal') return null; throw e; });
    const [slot0, twapTick, dec0, dec1, spacing, fee, bal0, bal1, block, gasLeftWei, earned0, earned1] = await Promise.all([
      read<any>(pool, poolAbi, 'slot0'), twap,
      read<number>(token0, erc20Abi, 'decimals'), read<number>(token1, erc20Abi, 'decimals'),
      read<number>(pool, poolAbi, 'tickSpacing'), read<number>(pool, poolAbi, 'fee'),
      read<bigint>(token0, erc20Abi, 'balanceOf', [v]), read<bigint>(token1, erc20Abi, 'balanceOf', [v]),
      this.c.pub.getBlock({ blockNumber }), this.c.pub.getBalance({ address: agent, blockNumber }),
      read<bigint>(v, this.vaultAbi, 'feesEarned0'), read<bigint>(v, this.vaultAbi, 'feesEarned1'),
    ]);
    // the fee cap is for the next send, not a fact about this block
    const fees = (await this.c.pub.estimateFeesPerGas()) as FeeCap;
    const p01 = priceFromSqrt(slot0[0] as bigint, dec0, dec1); // token1 per token0
    const poolPrice = this.cfg.hskIsToken0 ? p01 : 1 / p01;

    let position: DeskState['position'] = null;
    if (tokenId !== 0n) {
      const pos = await read<any>(npm, npmAbi, 'positions', [tokenId]);
      const liquidity: bigint = pos[7];
      const max = 2n ** 128n - 1n;
      const calls: Hex[] = [];
      if (liquidity > 0n) calls.push(encodeFunctionData({ abi: npmAbi, functionName: 'decreaseLiquidity', args: [{ tokenId, liquidity, amount0Min: 0n, amount1Min: 0n, deadline: block.timestamp + 3600n }] }));
      calls.push(encodeFunctionData({ abi: npmAbi, functionName: 'collect', args: [{ tokenId, recipient: v, amount0Max: max, amount1Max: max }] }));
      const { result } = await this.c.pub.simulateContract({ address: npm, abi: npmAbi, functionName: 'multicall', args: [calls], account: v, blockNumber });
      const [p0, p1] = liquidity > 0n ? decodeFunctionResult({ abi: npmAbi, functionName: 'decreaseLiquidity', data: result[0] }) : [0n, 0n];
      const [c0, c1] = decodeFunctionResult({ abi: npmAbi, functionName: 'collect', data: result[result.length - 1] });
      position = { tickLower: pos[5], tickUpper: pos[6], amount0: p0, amount1: p1, fees0: c0 - p0, fees1: c1 - p1, liquidity };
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
    // capital: every flow at the price it was valued at; one not yet valued (since the last tick) at this price
    const flowUsd = (price: number, d: Counters) => at(price)(d.deposited0, d.deposited1) - at(price)(d.withdrawn0, d.withdrawn1);
    const capitalUsd = this.flows.capitalUsd(counters, Number(blockNumber), fair, flowUsd);
    // hold: the owner's wealth had he never deposited = net tokens in, at this price (a withdrawal moves both sides alike)
    const holdUsd = usd(d0 - w0, d1 - w1);
    const gasUsd = (Number(this.gasWeiSpent(blockNumber)) / 1e18) * fair; // HSK gas valued at the same price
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
      state, tokenId, fees, counters, fair, priceAt, block: Number(blockNumber), navUsd, principalUsd: navUsd - feesUsd, feesUsd, capitalUsd, holdUsd, gasUsd,
      vsCapitalUsd: navUsd - gasUsd - capitalUsd, vsHoldUsd, vsHoldPct,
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
    // the decision runs on a quote that is still fresh after the chain reads; one that aged during them is
    // replaced once, and a second miss is a hold
    let q: FairQuote | undefined, snap: Snapshot | undefined;
    for (let attempt = 0; attempt < 2 && !(q && snap && isFresh(q)); attempt++) {
      try { q = await this.quote(); } catch (e) {
        const code = classify(e).code, last = this.lastQuote;
        const action: Action = { kind: 'hold', reason: `No fresh exchange price (${code})${last ? `; the last was ${last.price} at ${utc(last)}` : ''}. Not acting on it; the vault's band stop does not depend on this price.`, facts: { error: code } };
        return { action, entry: this.ledger.add({ kind: 'hold', reason: action.reason, facts: action.facts }) };
      }
      snap = await this.snapshot(q.price, q.at);
    }
    if (!isFresh(q!)) {
      const action: Action = { kind: 'hold', reason: `The exchange price aged past ${MAX_QUOTE_AGE_S}s while the chain was read (twice); not acting on it.`, facts: { quote: q } };
      return { action, entry: this.ledger.add({ kind: 'hold', reason: action.reason, facts: action.facts }) };
    }
    q = q!; snap = snap!;
    this.flows.record(snap.counters, snap.block!, q.price, q.at); // the owner's new flows, valued at this quote
    let action = decide(snap.state, this.settings);
    const note = { at: q.at, fair: q.price, source: q.source, bid: q.bid, ask: q.ask, action: action.kind, reason: action.reason, facts: action.facts };
    const noteHash = keccak256(toBytes(JSON.stringify(note, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))));
    const txs: Sent[] = [];
    let reason: string | undefined, error: string | undefined;
    try { reason = await this.execute(action, noteHash, snap.fees, txs, (q.at + MAX_QUOTE_AGE_S) * 1000); } catch (e) { error = classify(e).code; }
    if (action.kind === 'exit' && txs.length === 0 && !error) action = { kind: 'hold', reason: reason ?? action.reason, facts: action.facts };
    let after: Snapshot | null = snap;
    if (txs.length) after = await this.snapshot(q.price, q.at).catch((e) => { error ??= classify(e).code; return null; });
    const nav = after ? (({ state: _s, tokenId: _t, fees: _f, counters: _c, ...n }) => n)(after) : undefined;
    const entry = this.ledger.add({
      kind: action.kind, reason: `${reason ?? action.reason}${error ? ` Interrupted: ${error}.` : ''}`, noteHash, note, txs, nav,
      facts: { ...action.facts, quote: q, ...(error ? { error } : {}) },
    });
    if (error) throw new CodedError(error);
    return { action, entry };
  }

  private async send(label: string, functionName: string, args: unknown[], bound?: { gas?: bigint; notAfter: number } & Partial<FeeCap>): Promise<Sent> {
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
  /// `notAfter` is when the quote the action was priced at expires: a rebalance, and the pull an agent loss limit
  /// decided on that mark, reach no node after it (setup.ts). The sale after a stop is not held back by it: it is
  /// bounded by the TWAP on chain, and a stop must be able to finish.
  private async execute(a: Action, noteHash: Hex, fees: FeeCap, txs: Sent[], notAfter: number): Promise<string | undefined> {
    if (a.kind === 'hold') return undefined;
    if (a.kind === 'exit') {
      // exit = two receipts: pull all liquidity (the vault stops), then sell the risk token within the TWAP bound
      if (a.pull) txs.push(await this.send('pull liquidity (agent loss limit)', 'pullLiquidity', [noteHash], { notAfter }));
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
    txs.push(await this.send(label, 'rebalance', [p], { gas: REBALANCE_GAS_LIMIT, ...fees, notAfter }));
    return undefined;
  }
}
