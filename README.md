# Ballast — a liquidity desk agent for HSKSwap

**Takers pay 0.3% on every swap. A maker is paid its share of the 0.3% on the flow it fills, and pays the fee only on the swaps it makes itself.**

Ballast is an agent that sits on the maker side of HSKSwap (HSK Chain's Uniswap‑V3 DEX). It holds one two‑sided quote (one concentrated‑liquidity position) around the price HSK trades at on exchanges. Tick by tick, and on the record, it decides whether the fee it is paid still covers the inventory risk it carries:

- **quote**: one position, centred on the exchange price, sized and bounded by your mandate;
- **wait**: when the pool is off the exchange price by less than fee + buffer, it does nothing and logs why, with the numbers;
- **inventory trade**: when the gap is larger, one bounded swap toward the exchange price (it pays the 0.3% on that swap), then a re‑quote;
- **pull out**: when the position falls behind simply holding by your loss limit, it pulls all liquidity (`pullLiquidity`) and then sells to USDT (`exitSwap`), as two separate receipts. The vault refuses any reopening until you resume it.

You set the mandate in plain English: *"tighten my stop: 8% below and 25% above"*, *"set my loss limit to 1% against holding"*, *"how am I doing against holding?"*. Anything that changes the on‑chain rules waits for your signature.

> Built for the HSK Chain Horizon Hackathon · Seoul, Track 1 (AI Agent Trading). Live on HSK Chain testnet (chain 133) on the real HSKSwap factory, position manager and router, with a **disclosed mock WHSK/USDT pair**. Testnet does have WHSK/USDT pools, but they trade far from the market: at block 36287677 the 0.05% pool stood at 78.15 USDT per WHSK and the 0.3% pool at 54.21, against about 0.08 on exchanges. A desk anchored to the exchange price would see a permanent gap of roughly 1000×, so the mock pair opens at the real price instead. Prices come from the real exchanges, the flow is a replay of real mainnet swaps, and a read‑only log applies the same rule to the real mainnet pool.

## Why the maker side

HSKSwap's WHSK/USDT pool charges 0.3% (`pool.fee()` = 3000 on mainnet `0x4ff5…05dc`). A taker pays it on both legs of a round trip, so a gap has to beat about 0.6% plus slippage before trading it pays. A maker is on the other side of that fee.

On that pool, the week to 27 Nov 2026 had **944 swaps and about 19,410 USDT of volume from 19 senders, of which one automated wallet sent 903 (95.7%)**. That is real mainnet flow, nearly all from one automated wallet (`scripts/make-tape.ts`, written to `demo/tape.json` with the block range). Whether flow like that pays a maker more than it costs in inventory risk is exactly what the desk reports.

## What it can and cannot do

The rules live in `contracts/BallastVault.sol`, not in a prompt.

| The agent key **can** | The agent key **cannot** |
|---|---|
| open one position in the vault's one pool, inside the mandate's width and stop band | withdraw, transfer or approve tokens anywhere |
| close it (principal and fees are booked apart, in the event and in storage) | open a range narrower or wider than the mandate, or outside the stop band (`BadRange`) |
| make one inventory trade toward the exchange price: at most `maxSwapIn`, never more than `maxSwapMove` ticks from the pool's TWAP | act when the pool's spot is far from its own TWAP (a manipulation guard), or more often than `minInterval` |
| `pullLiquidity`, then `exitSwap` to USDT within the TWAP bound | reopen after a pull or a stop (`IsStopped`) until the owner resumes; sell before pulling (`NotStopped`) |

| The owner | Anyone (a keeper) |
|---|---|
| pause / resume, change the mandate, withdraw | `stopOut()`: if the pool's TWAP is outside the stop band, close the position and sell to USDT, bounded by `maxSwapMove` from the TWAP. On a thin pool it can be called again to finish in stages |

**The stop is keeper‑side.** The vault checks the band on chain and lets anyone execute it, so it does not depend on the agent being online, but somebody has to send the transaction. In the demo that is a separate keeper key (`src/keeper.ts`), which simulates first and sends only what would succeed.

**No language model in the decision path.** `src/policy.ts` is pure and deterministic. The model (Gemini, free tier) only turns chat into a typed intent, which the desk validates, and a rules parser stands behind it (`INTENT_MODEL=rules`). Every decision is hashed (`noteHash`) into the vault's `Decision` / `StoppedOut` events, with the full note in the run's ledger.

## Accounting

At one exchange price, stamped with its time (`snapshot` in `src/desk.ts`):

- **value** = idle balances + the position's amounts (from its liquidity at the pool price) + fees owed (a simulated `collect`);
- **fees** = fees collected (booked on chain at each close, apart from principal) + fees owed; **principal** = value − fees;
- **gas** = every agent transaction in the ledger, counted once, valued at the same price;
- **vs holding** = value − gas − the net tokens you put in (deposited minus withdrawn, per token) at today's price: how far ahead you are of never having deposited. **vs net capital in** = value − gas − each deposit minus each withdrawal, valued at the exchange price the desk held when it first saw that flow (its next tick). The vault counts flows that go through `deposit()` and `withdraw()`, so a withdrawal or a top-up at an unchanged price moves neither figure (`test/vault.test.ts`, "capital flows"). Tokens sent to the vault by a plain transfer are not counted as capital and would show as gain.

The position NFT is not burned on close; it stays as the record.

## Track clause → where

| Track 1 asks for… | Where in Ballast |
|---|---|
| monitor markets | `src/market.ts`: one exchange feed, the Gate HSK/USDT order-book mid, stamped with the exchange's own time; refused when older than 30 s, idle, crossed or wider than 2%, and then the desk holds |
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

`runs/testnet-2/` (27 Nov 2026, 13:53–14:19 KST): 76 transactions, 20.7M gas, 0.0227 testnet HSK. Vault [`0x7965…7f99`](https://testnet-explorer.hskchain.net/address/0x7965e4b35c74b3df14f44815abb2dec1965f7f99). The run follows the 12 real 4‑hour closes, replaying 28 real mainnet swaps (blocks 30677124–30694510) as the flow, then the labelled synthetic crash.

| What happened | Receipt |
|---|---|
| the pool opens 480 bps under the exchange price → one inventory trade, then the first two‑sided quote | [inventory trade + quote](https://testnet-explorer.hskchain.net/tx/0xe39ab0743b067e9d90d5b53d988c2916eb4b9150df67f871d7d254d25fc61422) |
| ten ticks inside fee + buffer → **WAIT**, each logged with its gap (e.g. "Pool is 10 bps above exchanges, inside the 50 bps fee + buffer: no trade") | `runs/testnet-2/ledger.jsonl` |
| the pool lags by 252 bps → close, one inventory trade, re‑quote | [rebalance](https://testnet-explorer.hskchain.net/tx/0x9cb6ba00ef532ec969cf3aa954e83223405c89dba696e243ccfe23d46bddbbea) |
| chat: "Tighten my stop: 8% below and 25% above" → the owner signs the new band | [setMandate](https://testnet-explorer.hskchain.net/tx/0xebbdb0f4e09e663d96d4d463de7c32df6f376936ada9d4a859101cb445adfb4f) |
| chat: "Set my loss limit to 1% against holding" → applied from the next tick | ledger |
| the agent tries a range narrower than the mandate → **refused** | [`BadRange`](https://testnet-explorer.hskchain.net/tx/0x9655e933565ce7184900a5cf4396b166e40a8b22c35fef1b9f696831779d17bd) |
| −6% with the agent online: 2.45% behind holding, past the 1% limit → pull, then sell | [pullLiquidity](https://testnet-explorer.hskchain.net/tx/0xab1527fdb0e3f9f99e6684f45f57aeb35d9ae63b0a341e1a8dc784aebd7bd3c4) · [exitSwap](https://testnet-explorer.hskchain.net/tx/0x3478554c80298931eb978c4e6196187e492d245f9ee01411804fa7932e1ca43c) |
| −11% and −18% with the agent offline: the band is broken → a keeper finishes the sale in stages | [stopOut 1](https://testnet-explorer.hskchain.net/tx/0xf8c9a74373036a1563c0ebd4763847a3d68657851390a35f9296af1474e4a60b) · [stopOut 2](https://testnet-explorer.hskchain.net/tx/0xf1486305f33d04ce69a5b01a7d273d487d6bcc0e486426a51aa1b9786791e93c) |
| the agent tries to quote again after the stop → **refused** | [`IsStopped`](https://testnet-explorer.hskchain.net/tx/0x6a621be4d2edd85687e2e8bcd180a5c7714d727ac1f39df316207d7ecc8950bc) |

At one exchange price each, net of the agent's gas (0.0027 HSK for the whole run):

| | at | value | principal + fees | vs holding | vs start |
|---|---|---|---|---|---|
| after the real path, before the crash | 0.07964 | $3,202.34 | $3,200.02 + $2.32 | **+$9.54 (+0.30%)** | −$8.86 |
| after the crash, all in mUSDT | 0.062119 | $2,791.90 | — | **−$50.48 (−1.78%)** | −$419.30 |
| the same position with no exit | 0.062119 | $2,523.50 | | the exit kept $268.40 | |

The unflattering numbers are the point. A maker in a crash ends up holding more of the falling token, and that is why "vs holding" turns negative. The exit does not undo that; it caps it. The fees on this flow ($2.32 on about $3,200 over the replayed half day) did not cover a 6% move, and the desk shows exactly that rather than hiding it. The pool and the counterparties are ours (see "What is staged"), so these figures show the mechanism, not a market result. The same script on a fork pinned at the same contracts gives the same figures within cents (`runs/fork-*`, not committed).

### Gate 1: a reconciled exit on a pinned fork (`runs/gate1.json`)

`test/gate1.test.ts` runs on a fork of HSK testnet pinned at block 36282525, through the real position manager (`0x73dE…20e8`) and router:

1. the desk quotes;
2. one real mainnet swap (block 30677124, 15.0 USDT) fills against it;
3. a narrower range is refused (`BadRange`); the keeper may not pull (`NotAgent`); selling before pulling is refused (`NotStopped`);
4. the pull books exactly the fees the position owed and leaves zero liquidity;
5. `exitSwap` sells within the TWAP bound, and reopening is refused (`IsStopped`);
6. **every token the vault holds equals its Transfer logs in minus out, matched to deposits, mints, pulls (principal and fees) and swaps, to the wei.**

Replay: `FORK_BLOCK=36282525 npx hardhat node --port 8545`, then `RPC_URL=http://127.0.0.1:8545 npx tsx --test test/gate1.test.ts`.

This gate found a real bug: with a price limit the router can spend less than it was given, and the vault's `Swapped` event reported the amount asked for. The vault now reports what actually left it.

### Read‑only mainnet decision log (`runs/mainnet-watch/`)

`scripts/mainnet-watch.ts` applies the desk's own rule to the real WHSK/USDT pool every five minutes. Each check records the exchange price, the pool's spot and TWAP, a QuoterV2 quote for 100 USDT each way at the same block, and the gas price. It **sends nothing**. From 27 Nov 2026 04:28 UTC, the first ten checks found the pool 75–85 bps under the exchange price (pool tick −301675 to −301670), past the 50 bps fee + buffer, so the rule said **TRADE**. One check, for example: buying WHSK with 100 USDT, fee included, marks +0.47 USDT at the exchange price, against 0.0033 USDT of gas at 500 gwei. It stays read‑only until mainnet is in scope.

## What is staged

- **The pair is a mock.** The demo deploys `mWHSK` (18 decimals) and `mUSDT` (6 decimals) in mainnet's token order. It opens a fresh HSKSwap pool 5% under the exchange price and adds background liquidity from a separate key. Every transaction is real, on real HSKSwap contracts; the counterparties are ours.
- **The flow is a replay.** Our taker key sends real mainnet swaps from `demo/tape.json` (blocks 30677124–30694510, 26 Nov 2026) at their real sizes. A scripted taker also moves the pool to the exchange price each step, as other traders would.
- **Time is compressed.** The run uses 12 real Gate HSK/USDT 4‑hour closes (25–27 Nov 2026), one tick each, then:
  - one scripted step where the pool lags;
  - one chat step;
  - a **synthetic** crash (−2% → −22%), with the agent online for the first two steps and offline after.

  `demo/path.json` labels each step.
- **The demo server holds the testnet owner key** so the owner can confirm from chat. A real deployment has the owner's wallet sign. The server binds to 127.0.0.1 and trusts no request by default: a session exists only after the one-time link it writes to `.ballast/login-url` (mode 0600) is opened; every write must carry this listener's Host and Origin, a JSON body and the session's CSRF token; and a confirmation must name the exact action previewed in the same session (random id plus a digest of the call), once, within five minutes. `test/server.test.ts` sends each kind of untrusted request and asserts that neither the chat nor the signer is reached.
- **Mainnet is not deployed.** What exists is:
  - a deploy script, tested on a fork of mainnet against the real WHSK/USDT pool (`test/mainnet-fork.test.ts`) and priced by a dry run;
  - the read‑only log above.

## Run it

```bash
npm install
npx hardhat compile

npx tsx --test test/policy.test.ts                                              # pure: policy, V3 math, chat parser
FORK_BLOCK=36282525 npx hardhat node --port 8545                                # fork of HSK testnet
RPC_URL=http://127.0.0.1:8545 npx tsx --test test/gate1.test.ts
RPC_URL=http://127.0.0.1:8545 npx tsx --test test/vault.test.ts
FORK_URL=https://mainnet.hsk.xyz FORK_CHAIN=177 npx hardhat node --port 8546    # fork of HSK mainnet
FORK_CHAIN=177 RPC_URL=http://127.0.0.1:8546 npx tsx --test test/mainnet-fork.test.ts

# the whole story from one script; keys come only from one seed on stdin (STDIN_SECRETS=seed),
# each role's key derived from it in src/wallet.ts; BALLAST_NETWORK=fork|testnet
BALLAST_NETWORK=testnet npx tsx scripts/demo.ts

# chat + dashboard on a deployed world, ticking against the live HSK price
BALLAST_NETWORK=testnet WORLD=runs/testnet-2 npx tsx server/index.ts            # http://127.0.0.1:8787
# then open the one-time sign-in link the server writes to .ballast/login-url

# chat model: INTENT_MODEL=gemini with the key on stdin (STDIN_SECRETS=seed,gemini); answers are cached
# by prompt hash in INTENT_CACHE (demo/intent-cache.json), so a recorded run replays exactly. INTENT_MODEL=rules = no model.

# mainnet data: the real-tape excerpt and week stats; the read-only decision log
npx tsx scripts/make-tape.ts
npx tsx scripts/mainnet-watch.ts

# mainnet deploy: price it (sends nothing), then deploy
BALLAST_NETWORK=mainnet DRY_RUN=1 OWNER_ADDRESS=0x… npx tsx scripts/deploy-mainnet.ts
```

The mainnet deploy measured on 27 Nov: 3.13M gas at 500 gwei = **1.56 HSK**.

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
| `src/v3math.ts` | tick and liquidity math (bigint port of TickMath) |
| `scripts/demo.ts` | the end‑to‑end run |
| `scripts/make-tape.ts`, `scripts/mainnet-watch.ts` | mainnet data: real swaps, and the read‑only decision log |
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

Ballast itself: MIT.
