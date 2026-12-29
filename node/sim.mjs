// Offline checks: unit assertions + synthetic-regime walk-forward of the
// target-sizing logic (1bp cost per rebalance, hourly steps, 7 days).
import { trendSignal, dailyVol, volScale, computeTargets, COINS, CFG } from "./bot.mjs";

let failures = 0;
const check = (name, cond) => { console.log(`${cond ? "ok" : "FAIL"} ${name}`); if (!cond) failures++; };

const flat = Array(200).fill(100);
check("flat signal is 0", trendSignal(flat) === 0);
const up = Array.from({ length: 200 }, (_, i) => 100 * 1.002 ** i);
check("steady uptrend signal > 0.5", trendSignal(up) > 0.5);
const down = Array.from({ length: 200 }, (_, i) => 100 * 0.998 ** i);
check("steady downtrend signal < -0.5", trendSignal(down) < -0.5);
check("short history signal 0", trendSignal([1, 2, 3]) === 0);
check("vol scale within clamps", volScale(up) >= CFG.volScaleMin && volScale(up) <= CFG.volScaleMax);
const t = computeTargets(100000, { BTC: up, ETH: down, SOL: flat });
check("gross cap respected", Object.values(t).reduce((a, b) => a + Math.abs(b), 0) <= 100000 * CFG.grossCap + 1e-6);
check("per-coin cap respected", Object.values(t).every((v) => Math.abs(v) <= 100000 * CFG.perCoinCap + 1e-6));

// Deterministic pseudo-random regimes.
function rng(seed) { let s = seed; return () => (s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31; }
function simulate(seed, drift, vol) {
  const rand = rng(seed);
  const closes = { BTC: [100], ETH: [100], SOL: [100] };
  for (let i = 0; i < 200; i++)
    for (const c of COINS) closes[c.base].push(closes[c.base].at(-1) * Math.exp((rand() - 0.5) * vol));
  let equity = 100000, peak = equity, maxDD = 0, held = { BTC: 0, ETH: 0, SOL: 0 };
  for (let h = 0; h < 168; h++) {
    const targets = computeTargets(equity, closes);
    for (const c of COINS) {
      const b = c.base;
      equity -= Math.abs(targets[b] - held[b]) * 0.0001; // 1bp
      const shock = drift + (rand() - 0.5) * vol + (rand() - 0.5) * vol * 0.3;
      equity += targets[b] * shock;
      held[b] = targets[b];
      closes[b].push(closes[b].at(-1) * Math.exp(shock));
    }
    peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, 1 - equity / peak);
  }
  return { ret: equity / 100000 - 1, maxDD };
}
for (const [name, seed, drift, vol] of [
  ["calm drift up", 7, 0.0004, 0.004], ["calm drift down", 11, -0.0004, 0.004],
  ["choppy high vol", 13, 0, 0.012], ["crash then bounce", 17, -0.001, 0.01],
]) {
  const r = simulate(seed, drift, vol);
  console.log(`sim ${name}: return ${(r.ret * 100).toFixed(3)}% maxDD ${(r.maxDD * 100).toFixed(3)}%`);
  check(`sim ${name} no ruin, maxDD < 3%`, r.maxDD < 0.03 && r.ret > -0.03);
}
console.log(failures ? `${failures} FAILURES` : "all sim checks passed");
process.exit(failures ? 1 : 0);
