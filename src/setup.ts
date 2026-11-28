// Building the world the desk runs in, through the real HSKSwap contracts:
//  - demo: a disclosed mock WHSK/USDT pair (18 and 6 decimals, WHSK as token0 like the mainnet pool), a fresh
//    HSKSwap pool opened off the exchange price, background liquidity from a separate LP, and a BallastVault
//    funded by the owner. Used on testnet and on a local fork.
//  - mainnet: a BallastVault on the real HSKSwap WHSK/USDT pool (tested on a mainnet fork; the real run waits
//    for the owner's gas card).
import { encodeDeployData, encodeFunctionData, getContractAddress, keccak256, maxUint256, parseTransaction, parseUnits, TransactionNotFoundError, TransactionReceiptNotFoundError, type Abi, type Account, type Address, type Hex, type TransactionReceipt, type TransactionSerializable } from 'viem';
import { erc20Abi, factoryAbi, npmAbi, poolAbi, routerAbi, tokenArtifact, vaultArtifact } from './abi.js';
import { txLink, type NetworkConfig } from './config.js';
import { classify, CodedError, nodeRefused, type Failure } from './errors.js';
import { TxJournal, type JournalLine } from './journal.js';
import type { Mandate } from './policy.js';
import { alignTick, sqrtPriceFromPrice, tickAtPrice } from './ticks.js';
import type { Clients, Role } from './wallet.js';

/// A send recovery cannot finish by itself (Tx.stuck), as the owner is asked to cancel it.
export interface Stuck { role: Role; from: Address; nonce: number; label: string; hashes: string[]; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }
export interface TxRecord { label: string; hash: Hex; link: string; gasUsed: bigint; gasWei: bigint; role: Role; error?: string }

type Call = { address: Address; abi: Abi | readonly unknown[]; functionName: string; args?: readonly unknown[]; value?: bigint;
  gas?: bigint; maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint; // a bounded send: at most gas × maxFeePerGas
  notAfter?: number }; // ms epoch: a price-dependent send is not signed after the price it rests on expires
type Raw = { to?: Address; data?: Hex; value?: bigint; gas?: bigint; maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint; notAfter?: number };
const expired = (notAfter?: number) => notAfter !== undefined && Date.now() > notAfter;
type Mined = { hash: Hex; from: Address; to: Address | null; input: Hex; value: bigint; nonce: number };

/// How the transaction mined at a nonce relates to the one we signed for it (viem's rule for its own wait):
/// the same call at another fee is a repricing (same effect); a zero-value self-send is a cancellation.
export function replacementKind(ours: { to?: Address | null; data?: Hex; value?: bigint }, mined: Mined): 'repriced' | 'cancelled' | 'replaced' {
  const to = (x?: Address | null) => (x ?? '').toLowerCase();
  if (to(mined.to) === to(ours.to) && (mined.input ?? '0x') === (ours.data ?? '0x') && mined.value === (ours.value ?? 0n)) return 'repriced';
  if (to(mined.to) === mined.from.toLowerCase() && mined.value === 0n) return 'cancelled';
  return 'replaced';
}

/// What a receipt cost its sender: gas used × effective gas price, plus the L1 data fee an OP Stack chain charges
/// on top (HSK Chain receipts carry `l1Fee`; viem's default receipt format passes it through as hex).
export const feeOf = (rc: TransactionReceipt): bigint => rc.gasUsed * rc.effectiveGasPrice + BigInt((rc as { l1Fee?: bigint | string | null }).l1Fee ?? 0);

/// Sends as a role, through one gate and one journal. Every transaction is signed here, journaled (hash,
/// nonce, the signed bytes) and only then broadcast, so a node that accepts it while the answer is lost
/// still leaves a record. Nothing is signed for a key while an earlier send of that key is unsettled, for
/// every caller alike (the desk, chat confirmations, the keeper, setup). Waiting resolves to whatever was
/// actually mined at the nonce: a repricing of the same call counts as that call; a different transaction
/// (replaced, cancelled) is journaled with its own hash and gas, and the send fails.
export class Tx {
  log: TxRecord[] = [];
  constructor(private c: Clients, private quiet = false, public journal = new TxJournal(), private receiptTimeoutMs = 120_000) {}
  get gas(): bigint { return this.log.reduce((a, r) => a + r.gasUsed, 0n); }

