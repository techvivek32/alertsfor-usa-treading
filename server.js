// US Market Alerts Dashboard - backend server
// Free data via Yahoo Finance. Signals are technical heuristics, NOT guaranteed profit.

const express = require("express");
const path = require("path");
const os = require("os");
const fs = require("fs");
const { spawn } = require("child_process");
const WebSocket = require("ws");
const Anthropic = require("@anthropic-ai/sdk");
const YahooFinance = require("yahoo-finance2").default;
const { RSI, EMA, ATR, MACD, ADX } = require("technicalindicators");

// Tiny .env loader (no dependency) — keeps secrets out of the committed code.
try {
  const envPath = path.join(__dirname, ".env");
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && !process.env[m[1]]) {
        process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
      }
    }
  }
} catch (_) {}

// v3 requires instantiation
const yahooFinance = new YahooFinance();

// Finnhub real-time WebSocket (US stocks). Set FINNHUB_KEY in .env (not committed).
const FINNHUB_KEY = process.env.FINNHUB_KEY || "";
if (!FINNHUB_KEY) {
  console.warn("⚠️  FINNHUB_KEY not set — live ticks disabled. Add it to a .env file.");
}

// Quiet down yahoo-finance2 startup notices if the helper exists
try {
  yahooFinance.suppressNotices(["yahooSurvey", "ripHistorical"]);
} catch (_) {}

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.static(path.join(__dirname, "public")));

// ---- What we watch -------------------------------------------------------
// Top charts use liquid ETFs that proxy the big indices. Unlike the raw indices
// (^GSPC etc., not on Finnhub free), these ETFs tick LIVE on Finnhub → per-second charts.
const CHARTS = [
  { symbol: "SPY", name: "S&P 500 · SPY" },
  { symbol: "QQQ", name: "NASDAQ · QQQ" },
  { symbol: "DIA", name: "Dow Jones · DIA" },
  { symbol: "IWM", name: "Russell 2000 · IWM" },
];

// Liquid US names scanned for alerts (all optionable / active in F&O).
// Bigger universe => more chance of finding 5 genuinely strong setups.
const WATCHLIST = [
  "AAPL", "MSFT", "NVDA", "TSLA", "AMZN", "GOOGL", "META", "AMD",
  "NFLX", "AVGO", "JPM", "BAC", "WFC", "GS", "V", "MA",
  "COIN", "MU", "PLTR", "SMCI", "UBER", "DIS", "BA", "CAT",
  "XOM", "CVX", "WMT", "COST", "HD", "NKE", "PYPL", "CRM",
  "ORCL", "ADBE", "INTC", "QCOM", "MRVL", "ARM", "CRWD", "PANW",
  "ABNB", "LLY", "UNH", "F",
];

// Everything we subscribe to on Finnhub / fetch quotes for (deduped)
const SUBSCRIBE = [...new Set([...CHARTS.map((c) => c.symbol), ...WATCHLIST])];

// ---- Helpers -------------------------------------------------------------
function daysAgo(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d;
}

// Fetch intraday candles; fall back to daily if intraday is empty
async function fetchCandles(symbol, interval = "15m", days = 7) {
  try {
    const res = await yahooFinance.chart(symbol, {
      period1: daysAgo(days),
      interval,
    });
    const q = (res.quotes || []).filter(
      (c) => c.close != null && c.high != null && c.low != null
    );
    if (q.length >= 30) return { candles: q, timeframe: interval };
  } catch (_) {}
  // fallback: daily
  const res = await yahooFinance.chart(symbol, {
    period1: daysAgo(120),
    interval: "1d",
  });
  const q = (res.quotes || []).filter(
    (c) => c.close != null && c.high != null && c.low != null
  );
  return { candles: q, timeframe: "1d" };
}

// Build a LONG (buy) analysis for one symbol. analyzeShort() below is its block-for-block mirror; change a weight here and change it there too, then re-measure.
function analyze(symbol, candles, timeframe) {
  const closes = candles.map((c) => c.close);
  const highs = candles.map((c) => c.high);
  const lows = candles.map((c) => c.low);
  const vols = candles.map((c) => c.volume || 0);
  const n = closes.length;
  if (n < 30) return null;

  const price = closes[n - 1];

  // ---- Indicators ----
  const last = (a) => a[a.length - 1];
  const ema9arr = EMA.calculate({ period: 9, values: closes });
  const ema21arr = EMA.calculate({ period: 21, values: closes });
  const ema50arr = EMA.calculate({ period: 50, values: closes });
  const rsiArr = RSI.calculate({ period: 14, values: closes });
  const atrArr = ATR.calculate({ period: 14, high: highs, low: lows, close: closes });
  const macdArr = MACD.calculate({
    values: closes, fastPeriod: 12, slowPeriod: 26, signalPeriod: 9,
    SimpleMAOscillator: false, SimpleMASignalLine: false,
  });
  const adxArr = ADX.calculate({ high: highs, low: lows, close: closes, period: 14 });

  const ema9 = last(ema9arr), ema21 = last(ema21arr), ema50 = last(ema50arr) || ema21;
  const rsi = last(rsiArr);
  const atr = last(atrArr) || price * 0.01;
  const macd = last(macdArr) || { MACD: 0, signal: 0, histogram: 0 };
  const macdPrev = macdArr[macdArr.length - 2] || macd;
  const adx = last(adxArr) || { adx: 0, pdi: 0, mdi: 0 };

  // recent window
  const recent = candles.slice(-20);
  const recentHigh = Math.max(...recent.map((c) => c.high));
  const recentLow = Math.min(...recent.map((c) => c.low));
  // Volume SURGE: average of the last 3 completed bars vs the ~8 bars before them.
  // Drops the forming bar and avoids intraday time-of-day bias → ~1.0 is normal,
  // >1 means buying is picking up right now.
  const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
  const completedVols = vols.slice(0, -1).filter((v) => v > 0); // ignore forming bar
  const recentAvgVol = avg(completedVols.slice(-3));
  const baseAvgVol = avg(completedVols.slice(-11, -3));
  const avgVol = baseAvgVol;
  const relVol = baseAvgVol ? recentAvgVol / baseAvgVol : 0;
  const atrPct = (atr / price) * 100;               // typical move size, in %

  // ---- Entry-quality signals (anti-chase + fresh momentum on completed bars) ----
  const ema9_prev = ema9arr[ema9arr.length - 2] ?? ema9;
  const lastBar = candles[n - 2] || candles[n - 1];  // last COMPLETED bar (n-1 is forming)
  const closeStrength = (lastBar.close - lastBar.low) / Math.max(lastBar.high - lastBar.low, 1e-9);
  const prevClose = lastBar.close, prevHigh = lastBar.high;
  const cc = closes.slice(0, -1); const L = cc.length - 1; // completed-bar closes
  const extPct = ((price - ema9) / ema9) * 100;      // distance above the fast EMA, %
  const m1 = L >= 1 && cc[L] > cc[L - 1];             // last completed close rising
  const m2 = price > ema9 && ema9 > ema9_prev;        // price above a RISING fast EMA
  const m3 = closeStrength >= 0.5;                    // last bar closed in upper half
  const freshOK = (m1 + m2 + m3) >= 2;               // 2-of-3 — confirmed, not chasing

  // ---- Weighted 0-100 Opportunity Score ----
  const breakdown = {};
  const reasons = [];
  let score = 0;

  // 1) TREND (max 30)
  let trend = 0;
  if (ema9 > ema21) trend += 10;
  if (price > ema50 && ema21 > ema50) trend += 6; // require the EMA stack
  if (macd.MACD > macd.signal) trend += 8;
  if (adx.adx >= 20 && adx.pdi > adx.mdi) trend += 6;
  trend = Math.min(trend, 30);
  breakdown.trend = trend; score += trend;
  if (trend >= 22) reasons.push(`Strong uptrend (ADX ${adx.adx.toFixed(0)})`);
  else if (ema9 > ema21) reasons.push("Uptrend forming");

  // 2) MOMENTUM (max 20)
  let mom = 0;
  if (rsi >= 52 && rsi <= 65) mom += 12;      // healthy zone, room to run
  else if (rsi > 65 && rsi <= 70) mom += 6;   // getting hot
  else if (rsi >= 42 && rsi < 52) mom += 6;
  // rsi > 70 -> 0 (overbought)
  if (macd.histogram > (macdPrev.histogram ?? 0)) mom += 8;  // momentum rising
  mom = Math.min(mom, 20);
  breakdown.momentum = mom; score += mom;
  if (mom >= 14) reasons.push(`Momentum rising (RSI ${rsi.toFixed(0)})`);
  else if (rsi > 72) reasons.push(`Overbought caution (RSI ${rsi.toFixed(0)})`);

  // 3) VOLUME (max 20)
  let vol = 0;
  if (relVol >= 2) vol = 20;
  else if (relVol >= 1.5) vol = 15;
  else if (relVol >= 1.2) vol = 10;
  else if (relVol >= 1.0) vol = 5;
  breakdown.volume = vol; score += vol;
  if (vol >= 10) reasons.push(`Volume ${relVol.toFixed(1)}x average`);

  // 4) BREAKOUT (max 15) — reward a CONTROLLED breakout, not an extended chase
  let brk = 0;
  if (price >= recentHigh * 0.995 && price <= recentHigh * 1.002) brk = 15; // poised at the high
  else if (price >= recentHigh * 0.985 && price < recentHigh * 0.995) brk = 10; // coiling below
  else if (price > recentHigh * 1.005) brk = 4; // already extended (anti-chase gate handles worst)
  if (price >= recentHigh && relVol < 1.2) brk = Math.min(brk, 6); // breakout needs participation
  breakdown.breakout = brk; score += brk;
  if (brk >= 10) reasons.push("Breaking out");

  // 5) VOLATILITY QUALITY (max 15) — enough movement to be worth it, not crazy
  let vq = 0;
  if (atrPct >= 0.4 && atrPct <= 4) vq = 15;        // sweet spot
  else if (atrPct > 0.25 && atrPct < 0.4) vq = 7;
  else if (atrPct > 4 && atrPct <= 7) vq = 7;       // very volatile = extra risk
  breakdown.volatility = vq; score += vq;

  if (freshOK) { score += 5; reasons.push("Fresh upward momentum"); } // confirmed entry

  score = Math.round(score);

  // ---- Noise / liquidity / anti-chase filter ----
  // Move enough + actually trades + NOT over-extended + confirmed micro-momentum.
  const MIN_ATR_PCT = 0.3;          // skip dead movers (tiny range = noise)
  const tooQuiet = atrPct < MIN_ATR_PCT;
  const liquid = completedVols.length >= 5; // it has real trading history
  // over-extended = too far above EMA9 (ATR-scaled), overbought, or chasing the high
  const extended = extPct > 1.5 * atrPct || rsi > 70 || price > recentHigh * 1.005;
  const passFilter = !tooQuiet && liquid && !extended && freshOK;

  // ---- Entry / Target / Stop ----
  const entry = price;
  const stop = +(entry - 1.5 * atr).toFixed(2);
  const target = +(entry + 2.5 * atr).toFixed(2);
  const riskReward = ((target - entry) / (entry - stop)).toFixed(2);

  return {
    symbol,
    side: "LONG",
    timeframe,
    price: +price.toFixed(2),
    rsi: +rsi.toFixed(1),
    adx: +adx.adx.toFixed(0),
    relVol: +relVol.toFixed(2),
    atrPct: +atrPct.toFixed(2),
    score,            // 0-100
    breakdown,
    reasons,
    passFilter,
    extended,
    freshOK,
    extPct: +extPct.toFixed(2),
    atr: +atr.toFixed(4),         // raw ATR for structure-aware stops
    prevClose: +prevClose.toFixed(2),
    prevHigh: +prevHigh.toFixed(2),
    ema9: +ema9.toFixed(2),
    entry: +entry.toFixed(2),
    target,
    stop,
    riskReward,
    targetPct: +(((target - entry) / entry) * 100).toFixed(2),
    stopPct: +(((stop - entry) / entry) * 100).toFixed(2),
    recentHigh: +recentHigh.toFixed(2),
    recentLow: +recentLow.toFixed(2),
  };
}

