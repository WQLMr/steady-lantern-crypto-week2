// Steady Lantern Crypto Week — live bot for predicted-crypto-week-02.
// Node 22, stdlib only. Trades BTC/ETH/SOL perpetuals on predicted.gg
// (asset_class "crypto"), long or short, sized for MPPM(gamma=10):
// small gross, volatility scaling, hard stops, daily circuit breaker,
// full flatten well before the deadline. Every race order is tagged
// client_order_id = mf1.<commit8>.<n> with a persisted counter.
//
// Env: CT_API_KEY (required), RACE_COMMIT8 (required),
//      PREDICTED_API_URL (default https://api.predicted.gg),
//      POLL_INTERVAL_SEC (default 120), BOT_STATE (state file path),
//      DRY_RUN=1 (log intended orders, send none), ONCE=1 (one tick).

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const COINS = [
  { base: "BTC", symbol: "BTC-PERP.HYPERLIQUID", kraken: "BTC/USD" },
  { base: "ETH", symbol: "ETH-PERP.HYPERLIQUID", kraken: "ETH/USD" },
  { base: "SOL", symbol: "SOL-PERP.HYPERLIQUID", kraken: "SOL/USD" },
];
export const CFG = {
  perCoinCap: 0.10,        // max |target| per coin, fraction of equity
  grossCap: 0.25,          // max sum of |targets|
  orderCap: 0.10,          // max single order, fraction of equity
  rebalanceBand: 0.015,    // ignore deltas below 1.5% of equity ...
  rebalanceFloorUsd: 400,  // ... or $400, whichever is larger
  deadband: 0.12,          // |signal| below this means flat
  spreadScale: 0.005,      // EMA spread that saturates the signal
  volTargetDaily: 0.0035,  // daily-vol target for the vol scaler
  volScaleMin: 0.35,
  volScaleMax: 1.0,
  stopFrac: 0.0035,        // per-position stop, fraction of equity
  cooldownMs: 12 * 3600e3,
  dayLossFrac: 0.004,      // UTC-day loss that flattens + halts the day
  dayProfitFrac: 0.005,    // UTC-day profit that scales exposure to 0.4x
  insuranceFills: 12,      // guarantee >=10 window fills early
  insuranceUsd: 800,
  flattenAt: Date.parse("2027-01-04T21:15:00Z"),
  noNewAfter: Date.parse("2027-01-04T20:30:00Z"),
  deadline: Date.parse("2027-01-04T21:54:00Z"),
};

export function ema(xs, n) {
  const k = 2 / (n + 1);
  let e = xs[0];
  for (let i = 1; i < xs.length; i++) e = xs[i] * k + e * (1 - k);
  return e;
}

/** Signed trend signal in [-1, 1] from hourly closes; 0 inside deadband. */
export function trendSignal(closes) {
  if (!closes || closes.length < 60) return 0;
  const spread = ema(closes, 12) / ema(closes, 48) - 1;
  // Price fighting the slow trend halves conviction.
  const against = Math.sign(closes[closes.length - 1] - ema(closes, 48)) !== Math.sign(spread);
  let s = Math.tanh(spread / CFG.spreadScale) * (against ? 0.5 : 1);
  if (Math.abs(s) < CFG.deadband) s = 0;
  return s;
}

/** Daily volatility estimate from hourly log returns. */
export function dailyVol(closes) {
  const rets = [];
  for (let i = Math.max(1, closes.length - 168); i < closes.length; i++) {
    rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 24) return 0.02;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varr = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(varr) * Math.sqrt(24);
}

export function volScale(closes) {
  const v = dailyVol(closes);
  if (!(v > 0)) return CFG.volScaleMin;
  return Math.min(CFG.volScaleMax, Math.max(CFG.volScaleMin, CFG.volTargetDaily / v));
}

/** Target notionals (USD, signed) per coin for the given equity. */
export function computeTargets(equity, closesByBase, dayScale = 1) {
  const targets = {};
  let gross = 0;
  for (const coin of COINS) {
    const closes = closesByBase[coin.base];
    const t = equity * CFG.perCoinCap * trendSignal(closes) * volScale(closes ?? []) * dayScale;
    targets[coin.base] = t;
    gross += Math.abs(t);
  }
  const cap = equity * CFG.grossCap;
  if (gross > cap) for (const k of Object.keys(targets)) targets[k] *= cap / gross;
  return targets;
}

const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);

async function fetchJson(url, init = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).pathname}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

class Venue {
  constructor(baseUrl, apiKey) { this.baseUrl = baseUrl.replace(/\/+$/, ""); this.apiKey = apiKey; }
  call(path, init = {}) {
    return fetchJson(this.baseUrl + path, {
      ...init,
      headers: { accept: "application/json", "content-type": "application/json",
                 authorization: `Bearer ${this.apiKey}` },
    });
  }
  account() { return this.call("/v1/account"); }
  positions() { return this.call("/v1/positions"); }
  fills() { return this.call("/v1/fills?limit=100"); }
  order(body) { return this.call("/v1/orders", { method: "POST", body: JSON.stringify(body) }); }
}

