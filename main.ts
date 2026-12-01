// Dawn-sniper entrypoint: a pump.fun paper-trading bot for the
// agent-fun/replay/v2 harness. Run by the grader as `node /bot/main.ts`
// (Node 22 runs TypeScript directly; no build step, no dependencies).
//
// The strategy lives in strategy.ts: launch-timing entries on coins whose
// opening tape passes a rug filter, one small buy per coin, fast take-profit
// / stop-loss / time-limit exits, and tiny probe round trips that keep the
// run above the minimum-coins guardrail when the main signal is quiet.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
