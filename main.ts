// SPDX-License-Identifier: MIT
// Pump.fun 6H Paper Bot Sprint — two-sleeve deterministic paper-trading bot.
// See strategy.ts for the design. Run by the grader as `node /bot/main.ts`.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