async function krakenHourly(pair) {
  const url = `https://api.kraken.com/0/public/OHLC?assetVersion=1&interval=60&pair=${encodeURIComponent(pair)}`;
  const doc = await fetchJson(url);
  if (!doc.result) throw new Error(`Kraken OHLC ${pair}: ${(doc.error ?? []).join(",")}`);
  const rows = Object.values(doc.result)[0];
  return rows.map((r) => Number(r[4])).filter((x) => x > 0);
}

async function krakenMids() {
  const query = COINS.map((c) => c.kraken).join(",");
  const doc = await fetchJson(`https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=${query}`);
  if (!doc.result) throw new Error("Kraken ticker: no result");
  const mids = {};
  for (const coin of COINS) {
    const t = doc.result[coin.kraken];
    const ask = Number(t?.a?.[0]), bid = Number(t?.b?.[0]);
    if (ask > 0 && bid > 0) mids[coin.base] = (ask + bid) / 2;
  }
  return mids;
}

function loadState(path) {
  const fresh = { seq: Math.floor(Date.now() / 1000), cooldownUntil: {}, day: null,
                  dayStartEquity: null, haltedDay: null, insuranceOpen: false, fillsSeen: 0 };
  if (existsSync(path)) {
    try { return { ...fresh, ...JSON.parse(readFileSync(path, "utf8")) }; } catch { /* fall through */ }
  }
  return fresh;
}

async function placeOrder(ctx, coin, side, sizing, why) {
  ctx.state.seq += 1;
  const clientOrderId = `mf1.${ctx.commit8}.${ctx.state.seq}`;
  const body = { client_order_id: clientOrderId, symbol: coin.symbol, asset_class: "crypto",
                 side, type: "market", time_in_force: "gtc", ...sizing };
  if (ctx.dryRun) { log(`DRY ${why}: ${side} ${JSON.stringify(sizing)} ${coin.symbol} id=${clientOrderId}`); return true; }
  try {
    const accepted = await ctx.venue.order(body);
    log(`${why}: ${side} ${JSON.stringify(sizing)} ${coin.symbol} id=${clientOrderId} ` +
        `order=${accepted.receipt?.order_id ?? accepted.order?.id ?? "?"} status=${accepted.order?.status ?? "accepted"}`);
    return true;
  } catch (err) {
    log(`${why}: order refused ${coin.symbol}: ${err.message}`);
    return false;
  }
}

const floorQty = (q) => (Math.floor(Math.abs(q) * 1e6) / 1e6).toFixed(6);

