# Aggressive Predator — a BTC scalp-race trading bot

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/zairzuab/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/zairzuab/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A trading bot for the [make.fun bounty](https://make.fun/bounty/btc-race-4h-20261201-1000): race a bot on 1-minute bars of Coinbase Wrapped BTC (cbBTC) with $1,000 of paper money for 4 hours. Long only, no leverage, one order per bar at most, deterministic — the orders are a pure function of the bars.

## Idea

On 1-minute bars a round trip costs ~13–26 bps (4 bps fee + 2 bps slippage + price impact) while a typical bar moves ~7.5 bps, so high-frequency scalping bleeds out. The money is in riding a sustained trend with few, well-timed entries and in losing as little as possible when there is no trend. The bot therefore has two layers:

- **Core — a slow trend-follower.** EMA(15) vs EMA(30) with a wide hysteresis band: go long only when the fast EMA sits more than +20 bps above the slow one, and stay long until it falls below −15 bps. The band is wide on purpose — on the dev window a narrower band whipsaws in chop (the EMA 8/21 house baseline lost $74), while this band entered once, rode the rally and made +$31. The core builds and exits in $200 steps, which also keeps price impact low.
- **Cycles — the trade-count layer.** The race needs at least 20 trades in 4 hours and the core alone makes only a handful. So the bot runs small ($120) mean-reversion cycles around the core: in a bull regime it trims $120 after a +35 bps 10-bar rip and buys it back 4 bars later; in a bear regime it buys $120 after a −35 bps 10-bar dip and sells it back 4 bars later. Each cycle is a genuine trade on a real signal (sell strength / buy weakness) and costs ~$0.12 in fees, so the guardrail is bought cheaply instead of by churning the core.
- **Pace keeper.** A cycle is also forced when the filled-trade count falls behind the linear pace to 26 trades by bar 235 (26, not 20, so a rejected order or two cannot drop the entry below the bar). Once 26 filled trades are banked the cycles stop entirely and the bot just runs the core.

## Results (dev window, `grade-local --driver process`)

- **Net PnL +$31.32** (31 trades, max drawdown 0.8%, fees $2.06) — passes the dev gate with margin.
- Beats every house baseline on dev: buy-and-hold +$25.32, momentum +$19.38, hold-cash $0, ema-cross −$74.32.
- On 21 sliding 240-bar (race-length) windows of the dev data it makes 26–29 trades on every window, so the 20-trade race guardrail holds in up, down and flat markets; worst window −$6.84, best +$10.25.
- Two executions reproduce the action log byte for byte (L1 regrade confirmed).

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, standard library only).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's `sdk/makefun-bars.ts` shim, which owns the `agent-fun/bars-replay/v1` wire.

## Run

```sh
node main.ts   # reads NDJSON batches on stdin, writes one reply per batch on stdout
```