  /// The broadcast itself (a test can lose its answer). Reached only through `offer`.
  protected async broadcast(raw: Hex): Promise<void> { await this.c.pub.sendRawTransaction({ serializedTransaction: raw }); }

  // The boundary. Every signature this code asks for goes through `sign`, and every offer of signed bytes to a
  // node through `offer`; nothing else in the code base calls a signer or sends raw bytes. A deadline (`notAfter`,
  // when the mark a send was priced from expires) is checked by both, immediately before the call, with no
  // await between the check and the call: no signer is asked, and no node first handed a send, after it.

  /// Asks the key itself to sign, checking the deadline right before and again when the signature returns (a
  /// signature that came back late is discarded: it was never journaled or offered, so it initiated nothing).
  /// The key, not the wallet client: viem's walletClient.signTransaction reads the chain id from the node
  /// first, a round trip between the check and the key. The chain id signed in is the configured network's.
  private async sign(account: Account, { account: _a, from: _f, ...req }: Record<string, unknown>, notAfter?: number): Promise<Hex> {
    if (!account.signTransaction) throw new CodedError('tx:no_local_key');
    if (expired(notAfter)) throw new CodedError('quote:expired');
    const raw = await account.signTransaction({ ...req, chainId: this.c.net.chainId } as TransactionSerializable);
    if (expired(notAfter)) throw new CodedError('quote:expired');
    return raw;
  }
  /// Hands signed bytes to the node, unless this would be a first offer after the deadline: then it returns
  /// null without calling the node (the caller records that). `first` is false for bytes a node acknowledged.
  private offer(raw: Hex, notAfter: number | undefined, first: boolean): Promise<void> | null {
    if (first && expired(notAfter)) return null;
    return this.broadcast(raw);
  }

  private async submit(role: Role, label: string, { notAfter, ...call }: Raw, mark: Pick<JournalLine, 'refusal' | 'intent'> = {}): Promise<Hex> {
    const w = await this.c.wallet(role);
    const from = w.account.address;
    if ((await this.reconcile()).some((l) => l.from?.toLowerCase() === from.toLowerCase())) throw new CodedError('tx:unsettled');
    const nonce = await this.c.pub.getTransactionCount({ address: from, blockTag: 'pending' });
    const req = await w.prepareTransactionRequest({ account: w.account, chain: w.chain, ...call, nonce } as any);
    const sentBlock = (await this.c.pub.getBlockNumber({ cacheTime: 0 })).toString();
    const raw = await this.sign(w.account, req, notAfter);
    const hash = keccak256(raw);
    const base = { chainId: this.c.net.chainId, hash, role, label, nonce, from, ...mark, ...(notAfter !== undefined ? { notAfter } : {}) };
    this.journal.add({ ...base, status: 'signed', raw, sentBlock });
    const sent = this.offer(raw, notAfter, true);
    // the deadline passed while the line was written: known never offered, so it ends here (its nonce stays free)
    if (!sent) { this.journal.add({ ...base, status: 'unsent' }); throw new CodedError('quote:expired'); }
    await sent;
    this.journal.add({ ...base, status: 'submitted' });
    return hash;
  }

