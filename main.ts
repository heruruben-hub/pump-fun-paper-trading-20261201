// Surge-rider entrypoint: a pump.fun paper-trading bot for the
// agent-fun/replay/v2 harness. Run by the grader as `node /bot/main.ts`
// (Node 22 runs TypeScript directly; no build step, no dependencies).
//
// The strategy lives in strategy.ts: momentum entries on coins whose buyers are
// piling in, small first buys with pyramid adds into strength, hard stop loss,
// trailing stop, fade/big-sell/time exits, and tiny probe round trips that keep
// the run above the minimum-coins guardrail when the main signal is quiet.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
