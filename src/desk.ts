// One desk tick: read the vault and the market, decide, let the AI advisor review, execute, record.
import { keccak256, toBytes, type Address, type Hex } from 'viem';
import { erc20Abi, npmAbi, poolAbi, vaultArtifact } from './abi.js';
import { txLink, type NetworkConfig } from './config.js';
import { Ledger } from './ledger.js';
import type { FairFeed } from './market.js';
import { decide, type Action, type DeskState, type Mandate, type Settings } from './policy.js';
import { amountsForLiquidity, priceFromSqrt, sqrtPriceAtTick } from './v3math.js';
import type { Clients } from './wallet.js';
import type { Advisor } from './advisor.js';

export interface DeskConfig {
  vault: Address;
  hskIsToken0: boolean;
  start: { amount0: bigint; amount1: bigint }; // what the owner deposited: the "just hold" benchmark
}

export interface Snapshot { state: DeskState; navUsd: number; holdUsd: number; feesUsd: number; vsHoldPct: number; tokenId: bigint }

export class Desk {
  private vaultAbi = vaultArtifact().abi;
  constructor(private c: Clients, private cfg: DeskConfig, private feed: FairFeed, public ledger: Ledger, private advisor: Advisor, public settings: Settings) {}

  get net(): NetworkConfig { return this.c.net; }

  private async read<T>(address: Address, abi: any, functionName: string, args: unknown[] = []): Promise<T> {
    return (await this.c.pub.readContract({ address, abi, functionName, args })) as T;
  }

  async snapshot(fair: number, sigma1m: number): Promise<Snapshot> {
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
    const [slot0, twapTick, dec0, dec1, spacing, fee, bal0, bal1, block] = await Promise.all([
      this.read<any>(pool, poolAbi, 'slot0'), this.read<number>(v, this.vaultAbi, 'twapTick'),
      this.read<number>(token0, erc20Abi, 'decimals'), this.read<number>(token1, erc20Abi, 'decimals'),
      this.read<number>(pool, poolAbi, 'tickSpacing'), this.read<number>(pool, poolAbi, 'fee'),
      this.read<bigint>(token0, erc20Abi, 'balanceOf', [v]), this.read<bigint>(token1, erc20Abi, 'balanceOf', [v]),
      this.c.pub.getBlock(),
    ]);
    const sqrtP: bigint = slot0[0];
    const spotTick: number = slot0[1];
    const p01 = priceFromSqrt(sqrtP, dec0, dec1); // token1 per token0
    const poolPrice = this.cfg.hskIsToken0 ? p01 : 1 / p01;

    let position: DeskState['position'] = null;
    if (tokenId !== 0n) {
      const pos = await this.read<any>(npm, npmAbi, 'positions', [tokenId]);
      const [a0, a1] = amountsForLiquidity(sqrtP, sqrtPriceAtTick(pos[5]), sqrtPriceAtTick(pos[6]), pos[7]);
      // fees owed: simulate collect() as the vault (an eth_call, nothing is sent)
      const { result } = await this.c.pub.simulateContract({ address: npm, abi: npmAbi, functionName: 'collect', account: v,
        args: [{ tokenId, recipient: v, amount0Max: 2n ** 128n - 1n, amount1Max: 2n ** 128n - 1n }] });
      position = { tickLower: pos[5], tickUpper: pos[6], amount0: a0, amount1: a1, fees0: result[0], fees1: result[1] };
    }
    // value everything in USDT at the exchange (fair) price
    const usd = (x0: bigint, x1: bigint) => {
      const h = this.cfg.hskIsToken0 ? Number(x0) / 10 ** dec0 : Number(x1) / 10 ** dec1;
      const u = this.cfg.hskIsToken0 ? Number(x1) / 10 ** dec1 : Number(x0) / 10 ** dec0;
      return h * fair + u;
    };
    const earned0 = await this.read<bigint>(v, this.vaultAbi, 'feesEarned0');
    const earned1 = await this.read<bigint>(v, this.vaultAbi, 'feesEarned1');
    const navUsd = usd(bal0 + (position?.amount0 ?? 0n) + (position?.fees0 ?? 0n), bal1 + (position?.amount1 ?? 0n) + (position?.fees1 ?? 0n));
    const holdUsd = usd(this.cfg.start.amount0, this.cfg.start.amount1);
    const feesUsd = usd(earned0 + (position?.fees0 ?? 0n), earned1 + (position?.fees1 ?? 0n));
    const vsHoldPct = holdUsd > 0 ? ((navUsd - holdUsd) / holdUsd) * 100 : 0;
    const state: DeskState = {
      fair, sigma1m, spotTick, twapTick, poolPrice, hskIsToken0: this.cfg.hskIsToken0, dec0, dec1, spacing,
      feeBps: fee / 100, bal0, bal1, position, lossVsHoldPct: -vsHoldPct, mandate, stopped, paused,
      secondsSinceRebalance: Number(block.timestamp - last),
    };
    return { state, navUsd, holdUsd, feesUsd, vsHoldPct, tokenId };
  }