  async send(role: Role, label: string, req: Call): Promise<TxRecord> {
    const { address, abi, functionName, args, value, ...bound } = req; // bound: gas, fee cap, deadline
    const hash = await this.submit(role, label, { to: address, data: encodeFunctionData({ abi: abi as Abi, functionName, args: args ?? [] }), value, ...bound });
    return this.wait(role, label, hash);
  }
  /// Send a call the vault must refuse, so the refusal has its own receipt on chain (a failed transaction).
  /// The expected refusal comes from a simulation first; a node or network failure there is not a refusal.
  async refused(role: Role, label: string, req: Call): Promise<TxRecord> {
    let f: Failure | null = null;
    try { await this.c.pub.simulateContract({ ...req, args: req.args ?? [], account: await this.c.account(role) } as any); } catch (e) { f = classify(e); }
    if (!f) throw new CodedError('expected_refusal_but_would_succeed');
    if (f.kind !== 'refusal') throw new CodedError(f.code);
    const full = `${label} → refused: ${f.name}`;
    // fixed gas: no estimate (it would fail), so it is sent and mined as a revert
    const hash = await this.submit(role, full, { to: req.address, data: encodeFunctionData({ abi: req.abi as Abi, functionName: req.functionName, args: req.args ?? [] }), gas: 600_000n }, { refusal: f.name });
    return this.wait(role, full, hash, f.name);
  }
  /// A deployment is made once per journal and label. One this journal already holds (an earlier run that exited
  /// after broadcasting, settled here first) is returned if it was made for the same `intent` (by default the
  /// exact creation code and arguments); for any other intent this refuses, naming the contract that exists.
  async deploy(role: Role, label: string, art: { abi: Abi; bytecode: Hex }, args: unknown[], intent?: Hex): Promise<{ address: Address; rec: TxRecord }> {
    const data = encodeDeployData({ abi: art.abi, bytecode: art.bytecode, args });
    const want = intent ?? keccak256(data);
    await this.reconcile();
    const earlier = this.deployed(role, label);
    if (earlier) {
      if (earlier.intent !== want) throw new CodedError('deploy:exists', `"${label}" is already deployed at ${earlier.address} with other parameters; nothing sent`);
      return earlier;
    }
    await this.wait(role, label, await this.submit(role, label, { data }, { intent: want }));
    return this.deployed(role, label)!;
  }
  private deployed(role: Role, label: string): { address: Address; rec: TxRecord; intent?: string } | null {
    const j = this.journal.latest().filter((l) => l.chainId === this.c.net.chainId);
    const ours = j.find((l) => l.role === role && l.label === label && (l.status === 'success' || l.replacement === 'repriced'));
    const mined = ours?.status === 'success' ? ours : j.find((l) => l.hash === ours?.by);
    if (!mined?.contract) return null;
    const rec = { label, hash: mined.hash as Hex, link: txLink(this.c.net, mined.hash as Hex), gasUsed: BigInt(mined.gasUsed ?? 0), gasWei: BigInt(mined.gasWei ?? 0), role };
    return { address: mined.contract as Address, rec, intent: ours!.intent };
  }
  async pay(role: Role, label: string, to: Address, value: bigint): Promise<TxRecord> {
    return this.wait(role, label, await this.submit(role, label, { to, value }));
  }

  private settle(line: Pick<JournalLine, 'hash' | 'role' | 'label'>, rc: TransactionReceipt, extra: Partial<JournalLine> = {}): JournalLine {
    return this.journal.add({ chainId: this.c.net.chainId, hash: line.hash, role: line.role, label: line.label, status: rc.status === 'success' ? 'success' : 'reverted',
      gasUsed: rc.gasUsed.toString(), gasWei: feeOf(rc).toString(), block: rc.blockNumber.toString(),
      ...(rc.contractAddress ? { contract: rc.contractAddress } : {}), ...extra });
  }

  /// Settle ours by the receipt of whatever mined at its nonce. If that is ours (however it was found), it is an
  /// ordinary receipt. Otherwise ours lost its nonce to `mined`: one journal line, the mined one's receipt and gas
  /// pointing back at ours (`replaces`, `replacement`), which settles both; the journal shows ours as replaced by it.
  private async settleAt(ours: JournalLine, rc: TransactionReceipt, mined?: Mined): Promise<'own' | ReturnType<typeof replacementKind>> {
    if (rc.transactionHash.toLowerCase() === ours.hash.toLowerCase()) { this.settle(ours, rc); return 'own'; }
    const m = mined ?? ((await this.c.pub.getTransaction({ hash: rc.transactionHash })) as unknown as Mined);
    const sent = ours.raw ? parseTransaction(ours.raw as Hex) : {};
    const kind = replacementKind(sent as any, m);
    this.settle({ hash: m.hash, role: ours.role, label: `${ours.label} (${kind} at nonce ${m.nonce})` }, rc,
      { nonce: m.nonce, from: m.from, replaces: ours.hash, replacement: kind, ...(kind === 'repriced' && ours.refusal ? { refusal: ours.refusal } : {}) }); // the same call: the same expected refusal
    return kind;
  }