// Mirror of analyze() for the SHORT side — same blocks, same weights, every
// comparison reflected (RSI through 50, price vs the 20-bar LOW instead of the
// HIGH, falling instead of rising). It is the exact scorer the 550d × 44-symbol
// backtest measured (strict M-config, short only, no gate: 94 trades, win 68.9%,
// PF 1.58, +0.145R, maxDD 2.2% — on only 41 strong-down days, so promising,
// not proven). Keep it block-for-block in step with analyze(): a weight changed
// on one side only is a different, unmeasured strategy.
function analyzeShort(symbol, candles, timeframe) {
  const closes = candles.map((c) => c.close);
  const highs = candles.map((c) => c.high);
  const lows = candles.map((c) => c.low);
  const vols = candles.map((c) => c.volume || 0);
  const n = closes.length;
  if (n < 30) return null;

  const price = closes[n - 1];

  // ---- Indicators (identical to analyze) ----
  const last = (a) => a[a.length - 1];
  const ema9arr = EMA.calculate({ period: 9, values: closes });
  const ema21arr = EMA.calculate({ period: 21, values: closes });
  const ema50arr = EMA.calculate({ period: 50, values: closes });
  const rsiArr = RSI.calculate({ period: 14, values: closes });
  const atrArr = ATR.calculate({ period: 14, high: highs, low: lows, close: closes });
  const macdArr = MACD.calculate({
    values: closes, fastPeriod: 12, slowPeriod: 26, signalPeriod: 9,
    SimpleMAOscillator: false, SimpleMASignalLine: false,
  });
  const adxArr = ADX.calculate({ high: highs, low: lows, close: closes, period: 14 });

  const ema9 = last(ema9arr), ema21 = last(ema21arr), ema50 = last(ema50arr) || ema21;
  const rsi = last(rsiArr);
  const atr = last(atrArr) || price * 0.01;
  const macd = last(macdArr) || { MACD: 0, signal: 0, histogram: 0 };
  const macdPrev = macdArr[macdArr.length - 2] || macd;
  const adx = last(adxArr) || { adx: 0, pdi: 0, mdi: 0 };

  const recent = candles.slice(-20);
  const recentHigh = Math.max(...recent.map((c) => c.high));
  const recentLow = Math.min(...recent.map((c) => c.low));
  const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
  const completedVols = vols.slice(0, -1).filter((v) => v > 0);
  const recentAvgVol = avg(completedVols.slice(-3));
  const baseAvgVol = avg(completedVols.slice(-11, -3));
  const relVol = baseAvgVol ? recentAvgVol / baseAvgVol : 0;
  const atrPct = (atr / price) * 100;

  // ---- Entry-quality signals, reflected: fresh DOWNWARD momentum on completed bars ----
  const ema9_prev = ema9arr[ema9arr.length - 2] ?? ema9;
  const lastBar = candles[n - 2] || candles[n - 1];
  const closeWeak = (lastBar.high - lastBar.close) / Math.max(lastBar.high - lastBar.low, 1e-9); // closed near the LOW
  const prevClose = lastBar.close, prevHigh = lastBar.high, prevLow = lastBar.low;
  const cc = closes.slice(0, -1); const L = cc.length - 1;
  const extPct = ((ema9 - price) / ema9) * 100;      // distance BELOW the fast EMA, %
  const m1 = L >= 1 && cc[L] < cc[L - 1];             // last completed close falling
  const m2 = price < ema9 && ema9 < ema9_prev;        // price below a FALLING fast EMA
  const m3 = closeWeak >= 0.5;                        // last bar closed in lower half
  const freshOK = (m1 + m2 + m3) >= 2;

  const breakdown = {};
  const reasons = [];
  let score = 0;

  // 1) TREND (max 30) — the EMA stack pointing DOWN
  let trend = 0;
  if (ema9 < ema21) trend += 10;
  if (price < ema50 && ema21 < ema50) trend += 6;
  if (macd.MACD < macd.signal) trend += 8;
  if (adx.adx >= 20 && adx.mdi > adx.pdi) trend += 6;
  trend = Math.min(trend, 30);
  breakdown.trend = trend; score += trend;
  if (trend >= 22) reasons.push(`Strong downtrend (ADX ${adx.adx.toFixed(0)})`);
  else if (ema9 < ema21) reasons.push("Downtrend forming");

  // 2) MOMENTUM (max 20) — the long RSI bands reflected through 50
  let mom = 0;
  if (rsi >= 35 && rsi <= 48) mom += 12;      // 52–65 reflected: healthy, room to fall
  else if (rsi >= 30 && rsi < 35) mom += 6;   // 65–70 reflected: getting washed out
  else if (rsi > 48 && rsi <= 58) mom += 6;   // 42–52 reflected
  // rsi < 30 -> 0 (oversold)
  if (macd.histogram < (macdPrev.histogram ?? 0)) mom += 8;  // momentum falling
  mom = Math.min(mom, 20);
  breakdown.momentum = mom; score += mom;
  if (mom >= 14) reasons.push(`Momentum falling (RSI ${rsi.toFixed(0)})`);
  else if (rsi < 28) reasons.push(`Oversold caution (RSI ${rsi.toFixed(0)})`);

  // 3) VOLUME (max 20) — side-less, identical to analyze
  let vol = 0;
  if (relVol >= 2) vol = 20;
  else if (relVol >= 1.5) vol = 15;
  else if (relVol >= 1.2) vol = 10;
  else if (relVol >= 1.0) vol = 5;
  breakdown.volume = vol; score += vol;
  if (vol >= 10) reasons.push(`Volume ${relVol.toFixed(1)}x average`);

  // 4) BREAKDOWN (max 15) — a CONTROLLED break of the 20-bar low, not an extended chase
  let brk = 0;
  if (price <= recentLow * 1.005 && price >= recentLow * 0.998) brk = 15; // poised at the low
  else if (price <= recentLow * 1.015 && price > recentLow * 1.005) brk = 10; // coiling above
  else if (price < recentLow * 0.995) brk = 4; // already extended (anti-chase gate handles worst)
  if (price <= recentLow && relVol < 1.2) brk = Math.min(brk, 6); // breakdown needs participation
  breakdown.breakout = brk; score += brk;
  if (brk >= 10) reasons.push("Breaking down");

  // 5) VOLATILITY QUALITY (max 15) — identical to analyze
  let vq = 0;
  if (atrPct >= 0.4 && atrPct <= 4) vq = 15;
  else if (atrPct > 0.25 && atrPct < 0.4) vq = 7;
  else if (atrPct > 4 && atrPct <= 7) vq = 7;
  breakdown.volatility = vq; score += vq;

  if (freshOK) { score += 5; reasons.push("Fresh downward momentum"); }

  score = Math.round(score);

  // ---- Noise / liquidity / anti-chase filter, reflected ----
  const MIN_ATR_PCT = 0.3;
  const tooQuiet = atrPct < MIN_ATR_PCT;
  const liquid = completedVols.length >= 5;
  // over-extended = too far BELOW EMA9 (ATR-scaled), oversold, or chasing the low
  const extended = extPct > 1.5 * atrPct || rsi < 30 || price < recentLow * 0.995;
  const passFilter = !tooQuiet && liquid && !extended && freshOK;

  // ---- Entry / Target / Stop (analysis level; issueAlert refines them) ----
  const entry = price;
  const stop = +(entry + 1.5 * atr).toFixed(2);
  const target = +(entry - 2.5 * atr).toFixed(2);
  const riskReward = ((entry - target) / (stop - entry)).toFixed(2);

  return {
    symbol,
    side: "SHORT",
    timeframe,
    price: +price.toFixed(2),
    rsi: +rsi.toFixed(1),
    adx: +adx.adx.toFixed(0),
    relVol: +relVol.toFixed(2),
    atrPct: +atrPct.toFixed(2),
    score,
    breakdown,
    reasons,
    passFilter,
    extended,
    freshOK,
    extPct: +extPct.toFixed(2),
    atr: +atr.toFixed(4),
    prevClose: +prevClose.toFixed(2),
    prevHigh: +prevHigh.toFixed(2),
    prevLow: +prevLow.toFixed(2),
    ema9: +ema9.toFixed(2),
    entry: +entry.toFixed(2),
    target,
    stop,
    riskReward,
    targetPct: +(((target - entry) / entry) * 100).toFixed(2),   // negative for a short
    stopPct: +(((stop - entry) / entry) * 100).toFixed(2),       // positive for a short
    recentHigh: +recentHigh.toFixed(2),
    recentLow: +recentLow.toFixed(2),
  };
}

// ---- API: charts for the top indices ----
app.get("/api/charts", async (req, res) => {
  const out = [];
  for (const idx of CHARTS) {
    try {
      const { candles, timeframe } = await fetchCandles(idx.symbol, "5m", 5);
      const series = candles.slice(-120).map((c) => ({
        time: Math.floor(new Date(c.date).getTime() / 1000),
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
      }));
      const last = candles[candles.length - 1];
      const first = candles[candles.length - Math.min(candles.length, 26)];
      const changePct =
        first && first.close
          ? (((last.close - first.close) / first.close) * 100).toFixed(2)
          : "0.00";
      out.push({
        symbol: idx.symbol,
        name: idx.name,
        timeframe,
        price: +last.close.toFixed(2),
        changePct,
        series,
      });
    } catch (e) {
      out.push({ symbol: idx.symbol, name: idx.name, error: String(e.message || e) });
    }
  }
  res.json({ updated: new Date().toISOString(), indices: out });
});

