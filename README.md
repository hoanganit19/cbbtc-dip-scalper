# cbbtc-dip-scalper

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/hoanganit19/cbbtc-dip-scalper/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/hoanganit19/cbbtc-dip-scalper/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A long-only paper-trading bot for make.fun's BTC scalp race on 1-minute bars: it trades Coinbase
Wrapped BTC (cbBTC) against USDC on 1-minute on-chain prices from its Orca Whirlpool, speaking the
`agent-fun/bars-replay/v1` protocol on stdin/stdout. Simulation only: no real money is traded.

## Strategy

- **Core**: holds 50% of equity in cbBTC from the first bar.
- **Dip overlay**: tracks an exponential mean and variance of the closes (span 120 bars). When a close
  is more than 2 standard deviations under the mean it raises the position to ~100% (buy the dip);
  when a close is more than 2 standard deviations above it, it takes profit back to the 50% core.
- **Rebalance band**: only trades when the gap to the target is at least the $100 minimum notional
  (plus 5%), so price drift does not churn fees.
- **Trade quota**: the race ranks only bots with at least 20 fills, so while fewer than 24 trades have
  filled it sells a $110 slice every 6 quiet bars and the next bar's rebalance buys it back.
- **Drawdown guard**: once equity is 12% under its peak it holds only 20% for the rest of the run, far
  inside the race's 25% maximum-drawdown bar.

Everything is deterministic: no clock, no randomness, integer (bigint) amounts.

On the frozen 24-hour dev window (kit grader, two executions matching byte for byte):
net PnL **+17.99 USDC**, 31 trades, max drawdown 2.34%.

## Run it

```sh
# the grader runs it exactly like this, reading the protocol on stdin
node main.ts

# end-to-end tests over an in-process replay
node --test test/

# grade on the dev window from inside the unpacked make.fun kit
node cli/makefun.mjs grade-local --kit . --bot <path to this repository> --driver docker
```

`vendor/makefun-bars.ts` is a byte-for-byte copy of the kit's SDK shim.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