  private async wait(role: Role, label: string, hash: Hex, expectError?: string): Promise<TxRecord> {
    let replaced: { transaction: Mined } | undefined;
    const rc = await this.c.pub.waitForTransactionReceipt({ hash, timeout: this.receiptTimeoutMs, onReplaced: (r) => { replaced = r as any; } });
    const ours = this.journal.latest().find((l) => l.hash.toLowerCase() === hash.toLowerCase()) ?? { chainId: this.c.net.chainId, hash, role, label, status: 'submitted', t: '' };
    const kind = await this.settleAt(ours, rc, replaced?.transaction); // journaled whatever the outcome, so its gas is never lost
    if (kind !== 'own' && kind !== 'repriced') throw new CodedError(`tx:${kind}`);
    const mined = rc.transactionHash;
    if ((rc.status === 'success') !== !expectError) throw new CodedError(expectError ? 'refusal_expected_but_mined' : 'reverted_on_chain');
    const rec = { label, hash: mined, link: txLink(this.c.net, mined), gasUsed: rc.gasUsed, gasWei: feeOf(rc), role, ...(expectError ? { error: expectError } : {}) };
    this.log.push(rec);
    if (!this.quiet) console.log(`  ${label.padEnd(44)} ${rec.link}`);
    return rec;
  }

  /// The transaction `from` mined at `nonce`: in the block where the account's mined nonce count first passed
  /// it, found by bisection on that count between the block ours was signed at and the head (however late it
  /// mined, a few dozen reads).
  private async minedAt(from: Address, nonce: number, signedAt: bigint): Promise<Mined | null> {
    const count = (blockNumber: bigint) => this.c.pub.getTransactionCount({ address: from, blockNumber });
    let hi = await this.c.pub.getBlockNumber({ cacheTime: 0 });
    if ((await count(hi)) <= nonce) return null;
    let lo = signedAt > 0n ? signedAt - 1n : 0n;
    if ((await count(lo)) > nonce) lo = 0n; // used before we signed (another process): search from genesis
    while (hi - lo > 1n) { const mid = (lo + hi) / 2n; if ((await count(mid)) > nonce) hi = mid; else lo = mid; }
    const blk = await this.c.pub.getBlock({ blockNumber: hi, includeTransactions: true });
    return (blk.transactions.find((x: any) => x.from.toLowerCase() === from.toLowerCase() && x.nonce === nonce) as unknown as Mined) ?? null;
  }

  /// Sends recovery cannot finish by itself: unsettled, their nonce unused, and no node holds any send at that nonce (a send whose
  /// deadline passed before any node acknowledged it is never offered again). One entry per sender and nonce,
  /// with the journal's role and sender, and a fee ceiling twice the highest of them (enough to replace any).
  async stuck(): Promise<Stuck[]> {
    // a nonce is stuck as a whole: if the node holds any of its sends (the original, a re-offer, our cancellation),
    // the nonce is in the mempool and not stuck
    const by = new Map<string, { s: Stuck; held: boolean }>();
    for (const l of await this.reconcile()) {
      if (!l.raw || !l.from) continue;
      if ((await this.c.pub.getTransactionCount({ address: l.from as Address, blockTag: 'latest' })) > l.nonce!) continue;
      const t = parseTransaction(l.raw as Hex), k = `${l.from.toLowerCase()}:${l.nonce}`, g = by.get(k), s = g?.s;
      const fee = 2n * (t.maxFeePerGas ?? t.gasPrice ?? 0n), tip = 2n * (t.maxPriorityFeePerGas ?? t.gasPrice ?? 0n);
      by.set(k, { held: !!g?.held || (await this.known(l.hash as Hex)), s: { role: l.role as Role, from: l.from as Address, nonce: l.nonce!,
        label: s?.label ?? l.label, hashes: [...(s?.hashes ?? []), l.hash],
        maxFeePerGas: s && s.maxFeePerGas > fee ? s.maxFeePerGas : fee, maxPriorityFeePerGas: s && s.maxPriorityFeePerGas > tip ? s.maxPriorityFeePerGas : tip } });
    }
    return [...by.values()].filter((g) => !g.held).map((g) => g.s);
  }