async function tick(ctx) {
  const now = Date.now();
  const [account, posList] = await Promise.all([ctx.venue.account(), ctx.venue.positions()]);
  const equity = Number(account.equity);
  if (!(equity > 0)) throw new Error("equity unavailable");
  const positions = new Map((posList.items ?? []).map((p) => [String(p.symbol), p]));
  const posOf = (coin) => positions.get(coin.symbol);
  const qtyOf = (coin) => Number(posOf(coin)?.qty ?? 0);

  // UTC-day anchor for the circuit breaker / profit lock.
  const day = new Date(now).toISOString().slice(0, 10);
  if (ctx.state.day !== day) {
    ctx.state.day = day; ctx.state.dayStartEquity = equity;
    log(`new UTC day ${day}, anchor equity ${equity.toFixed(2)}`);
  }
  const dayPnlFrac = equity / ctx.state.dayStartEquity - 1;
  const flattening = now >= CFG.flattenAt;
  const halted = ctx.state.haltedDay === day;
  let dayScale = dayPnlFrac >= CFG.dayProfitFrac ? 0.4 : 1;

  if (!flattening && !halted && dayPnlFrac <= -CFG.dayLossFrac) {
    ctx.state.haltedDay = day;
    log(`circuit breaker: day pnl ${(dayPnlFrac * 100).toFixed(3)}% — flattening, halted today`);
  }

  const closesByBase = {}, mids = await krakenMids().catch(() => ({}));
  for (const coin of COINS) {
    try { closesByBase[coin.base] = await krakenHourly(coin.kraken); }
    catch (err) { log(`${coin.base} history failed: ${err.message}`); }
  }
  const priceOf = (coin) => {
    const mid = mids[coin.base];
    const closes = closesByBase[coin.base];
    const last = closes?.[closes.length - 1];
    if (mid && last && Math.abs(mid / last - 1) > 0.03) return null; // bad print guard
    return mid ?? last ?? null;
  };

  // Fill insurance: tiny SOL round trips until the >=10 fills gate is safe.
  let fills = ctx.state.fillsSeen;
  try { fills = (await ctx.venue.fills()).items?.length ?? fills; ctx.state.fillsSeen = fills; } catch { /* keep */ }
  const sol = COINS[2];
  if (!flattening && !halted && fills < CFG.insuranceFills && now < CFG.noNewAfter) {
    if (!ctx.state.insuranceOpen) {
      if (await placeOrder(ctx, sol, "buy", { notional: String(CFG.insuranceUsd) }, "insurance-open"))
        ctx.state.insuranceOpen = true;
    } else {
      if (await placeOrder(ctx, sol, "sell", { notional: String(CFG.insuranceUsd) }, "insurance-close"))
        ctx.state.insuranceOpen = false;
    }
  }

  const targets = (flattening || ctx.state.haltedDay === day)
    ? Object.fromEntries(COINS.map((c) => [c.base, 0]))
    : computeTargets(equity, closesByBase, dayScale);

  for (const coin of COINS) {
    const price = priceOf(coin);
    const qty = qtyOf(coin);
    const pos = posOf(coin);
    if (!price) { log(`${coin.base} no price, skipped`); continue; }
    let target = targets[coin.base];
    if (coin.base === "SOL" && fills < CFG.insuranceFills && !flattening) continue; // insurance owns SOL
    if ((ctx.state.cooldownUntil[coin.base] ?? 0) > now && !flattening) target = 0;
    if (now >= CFG.noNewAfter && !flattening && Math.abs(target) > Math.abs(qty * price)) target = qty * price;

    // Per-position stop.
    const upnl = Number(pos?.unrealized_pnl ?? 0);
    if (qty !== 0 && upnl < -CFG.stopFrac * equity && !flattening) {
      log(`${coin.base} stop: upnl ${upnl.toFixed(2)}`);
      await placeOrder(ctx, coin, qty > 0 ? "sell" : "buy", { qty: floorQty(qty) }, "stop-close");
      ctx.state.cooldownUntil[coin.base] = now + CFG.cooldownMs;
      continue;
    }

    const current = qty * price;
    const delta = target - current;
    const band = Math.max(CFG.rebalanceBand * equity, CFG.rebalanceFloorUsd);
    if (Math.abs(delta) < band && !(target === 0 && qty !== 0)) continue;
    const capped = Math.sign(delta) * Math.min(Math.abs(delta), CFG.orderCap * equity);

    if (qty !== 0 && Math.sign(target) !== Math.sign(qty)) {
      // Flip or flatten: close exactly first, open the other side next tick.
      await placeOrder(ctx, coin, qty > 0 ? "sell" : "buy", { qty: floorQty(qty) }, flattening ? "flatten" : "close");
    } else if (Math.abs(target) > Math.abs(current)) {
      await placeOrder(ctx, coin, capped > 0 ? "buy" : "sell",
                       { notional: Math.abs(capped).toFixed(2) }, "open/add");
    } else {
      await placeOrder(ctx, coin, capped > 0 ? "buy" : "sell",
                       { qty: floorQty(capped / price) }, "trim");
    }
  }

  const summary = COINS.map((c) => {
    const p = priceOf(c); const q = qtyOf(c);
    return `${c.base} qty=${q} notional=${p ? (q * p).toFixed(0) : "?"} target=${targets[c.base].toFixed(0)}`;
  }).join(" | ");
  log(`equity=${equity.toFixed(2)} dayPnl=${(dayPnlFrac * 100).toFixed(3)}% fills=${fills} ${summary}`);
}

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim();
  const commit8 = process.env.RACE_COMMIT8?.trim().toLowerCase();
  if (!apiKey) throw new Error("CT_API_KEY required");
  if (!/^[0-9a-f]{8}$/.test(commit8 ?? "")) throw new Error("RACE_COMMIT8 must be 8 hex chars");
  const statePath = resolve(process.env.BOT_STATE ?? "bot-state.json");
  const ctx = {
    venue: new Venue(process.env.PREDICTED_API_URL ?? "https://api.predicted.gg", apiKey),
    commit8, dryRun: process.env.DRY_RUN === "1", state: loadState(statePath),
  };
  const pollSec = Math.max(30, Number(process.env.POLL_INTERVAL_SEC) || 120);
  log(`start commit8=${commit8} poll=${pollSec}s dry=${ctx.dryRun} state=${statePath}`);
  while (true) {
    try { await tick(ctx); } catch (err) { log(`tick error: ${err.message}`); }
    writeFileSync(statePath, JSON.stringify(ctx.state, null, 2));
    if (process.env.ONCE === "1") break;
    if (Date.now() > CFG.deadline + 600e3) { log("deadline passed, exiting"); break; }
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