  /// One tick. Returns the ledger entry.
  async tick(): Promise<{ action: Action; entry: ReturnType<Ledger['add']> }> {
    const q = await this.feed.next();
    const snap = await this.snapshot(q.price, this.feed.sigma1m());
    let action = decide(snap.state, this.settings);
    const review = await this.advisor.review(action, snap.state, this.settings);
    let widthNote = '';
    if (action.kind === 'rebalance' && review.verdict === 'skip' && !action.swap) {
      action = { kind: 'hold', reason: `AI advisor skipped the re-quote: ${review.reason}`, facts: action.facts };
    } else if (action.kind === 'rebalance' && (review.verdict === 'widen' || review.verdict === 'tighten') && action.mint) {
      const { rangeFor } = await import('./policy.js');
      const r = rangeFor(snap.state, this.settings, review.verdict === 'widen' ? 1.5 : 0.75);
      action.mint.tickLower = r.tickLower; action.mint.tickUpper = r.tickUpper;
      widthNote = ` AI advisor ${review.verdict}ed the range.`;
    }
    const note = { at: q.at, fair: q.price, sources: q.sources, action: action.kind, reason: action.reason + widthNote, facts: action.facts, advisor: review };
    const noteHash = keccak256(toBytes(JSON.stringify(note, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))));
    const txs = await this.execute(action, noteHash);
    const after = action.kind === 'hold' ? snap : await this.snapshot(q.price, this.feed.sigma1m());
    const entry = this.ledger.add({
      kind: action.kind, reason: action.reason + widthNote, noteHash, advisor: review, txs,
      nav: { fair: q.price, navUsd: after.navUsd, holdUsd: after.holdUsd, feesUsd: after.feesUsd, vsHoldPct: after.vsHoldPct },
      facts: { ...action.facts, sources: q.sources },
    });
    return { action, entry };
  }

  async send(label: string, functionName: string, args: unknown[]): Promise<{ label: string; hash: Hex; link: string }> {
    const w = await this.c.wallet('agent');
    const hash = await w.writeContract({ address: this.cfg.vault, abi: this.vaultAbi, functionName, args } as any);
    const rc = await this.c.pub.waitForTransactionReceipt({ hash });
    if (rc.status !== 'success') throw new Error(`${label} reverted: ${hash}`);
    return { label, hash, link: txLink(this.net, hash) };
  }

  private async execute(a: Action, noteHash: Hex) {
    if (a.kind === 'hold') {
      if (process.env.LOG_HOLDS === '1') return [await this.send('hold receipt', 'logDecision', [noteHash])];
      return [];
    }
    if (a.kind === 'exit') return [await this.send('exit to base (agent stop-loss)', 'exitToBase', [noteHash])];
    const p = {
      closeCurrent: a.close,
      swapAmountIn: a.swap?.amountIn ?? 0n, zeroForOne: a.swap?.zeroForOne ?? false, swapLimitTick: a.swap?.limitTick ?? 0, swapMinOut: 0n,
      mintNew: !!a.mint, tickLower: a.mint?.tickLower ?? 0, tickUpper: a.mint?.tickUpper ?? 0,
      amount0Desired: a.mint?.amount0 ?? 0n, amount1Desired: a.mint?.amount1 ?? 0n, amount0Min: 0n, amount1Min: 0n,
      noteHash,
    };
    const label = [a.close ? 'close' : null, a.swap ? 'arbitrage swap' : null, a.mint ? 'quote liquidity' : null].filter(Boolean).join(' + ');
    return [await this.send(label, 'rebalance', [p])];
  }
}
