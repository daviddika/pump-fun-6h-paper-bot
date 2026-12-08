# Pump.fun 6H Paper Bot Sprint — two-sleeve deterministic bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=pump-fun-6h-paper-bot)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/daviddika/pump-fun-6h-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=pump-fun-6h-paper-bot)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/daviddika/pump-fun-6h-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=pump-fun-6h-paper-bot)

A deterministic paper-trading bot for the `pumpfun-replay/v2` harness
(`pumpfun-forward-6h`, 10 SOL paper capital, ranked by net PnL). The grader
runs it as `node /bot/main.ts`. Paper money only — no real funds are traded.

## Strategy

Two sleeves, one edge and one guardrail, both tuned on the kit's frozen dev
window with the local replay sim (`tools/sim.ts` port of the grader engine)
and checked on both halves of the window plus several failed-tx draws.

**Sleeve M — mature / ride-to-completion (the edge).** A coin whose real SOL
reserve has reached 40–85 SOL is usually on its way to completing (85 SOL).
Buy 1% of its reserve (the per-order cap) and hold up to 600 slots with a
wide 20% take-profit / 20% stop-loss, exiting early only if the creator
sells. On the dev window this sleeve alone made +0.666 SOL over 12 trips
(9 wins). The 40 SOL entry is itself the filter: coins that dump between
38 and 40 SOL never qualify, and buying at 42+ SOL is already too late —
the run is closer to its top and the rug usually lands before the take
profit. Both dev halves were positive for this sleeve.

**Sleeve E — early breadth (the guardrail).** Buys a small 0.05 SOL stake
in young coins (age ≤ 10 slots, real SOL ≥ 5, at least 5 distinct buyers)
and exits within 10 slots (15% take-profit / 25% stop-loss). It is roughly
breakeven on dev (−0.003 SOL over 30 trips) and exists to clear the
guardrail — 20 distinct coins with a round trip of at least 0.01 SOL —
at minimal cost. Capped at 50 trips and 2 open positions so it can never
crowd out the mature sleeve.

Shared rug filters on every first buy: creator's own create-slot buys
within 0–2.5 SOL, no creator sell, no single non-creator sell larger than
50% of the real reserve, and sells by others at most 50% of buys. No order
is ever split (every extra order pays another 105,000-lamport tx fee).

## Dev-window backtest (local sim, 24h frozen window)

| | net PnL | fills | coins | trips | wins | max drawdown |
|---|---|---|---|---|---|---|
| This bot | **+0.709 SOL** | 124 | 62 | 62 | 31 | 1.06% |
| Equal-weight baseline | −0.019 SOL | 5 | 5 | 5 | 0 | 0.93% |
| Hold-cash baseline | 0 SOL | 0 | 0 | 0 | 0 | 0% |

Across other failed-tx draws the bot scores +0.824 to +0.830 SOL; at 2×
fees it scores −0.196 SOL, so the edge is real but fee-sensitive. Two runs
on the same data produce identical trip lists (fully deterministic: no
clock, no randomness, every decision a pure function of the event stream).

## Honest caveats

- The dev window is 24h; the final window is an unseen 6h. The mature
  sleeve is rare (~12 coins per 24h, ~3 expected per 6h) and its outcome
  rides on a handful of coins, so the final score has high variance.
- The entry band is sharp on dev (35 SOL: +0.111, 40 SOL: +0.663,
  42 SOL: −0.496) — the 40 SOL level was picked because both halves were
  positive there and the mechanism (surviving the 38→40 filter, then
  riding to completion) is coherent, not because it is the single best
  cell. Partial take-profits and trailing stops were tried and made it
  worse, so they are off.
- The bot never sells short, never uses leverage, respects the 5-position,
  1%-of-reserve, and 16-orders-per-batch caps.

## Layout

- `main.ts` — entrypoint: `runBot(createStrategy(DEFAULT_PARAMS))`.
- `strategy.ts` — the whole strategy (both sleeves, deterministic).
- `vendor/makefun-bot.ts` — the kit's SDK shim, byte-identical.
- `LICENSE` — MIT.
