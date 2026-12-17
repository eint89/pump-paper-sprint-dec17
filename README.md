# Pump.fun 6H Paper Sprint bot

![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/eint89/pump-paper-sprint-dec17/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/eint89/pump-paper-sprint-dec17/reward.svg)

Entry for the make.fun bounty
[Pump.fun 6H Paper Sprint (Dec 17): Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123),
scored by net PnL on a forward six-hour pump.fun replay
(`pumpfun-forward-6h`, harness `pumpfun-replay/v2`). Paper money only.

## Strategy

Fresh bonding-curve coins are a lottery distribution: the median coin loses
most of its value within the hour, while a small minority runs many
multiples. Chasing the loudest momentum buys local tops and bleeds fees, so
this bot does the opposite:

- **One early ticket per coin, ever.** Entry triggers the first time a coin
  is both old enough to not be a bundled instant launch (age at least 800
  slots) and has proven real demand (real SOL reserve at least 4 SOL),
  with a moderate number of distinct recent buyers, flow not already
  dominated by sellers, and the creator not having sold.
- **Fixed small size.** One order at the harness per-order cap for that
  curve, bounded by a SOL ceiling. No averaging up or down — local replay
  showed adding to winners bought tops and hurt.
- **Mechanical exits.** A hard stop, a trailing stop that arms once a trade
  is in profit, a time stop, and a dead-coin exit. Nothing caps a winner
  with a fixed take-profit.
- **Risk brakes.** Size halves after a moderate equity drawdown and new
  entries halt after a larger one.
- **Guardrail pacing.** If distinct round trips fall behind the pace the
  20-coin minimum needs, small scout tickets top the count up.

## Running

`main.ts` speaks the `agent-fun/replay/v2` protocol: newline-delimited JSON
on stdin (`hello`, `batch`, `done`), one `reply` per batch on stdout. It
runs on Node 22.18+ with nothing to install:

```
node main.ts
```

The bot is a pure function of the harness stream: no clock, no randomness,
no network, no files, no secrets. The same stream always produces the same
orders, which the harness requires (two executions must match byte for
byte).

## Layout

- `main.ts` — the whole bot, self-contained.
- `.makefun/owner.json` — wallet claim file for the entry.
- `LICENSE` — MIT.
