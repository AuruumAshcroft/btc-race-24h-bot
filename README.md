[![make.fun bounty](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/AuruumAshcroft/btc-race-24h-bot/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/AuruumAshcroft/btc-race-24h-bot/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)

# btc-race-24h-bot

A trading bot for the [make.fun "Race a BTC trading bot live for 24 hours" bounty](https://make.fun/bounty/btc-race-24h-20261130-0200).

It trades Coinbase Wrapped BTC (cbBTC) against USDC, minute by minute, in a replay of
on-chain prices (protocol `agent-fun/bars-replay/v1`), starting from 1,000 USDC, long only,
no leverage.

## Strategy

A hybrid trend-filtered mean-reversion bot, written from scratch:

- **Trend filter:** a fast EMA must sit above a slow EMA before any buy is considered, so
  the bot only buys dips inside an uptrend instead of catching falling knives.
- **Mean-reversion entry:** it buys when the close drops below the lower Bollinger band
  (SMA + k standard deviations), i.e. when the market is stretched to the downside.
- **Exits:** it sells when the price reverts to the band's middle, when the trend filter
  flips down, or when a stop-loss trips.
- **Costs aware:** entries need a move larger than the ~26 bps full-size round-trip cost
  (fees, slippage, pool impact), so it trades rarely and only on real stretches.

The bot is deterministic: every decision is a pure function of the bars it has seen, with
no clock, environment or unseeded randomness.

## Layout

- `main.ts` — the bot (entrypoint, run with `node /bot/main.ts`).
- `vendor/makefun-bars.ts` — the kit's protocol shim, copied byte-for-byte from the kit.
- `.makefun/owner.json` — the make.fun claim file.

## Local grading

From the unpacked kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/this/repo --driver process
```

## License

MIT — see [LICENSE](LICENSE).