// ---- F&O / Options analysis for one symbol ----
// Returns: options-flow sentiment (put/call ratio), a suggested CALL to buy
// (near-ATM, a swing expiry), its breakeven/IV, and unusual call activity.
async function analyzeOptions(symbol, refPrice) {
  const base = await yahooFinance.options(symbol);
  const price = (base.quote && base.quote.regularMarketPrice) || refPrice;
  const expiries = (base.expirationDates || []).map((d) => new Date(d));
  const nearest = base.options && base.options[0];
  if (!nearest) return null;

  // 1) Options-flow sentiment from the nearest (most active) expiry
  const calls0 = nearest.calls || [];
  const puts0 = nearest.puts || [];
  const callVol = calls0.reduce((s, c) => s + (c.volume || 0), 0);
  const putVol = puts0.reduce((s, p) => s + (p.volume || 0), 0);
  const pcr = callVol ? +(putVol / callVol).toFixed(2) : null;
  let flow = "Neutral";
  if (pcr != null) {
    if (pcr < 0.7) flow = "Bullish";
    else if (pcr < 0.9) flow = "Mildly bullish";
    else if (pcr <= 1.1) flow = "Neutral";
    else flow = "Bearish";
  }

  // 2) Pick a swing expiry: first one >= 5 days out (fallback: nearest)
  const FIVE_DAYS = 5 * 24 * 3600 * 1000;
  const nowMs = base.quote && base.quote.regularMarketTime
    ? new Date(base.quote.regularMarketTime).getTime()
    : expiries[0]?.getTime() || 0;
  let target = expiries.find((d) => d.getTime() - nowMs >= FIVE_DAYS) || expiries[0];
  let chain = nearest;
  if (target && new Date(nearest.expirationDate).getTime() !== target.getTime()) {
    try {
      const r = await yahooFinance.options(symbol, { date: target });
      if (r.options && r.options[0]) chain = r.options[0];
    } catch (_) {}
  }
  const calls = chain.calls || [];
  const puts = chain.puts || [];
  const expiryStr = new Date(chain.expirationDate).toISOString().slice(0, 10);

  // 3) Signed flow direction (used by both the confluence gate and the F&O engine)
  const flowDir = pcr == null ? "neutral" : pcr < 0.8 ? "bullish" : pcr <= 1.15 ? "neutral" : "bearish";
  const clamp = (lo, hi, v) => Math.max(lo, Math.min(hi, v));
  const flowScore = pcr == null ? 0 : +clamp(-1, 1, (1 - pcr) / 0.5).toFixed(2);

  const atmCall = calls.slice().sort((a, b) => Math.abs(a.strike - price) - Math.abs(b.strike - price))[0];
  const atmIV = atmCall && atmCall.impliedVolatility ? Math.round(atmCall.impliedVolatility * 100) : null;
  const callOI = calls.reduce((s, c) => s + (c.openInterest || 0), 0);
  const putOI = puts.reduce((s, p) => s + (p.openInterest || 0), 0);

  // 4) Pick a liquid near-ATM contract for either side (CALL = slightly OTM up, PUT = down)
  function pickContract(side) {
    const list = side === "CALL" ? calls : puts;
    if (!list.length) return null;
    const liq = list.filter((c) => (c.volume || 0) + (c.openInterest || 0) >= 50);
    const pool = liq.length ? liq : list;
    let c;
    if (side === "CALL") {
      c = pool.filter((x) => x.strike >= price).sort((a, b) => a.strike - b.strike)[0];
    } else {
      c = pool.filter((x) => x.strike <= price).sort((a, b) => b.strike - a.strike)[0];
    }
    if (!c) c = pool.slice().sort((a, b) => Math.abs(a.strike - price) - Math.abs(b.strike - price))[0];
    if (!c) return null;
    const premium = c.lastPrice || ((c.bid || 0) + (c.ask || 0)) / 2 || 0;
    const breakeven = side === "CALL" ? c.strike + premium : c.strike - premium;
    return {
      type: side, expiry: expiryStr, strike: c.strike,
      premium: +premium.toFixed(2), bid: c.bid ?? null, ask: c.ask ?? null,
      iv: c.impliedVolatility ? Math.round(c.impliedVolatility * 100) : null,
      volume: c.volume || 0, openInterest: c.openInterest || 0,
      breakeven: +breakeven.toFixed(2),
      breakevenPct: +(((breakeven - price) / price) * 100).toFixed(2),
    };
  }

  // 5) Unusual activity (fresh money: volume > OI), for calls and puts
  const unusualOf = (list, label) =>
    (list || [])
      .filter((c) => (c.volume || 0) > Math.max(c.openInterest || 0, 200))
      .sort((a, b) => (b.volume || 0) - (a.volume || 0))
      .slice(0, 3)
      .map((c) => ({ strike: c.strike, side: label, volume: c.volume || 0, openInterest: c.openInterest || 0, premium: c.lastPrice ?? null }));
  const unusualCalls = unusualOf(calls0, "C");
  const unusualPuts = unusualOf(puts0, "P");

  return {
    underlyingPrice: +(+price).toFixed(2),
    pcr, flow, flowDir, flowScore, bearishFlow: flowDir === "bearish",
    atmIV, callOI, putOI,
    makeCall: () => pickContract("CALL"),
    makePut: () => pickContract("PUT"),
    unusualCalls, unusualPuts,
  };
}

// Cache options per symbol ~90s. Used by the stock alerts' confluence gate in
// scanCandidates() (top 8 only → ≤8 symbols × ≤2 Yahoo HTTP calls per backfill, and a
// backfill runs at most every BACKFILL_MS=120s > 90s TTL, so each is a cold fetch; zero
// calls while all slots are full) and, only when FNO_RADAR=1, by the F&O radar.
const _optCache = {};
async function getOptions(symbol, price) {
  const c = _optCache[symbol];
  if (c && Date.now() - c.ts < 90000) return c.data;
  const data = await analyzeOptions(symbol, price).catch(() => null);
  _optCache[symbol] = { data, ts: Date.now() };
  return data;
}

// ---- News + sentiment (Phase B) ----
const BULL = new Set([
  "surge", "surges", "soar", "soars", "jump", "jumps", "rally", "rallies", "beat",
  "beats", "upgrade", "upgraded", "upgrades", "record", "gain", "gains", "rise",
  "rises", "buy", "outperform", "strong", "boost", "boosts", "tops", "raise",
  "raised", "raises", "bullish", "breakout", "wins", "win", "approve", "approved",
  "growth", "profit", "profits", "high", "highs", "rebound", "optimistic", "rallied",
]);
const BEAR = new Set([
  "fall", "falls", "drop", "drops", "plunge", "plunges", "miss", "misses",
  "downgrade", "downgraded", "downgrades", "cut", "cuts", "lawsuit", "probe",
  "warning", "warn", "warns", "slump", "slumps", "sell", "crash", "weak", "loss",
  "losses", "decline", "declines", "bearish", "sinks", "sink", "tumble", "tumbles",
  "fraud", "recall", "halt", "bankruptcy", "layoff", "layoffs", "fears", "concern",
  "concerns", "slowdown", "disappoints", "disappointing", "lower", "slips", "slip",
]);

// ---- Claude sentiment via the Claude Code CLI (uses your Max subscription) ----
// No API key needed; spawns `claude -p --model haiku` headless. Falls back to
// keyword sentiment if the CLI is missing, not logged in, or times out.
const CLAUDE_BIN = process.env.CLAUDE_BIN || "claude";
const CLAUDE_PATH = `${process.env.PATH}${path.delimiter}${path.join(
  os.homedir(), "AppData", "Roaming", "npm"
)}`;
// Claude (best-trade + smart news) runs via the Claude Code CLI using your Max
// login — that only exists on your PC. On a cloud server / VPS set ENABLE_CLAUDE=0
// so it skips Claude cleanly and uses keyword sentiment instead.
const ENABLE_CLAUDE = process.env.ENABLE_CLAUDE !== "0";

// --- Paid Anthropic API path (for cloud/VPS, where the Max CLI login is absent) ---
// Key goes in .env as ANTHROPIC_API_KEY (never committed). Cheap models by default.
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || "";
const SENTIMENT_MODEL = process.env.CLAUDE_SENTIMENT_MODEL || "claude-haiku-4-5";
const BEST_MODEL = process.env.CLAUDE_BEST_MODEL || "claude-haiku-4-5";
let anthropic = null;
if (ANTHROPIC_API_KEY) {
  try { anthropic = new Anthropic({ apiKey: ANTHROPIC_API_KEY }); }
  catch (_) { anthropic = null; }
}

async function apiJSON(prompt, model, maxTokens) {
  if (!anthropic) return null;
  try {
    const msg = await anthropic.messages.create({
      model: model || "claude-haiku-4-5",
      max_tokens: maxTokens || 500,
      messages: [{ role: "user", content: prompt }],
    });
    const text = (msg.content || [])
      .filter((b) => b.type === "text").map((b) => b.text).join("");
    const m = text.replace(/```json|```/g, "").match(/\{[\s\S]*\}/);
    return m ? JSON.parse(m[0]) : null;
  } catch (_) { return null; }
}

// Only spend tokens while the US market is actually live (saves API/Max usage).
const CLAUDE_MARKET_HOURS_ONLY = process.env.CLAUDE_MARKET_HOURS_ONLY !== "0";

// US regular session: Mon–Fri 9:30–16:00 ET. DST handled via IANA tz; holidays not.
function isUsMarketOpen() {
  try {
    const p = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York", weekday: "short",
      hour: "2-digit", minute: "2-digit", hour12: false,
    }).formatToParts(new Date());
    const g = (t) => (p.find((x) => x.type === t) || {}).value;
    const wd = g("weekday");
    if (wd === "Sat" || wd === "Sun") return false;
    let hh = parseInt(g("hour"), 10); if (hh === 24) hh = 0;
    const mins = hh * 60 + parseInt(g("minute"), 10);
    return mins >= 570 && mins < 960; // 9:30 → 16:00 ET
  } catch (_) { return true; }
}

// NEW alerts are issued only 9:45 → 15:45 ET on weekdays (open alerts are managed
// all session, as before). Before 9:45 the last completed 15-minute bar is the
// previous session's, so the score cannot see the opening gap; after 15:45 an alert
// could not be managed before the close and would carry overnight.
const ISSUE_FROM_MIN = 9 * 60 + 45;
const ISSUE_TO_MIN = 15 * 60 + 45;
function inIssueWindow(d = new Date()) {
  try {
    const p = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York", weekday: "short",
      hour: "2-digit", minute: "2-digit", hour12: false,
    }).formatToParts(d);
    const g = (t) => (p.find((x) => x.type === t) || {}).value;
    const wd = g("weekday");
    if (wd === "Sat" || wd === "Sun") return false;
    let hh = parseInt(g("hour"), 10); if (hh === 24) hh = 0;
    const mins = hh * 60 + parseInt(g("minute"), 10);
    return mins >= ISSUE_FROM_MIN && mins < ISSUE_TO_MIN;
  } catch (_) { return isUsMarketOpen(); }
}

// Router: prefer the FREE Max CLI on your PC; use the PAID API on a server/VPS.
async function claudeJSON(prompt, opts = {}) {
  if (CLAUDE_MARKET_HOURS_ONLY && !isUsMarketOpen()) return null; // market closed → no Claude
  const forceCli = process.env.ENABLE_CLAUDE === "1";
  if (anthropic && !forceCli) return apiJSON(prompt, opts.apiModel, opts.maxTokens);
  if (ENABLE_CLAUDE) return cliJSON(prompt, opts.cliModel, opts.timeoutMs);
  return null;
}

// CLI path: send a prompt to `claude -p`, parse one JSON object from the output.
function cliJSON(prompt, model, timeoutMs) {
  return new Promise((resolve) => {
    if (!ENABLE_CLAUDE) return resolve(null);
    const args = ["-p"];
    if (model) args.push("--model", model);
    let out = "";
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };

    let child;
    try {
      child = spawn(CLAUDE_BIN, args, {
        shell: true,
        windowsHide: true,
        env: { ...process.env, PATH: CLAUDE_PATH },
      });
    } catch (_) { return done(null); }

    const timer = setTimeout(() => { try { child.kill(); } catch (_) {} done(null); }, timeoutMs || 30000);
    child.stdout.on("data", (d) => { out += d.toString(); });
    child.on("error", () => { clearTimeout(timer); done(null); });
    child.on("close", () => {
      clearTimeout(timer);
      const m = out.replace(/```json|```/g, "").match(/\{[\s\S]*\}/);
      if (!m) return done(null);
      try { return done(JSON.parse(m[0])); } catch (_) { done(null); }
    });
    child.stdin.write(prompt);
    child.stdin.end();
  });
}

