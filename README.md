# Ballast — a liquidity desk agent for HSKSwap

**Takers pay 0.3% on every swap. A maker is paid its share of the 0.3% on the flow it fills, and pays the fee only on the swaps it makes itself.**

Ballast is an agent that sits on the maker side of HSKSwap (HSK Chain's Uniswap‑V3 DEX). It holds one two‑sided quote (one concentrated‑liquidity position) around the price HSK trades at on exchanges. Tick by tick, and on the record, it decides whether the fee it is paid still covers the inventory risk it carries:

- **quote**: one position, centred on the exchange price, sized and bounded by your mandate;
- **wait**: when the pool is off the exchange price by less than fee + buffer, it does nothing and logs why, with the numbers;
- **inventory trade**: when the gap is larger, one bounded swap toward the exchange price (it pays the 0.3% on that swap), then a re‑quote;
- **pull out**: when the position falls behind simply holding by your loss limit, it pulls all liquidity (`pullLiquidity`) and then sells to USDT (`exitSwap`), as two separate receipts. The vault refuses any reopening until you resume it.

You set the mandate in plain English: *"tighten my stop: 8% below and 25% above"*, *"set my loss limit to 1% against holding"*, *"how am I doing against holding?"*. Anything that changes the on‑chain rules waits for your signature.

**Demo video** (2:38, English narration in an AI voice, light English subtitles burned in, the same lines in [`docs/ballast-demo.srt`](docs/ballast-demo.srt)): [`docs/ballast-demo.mp4`](docs/ballast-demo.mp4).

> Built for the HSK Chain Horizon Hackathon · Seoul, Track 1 (AI Agent Trading). Run live on HSK Chain testnet (chain 133) by this build (`runs/testnet-4`, 2026-11-28, see Results) on the real HSKSwap factory, position manager and router, with a **disclosed mock WHSK/USDT pair** (why, just below). Prices come from the real exchanges, the flow is a replay of real mainnet swaps, and a read‑only screen compares the real mainnet pool with the exchange price.

<!-- fig:pairs -->
Testnet does have WHSK/USDT pools, but they trade far from the market. At testnet block 36287738 (`runs/testnet-pairs.json`, `scripts/testnet-pairs.ts`): the 0.05% pool at 78.15 USDT per WHSK, the 0.3% pool at 54.21 USDT per WHSK, against 0.080‑ish on exchanges in the run. A desk anchored to the exchange price would see a permanent gap of about 681×, so the mock pair opens at the real price instead.
<!-- /fig:pairs -->

## The desk

![The dashboard: vault value, vs holding, fees, desk state, range against price, and the decision log](docs/dashboard.png)

*The dashboard on testnet-4's vault, on a local fork of HSK testnet pinned at block 36326134 and marked at the run's price (0.07964). Cards: value (principal + fees), against holding net of gas, fees earned, the desk's settings. Below: the range against the exchange price, the pool price and the stop band, then every decision with its numbers.*

![Chat: a stop-band change parsed by Gemini, previewed with its exact band, waiting for the owner's signature](docs/chat-preview.png)

*Chat on the same fork: "Tighten my stop: 8% below and 25% above the current price." The model only turns the sentence into a typed intent (`{"kind":"stopBand","lowerPct":8,"upperPct":25}`); the desk validates it and computes the band, and because it is an on-chain change it waits for the owner to confirm and sign.*

![Explorer: the keeper's stopOut on HSK testnet](docs/explorer-stopout.png)

*The real testnet run: a keeper key's `stopOut` on the vault after the pool's TWAP left the stop band, selling 16,156 mWHSK within the vault's TWAP cap.*

## How it fits together

```mermaid
flowchart LR
  owner(["Owner"]) -->|"chat"| server["Desk server (server/), 127.0.0.1"]
  server -->|"text"| intent["src/intent.ts: Gemini, or rules"]
  intent -->|"typed intent"| chat["src/chat.ts: validate"]
  chat -->|"size, interval, risk, loss limit"| desk
  chat -->|"on-chain change: preview"| owner
  owner -->|"confirm"| server
  server -->|"owner key: setStopBand, pause, resume, ownerClose, withdraw"| vault
  gate["Gate HSK/USDT order book"] -->|"exchange price"| desk["src/desk.ts: one tick"]
  pool[("HSKSwap pool: slot0, TWAP")] -->|"pool state"| desk
  desk -->|"inputs"| policy["src/policy.ts: pure decision"]
  policy -->|"decision and note hash"| desk
  desk -->|"agent key: rebalance, pull, exit"| vault["BallastVault.sol: mandate, caps, stop band"]
  keeper["scripts/keeper.ts: any key"] -->|"stopOut, once the TWAP leaves the band"| vault
  vault -->|"position manager, router"| pool
  desk -->|"receipts, decisions"| runs[("runs/: journal and ledger")]
```

No model sits between the market and the vault: the decision is `src/policy.ts`, and the vault refuses anything outside the mandate whoever asks.

## Why the maker side

HSKSwap's WHSK/USDT pool charges 0.3% (`pool.fee()` = 3000 on mainnet `0x4ff5…05dc`). A taker pays it on both legs of a round trip, so a gap has to beat about 0.6% plus slippage before trading it pays. A maker is on the other side of that fee.

<!-- fig:tape -->
On that pool, mainnet blocks 30400980–30703380 (7 days to 2026-11-27) had **944 swaps and about 19,410 USDT of volume from 19 senders, of which one automated wallet sent 903 (95.7%)** (`scripts/make-tape.ts`, written to `demo/tape.json`).
<!-- /fig:tape -->

Whether flow like that pays a maker more than it costs in inventory risk is exactly what the desk reports.

## What it can and cannot do

The rules live in `contracts/BallastVault.sol`, not in a prompt.

| The agent key **can** | The agent key **cannot** |
|---|---|
| open one position in the vault's one pool, inside the mandate's width and stop band | withdraw, transfer or approve tokens anywhere |
| close it (principal and fees are booked apart, in the event and in storage) | open a range narrower or wider than the mandate, or outside the stop band (`BadRange`) |
| make one inventory trade toward the exchange price: at most `maxSwapIn`, never more than `maxSwapMove` ticks from the pool's TWAP | act when the pool's spot is far from its own TWAP (a manipulation guard), or more often than `minInterval` |
| `pullLiquidity`, then `exitSwap` to USDT within the TWAP bound | reopen after a pull or a stop (`IsStopped`) until the owner resumes; sell before pulling (`NotStopped`) |

**Exit-path limits, stated plainly.** The caps on inventory, the cadence and the spot‑vs‑TWAP guard apply to `rebalance`. Once the agent pulls, `exitSwap` (and anyone's `stopOut`) may sell the whole risk balance, in stages, with only these limits: it sells toward the base asset only, to the vault only, and never past `maxSwapMove` ticks from the TWAP. There is no per‑sale cap on an exit and no on‑chain check against the exchange price; the exchange price lives off chain, in the agent. `pullLiquidity` itself reads no oracle and moves no price, so it works even when the pool's history is shorter than the owner's TWAP window.

**Approvals.** The vault grants the position manager or the router an allowance only inside the call that uses it, for exactly that call's amounts, and resets it to zero afterwards (the fork exit test below checks all four are zero). The spenders are fixed at deploy.

**Not built: a target exposure.** Chat sets size (a share of both token budgets), interval, risk (range width) and loss limit. It does not set a target HSK/USDT mix; the asset intent only explains that the pool is fixed. A bounded exposure target is deferred.

| The owner | Anyone (a keeper) |
|---|---|
| deposit (counted as capital in), pause; close the position it names (`ownerClose(id)`); resume, naming the stop it lifts (`resume(stopCount)` reverts `StaleStop` if a newer stop has fired); change the mandate, or only the stop band (`setStopBand`); withdraw (counted as capital out) | `stopOut()`: if the pool's TWAP is outside the stop band, close the position and sell to USDT, bounded by `maxSwapMove` from the TWAP. On a thin pool it can be called again to finish in stages |

**The stop is keeper‑side.** The vault checks the band on chain and lets anyone execute it, so it does not depend on the agent being online, but somebody has to send the transaction. `scripts/keeper.ts` is that somebody: an independent loop (any key, any machine) that simulates `stopOut` every interval and sends it only when it would succeed. In the demo a keeper key fired during the scripted outage; the desk server does **not** run a keeper, so continuous coverage exists only while someone runs `scripts/keeper.ts`.

**No language model in the decision path.** `src/policy.ts` is pure and deterministic. The model (Gemini, free tier) only turns chat into a typed intent, which the desk validates, and a rules parser stands behind it (`INTENT_MODEL=rules`). Every rebalance and exit carries the hash of its decision note (`noteHash`) in the vault's `Decision` / `Pulled` events, and the ledger keeps the exact note so it can be re‑hashed. A WAIT sends nothing: it is a local ledger entry only.

## Accounting

At one exchange price, stamped with its time (`snapshot` in `src/desk.ts`):

- **value** = idle balances + what the position manager would pay out for the position: an `eth_call` of `decreaseLiquidity(all)` + `collect(all)` as the vault. Principal is what the decrease returns, fees owed are what `collect` returns beyond it. Every read of one mark is pinned to one block, and the mark records it;
- **fees** = fees collected (booked on chain at each close, apart from principal) + fees owed; **principal** = value − fees;
- **gas** = the agent key's network fees, each receipt once by chain and hash, from the transaction journal (`journal.jsonl`: a line with the signed transaction before it is broadcast, one when the node has it, and one when its receipt, or the transaction that replaced it, is found; a key sends nothing new while one of its sends is unsettled; recovery offers only bytes already signed, and never signs or pays on its own: a send it cannot finish is cancelled only when the owner confirms it in chat ("cancel the stuck transaction": the sender, nonce and fee ceiling are shown, and the key in use must be that sender)), valued at the same price;
- **vs holding** = value − gas − the net tokens you put in (deposited minus withdrawn, per token) at today's price: how far ahead you are of never having deposited. **vs net capital in** = value − gas − each deposit minus each withdrawal, valued at the exchange price the desk held when it first saw that flow (its next tick). The vault counts flows that go through `deposit()` and `withdraw()`, so a withdrawal or a top-up at an unchanged price moves neither figure (`test/vault.test.ts`, "capital flows"). Tokens sent to the vault by a plain transfer are not counted as capital and would show as gain.

The position NFT is not burned on close; it stays as the record.

## Track clause → where

| Track 1 asks for… | Where in Ballast |
|---|---|
| monitor markets | `src/market.ts`: one exchange feed, the Gate HSK/USDT order-book mid, dated by the book's last change on the exchange's own clock; refused when that is older than 30 s, or the book is crossed or wider than 2%, and then the desk holds. A decision re‑prices once if its chain reads outlast the 30 s, and holds if the price is still stale |
| analyze on‑chain data | `src/desk.ts`: pool `slot0`, the vault's TWAP (`observe`), position liquidity, fees owed (simulated `collect`); `scripts/mainnet-watch.ts`: the real mainnet pool, quoted at size through QuoterV2 |
| identify signals | `src/policy.ts`: pool‑vs‑exchange gap against fee + buffer, range drift, loss against holding, the gas reserve |
| execute orders autonomously | `src/desk.ts` calls `vault.rebalance` (close → inventory trade → mint), `pullLiquidity` and `exitSwap` through the real HSKSwap position manager and router |
| arbitrage and spread opportunities | the desk trades a gap only when it beats fee + buffer (an inventory trade, its fee paid); otherwise it waits and keeps quoting. It is paid its share of the fee on fills, not a spread |
| sustained profitability with strict risk controls | the on‑chain mandate (caps, widths, TWAP guard, frequency), the loss limit against holding, the gas reserve, PnL against holding on every tick |
| stop‑loss rules | the agent's loss‑limit exit (`pullLiquidity` → `exitSwap`); the keeper‑side band stop (`stopOut`), staged on thin pools |
| conversational interface: positions and PnL in real time | `server/`: chat + dashboard with inventory, principal, fees, gas, vs holding and vs net capital in at one timestamped price; decisions with explorer links |
| adjust position size, trade frequency, risk appetite | chat → settings (size %, interval, risk = range width, loss limit), from the next tick; the stop band → an on‑chain mandate change the owner signs |
| adjust target assets | one vault is bound to one pool by contract; another pair is another vault (`scripts/deploy-mainnet.ts`). The chat says so |

## Results

### Live on HSK testnet

**This run is this build**, from the one script (`scripts/demo.ts`). Since the run, the code also counts each receipt's L1 data fee in the journal (the fees below are the chain's full fees either way) and prints the dashboard's log prices to five decimals. Its vault answers every function the server calls, so the server starts on it (see "Run it").

<!-- fig:run -->
`runs/testnet-4/` (2026-11-28 12:50–13:16 KST): 80 transactions with receipts (2 refused on chain, kept), 22.79M gas. Vault [`0xd144…64cd`](https://testnet-explorer.hskchain.net/address/0xd144d066764c3576f15819984c9e287612b664cd).

- **Network fees**, every receipt summed once at the fee the chain charged (execution plus its L1 data fee, 0.000000778763301724 HSK in all): **0.022816450642301724 HSK**; of that, the agent key's own: **0.004698032586483413 HSK** (agent 0.004698032586483413 · keeper 0.000298763744499471 · lp 0.000646334881057521 · owner 0.012192594240298367 · taker 0.004980725189962952).
- **Reconciled against the chain** (`runs/testnet-4/reconciliation.json`, `scripts/reconcile-run.ts`, read-only): the journal's 80 receipts are exactly the 80 the run lists, each sent by its role's key; every one matches the chain's (status, gas, fee, block) and none is left unsettled; the owner's outlay equals its fees plus the gas money it sent, and its balance change; the vault is the contract the run's creation receipt deployed, and its final mWHSK and mUSDT balances equal what its receipts' Transfer logs moved, to the base unit. (This run's journal, written before the L1 data fee was counted, records the execution fee of 80 receipts; the figures here are the chain's full fees.)
- **Owner cash outlay**, the owner key's balance change over the run: 0.022818957745847138 HSK; its own fees were 0.012192594240298367 HSK, and the other 0.010626363505548771 HSK went to the other keys as gas money (still held by them or spent as their fees above). It is shown apart because it is not a cost of the strategy.
- **What was played:** 12 real Gate HSK/USDT 4‑hour closes (2026-11-25T04:00Z to 2026-11-27T00:00Z, a 44‑hour span, one tick each), then the labelled scripted and synthetic steps (18 steps in all); 28 real mainnet swaps (28 distinct) replayed as the flow, from mainnet blocks 30677124–30690477.
<!-- /fig:run -->

<!-- fig:decisions -->
| decision | why (the ledger's words) | receipt |
|---|---|---|
| rebalance | Pool is 480 bps below exchanges, past the 50 bps fee + buffer: one inventory trade toward the exchange price. | [inventory trade + quote liquidity](https://testnet-explorer.hskchain.net/tx/0x0ad89500fda74855383a948738623b9056f9db0d6698e15724e4c8192f0df479) |
| rebalance | Exchange price moved away from the range centre: re-centring. | [close + quote liquidity](https://testnet-explorer.hskchain.net/tx/0x14c7de20736777071cd0f0742e01699c92a9790514033cb80f8179e9edd8699f) |
| rebalance | Exchange price moved away from the range centre: re-centring. | [close + quote liquidity](https://testnet-explorer.hskchain.net/tx/0xbb7f77be2f70d252e6ad3a7f192f2139ae0cb4d5a4bb3fcd3c8f678b1777de93) |
| rebalance | Pool is 258 bps below exchanges, past the 50 bps fee + buffer: one inventory trade toward the exchange price. | [close + inventory trade + quote liquidity](https://testnet-explorer.hskchain.net/tx/0xd063d6b63055211c9dec0c94b5c5aa2ac9bc921085444c4d8469949c02b98882) |
| owner | Set the vault's stop band (executed by a keeper) to 0.07327–0.09955 USDT/HSK (−8% / +25% from 0.07964, replay at 04:08:53 UTC). | [owner: setStopBand](https://testnet-explorer.hskchain.net/tx/0x1c24fabaeb4e111f3b4b0058ab711320a65e3884e98fb9d4fe2a25de74e500b5) |
| refused | agent tries a range narrower than the mandate: the vault refused it (BadRange). | [agent tries a range narrower than the mandate → refused: BadRange](https://testnet-explorer.hskchain.net/tx/0xf8775985b1c361a1ee311bf8caa8d1a4c13b73a836c7c1716486e6de66c6e5f8) |
| rebalance | Exchange price moved away from the range centre: re-centring. | [close + quote liquidity](https://testnet-explorer.hskchain.net/tx/0x9f497600840794c8ad5a44ab02a6bdf964dc566f2767925d4cac284725b3c239) |
| exit | Position is 2.50% behind holding, past the 1% loss limit. | [pull liquidity (agent loss limit)](https://testnet-explorer.hskchain.net/tx/0x94ba902efb3af1d0b2b58b9e6c96840857887b860ccdefacd391862804e6497e) · [exit swap to USDT](https://testnet-explorer.hskchain.net/tx/0x285bcbe398af96bb6fc40d9331ddb72bad9e55795df1a0d591b3c79f07c95535) |
| stopOut | Keeper triggered the band stop: TWAP left the stop band. | [keeper: stopOut (anyone may call)](https://testnet-explorer.hskchain.net/tx/0xacf7a8df732145f53edf631d1bbb3413f808fa2cd589d064c028641bd7754b69) |
| stopOut | Keeper triggered the band stop: TWAP left the stop band. | [keeper: stopOut (anyone may call)](https://testnet-explorer.hskchain.net/tx/0x12ffe78cf609a0fbfa342ff029cea14313910781f7126c9c529dea9eea9ad732) |
| refused | agent tries to quote again after the stop: the vault refused it (IsStopped). | [agent tries to quote again after the stop → refused: IsStopped](https://testnet-explorer.hskchain.net/tx/0x7f054b34f6f50692a36ad9935af9926d78d82489cda871affefd80e431c86145) |

Every rebalance and exit carries the hash of its decision note on chain; the ledger keeps the exact note, so anyone can re‑hash it. The 8 WAITs (e.g. "Pool is 11 bps above exchanges, inside the 50 bps fee + buffer: no trade.") and the 3 chat turns are **local ledger entries without a transaction**: a WAIT sends nothing, by design.
<!-- /fig:decisions -->

<!-- fig:results -->
At one exchange price each, net of the agent key's network fees (both benchmarks are defined under "Accounting"):

| | at | value | principal + fees | agent fees | vs holding | vs net capital in |
|---|---|---|---|---|---|---|
| after the real path, before the crash | 0.07964 | $3,202.15 | $3,199.18 + $2.98 | 0.003394 HSK | **+$9.35 (+0.29%)** | −$9.05 |
| after the crash | 0.062119 | $2,783.10 | $2,780.07 + $3.03 | 0.004698 HSK | **−$59.28 (−2.09%)** | −$428.10 |

**Observed:** the vault held 37,115.4 mWHSK before the crash and 0 at the final mark (2,783.1 mUSDT). The exit did not undo the loss against holding; it ended the exposure that caused it.

**Bound, not a measurement:** left in place through the fall, the pre‑crash vault would be worth **at most $2,551.86** at 0.062119 before fees earned on the way down: its 37,115.4 mWHSK and 246.28 mUSDT held unchanged, at that price (a V3 position only adds HSK while the price falls). The observed final value, $2,783.10, is $231.25 higher than that bound.
<!-- /fig:results -->

A maker in a crash ends up holding more of the falling token, which is why "vs holding" turns negative; the desk shows that rather than hiding it. The pool and the counterparties are ours (see "What is staged"), so these figures show the mechanism, not a market result.

<!-- fig:fork -->
The same script on a fork of HSK testnet (`runs/testnet-4-fork/`, same code) ended at $2,783.58 against $2,783.10 here (−$0.48); before the crash $3,202.15 against $3,202.15 (+$0.00). Both runs made the same 20 decisions in the same order (rebalance, hold, owner, refused, exit, stopOut, keeper); the differences in value come from block timing (TWAP windows, fee accrual).
<!-- /fig:fork -->

<!-- fig:earlier -->
**Earlier runs, superseded.** `runs/testnet-3/` is a run of an earlier build (its vault has no `setStopBand` or `stopCount`, so the current server refuses to start on it); `runs/testnet-3-fork/` is its fork twin. `runs/testnet-2/` is a run of an older build; its files are unchanged except `journal.jsonl`, rebuilt from its 76 receipts by `scripts/receipts.ts`. `runs/testnet-1/` is the first run, before the vault's design settled. All are kept as evidence, not as results.
<!-- /fig:earlier -->

### A reconciled exit on a pinned fork (`test/gate1.test.ts`, `runs/gate1.json`)

The test runs on a pinned fork of HSK testnet, through the real position manager (`0x73dE…20e8`) and router:

1. the desk quotes;
2. one real mainnet swap from the tape fills against it;
3. a narrower range is refused (`BadRange`); the keeper may not pull (`NotAgent`); selling before pulling is refused (`NotStopped`);
4. the desk's own loss‑limit tick pulls while no TWAP can be read (a window longer than the pool's history): the loss limit and the pull read no oracle. The pull books exactly the fees the position owed and leaves zero liquidity;
5. `exitSwap` sells within the TWAP bound and stops there, with inventory left (the signed limit, the pool's final tick and the amount actually sold, less than held, are all checked), and reopening with that inventory is refused (`IsStopped`);
6. **every token the vault holds equals its Transfer logs in minus out, matched to deposits, mints, pulls (principal and fees) and swaps, to the wei.**

Replay: `FORK_BLOCK=36282525 npx hardhat node --port 8545`, then `RPC_URL=http://127.0.0.1:8545 npx tsx --test test/gate1.test.ts`.

<!-- fig:gate -->
Last run 2026-11-28T05:38Z on a fork of chain 133 pinned at block 36282525. The fill: mainnet block 30677124, 15.00 USDT. The exit sale was signed with a limit 800 ticks below the TWAP (tick -302377); the pool ended at tick -302377, and it sold 15282.2 of the 29621.7 mWHSK it held. The rest stays as inventory, counted at $1,147.16.
<!-- /fig:gate -->

This test found a real bug: with a price limit the router can spend less than it was given, and the vault's `Swapped` event reported the amount asked for. The vault now reports what actually left it.

### Read‑only mainnet opportunity screen (`runs/mainnet-watch/`)

`scripts/mainnet-watch.ts` compares the real WHSK/USDT pool with the exchange price every five minutes. Each check records the exchange price, the pool's spot and TWAP, a QuoterV2 quote for a fixed USDT size each way at the same block (the size is in each row and in the figures below), and the gas price. It **sends nothing**. It is a screen, not the desk: it shares only the desk's gap threshold (fee + buffer) and checks the edge at a fixed size after the gas of the direction it picked. The desk would also weigh its inventory, risk settings and mandate, so an OPPORTUNITY row does not show that the desk would trade.

<!-- fig:watch -->
310 checks from 2026-11-27T04:28Z to 2026-11-28T06:16Z (mainnet blocks 30703285–30749730). The pool sat -50 to 256 bps from the exchange price. **301** checks found a gap past fee + buffer with a positive edge at 100 USDT after gas (OPPORTUNITY); **9** did not (NONE). The latest NONE: 2026-11-28T06:16Z, block 30749730: pool is 45 bps below exchanges, inside fee 30 + buffer 20 bps. Rows before 2026-11-27T06:44Z were written by earlier versions (labelled TRADE/WAIT, the first ones averaging two exchanges, and costing a sale with the buy‑side gas estimate); they are kept as written and counted here under the new names.
<!-- /fig:watch -->

## What is staged

- **The pair is a mock.** The demo deploys `mWHSK` (18 decimals) and `mUSDT` (6 decimals) in mainnet's token order. It opens a fresh HSKSwap pool 5% under the exchange price and adds background liquidity from a separate key. Every transaction is real, on real HSKSwap contracts; the counterparties are ours.
- **The flow is a replay.** Our taker key sends real mainnet swaps from `demo/tape.json` at their real sizes (the played block range is in the run figures above). A scripted taker also moves the pool to the exchange price each step, as other traders would.
- **Time is compressed.** The run uses real Gate HSK/USDT 4‑hour closes, one tick each (count and span in the run figures above), then:
  - one scripted step where the pool lags;
  - one chat step;
  - a **synthetic** crash (−2% → −22%), with the agent online for the first two steps and offline after.

  `demo/path.json` labels each step.
- **The demo server holds the testnet owner key**, so the owner can confirm from chat; a real deployment has the owner's wallet sign. It listens on 127.0.0.1 only and trusts no request by default: see [Local sign-in and confirmations](#local-sign-in-and-confirmations).
- **Mainnet is not deployed.** What exists is:
  - a deploy script, tested on a fork of mainnet against the real WHSK/USDT pool (`test/mainnet-fork.test.ts`) and priced by a dry run. It journals to one file per chain and key, so a run interrupted after broadcasting recovers its vault on the next run instead of deploying it twice. Only the same request recovers it: another build, agent or limit is refused with `deploy:exists`, which names the vault already there;
  - the read‑only screen above.

## Local sign-in and confirmations

The demo server signs with the owner key it was given, so it guards who may ask it to.

- **Sign-in.** A session exists only after the one-time link the server writes to `.ballast/login-url` (mode 0600) is opened. The token sits in the link's fragment, which a browser never sends. The page trades it once for a session that the tab keeps in `sessionStorage` and sends as a bearer header.
- **No cookie.** Browsers send a host's cookies to every port on it, so a cookie would reach any other local service the operator visits. `scripts/browser-isolation.ts` checks this in a real browser next to a second local service (`runs/browser/isolation.json`).
- **Every write** must carry this listener's Host and Origin, a JSON body and the session.
- **Confirmations.** A confirmation must name the exact calls previewed in the same session (a random id plus a digest of the chain, the vault and the call list), once, within five minutes. Each preview builds its calls once, from one read of the vault, and the confirmation sends exactly those; if that read differs when taken again at the confirmation, it is refused and a new preview is needed.
- **Price expiry.** A band change writes only the band, and its preview expires with the price it was computed from (30 s). Every price-dependent send (a rebalance, a loss-limit pull, a band change) carries its expiry to the one place this code signs and broadcasts (`Tx.sign`, which calls the key with nothing awaited in between, and `Tx.offer`). No key is asked and no node is first handed the transaction after the expiry. A send whose expiry passes after signing but before its first offer is recorded as `unsent`.
- **Owner moves.** A resume names the stop it lifts. A withdrawal with a position open takes two steps: pause the agent and close that position by its id (`ownerClose(id)` reverts `PositionChanged` if the vault holds another), then withdraw the exact idle balances.
- **Trust boundary.** As with any local wallet, every process running as the operator's own OS user is inside it: such a process can read the link file and whatever key the server was given, and nothing here defends against it. What is defended against is everything outside that user: other sites in the browser, other local services, and other users of the machine.

`test/server.test.ts` sends each kind of untrusted request and asserts that neither the chat nor the signer is reached.

## Run it

```bash
npm install
npx hardhat compile

npx tsx --test test/policy.test.ts                                              # pure: policy, tick conversions, chat parser
npx tsx --test test/server.test.ts test/market.test.ts test/reconcile.test.ts test/keys.test.ts test/intent.test.ts test/errors.test.ts
npx tsx --test test/reconcile-run.test.ts test/journal-model.test.ts               # the run reconciler (recorded chain answers); the journal model
FORK_BLOCK=36282525 npx hardhat node --port 8545                                # fork of HSK testnet
RPC_URL=http://127.0.0.1:8545 npx tsx --test test/gate1.test.ts
RPC_URL=http://127.0.0.1:8545 npx tsx --test test/vault.test.ts
RPC_URL=http://127.0.0.1:8545 npx tsx --test test/journal.test.ts               # the transaction journal (each suite on its own)
FORK_URL=https://mainnet.hsk.xyz FORK_CHAIN=177 npx hardhat node --port 8546    # fork of HSK mainnet
FORK_CHAIN=177 RPC_URL=http://127.0.0.1:8546 npx tsx --test test/mainnet-fork.test.ts

# the whole story from one script; keys come only from one seed on stdin (STDIN_SECRETS=seed),
# each role's key derived from it in src/wallet.ts; BALLAST_NETWORK=fork|testnet
BALLAST_NETWORK=testnet npx tsx scripts/demo.ts
# then reconcile the run against the chain (read-only; writes <run>/reconciliation.json, which figures.ts requires).
# A new run records its fee basis; testnet-4's journal predates it (execution fees only), so it is named:
FEE_BASIS=execution BALLAST_NETWORK=testnet npx tsx scripts/reconcile-run.ts runs/testnet-4

# chat + dashboard on a deployed world, ticking against the live HSK price
BALLAST_NETWORK=testnet npx tsx server/index.ts            # http://127.0.0.1:8787
# WORLD defaults to this network's last completed demo run (runs/<network>-latest.json, written when the demo
# completes; testnet-4 today); the server reads that vault's code first and refuses one from an earlier build
# (testnet-3 is one). Then open the one-time sign-in link it writes to .ballast/login-url.
# the sign-in in a real browser beside a second local service (stub desk, sends nothing)
CHROME=/path/to/chrome-headless-shell OUT=runs/browser/isolation.json npx tsx scripts/browser-isolation.ts

# the stop keeper, independent of the server (any funded key; ONCE=1 checks once)
BALLAST_NETWORK=testnet STDIN_SECRETS=seed WORLD=runs/testnet-4 KEEPER_INTERVAL_SEC=60 npx tsx scripts/keeper.ts

# chat model: INTENT_MODEL=gemini with the key on stdin (STDIN_SECRETS=seed,gemini); answers are cached
# by prompt hash in INTENT_CACHE (demo/intent-cache.json), so a recorded run replays exactly. INTENT_MODEL=rules = no model.

# mainnet data: the real-tape excerpt and week stats; the read-only opportunity screen; testnet pool prices
npx tsx scripts/make-tape.ts
npx tsx scripts/mainnet-watch.ts
npx tsx scripts/testnet-pairs.ts

# the measured figures (the <!-- fig:… --> blocks) regenerated from the run files; CHECK=1 fails if a block is stale.
# Prose outside the blocks is not checked and holds no measurements, only code constants and commands.
npx tsx scripts/figures.ts

# mainnet deploy: price it (sends nothing), then deploy
BALLAST_NETWORK=mainnet DRY_RUN=1 OWNER_ADDRESS=0x… npx tsx scripts/deploy-mainnet.ts
```

<!-- fig:deploy -->
The mainnet deploy of this vault build (creation code `0x4e602187…`), priced by the read-only dry run on 2026-11-27 (mainnet block 30713551, `runs/mainnet-deploy-estimate.json`, nothing sent): 3.54M gas at 500 gwei = **1.77 HSK**.
<!-- /fig:deploy -->

## Files

| | |
|---|---|
| `contracts/BallastVault.sol` | the vault: mandate, agent moves, pull and exit swap, keeper stop, owner controls |
| `src/policy.ts` | the deterministic decision rules (pure) |
| `src/intent.ts` | chat → typed intent (Gemini free tier, or rules) |
| `src/desk.ts` | one tick: read chain + market → decide → execute → record; the PnL snapshot |
| `src/chat.ts` | intents → validated settings, an on‑chain change waiting for the owner, or a report |
| `src/keeper.ts` | anyone's stop‑out: simulate, then send only if it would succeed |
| `src/setup.ts` | the demo world on real HSKSwap contracts; replayed flow; on‑chain refusal receipts |
| `src/ticks.ts` | price ↔ tick conversions for planning a range (no position math: positions are valued by the position manager) |
| `scripts/demo.ts` | the end‑to‑end run |
| `scripts/keeper.ts` | the stop keeper as its own process |
| `scripts/make-tape.ts`, `scripts/mainnet-watch.ts` | mainnet data: real swaps, and the read‑only opportunity screen |
| `scripts/testnet-pairs.ts` | the testnet WHSK/USDT pools' prices (why the demo uses a mock pair) |
| `scripts/reconcile-run.ts`, `src/runcheck.ts` | a finished run checked against the chain, on one chain id: its receipts are its manifest, each sent by its role's key and matching the chain on the run's fee basis, nothing unsettled, the owner's outlay, the vault it deployed and that vault's tokens from its Transfer logs |
| `scripts/receipts.ts` | a run's transaction journal rebuilt from its receipts (for runs before the journal) |
| `scripts/figures.ts` | the README's figures, from the run files |
| `scripts/browser-isolation.ts` | the desk's sign-in checked in a real browser next to a second local service |
| `scripts/deploy-mainnet.ts` | the vault on HSKSwap WHSK/USDT mainnet (a dry run prices it) |
| `server/` | chat + dashboard |

HSKSwap addresses were read on chain (`router.factory()`, `router.WETH9()`, `router.positionManager()`); see `src/config.ts`.

## How this was built

Built during the hackathon (from 27 Nov 2026) by Youngin Yoo (`ianlyoo`) with AI coding assistance (Anthropic Claude) for code, tests and documentation. The chat parser's runtime model is Google Gemini (`gemini-3.5-flash-lite`, free tier).

## Credits and licences

- [viem](https://viem.sh) (MIT); [OpenZeppelin Contracts](https://openzeppelin.com/contracts) 5 (MIT): SafeERC20, ReentrancyGuard.
- Uniswap v4‑core `TickMath`, `BitMath` and `CustomRevert` (each file MIT per its SPDX header; the v4‑core package as a whole is BUSL‑1.1, and no other file from it is used).
- Hardhat (MIT), tsx (MIT), TypeScript (Apache‑2.0).
- Data: Gate public market API (order book; 4-hour closes for the demo path); HSK Chain mainnet and testnet public RPCs.

- Demo video (`docs/ballast-demo.mp4`, `docs/ballast-demo.srt`): the narration is an AI voice (Google Gemini TTS), the music was generated with Google Lyria, and the sound effects were synthesised for this film; the footage is this desk and the public HSK Chain testnet explorer. The video's voice, music and effects carry their own terms and are **not** under the MIT licence.

Ballast itself (code and docs, apart from the demo video's audio): MIT.
