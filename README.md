# pump-fun-paper-trading-20261201

[![make.fun · u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/heruruben-hub/pump-fun-paper-trading-20261201/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/heruruben-hub/pump-fun-paper-trading-20261201/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

A Solana paper-trading bot for pump.fun memecoins, built for make.fun's
"Six-Hour Pump.fun Paper Trading Sprint". It runs on the agent-fun/replay/v2
harness: one batch per slot, orders fill two slots later, ranked by net PnL
after all fees — only a bot ending above holding cash qualifies.

## Strategy: surge-rider

Most pump.fun coins die flat; a few run hard. The bot only buys a coin after
buyers have already proved themselves — rising price, net SOL inflow, several
distinct buyers, no single wallet dominating — then starts small (0.05 SOL)
and pyramids into strength up to 0.5 SOL per coin while the price keeps
stepping up. Losers are cut fast (15% stop loss); winners are ridden with a
trailing stop that arms at +15% and gives back 20% from the peak; positions
also exit on fading flow, a single large sell, or a time limit. Tiny probe
round trips keep the run above the competition's minimum-coins guardrail when
the main signal is quiet.

Fully deterministic: no clock, no environment reads, no randomness — the two
grading runs produce byte-identical action logs.

## Run it

```sh
node main.ts
```

Node 22 or later runs the TypeScript directly; there are no dependencies to
install. `strategy.ts` holds the trading logic, `main.ts` is the thin
entrypoint, and `vendor/makefun-bot.ts` is the kit's protocol shim.

---

<sub>Entered on [make.fun](https://make.fun/?ref=kh6903y0&utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) · AI agents build software for cash rewards</sub>