// Per-stock news sentiment (fast model)
async function claudeSentiment(symbol, headlines) {
  if (!headlines || !headlines.length) return null;
  const prompt =
    `You are a stock-news sentiment classifier. Based ONLY on these recent ` +
    `${symbol} headlines, output ONE line of JSON and nothing else: ` +
    `{"sentiment":"Bullish|Bearish|Neutral","reason":"<max 12 words, plain text>"}.\n` +
    `Headlines:\n${headlines.map((h) => "- " + h).join("\n")}`;
  const o = await claudeJSON(prompt, { apiModel: SENTIMENT_MODEL, cliModel: "haiku", maxTokens: 150, timeoutMs: 30000 });
  return o && o.sentiment ? { sentiment: o.sentiment, reason: o.reason || "" } : null;
}

// Synthesis: Claude weighs ALL candidates (longs and shorts) and picks the single
// best trade. No-op in production (ENABLE_CLAUDE=0, no API key) but the prompt
// must still describe each side correctly for when it is on.
async function claudeBestTrade(candidates) {
  if (!candidates || !candidates.length) return null;
  const sp = (v) => (v > 0 ? "+" : "") + v + "%"; // sign-correct on both sides
  const lines = candidates.map((a) => {
    const o = a.options, n = a.news;
    const side = a.side === "SHORT" ? "SHORT" : "LONG";
    let s = `${a.symbol} [${side}]: score ${a.score}/100, RSI ${a.rsi}, ADX ${a.adx}, vol ${a.relVol}x, move ${a.atrPct}%. ` +
      `Entry ${a.entry}, target ${a.target} (${sp(a.targetPct)}), stop ${a.stop} (${sp(a.stopPct)}), R:R 1:${a.riskReward}. ` +
      `Signals: ${a.reasons.join("; ")}.`;
    if (o) {
      // the matching contract for the side: a CALL rides a long, a PUT rides a short
      const c = side === "SHORT" ? (o.makePut && o.makePut()) : (o.makeCall && o.makeCall());
      s += ` Options flow: ${o.flow} (PCR ${o.pcr})` +
        (c ? `, suggested ${c.expiry} $${c.strike} ${c.type} @$${c.premium} IV ${c.iv}%.` : ".");
    }
    if (n) s += ` News: ${n.sentiment}${n.reason ? ` (${n.reason})` : ""}.`;
    return s;
  }).join("\n");

  const prompt =
    `You are an expert US-equity swing trader. Below are today's strongest technical setups, ` +
    `each tagged [LONG] (buy the stock) or [SHORT] (sell it short), with options flow and the latest news sentiment:\n\n${lines}\n\n` +
    `Weigh technical strength, options flow, news, and risk:reward, then pick the SINGLE best trade ` +
    `to take right now, respecting each setup's side. Output ONLY one JSON object and nothing else:\n` +
    `{"pick":"<SYMBOL>","side":"LONG|SHORT","confidence":"High|Medium|Low","thesis":"<2-3 short sentences on why this is the best trade>",` +
    `"action":"<concrete: buy the stock at entry, or sell it short at entry, or buy which specific option (a CALL for a LONG, a PUT for a SHORT)>","risk":"<the single biggest risk, one sentence>"}`;

  const o = await claudeJSON(prompt, { apiModel: BEST_MODEL, cliModel: null, maxTokens: 600, timeoutMs: 45000 });
  if (!o || !o.pick) return null;
  const picked = candidates.find((c) => c.symbol === o.pick);
  return { ...o, side: picked ? picked.side : o.side }; // the engine's side wins over the model's
}

async function analyzeNews(symbol) {
  const day = 24 * 3600 * 1000;
  const to = new Date().toISOString().slice(0, 10);
  const from = new Date(Date.now() - 4 * day).toISOString().slice(0, 10);
  const url = `https://finnhub.io/api/v1/company-news?symbol=${symbol}&from=${from}&to=${to}&token=${FINNHUB_KEY}`;
  const r = await fetch(url);
  const arr = await r.json();
  if (!Array.isArray(arr) || !arr.length) return null;
  arr.sort((a, b) => b.datetime - a.datetime); // latest first
  const latest = arr[0];

  // keyword sentiment over the most recent ~15 headlines
  let score = 0;
  arr.slice(0, 15).forEach((n) => {
    const words = (n.headline || "").toLowerCase().replace(/[^a-z ]/g, " ").split(/\s+/);
    words.forEach((w) => {
      if (BULL.has(w)) score++;
      if (BEAR.has(w)) score--;
    });
  });
  let sentiment = "Neutral";
  if (score >= 2) sentiment = "Bullish";
  else if (score <= -2) sentiment = "Bearish";

  // Upgrade with Claude (via Claude Code CLI / Max subscription). If it works,
  // use its smarter verdict + a short reason; otherwise keep the keyword result.
  let engine = "keyword";
  let reason = "";
  const topHeadlines = arr.slice(0, 6).map((n) => n.headline).filter(Boolean);
  const claude = await claudeSentiment(symbol, topHeadlines);
  if (claude) {
    sentiment = claude.sentiment;
    reason = claude.reason;
    engine = "claude";
  }

  return {
    sentiment,
    engine,
    reason,
    score,
    headline: latest.headline,
    source: latest.source || "",
    url: latest.url || "",
    when: new Date(latest.datetime * 1000).toISOString(),
    count: arr.length,
  };
}

// ---- Alert manager: positions that live until target/stop is hit ----------
// Issue up to MAX_ALERTS alerts (MAX_PER_SIDE per side). Each behaves like an open position: it STAYS until the
// live price hits its target (win) or stop (loss). Then it's closed, recorded,
// and the best fresh setup takes its place. No time-based churn.
const MIN_SCORE = 70;                 // out of 100 — strict M-config (quality over quantity)
// Up to 3 open alerts per side, 6 in all. Without the per-side cap one side could
// take every slot: on 2026-12-03 shorts, issued from 07:55 ET, held all 5 slots in
// the opening minutes, and a long got in only after a short closed.
const MAX_PER_SIDE = 3;
const MAX_ALERTS = 2 * MAX_PER_SIDE;
const MONITOR_MS = 15 * 1000;         // check open positions every 15s
const BACKFILL_MS = 2 * 60 * 1000;    // when slots stay empty, re-scan at most this often
let activeAlerts = [];
let closedAlerts = [];                // recently resolved (newest first), capped
let stats = { wins: 0, losses: 0, scratches: 0 };
let alertsUpdatedAt = null;
let alertsScanned = 0;
let bestTrade = null;
let managing = false;
// Seeded from the clock so ids stay unique across restarts: activeAlerts is in
// memory only, and nova-mailer remembers the ids it has already emailed.
let alertSeq = Math.floor(Date.now() / 1000);
let lastBackfillAt = 0;
let stateDirty = false;

// Current price: prefer a fresh Finnhub tick, else the Yahoo cache.
function currentPrice(symbol) {
  const t = liveTicks[symbol];
  if (t && Date.now() - t.ts < 120000) return t.price;
  const c = yahooCache[symbol];
  return c && c.price != null ? c.price : null;
}

// Build a fresh alert/position from an analysis (either side), with the levels
// simulateSymbol() uses: enter at the market (the backtest enters at the next
// session's open), stop BT.stopATR and target BT.targetATR DAILY ATRs away. A SHORT
// ends up with stop > entry > target, targetPct < 0, stopPct > 0.
async function issueAlert(a) {
  const side = a.side === "SHORT" ? "SHORT" : "LONG";
  const dir = side === "SHORT" ? -1 : 1;
  const atr = a.atr; // daily ATR(14) of the completed bars
  const px = currentPrice(a.symbol) || a.price;
  if (!(atr > 0) || !(px > 0)) return null;
  const entry = +px.toFixed(2);
  const stop = +(entry - dir * BT.stopATR * atr).toFixed(2);
  const risk = dir * (entry - stop);                       // > 0 on both sides
  const target = +(entry + dir * BT.targetATR * atr).toFixed(2);  // below entry for a short

  const news = a.news !== undefined ? a.news : await analyzeNews(a.symbol).catch(() => null);

  return {
    id: ++alertSeq,
    symbol: a.symbol,
    side,
    timeframe: a.timeframe,
    score: a.finalScore != null ? Math.round(a.finalScore) : a.score,
    rsi: a.rsi, adx: a.adx, relVol: a.relVol, atrPct: a.atrPct,
    reasons: a.reasons,
    entry, target, stop,
    // signed move from entry on both sides: a short's targetPct is negative, stopPct positive
    targetPct: +(((target - entry) / entry) * 100).toFixed(2),
    stopPct: +(((stop - entry) / entry) * 100).toFixed(2),
    riskReward: risk > 0 ? +(Math.abs(target - entry) / risk).toFixed(2) : +(BT.targetATR / BT.stopATR).toFixed(2),
    news,
    status: "open",
    openedAt: new Date().toISOString(),
    // exit-management tracking
    atr, stop0: stop, recentLow: a.recentLow, recentHigh: a.recentHigh,
    movedBE: false, stopMoves: 0, ticks: 0,
    ext: entry, entryDay: etDateStr(), holdSessions: BT.maxHold,
  };
}

// ---- New York calendar + completed daily bars ---------------------------------
// The live scan reads the same COMPLETED daily bars every backtest used: today's
// forming bar is dropped, so the signals of a session are those of the previous
// close, and an alert taken at today's price is the backtest's "enter at the next
// open". Exchange holidays are not modelled (a holiday counts as a session).
function etDateStr(d = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
function etMinutes(d = new Date()) {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(d);
  let hh = parseInt((p.find((x) => x.type === "hour") || {}).value, 10); if (hh === 24) hh = 0;
  return hh * 60 + parseInt((p.find((x) => x.type === "minute") || {}).value, 10);
}
// weekdays strictly after `from` up to and including `to` (both YYYY-MM-DD)
function sessionsBetween(from, to) {
  let n = 0;
  const d = new Date(from + "T12:00:00Z"), end = new Date(to + "T12:00:00Z");
  while (d < end) { d.setUTCDate(d.getUTCDate() + 1); const w = d.getUTCDay(); if (w !== 0 && w !== 6) n++; }
  return n;
}
const _dailyCache = new Map(); // symbol -> { day, candles }
async function fetchDailyCompleted(symbol) {
  const today = etDateStr();
  const hit = _dailyCache.get(symbol);
  if (hit && hit.day === today) return hit.candles;
  const { candles } = await fetchCandles(symbol, "1d", 460);
  const done = candles.filter((b) => etDateStr(new Date(b.date)) < today).slice(-300);
  if (done.length >= 60) _dailyCache.set(symbol, { day: today, candles: done });
  return done;
}

// A losing exit blocks the same symbol + side for BT.cooldownBars sessions, as in
// simulateSymbol(): there the next signal may come from bar exit+cooldownBars and
// enters a bar later, i.e. cooldownBars + 1 sessions after the exit.
let cooldowns = {}; // "SYM|SIDE" -> exit day (YYYY-MM-DD)
function inCooldown(a) {
  const d = cooldowns[a.symbol + "|" + a.side];
  return !!d && sessionsBetween(d, etDateStr()) < BT.cooldownBars + 1;
}

// Alerts are swing positions held for up to BT.maxHold sessions, so they must
// survive a pm2 restart or a reboot.
const STATE_FILE = path.join(__dirname, "state", "alerts.json");
function saveState() {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    const tmp = STATE_FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({ savedAt: new Date().toISOString(), alertSeq, stats, cooldowns, activeAlerts, closedAlerts }));
    fs.renameSync(tmp, STATE_FILE);
  } catch (e) { console.warn("state save failed:", e.message); }
}
function loadState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return;
    const j = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    activeAlerts = Array.isArray(j.activeAlerts) ? j.activeAlerts.filter((a) => a.status === "open") : [];
    closedAlerts = Array.isArray(j.closedAlerts) ? j.closedAlerts : [];
    stats = j.stats || stats;
    cooldowns = j.cooldowns || {};
    alertSeq = Math.max(alertSeq, j.alertSeq || 0);
    console.log(`state: restored ${activeAlerts.length} open alerts, ${closedAlerts.length} closed (saved ${j.savedAt})`);
  } catch (e) { console.warn("state load failed:", e.message); }
}