  /// Cancels a stuck send as the owner confirmed it: a zero-value send from the journal's sender to itself at
  /// that nonce, at exactly the given fee caps (at most 21,000 gas). Refused before any signature if it is not
  /// stuck as named, or if the role's wallet is not that sender (a key rotated since cannot cancel its nonce).
  /// A node's refusal (e.g. no funds for the fee) reaches the caller and ends this cancellation (`rejected`): it is
  /// never offered again or priced over; the stuck send stays, for a new confirmation. A lost answer is not a
  /// refusal: that line stays open, and its same bytes are offered again like any send a node may hold.
  async cancelStuck(s: Omit<Stuck, 'label' | 'hashes'>): Promise<TxRecord> {
    const now = (await this.stuck()).find((x) => x.role === s.role && x.from.toLowerCase() === s.from.toLowerCase() && x.nonce === s.nonce);
    if (!now) throw new CodedError('tx:not_stuck');
    const w = await this.c.wallet(s.role);
    if (w.account.address.toLowerCase() !== s.from.toLowerCase()) throw new CodedError('tx:wrong_wallet');
    const req = await w.prepareTransactionRequest({ account: w.account, chain: w.chain, chainId: this.c.net.chainId, to: s.from, value: 0n, nonce: s.nonce, gas: 21_000n,
      maxFeePerGas: s.maxFeePerGas, maxPriorityFeePerGas: s.maxPriorityFeePerGas } as any);
    const sentBlock = (await this.c.pub.getBlockNumber({ cacheTime: 0 })).toString();
    const raw = await this.sign(w.account, req);
    const label = `cancel: ${now.label} (owner-confirmed, nonce ${s.nonce})`;
    const base = { chainId: this.c.net.chainId, hash: keccak256(raw), role: s.role, label, nonce: s.nonce, from: s.from, cancels: now.hashes.at(-1) };
    this.journal.add({ ...base, status: 'signed', raw, sentBlock });
    try { await this.offer(raw, undefined, true); } catch (e) { if (nodeRefused(e)) this.journal.add({ ...base, status: 'rejected' }); throw e; }
    this.journal.add({ ...base, status: 'submitted' });
    return this.wait(s.role, label, base.hash);
  }
  private known(hash: Hex): Promise<boolean> {
    return this.c.pub.getTransaction({ hash }).then(() => true, (e) => {
      if (e instanceof TransactionNotFoundError) return false;
      throw e;
    });
  }

  /// Settle every journaled transaction not yet settled on this chain: by its own receipt, or by whatever mined
  /// at its nonce instead. Nothing else settles one: while its nonce is unused, a node that does not know it
  /// proves nothing (another node may still mine it), so its signed bytes are broadcast again and it stays
  /// open. Returns those still unsettled; nothing is signed for their keys while any is.
  async reconcile(): Promise<JournalLine[]> {
    const open: JournalLine[] = [];
    for (const l of this.journal.pending(this.c.net.chainId)) {
      const rc = await this.c.pub.getTransactionReceipt({ hash: l.hash as Hex }).catch((e) => {
        if (e instanceof TransactionReceiptNotFoundError) return null;
        throw e;
      });
      if (rc) { await this.settleAt(l, rc); continue; }
      const used = await this.c.pub.getTransactionCount({ address: l.from as Address, blockTag: 'latest' });
      if (used > l.nonce!) {
        const mined = await this.minedAt(l.from as Address, l.nonce!, BigInt(l.sentBlock ?? 0));
        if (mined) { await this.settleAt(l, await this.c.pub.getTransactionReceipt({ hash: mined.hash }), mined); continue; }
        open.push(l); // its nonce is used but the transaction that used it is not found yet: hold
        continue;
      }
      // unknown here and its nonce unused: offer the same signed bytes again (an error, e.g. "already known" or
      // a nonce that just got used, settles nothing either way; the next pass looks again). A send no node ever
      // acknowledged is not offered after its deadline (`offer`): it stays open, and only the owner can cancel
      // it (`stuck`, `cancelStuck`). Recovery signs nothing and pays nothing on its own.
      if (l.raw && !(await this.known(l.hash as Hex))) await this.offer(l.raw as Hex, l.notAfter, l.status === 'signed')?.catch(() => undefined);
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

