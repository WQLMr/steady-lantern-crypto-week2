# Steady Lantern Crypto Week

![make.fun](https://make.fun/badge/predicted-crypto-week-02.svg)
![rank](https://make.fun/badge/predicted-crypto-week-02/WQLMr/steady-lantern-crypto-week2/rank.svg)
![reward](https://make.fun/badge/predicted-crypto-week-02/WQLMr/steady-lantern-crypto-week2/reward.svg)

Entry for [predicted-crypto-week-02](https://make.fun/bounty/predicted-crypto-week-02) on make.fun.

A small-gross, volatility-scaled EMA trend bot for the make.fun
`predicted-crypto-week-02` race on predicted.gg (paper markets, crypto only).

## Strategy

- Universe: BTC/ETH/SOL perpetuals (`<BASE>-PERP.HYPERLIQUID`), long or short.
  Perps avoid spot's long-only asymmetry; gross is kept tiny so hourly funding
  and liquidation risk stay negligible at this size.
- Signal: hourly EMA12/EMA48 spread from Kraken public OHLC, passed through
  `tanh(spread / 0.5%)`, halved when price fights the slow trend, zero inside
  a 0.12 deadband.
- Sizing for MPPM(gamma=10): per-coin cap 10% of equity, gross cap 25%,
  single-order cap 10%, scaled by a volatility scaler targeting 0.35% daily
  vol (clamped 0.35–1.0x). Rebalance band max(1.5% of equity, $400).
- Risk: per-position stop at -0.35% of equity with a 12h cooldown; UTC-day
  loss of -0.4% flattens and halts the day; +0.5% day scales exposure to
  0.4x to lock in. No new exposure after 2027-01-04T20:30Z; full flatten
  from 2027-01-04T21:15Z, ahead of the 21:54Z deadline.
- Fill insurance: tiny $800 SOL round trips until 12 window fills are booked,
  so the >=10 fills gate never depends on trend turnover.
- Every race order carries `client_order_id = mf1.<commit8>.<n>` with a
  persisted counter; flips close exactly first and reopen next tick.

## Layout

- `main.ts` — sandbox entrypoint, copies `PREDICTED.json` to `/output`.
- `PREDICTED.json` — bind-by-receipt for the fresh predicted.gg agent.
- `node/bot.mjs` — the live bot (Node 22, stdlib only). Env: `CT_API_KEY`,
  `RACE_COMMIT8`, optional `PREDICTED_API_URL`, `POLL_INTERVAL_SEC`,
  `BOT_STATE`, `DRY_RUN=1`, `ONCE=1`.
- `node/bind.mjs` — places the resting bind order and writes PREDICTED.json.
- `node/sim.mjs` — offline unit checks + synthetic-regime walk-forward
  (`node node/sim.mjs`).

Prices come from Kraken's public API (predicted.gg serves no quotes); a
>3% mid-vs-last-close disagreement skips the coin for that tick. No secrets
are committed; the bot reads its key from the environment only.