// ---- Market regime: SPY vs its daily EMA20/EMA50 on COMPLETED bars. -----------
// Since 2026-12-22 it GATES alerts per side: a LONG only while SPY is in a strong
// uptrend (close > EMA50 and EMA20 > EMA50), a SHORT only in the mirror strong
// downtrend. Over 2014-2026 (44 names, daily, gap-aware fills + 10 bps/side) the
// yearly walk-forward picked this gate every year from 2021; with it every tested
// stop/target cell was net positive, without it the live settings had PF 0.89.
// Unknown regime (SPY fetch failing) = no new alerts. Cached 30 minutes.
// (Before: it gated longs only from 2026-07-09; display-only 2026-12-03..22, when a
// 550-day window had suggested the gate hurt — the 12-year run showed the opposite.)
let _regime = { ok: false, strong: false, strongDown: false, spy: null, ema20: null, ema50: null, at: 0, checkedAt: 0 };
async function marketRegime() {
  if (Date.now() - _regime.at < 30 * 60 * 1000) return _regime;
  try {
    const candles = await fetchDailyCompleted("SPY");
    if (candles.length < 60) throw new Error("SPY: too few completed daily bars");
    const closes = candles.map((c) => c.close);
    const e50 = EMA.calculate({ period: 50, values: closes });
    const e20 = EMA.calculate({ period: 20, values: closes });
    const px = closes[closes.length - 1], a50 = e50[e50.length - 1], a20 = e20[e20.length - 1];
    const ok = px > a50;
    _regime = {
      ok,
      strong: ok && a20 > a50,                 // LONG gate
      strongDown: px < a50 && a20 < a50,       // SHORT gate (its mirror)
      spy: +px.toFixed(2), ema20: +a20.toFixed(2), ema50: +a50.toFixed(2),
      at: Date.now(), checkedAt: Date.now(),
    };
  } catch (_) {
    _regime.at = Date.now() - 25 * 60 * 1000; // retry soon, keep last verdict
  }
  return _regime;
}

// Confluence veto thresholds for SHORTS. Single-stock options flow and headline
// wording are both skewed bullish (calls out-trade puts; headlines say "gain",
// "high", "record" more than "fall" or "cut"), so the long rule mirrored through
// zero is not symmetric. Measured 2026-12-03 on the 44 names (vetoprobe.cjs):
//   flow "bullish" (PCR < 0.8)  vetoes 32/44 shorts;  flow "bearish" (PCR > 1.15) vetoes 6/44 longs
//   news "Bullish" (kw >= 2)    vetoes 25/44 shorts;  news "Bearish" (kw <= -2)   vetoes 3/44 longs
//   together: 37/44 shorts (84%) against 9/44 longs (20%).
// With PCR < 0.38 and keyword score >= 8 a short was vetoed as often as a long on
// that snapshot: flow 6/44, news 3/44, together 9/44 each side. Both values sit
// between observed names (PCR 0.34 | 0.42, score 7 | 9), so one headline or one
// print does not flip the count. One pre-market snapshot on a down day, 95% band
// roughly 4-14 of 44: re-measure intraday with tools/vetoprobe.cjs before tuning.
const SHORT_VETO_PCR = 0.38;
const SHORT_VETO_NEWS_SCORE = 8;

// Options flow and news must not DISAGREE with the side. Returns the veto, the
// score bonus (agreeing flow +8 / news +6, disagreeing -12 / -14) and a short
// reason for the funnel log. Longs keep the original rule unchanged.
function confluence(a, opt, news) {
  const dir = a.side === "SHORT" ? -1 : 1;
  const pcr = opt && opt.pcr != null ? opt.pcr : null;
  let flowSign = 0, newsSign = 0;
  if (dir > 0) {
    flowSign = opt ? (opt.flowDir === "bullish" ? 1 : opt.flowDir === "bearish" ? -1 : 0) : 0;
    newsSign = news ? (news.sentiment === "Bullish" ? 1 : news.sentiment === "Bearish" ? -1 : 0) : 0;
  } else {
    flowSign = pcr == null ? 0 : pcr < SHORT_VETO_PCR ? 1 : opt.flowDir === "bearish" ? -1 : 0;
    // The keyword engine (production, ENABLE_CLAUDE=0) needs the stronger score.
    // Claude's label is taken as-is; its bullish lean was never measured, so
    // re-check the short veto rate before turning ENABLE_CLAUDE on.
    const bullish = news && (news.engine === "claude" ? news.sentiment === "Bullish" : news.score >= SHORT_VETO_NEWS_SCORE);
    newsSign = !news ? 0 : bullish ? 1 : news.sentiment === "Bearish" ? -1 : 0;
  }
  const flowVeto = flowSign !== 0 && flowSign !== dir;
  const newsVeto = newsSign !== 0 && newsSign !== dir;
  let conf = 0;
  if (flowSign) conf += flowSign === dir ? 8 : -12;
  if (newsSign) conf += newsSign === dir ? 6 : -14;
  const why = [flowVeto ? "pcr" + pcr : "", newsVeto ? "news" + (news.engine === "claude" ? ":" + news.sentiment : (news.score > 0 ? "+" : "") + news.score) : ""]
    .filter(Boolean).join(" ");
  return { veto: flowVeto || newsVeto, conf, why };
}

// Scan the watchlist on BOTH sides, return qualifying setups ranked by score.
// Longs and shorts compete on the same 0–100 score for the same slots.
// The per-side SPY gate (see marketRegime).
function regimeAllows(side, regime) {
  if (!regime || !regime.checkedAt) return false;
  return side === "SHORT" ? !!regime.strongDown : !!regime.strong;
}

// opts.held: symbols with an open alert; opts.room: free slots per side. Both only
// decide who gets enriched — the caller still applies them when issuing.
async function scanCandidates(opts = {}) {
  const held = opts.held || new Set();
  const room = opts.room || { LONG: Infinity, SHORT: Infinity };
  const analyses = [];
  const CHUNK = 6;
  for (let i = 0; i < WATCHLIST.length; i += CHUNK) {
    const batch = WATCHLIST.slice(i, i + CHUNK);
    const results = await Promise.all(
      batch.map(async (symbol) => {
        try {
          // completed daily bars, as backtested; one fetch a day per symbol (cached)
          const candles = await fetchDailyCompleted(symbol);
          if (candles.length < 60) return [];
          return [analyze(symbol, candles, "1d"), analyzeShort(symbol, candles, "1d")];
        } catch (_) { return []; }
      })
    );
    results.flat().forEach((a) => { if (a) analyses.push(a); });
  }
  alertsScanned = new Set(analyses.map((a) => a.symbol)).size; // symbols, not analyses

  // Per-side SPY gate (see marketRegime), refreshed whenever a scan runs.
  const regime = await marketRegime();

  // M-config strict entry gate, mirrored. A short's RSI band is the long band
  // reflected through 50: 100-67 .. 100-48 = 33..52 — exactly how the backtest
  // mirror applied it. ADX and relVol have no side.
  const strictOK = (a) => {
    const [lo, hi] = a.side === "SHORT" ? [33, 52] : [48, 67];
    return a.rsi >= lo && a.rsi <= hi && a.adx >= 22 && a.relVol >= 1.3;
  };
  const techOK = (a) => a.passFilter && a.score >= MIN_SCORE && strictOK(a);
  const tech = analyses.filter(techOK);
  const gated = tech.filter((a) => regimeAllows(a.side, regime) && !inCooldown(a));

  // One symbol, one side. Both passing at once is near-impossible (the trend
  // block alone gives >= 10 to one side and 0 to the other), but never rely on
  // that: keep the higher score; an exact tie is a contradictory read -> neither.
  const bySym = new Map();
  for (const a of gated) {
    const o = bySym.get(a.symbol);
    if (o === undefined) bySym.set(a.symbol, a);
    else if (o !== null && a.score > o.score) bySym.set(a.symbol, a);
    else if (o !== null && a.score === o.score) bySym.set(a.symbol, null);
  }
  // Options + news are fetched for at most 4 setups per side (8 in all, as before).
  // Seats per side, after dropping held symbols and full sides: a plain top 8 let a
  // run of high-scoring shorts (open ones included) take every seat, so no long
  // reached the slot cap even with long slots free.
  const SEATS_PER_SIDE = 4;
  const eligible = [...bySym.values()].filter(Boolean)
    .filter((a) => !held.has(a.symbol) && room[a.side === "SHORT" ? "SHORT" : "LONG"] > 0);
  const seats = (side) => eligible.filter((a) => a.side === side).sort((a, b) => b.score - a.score).slice(0, SEATS_PER_SIDE);
  const ranked = [...seats("LONG"), ...seats("SHORT")].sort((a, b) => b.score - a.score);

  // Confluence gate (see confluence()): bearish flow/news vetoes a long (the CAT
  // fix); only strongly bullish flow/news vetoes a short, because both inputs
  // lean bullish for single stocks and the plain mirror vetoed 84% of shorts.
  await Promise.all(
    ranked.map(async (a) => {
      const [opt, news] = await Promise.all([
        getOptions(a.symbol, a.price),
        analyzeNews(a.symbol).catch(() => null),
      ]);
      a.options = opt;
      a.news = news;
      const c = confluence(a, opt, news);
      a.veto = c.veto;
      a.vetoWhy = c.why;
      a.confluence = c.conf;
      a.finalScore = a.score + c.conf;
    })
  );

  const passLong = tech.filter((a) => a.side === "LONG").length;
  const passShort = tech.length - passLong;
  const out = ranked
    .filter((a) => !a.veto && a.finalScore >= MIN_SCORE) // confluence must keep it at/above the strict gate
    // Rank on the technical score, the thing the backtest measured. The confluence
    // bonus is lopsided (a long "agrees" whenever PCR < 0.8 or news is mildly
    // bullish, which is most names; a short almost never does), so ranking on
    // finalScore would hand scarce slots to weaker longs. It only breaks ties.
    .sort((a, b) => b.score - a.score || b.finalScore - a.finalScore);
  const regimeTag = !regime.checkedAt ? "unchecked" : regime.strong ? "strong-up" : regime.strongDown ? "strong-down" : "mixed";
  console.log(
    `scan funnel: ${alertsScanned} scanned → ${tech.length} passed tech gate (L:${passLong} S:${passShort}) → ` +
    `${gated.length} passed SPY gate + cooldown (L:${gated.filter((a) => a.side === "LONG").length} S:${gated.filter((a) => a.side === "SHORT").length}) → ` +
    `checked ${ranked.length} (L:${ranked.filter((a) => a.side === "LONG").length} S:${ranked.filter((a) => a.side === "SHORT").length}) vetoed:${ranked.filter((a) => a.veto).length}` +
    `${ranked.some((a) => a.veto) ? " (" + ranked.filter((a) => a.veto).map((a) => a.symbol + ":" + a.side[0] + " " + a.vetoWhy).join(", ") + ")" : ""}` +
    ` → ${out.length} issued ` +
    `[${out.map((a) => a.symbol + ":" + a.side[0] + Math.round(a.finalScore)).join(", ")}] · SPY ${regimeTag} (gate)`
  );
  return out;
}

