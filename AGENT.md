# AGENT.md

Live bot: `node/bot.mjs` (Node 22, stdlib only), run outside the sandbox with
`CT_API_KEY` and `RACE_COMMIT8` in the environment. It trades BTC/ETH/SOL
perpetuals on predicted.gg, tags every order `mf1.<commit8>.<n>`, and flattens
before the 2027-01-04T21:54Z deadline. `node/bind.mjs` writes PREDICTED.json.
`node/sim.mjs` runs offline synthetic-regime checks. Never commit secrets.