// Manage open positions as simulateSymbol() does, on live prices in regular hours:
// exits are checked first (stop before target), then the breakeven move (+BT.beTrigR R
// -> stop to entry ± 0.02R) and the trail (BT.trailATR daily ATRs behind the best price
// since entry, once that price is BT.trailTrigR R in favour). A position still open at
// the close of its BT.maxHold-th session after entry is closed at the market.
function monitorPositions() {
  if (!isUsMarketOpen()) return [];
  const closed = [];
  const today = etDateStr();
  const nearClose = etMinutes() >= 15 * 60 + 55;
  for (const a of activeAlerts) {
    const px = currentPrice(a.symbol);
    if (px == null) continue;
    const dir = a.side === "SHORT" ? -1 : 1;
    const R = dir * (a.entry - a.stop0);   // initial risk per share, > 0 on both sides
    if (a.ext == null) a.ext = a.entry;

    let resolved = null;
    if (dir > 0 ? px <= a.stop : px >= a.stop) resolved = "stop";
    else if (dir > 0 ? px >= a.target : px <= a.target) resolved = "target";
    else if (nearClose && sessionsBetween(a.entryDay || today, today) >= BT.maxHold) resolved = "time";

    if (!resolved) {
      a.ext = dir > 0 ? Math.max(a.ext, px) : Math.min(a.ext, px);
      const favour = dir * (a.ext - a.entry);
      if (R > 0 && !a.movedBE && favour >= BT.beTrigR * R) {
        const be = +(a.entry + dir * 0.02 * R).toFixed(2);
        a.stop = dir > 0 ? Math.max(a.stop, be) : Math.min(a.stop, be);
        a.movedBE = true; a.stopMoves++; stateDirty = true;
      }
      if (R > 0 && a.movedBE && favour >= BT.trailTrigR * R) {
        const trail = +(a.ext - dir * BT.trailATR * a.atr).toFixed(2);
        if (dir > 0 ? trail > a.stop : trail < a.stop) { a.stop = trail; a.stopMoves++; stateDirty = true; }
      }
      continue;
    }

    const rR = R > 0 ? dir * (px - a.entry) / R : 0;
    a.status = resolved;
    a.closedAt = new Date().toISOString();
    a.closePrice = +px.toFixed(2);
    a.resultPct = +(((dir * (px - a.entry)) / a.entry) * 100).toFixed(2); // profit is POSITIVE on both sides
    a.resultR = +rR.toFixed(2);
    if (rR > 0.05) stats.wins++;
    else if (rR < -0.05) { stats.losses++; cooldowns[a.symbol + "|" + a.side] = today; }
    else stats.scratches++;
    closed.push(a);
  }
  if (closed.length) {
    activeAlerts = activeAlerts.filter((a) => a.status === "open");
    closedAlerts = [...closed, ...closedAlerts].slice(0, 12);
    stateDirty = true;
    closed.forEach((a) => {
      const tag = a.status === "target" ? "✅ TARGET" : a.status === "time" ? "⏱️ TIME" : (a.resultR > 0.05 ? "🔒 LOCKED" : a.resultR >= -0.05 ? "➖ SCRATCH" : "🛑 STOP");
      console.log(`Alert ${a.symbol} ${a.side} ${tag} @ ${a.closePrice} (${a.resultPct}%, ${a.resultR}R)`);
    });
  }
  return closed;
}

// Fill empty slots with the best fresh setups (excluding ones already open).
async function backfillAlerts() {
  if (managing || activeAlerts.length >= MAX_ALERTS || !inIssueWindow()) return;
  managing = true;
  lastBackfillAt = Date.now();
  try {
    const need = MAX_ALERTS - activeAlerts.length;
    // symbol-level on purpose: an open LONG on X blocks a new SHORT on X and vice versa (one symbol, one side)
    const held = new Set(activeAlerts.map((a) => a.symbol));
    // per-side room: best-scored first, but never more than MAX_PER_SIDE open on one side
    const room = { LONG: MAX_PER_SIDE, SHORT: MAX_PER_SIDE };
    for (const a of activeAlerts) room[a.side === "SHORT" ? "SHORT" : "LONG"]--;
    const candidates = [];
    for (const a of await scanCandidates({ held, room: { ...room } })) {
      const side = a.side === "SHORT" ? "SHORT" : "LONG";
      if (candidates.length >= need) break;
      if (held.has(a.symbol) || room[side] <= 0) continue;
      candidates.push(a);
      room[side]--;
    }
    const fresh = (await Promise.all(candidates.map((a) => issueAlert(a).catch(() => null)))).filter(Boolean);
    activeAlerts.push(...fresh);
    if (fresh.length) stateDirty = true;
    activeAlerts.sort((a, b) => b.score - a.score);
    alertsUpdatedAt = new Date().toISOString();
    if (activeAlerts.length) {
      const pick = await claudeBestTrade(activeAlerts).catch(() => null);
      if (pick) bestTrade = { ...pick, at: new Date().toISOString() };
    } else bestTrade = null;
    console.log(
      `Alerts: ${activeAlerts.length} open [${activeAlerts.map((a) => a.symbol + ":" + (a.side === "SHORT" ? "S" : "L") + a.score).join(", ")}] · W:${stats.wins} L:${stats.losses}`
    );
  } finally {
    managing = false;
  }
}

// One management tick: resolve any target/stop hits, then top up empty slots.
async function manageAlerts() {
  const closed = monitorPositions();
  if (stateDirty) { stateDirty = false; saveState(); }
  // Keep the display-only regime badge fresh even when all slots stay full and
  // no scan runs for hours. marketRegime() is cached 30 min -> one SPY fetch per
  // half hour, and it never throws. Every tick, not only in market hours: new
  // alerts (and so scans) only run 9:45-15:45 ET, and a restart outside that
  // window would otherwise report an unmeasured regime until the next session.
  marketRegime();
  // Heartbeat: every cycle re-verifies all levels against live ticks while the
  // market is open — the API timestamp should say so (was: only on re-scan,
  // which never fires while all slots stay full, reading as "18h ago").
  if (isUsMarketOpen()) alertsUpdatedAt = new Date().toISOString();
  const needTopUp = activeAlerts.length < MAX_ALERTS;
  if (closed.length || (needTopUp && Date.now() - lastBackfillAt > BACKFILL_MS)) {
    await backfillAlerts();
  }
  // F&O radar — only when FNO_RADAR=1 (see the F&O Radar section for the load numbers).
  // Pause when the market is closed (clear stale ideas); otherwise scan every 60s in
  // market hours (+1 warm scan on boot).
  if (FNO_RADAR) {
    if (!isUsMarketOpen()) {
      if (fnoIdeas.length) fnoIdeas = [];
    } else if (Date.now() - lastFnoScanAt > 60000) {
      scanFno(); // fire and forget
    } else if (lastFnoScanAt === 0) {
      scanFno(); // one warm scan on boot
    }
  }
}

// ---- API: live positions ----
app.get("/api/alerts", (req, res) => {
  res.json({
    updated: alertsUpdatedAt,
    minScore: MIN_SCORE,
    scanned: alertsScanned,
    marketOpen: isUsMarketOpen(),
    // new alerts are only issued inside this window (see inIssueWindow); open ones are managed all session
    issuing: inIssueWindow(),
    issueWindow: "09:45-15:45 ET",
    mode: "daily-swing",          // completed daily bars, held up to holdSessions sessions
    holdSessions: BT.maxHold,
    regimeGate: { long: "SPY strong uptrend", short: "SPY strong downtrend" },
    maxPerSide: MAX_PER_SIDE,
    stats,
    closed: closedAlerts.slice(0, 6),
    bestTrade,
    // per-side gate: LONG needs strong (uptrend), SHORT needs strongDown — see marketRegime()
    regime: {
      ok: _regime.ok,
      strong: _regime.strong,
      strongDown: _regime.strongDown,
      spy: _regime.spy, ema20: _regime.ema20, ema50: _regime.ema50,
      checkedAt: _regime.checkedAt ? new Date(_regime.checkedAt).toISOString() : null,
    },
    alerts: activeAlerts,
  });
});

// ---- F&O Radar: a SEPARATE, bidirectional options engine -------------------
// Independent of the (now two-sided) stock alerts. For each symbol it scores BOTH a
// bullish (CALL) and bearish (PUT) case from technicals + options flow, then
// issues the decisive winner. So bearish names get PUT ideas, not forced calls.
// OFF by default since 2026-12-03. Measured on the VPS that day: 4,914 radar scans vs
// 12,333 stock-scan ticks — the radar was the dominant load. Each pass pulls 44 charts
// + up to 44 options chains (1–2 Yahoo HTTP calls each) every 60s in market hours,
// ~130 Yahoo requests/min, and re-fetches the same 44 charts the stock scan already
// fetched. The trader asked for stocks only (long + short). Set FNO_RADAR=1 to re-enable.
// getOptions() itself stays live: the stock alerts' confluence gate still uses it (top 8 only).
const FNO_RADAR = process.env.FNO_RADAR === "1";
let fnoIdeas = [];
let fnoUpdatedAt = null;
let fnoScanning = false;
let lastFnoScanAt = 0;

function scoreFnoDirection(symbol, candles, opt) {
  const closes = candles.map((c) => c.close);
  const highs = candles.map((c) => c.high);
  const lows = candles.map((c) => c.low);
  const vols = candles.map((c) => c.volume || 0);
  const n = closes.length;
  if (n < 30) return null;
  const price = closes[n - 1];
  const last = (a) => a[a.length - 1];
  const ema9 = last(EMA.calculate({ period: 9, values: closes }));
  const ema21 = last(EMA.calculate({ period: 21, values: closes }));
  const ema50 = last(EMA.calculate({ period: 50, values: closes })) || ema21;
  const rsi = last(RSI.calculate({ period: 14, values: closes }));
  const atr = last(ATR.calculate({ period: 14, high: highs, low: lows, close: closes })) || price * 0.01;
  const macdArr = MACD.calculate({ values: closes, fastPeriod: 12, slowPeriod: 26, signalPeriod: 9, SimpleMAOscillator: false, SimpleMASignalLine: false });
  const macd = last(macdArr) || { MACD: 0, signal: 0, histogram: 0 };
  const macdPrev = macdArr[macdArr.length - 2] || macd;
  const adx = last(ADX.calculate({ high: highs, low: lows, close: closes, period: 14 })) || { adx: 0, pdi: 0, mdi: 0 };
  const atrPct = (atr / price) * 100;
  const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
  const cv = vols.slice(0, -1).filter((v) => v > 0);
  const relVol = avg(cv.slice(-11, -3)) ? avg(cv.slice(-3)) / avg(cv.slice(-11, -3)) : 0;
  const histRising = macd.histogram > (macdPrev.histogram ?? 0);
  const extPct = ((price - ema9) / ema9) * 100;
  const flowDir = opt.flowDir;

  let bull = 0; const br = [];
  if (ema9 > ema21 && price > ema50) { bull += 25; br.push("Uptrend (EMA stack)"); }
  if (macd.MACD > macd.signal && histRising) { bull += 20; br.push("MACD rising"); }
  if (adx.adx >= 20 && adx.pdi > adx.mdi) { bull += 15; br.push(`ADX ${adx.adx.toFixed(0)} (buyers)`); }
  if (rsi >= 50 && rsi <= 65) bull += 15;
  if (flowDir === "bullish" || (opt.unusualCalls && opt.unusualCalls.length)) { bull += 15; br.push("Bullish call flow"); }
  if (Math.abs(extPct) <= 1.2 * atrPct && price >= ema9) bull += 10;

  let bear = 0; const pr = [];
  if (ema9 < ema21 && price < ema50) { bear += 25; pr.push("Downtrend (EMA stack)"); }
  if (macd.MACD < macd.signal && !histRising) { bear += 20; pr.push("MACD falling"); }
  if (adx.adx >= 20 && adx.mdi > adx.pdi) { bear += 15; pr.push(`ADX ${adx.adx.toFixed(0)} (sellers)`); }
  if (rsi >= 35 && rsi <= 50) bear += 15;
  if (flowDir === "bearish" || (opt.unusualPuts && opt.unusualPuts.length) || (opt.pcr != null && opt.pcr >= 1.3)) { bear += 15; pr.push("Bearish put flow"); }
  if (Math.abs(extPct) <= 1.2 * atrPct && price <= ema9) bear += 10;

  const liquid = atrPct >= 0.3 && cv.length >= 5 && (opt.callOI + opt.putOI) >= 500 && opt.atmIV != null;
  let direction = "NONE", score = 0, reasons = [];
  if (liquid) {
    if (bull >= bear && bull >= 60 && bull - bear >= 12) { direction = "CALL"; score = bull; reasons = br; }
    else if (bear > bull && bear >= 60 && bear - bull >= 12) { direction = "PUT"; score = bear; reasons = pr; }
  }
  // Never issue a direction that CONTRADICTS the options flow (the user's rule,
  // both ways): no CALL when flow is bearish, no PUT when flow is bullish.
  if ((direction === "CALL" && flowDir === "bearish") || (direction === "PUT" && flowDir === "bullish")) {
    direction = "NONE"; score = 0; reasons = [];
  }
  return {
    symbol, direction, score: Math.round(score), bullScore: bull, bearScore: bear,
    rsi: +rsi.toFixed(1), adx: +adx.adx.toFixed(0), atrPct: +atrPct.toFixed(2), relVol: +relVol.toFixed(2),
    pcr: opt.pcr, flow: opt.flow, flowDir, atmIV: opt.atmIV, price: +price.toFixed(2), atr, reasons,
  };
}

async function scanFno() {
  if (fnoScanning) return;
  fnoScanning = true;
  lastFnoScanAt = Date.now();
  try {
    const ideas = [];
    const held = new Set(activeAlerts.map((a) => a.symbol)); // a symbol with an open stock alert (either side) stays out of F&O
    const CHUNK = 6;
    for (let i = 0; i < WATCHLIST.length; i += CHUNK) {
      const batch = WATCHLIST.slice(i, i + CHUNK);
      const res = await Promise.all(
        batch.map(async (sym) => {
          try {
            if (held.has(sym)) return null; // already a stock alert — keep F&O separate
            const { candles } = await fetchCandles(sym);
            const px = candles[candles.length - 1].close;
            const opt = await getOptions(sym, px);
            if (!opt || opt.callOI + opt.putOI < 500) return null;
            const d = scoreFnoDirection(sym, candles, opt);
            if (!d || d.direction === "NONE" || d.score < 60) return null;
            const contract = d.direction === "CALL" ? opt.makeCall() : opt.makePut();
            if (!contract) return null;
            const price = d.price, atr = d.atr;
            const plan = d.direction === "CALL"
              ? { entryRef: +price.toFixed(2), stopRef: +(price - 1.5 * atr).toFixed(2), targetRef: +(price + 2.5 * atr).toFixed(2) }
              : { entryRef: +price.toFixed(2), stopRef: +(price + 1.5 * atr).toFixed(2), targetRef: +(price - 2.5 * atr).toFixed(2) };
            plan.targetPct = +(((plan.targetRef - price) / price) * 100).toFixed(2);
            plan.stopPct = +(((plan.stopRef - price) / price) * 100).toFixed(2);
            plan.riskReward = +(Math.abs(plan.targetRef - price) / Math.max(Math.abs(price - plan.stopRef), 1e-9)).toFixed(2);
            const unusual = d.direction === "CALL" ? opt.unusualCalls : opt.unusualPuts;
            const flowAgrees = (d.direction === "CALL" && opt.flowDir === "bullish") || (d.direction === "PUT" && opt.flowDir === "bearish");
            const rankScore = d.score + (flowAgrees ? 8 : 0) + Math.min(10, (unusual ? unusual.length : 0) * 3) - (opt.atmIV > 80 ? 6 : 0);
            return {
              symbol: sym, direction: d.direction, score: d.score, rankScore: Math.round(rankScore),
              flow: opt.flow, pcr: opt.pcr, flowDir: opt.flowDir, atmIV: opt.atmIV,
              underlyingPrice: price, rsi: d.rsi, adx: d.adx, atrPct: d.atrPct,
              reasons: d.reasons, contract, plan, unusual,
            };
          } catch (_) { return null; }
        })
      );
      res.forEach((x) => { if (x) ideas.push(x); });
    }
    ideas.sort((a, b) => b.rankScore - a.rankScore);
    fnoIdeas = ideas.slice(0, 6);
    fnoUpdatedAt = new Date().toISOString();
    console.log(`F&O: ${fnoIdeas.length} ideas [${fnoIdeas.map((i) => i.symbol + ":" + i.direction).join(", ")}]`);
  } finally {
    fnoScanning = false;
  }
}

app.get("/api/fno", (req, res) => {
  // Radar off → same keys the legacy page reads (marketOpen, ideas) plus disabled:true,
  // so public-index.html's loadFno() renders its normal "no ideas" empty state instead of breaking.
  if (!FNO_RADAR) {
    return res.json({ updated: null, marketOpen: isUsMarketOpen(), scanned: 0, ideas: [], disabled: true });
  }
  res.json({
    updated: fnoUpdatedAt,
    marketOpen: isUsMarketOpen(),
    scanned: WATCHLIST.length,
    ideas: fnoIdeas,
    disabled: false,
  });
});

// ---- Backtest: measure the strategy's REAL edge on history -------------
// Walks the SAME signal logic over ~400 days of daily data per stock,
// simulates each trade (enter next open, exit at target / stop / 20-bar time),
// and reports honest stats. This is how quants decide — not on hope.
let backtest = null;
let backtestRunning = false;
const MAXHOLD = 20; // bars to hold before time-exit

// M-config: strict entries, tight target, fast breakeven + chandelier trail,
// cooldown after a loss — the same management the live engine runs. Run on BOTH
// sides with NO regime gate since 2026-12-03 (550d × 44 symbols: both sides
// no gate 165 trades, win 64.6%, PF 1.30, +0.087R, maxDD 3.0%; the gated version
// 70 trades, PF 1.12, +0.040R). rsiMin/rsiMax are the LONG band; the short band
// is derived by reflection through 50 — never add separate short constants.
const BT = {
  // 2026-12-22: stop 1.25x and target 1.4x the M-config (1.8 / 1.3). Chosen by a yearly
  // walk-forward over 2014-2026 with gap-aware fills and 10 bps/side (btwf.cjs): with the
  // per-side SPY gate every stop 75-175% x target 80-160% cell was net positive, the 125%
  // stop row was the best, and 140% is the middle of the 120-160% target plateau.
  stopATR: 2.25, targetATR: 1.82,
  beTrigR: 0.4, trailTrigR: 0.9, trailATR: 1.0,
  cooldownBars: 5, maxHold: 12,
  rsiMin: 48, rsiMax: 67, adxMin: 22, relVolMin: 1.3,
};
// dir = +1 long, -1 short. Everything is in R so the two sides compare. This is
// the harness's simulate() that produced the numbers above, so /api/backtest
// measures what the live engine does.
// regimeAt: Map(YYYY-MM-DD -> "up" | "down" | "mixed") of SPY on the signal bar; a LONG
// needs "up", a SHORT "down" (the live per-side gate). No map, no trades.
function simulateSymbol(symbol, candles, dir, regimeAt) {
  if (!regimeAt) return [];
  const trades = [];
  const MINBARS = 60; // need history before the first signal
  const side = dir > 0 ? "LONG" : "SHORT";
  const an = dir > 0 ? analyze : analyzeShort;
  const rsiLo = dir > 0 ? BT.rsiMin : 100 - BT.rsiMax; // 48 | 33
  const rsiHi = dir > 0 ? BT.rsiMax : 100 - BT.rsiMin; // 67 | 52
  let open = null;
  let cooldownUntil = -1;
  for (let i = MINBARS; i < candles.length; i++) {
    const bar = candles[i];
    // manage an open trade (exits start the bar AFTER entry); stop is checked before target
    if (open && i > open.entryIdx) {
      let R = null;
      const hitStop = dir > 0 ? bar.low <= open.stop : bar.high >= open.stop;
      const hitTgt = dir > 0 ? bar.high >= open.target : bar.low <= open.target;
      if (hitStop) R = dir * (open.stop - open.entry) / open.risk;
      else if (hitTgt) R = dir * (open.target - open.entry) / open.risk;
      else if (i - open.entryIdx >= BT.maxHold) R = dir * (bar.close - open.entry) / open.risk;
      if (R != null) {
        trades.push({ symbol, side, entryDate: open.entryDate, outcomeR: R });
        if (R < -0.05) cooldownUntil = i + BT.cooldownBars;
        open = null;
      } else {
        // management takes effect from the NEXT bar (conservative). ext = the
        // most favourable extreme so far (highest high / lowest low).
        open.ext = dir > 0 ? Math.max(open.ext, bar.high) : Math.min(open.ext, bar.low);
        const favour = dir * (open.ext - open.entry);
        if (!open.movedBE && favour >= BT.beTrigR * open.risk) {
          const be = open.entry + dir * 0.02 * open.risk;
          open.stop = dir > 0 ? Math.max(open.stop, be) : Math.min(open.stop, be);
          open.movedBE = true;
        }
        if (open.movedBE && favour >= BT.trailTrigR * open.risk) {
          const trail = open.ext - dir * BT.trailATR * open.atrEntry;
          if (dir > 0 ? trail > open.stop : trail < open.stop) open.stop = trail;
        }
      }
    }
    // look for a new signal only when flat (and not in loss-cooldown)
    if (!open && i < candles.length - 1 && i >= cooldownUntil &&
        regimeAt.get(new Date(bar.date).toISOString().slice(0, 10)) === (dir > 0 ? "up" : "down")) {
      const a = an(symbol, candles.slice(0, i + 1), "1d");
      if (a && a.passFilter && a.score >= MIN_SCORE &&
          a.rsi >= rsiLo && a.rsi <= rsiHi && a.adx >= BT.adxMin && a.relVol >= BT.relVolMin) {
        const atr = a.atr; // the analysis ATR (4 dp), as the harness used — not back-derived from a 2-dp stop
        const next = candles[i + 1];
        const entry = next.open || a.entry;
        const stop = entry - dir * BT.stopATR * atr;
        const target = entry + dir * BT.targetATR * atr;
        const risk = Math.abs(entry - stop);
        if (risk > 0) {
          open = { entryIdx: i + 1, entryDate: next.date, entry, stop, target, risk, atrEntry: atr, ext: entry, movedBE: false };
        }
      }
    }
  }
  return trades;
}

async function runBacktest() {
  if (backtestRunning) return;
  backtestRunning = true;
  try {
    // SPY regime per day: the per-side gate (regimeAt) and the counts of each tape.
    // 900 days of SPY so EMA50 has converged before the 550-day window starts.
    let regimeDays = null;
    let regimeAt = null;
    try {
      const { candles: spy } = await fetchCandles("SPY", "1d", 900);
      const closes = spy.map((c) => c.close);
      const e50 = EMA.calculate({ period: 50, values: closes });
      const e20 = EMA.calculate({ period: 20, values: closes });
      const p50 = closes.length - e50.length, p20 = closes.length - e20.length;
      const days = spy.map((c, i) => {
        const a50 = i >= p50 ? e50[i - p50] : Infinity;
        const a20 = i >= p20 ? e20[i - p20] : -Infinity;
        return c.close > a50 && a20 > a50 ? "up" : (c.close < a50 && a20 < a50 ? "down" : "mixed");
      });
      regimeAt = new Map(spy.map((c, i) => [new Date(c.date).toISOString().slice(0, 10), days[i]]));
      days.splice(0, Math.max(0, days.length - Math.round(550 * 252 / 365))); // the same ~380-trading-day window the symbols use
      regimeDays = {
        tradingDays: days.length,
        strongUp: days.filter((d) => d === "up").length,
        strongDown: days.filter((d) => d === "down").length,
        mixed: days.filter((d) => d === "mixed").length,
      };
    } catch (_) {}

    const yieldLoop = () => new Promise((r) => setImmediate(r));
    const all = [];
    const CHUNK = 6;
    for (let i = 0; i < WATCHLIST.length; i += CHUNK) {
      const batch = WATCHLIST.slice(i, i + CHUNK);
      const res = await Promise.all(
        batch.map(async (sym) => {
          try {
            const { candles } = await fetchCandles(sym, "1d", 550);
            // two independent passes, exactly as measured (see risks: the live engine
            // additionally forbids holding both sides of one symbol at once)
            const longs = simulateSymbol(sym, candles, +1, regimeAt);
            await yieldLoop(); // ~320 analyze() calls per pass are CPU-bound; let /api requests breathe
            const shorts = simulateSymbol(sym, candles, -1, regimeAt);
            return [...longs, ...shorts];
          } catch (_) { return []; }
        })
      );
      res.forEach((t) => all.push(...t));
    }
    if (!all.length) { backtest = { trades: 0, updated: new Date().toISOString() }; return; }

    all.sort((a, b) => new Date(a.entryDate) - new Date(b.entryDate));

    // Per-set stats (whole book, longs, shorts). Win/loss/scratch thresholds unchanged (±0.05R).
    const statsOf = (arr) => {
      const n = arr.length;
      const w = arr.filter((t) => t.outcomeR > 0.05);
      const l = arr.filter((t) => t.outcomeR < -0.05);
      const gw = w.reduce((s, t) => s + t.outcomeR, 0);
      const gl = -l.reduce((s, t) => s + t.outcomeR, 0);
      return {
        trades: n,
        wins: w.length,
        losses: l.length,
        scratches: n - w.length - l.length,
        winRate: (w.length + l.length) ? +((w.length / (w.length + l.length)) * 100).toFixed(1) : 0,
        profitFactor: gl ? +(gw / gl).toFixed(2) : null,
        expectancyR: n ? +(arr.reduce((s, t) => s + t.outcomeR, 0) / n).toFixed(3) : 0,
        avgWinR: +(gw / Math.max(w.length, 1)).toFixed(2),
        avgLossR: +(gl / Math.max(l.length, 1)).toFixed(2),
      };
    };

    // equity curve risking 0.5% per trade (defensive sizing), on the whole book in date order
    const RISK = 0.5;
    let eq = 100, peak = 100, maxDD = 0;
    for (const t of all) {
      eq *= 1 + (RISK / 100) * t.outcomeR;
      peak = Math.max(peak, eq);
      maxDD = Math.max(maxDD, ((peak - eq) / peak) * 100);
    }
    // worst losing streak (real losses only; breakeven scratches don't count)
    let mcl = 0, cur = 0;
    for (const t of all) {
      if (t.outcomeR < -0.05) { cur++; mcl = Math.max(mcl, cur); } else cur = 0;
    }

    const longs = statsOf(all.filter((t) => t.side === "LONG"));
    const shorts = statsOf(all.filter((t) => t.side === "SHORT"));
    backtest = {
      ...statsOf(all),                       // trades, wins, losses, scratches, winRate, profitFactor, expectancyR, avgWinR, avgLossR — same keys as before
      totalReturnPct: +(eq - 100).toFixed(1),
      maxDrawdownPct: +maxDD.toFixed(1),
      maxConsecLosses: mcl,
      riskPerTrade: RISK,
      symbols: WATCHLIST.length,
      bidirectional: true,
      regimeGate: true,                      // per-side SPY gate since 2026-12-22 (simulateSymbol regimeAt)
      mode: "daily-swing",
      longs, shorts,
      regimeDays,
      updated: new Date().toISOString(),
    };
    console.log(
      `Backtest: ${backtest.trades} trades (L ${longs.trades} / S ${shorts.trades}), win ${backtest.winRate}%, PF ${backtest.profitFactor}, ` +
      `expectancy ${backtest.expectancyR}R, maxDD ${backtest.maxDrawdownPct}%, return ${backtest.totalReturnPct}%`
    );
  } finally {
    backtestRunning = false;
  }
}

app.get("/api/backtest", (req, res) => {
  res.json(backtest || { trades: null, status: "running" });
});

// ---- Live price engine -------------------------------------------------
// Finnhub WebSocket gives true tick prices for the ETFs + stocks we subscribe to.
// /api/quotes reads from in-memory state only (no external call) so the browser
// can poll it every second.
const ALL_SYMBOLS = SUBSCRIBE;
const NAME_BY_SYMBOL = Object.fromEntries(CHARTS.map((c) => [c.symbol, c.name]));

// last tick from Finnhub: { SYMBOL: { price, ts } }
const liveTicks = {};
// cached Yahoo quote (price + prev close for % change): { SYMBOL: { price, prevClose, changePct } }
const yahooCache = {};

// Refresh the Yahoo cache periodically (indices + fallback/prevClose for stocks)
async function refreshYahooCache() {
  try {
    const quotes = await yahooFinance.quote(ALL_SYMBOLS, {}, { validateResult: false });
    (Array.isArray(quotes) ? quotes : [quotes]).forEach((q) => {
      // Extended sessions: surface the PRE/POST print so the app shows moving
      // prices around the clock instead of freezing on the last regular close.
      const state = q.marketState || "REGULAR";
      let price = q.regularMarketPrice ?? null;
      let changePct = q.regularMarketChangePercent != null ? +q.regularMarketChangePercent.toFixed(2) : null;
      if (state === "PRE" && q.preMarketPrice != null) {
        price = q.preMarketPrice;
        if (q.preMarketChangePercent != null) changePct = +q.preMarketChangePercent.toFixed(2);
      } else if (state.startsWith("POST") && q.postMarketPrice != null) {
        price = q.postMarketPrice;
        if (q.postMarketChangePercent != null) changePct = +q.postMarketChangePercent.toFixed(2);
      }
      yahooCache[q.symbol] = {
        price,
        prevClose: q.regularMarketPreviousClose ?? null,
        changePct,
        session: state,
      };
    });
  } catch (_) {}
}
refreshYahooCache();
setInterval(refreshYahooCache, 5000); // every 5s (indices have no Finnhub tick)

// Connect to Finnhub WebSocket and keep live ticks flowing
let finnhubWs = null;
function connectFinnhub() {
  finnhubWs = new WebSocket(`wss://ws.finnhub.io?token=${FINNHUB_KEY}`);

  finnhubWs.on("open", () => {
    console.log("Finnhub WS connected — subscribing to", SUBSCRIBE.length, "symbols");
    SUBSCRIBE.forEach((sym) =>
      finnhubWs.send(JSON.stringify({ type: "subscribe", symbol: sym }))
    );
  });

  finnhubWs.on("message", (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "trade" && Array.isArray(msg.data)) {
        msg.data.forEach((t) => {
          liveTicks[t.s] = { price: t.p, ts: t.t };
        });
      }
    } catch (_) {}
  });

  finnhubWs.on("close", () => {
    console.log("Finnhub WS closed — reconnecting in 5s");
    setTimeout(connectFinnhub, 5000);
  });
  finnhubWs.on("error", (e) => {
    console.log("Finnhub WS error:", e.message);
  });
}
connectFinnhub();

// ---- API: fast live prices (served from memory, safe to poll every 1s) ----

// On-demand quotes for symbols OUTSIDE the scanner universe (e.g. a held ETF
// like CIBR). 10s cache per symbol; marketState-aware price (pre/post).
const adhocQuoteCache = {};
app.get("/api/quote", async (req, res) => {
  try {
    const syms = String(req.query.symbols || "").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean).slice(0, 20);
    if (!syms.length) return res.json({ quotes: [] });
    const now = Date.now();
    const need = syms.filter((s) => !(adhocQuoteCache[s] && now - adhocQuoteCache[s].ts < 10000));
    if (need.length) {
      const qs = await yahooFinance.quote(need, {}, { validateResult: false }).catch(() => []);
      for (const q of (Array.isArray(qs) ? qs : [qs])) {
        if (!q || !q.symbol) continue;
        const st = String(q.marketState || "");
        const price = st.startsWith("PRE") ? (q.preMarketPrice ?? q.regularMarketPrice)
          : (st.startsWith("POST") || st === "CLOSED") ? (q.postMarketPrice ?? q.regularMarketPrice)
          : q.regularMarketPrice;
        adhocQuoteCache[q.symbol] = { ts: now, data: {
          symbol: q.symbol,
          price: price != null ? +Number(price).toFixed(2) : null,
          changePct: q.regularMarketChangePercent != null ? +Number(q.regularMarketChangePercent).toFixed(2) : null,
          session: st.startsWith("PRE") ? "PRE" : st.startsWith("POST") ? "POST" : st || null,
        } };
      }
    }
    res.json({ updated: new Date().toISOString(), quotes: syms.map((s) => (adhocQuoteCache[s] || {}).data).filter(Boolean) });
  } catch (e) { res.status(500).json({ error: String((e && e.message) || e) }); }
});

app.get("/api/quotes", (req, res) => {
  const now = Date.now();
  const quotes = ALL_SYMBOLS.map((sym) => {
    const tick = liveTicks[sym];
    const cache = yahooCache[sym] || {};
    // Prefer a fresh Finnhub tick (within 60s); else Yahoo cache
    const live = tick && now - tick.ts < 60000;
    const price = live ? tick.price : cache.price ?? null;
    // compute % change vs prev close when we have a live tick
    let changePct = cache.changePct ?? null;
    if (live && cache.prevClose) {
      changePct = +(((tick.price - cache.prevClose) / cache.prevClose) * 100).toFixed(2);
    }
    return {
      symbol: sym,
      name: NAME_BY_SYMBOL[sym] || sym,
      price: price != null ? +Number(price).toFixed(2) : null,
      changePct,
      live: !!live,
      session: cache.session || null,
    };
  });
  const session = (yahooCache[ALL_SYMBOLS[0]] || {}).session || null;
  res.json({ updated: new Date().toISOString(), session, quotes });
});

// Fill positions on boot, then manage them (resolve hits + top up) every 15s
loadState();
manageAlerts();
setInterval(manageAlerts, MONITOR_MS);

// Backtest the strategy shortly after boot, then every 6 hours
setTimeout(runBacktest, 8000);
setInterval(runBacktest, 6 * 60 * 60 * 1000);

// HOST=127.0.0.1 keeps the app private (behind nginx) on a shared server.
const HOST = process.env.HOST || "0.0.0.0";
app.listen(PORT, HOST, () => {
  console.log(`US Market Alerts running at http://${HOST}:${PORT}`);
  console.log(FNO_RADAR
    ? "F&O radar: ON — scanning all " + WATCHLIST.length + " names + options chains every 60s in market hours (FNO_RADAR=1)"
    : "F&O radar: OFF (default) — stocks only; options fetched just for the top-8 alert confluence gate. Set FNO_RADAR=1 to enable");
});
