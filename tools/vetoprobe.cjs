'use strict';
// vetoprobe.cjs — READ-ONLY. Re-runs the live engine's scan funnel once, using code sliced
// VERBATIM from /var/www/tradescope/server.js, and reports for every symbol: both scorers,
// the strict gate, and for every tech-passing candidate the options flow + news that the
// confluence gate saw. Also reports the put/call-ratio distribution across all 44 names.
// Writes nothing except /tmp/vetoprobe.json. Claude sentiment is stubbed to null (prod has it off).
// Run on the VPS:  node tools/vetoprobe.cjs [/var/www/tradescope/server.js] [allnews]
//   allnews = also score news for all 44 names (paced 1.5s apart; Finnhub free tier is shared with the engine).
// Run it intraday on a few days, including an up day, before tuning SHORT_VETO_PCR / SHORT_VETO_NEWS_SCORE.
const fs = require('fs'), crypto = require('crypto');
const SERVER = process.argv[2] || '/var/www/tradescope/server.js';
const raw = fs.readFileSync(SERVER, 'utf8');
const src = raw.split(/\r?\n/);
function slice(name, start, end) {
  const s = src.findIndex((l) => start.test(l));
  if (s < 0) throw new Error(name + ': start not found');
  if (src.findIndex((l, i) => i > s && start.test(l)) >= 0) throw new Error(name + ': start not unique');
  const e = src.findIndex((l, i) => i > s && end.test(l));
  if (e < 0) throw new Error(name + ': end not found');
  return src.slice(s, e).join('\n').replace(/\s+$/, '');
}
const parts = {
  daysAgo: slice('daysAgo', /^function daysAgo\(/, /^}/) + '\n}',
  fetchCandles: slice('fetchCandles', /^async function fetchCandles\(/, /^\/\/ Build a LONG/),
  analyze: slice('analyze', /^function analyze\(/, /^(\/\/|function analyzeShort\()/),
  analyzeShort: slice('analyzeShort', /^function analyzeShort\(/, /^\/\/ ---- API: charts/),
  WATCHLIST: slice('WATCHLIST', /^const WATCHLIST = \[/, /^\];/) + '\n];',
  analyzeOptions: slice('analyzeOptions', /^async function analyzeOptions\(/, /^\/\/ Cache options per symbol/),
  BULL: slice('BULL', /^const BULL = new Set\(\[/, /^\]\);/) + '\n]);',
  BEAR: slice('BEAR', /^const BEAR = new Set\(\[/, /^\]\);/) + '\n]);',
  analyzeNews: slice('analyzeNews', /^async function analyzeNews\(/, /^}/) + '\n}',
};
const minScoreLine = src.find((l) => /^const MIN_SCORE = \d+;/.test(l)).replace(/\/\/.*$/, '').trim();
if (process.argv[3] !== 'nonews') {
  // env exactly as the engine loads it (values never printed)
  for (const line of fs.readFileSync('/var/www/tradescope/.env', 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
const NM = '/var/www/tradescope/node_modules/';
const YahooFinance = require(NM + 'yahoo-finance2').default;
const { RSI, EMA, ATR, MACD, ADX } = require(NM + 'technicalindicators');
const yahooFinance = new YahooFinance({ suppressNotices: ['yahooSurvey', 'ripHistorical'] });
const FINNHUB_KEY = process.env.FINNHUB_KEY || '';
const claudeSentiment = async () => null;
const body = [minScoreLine, parts.daysAgo, parts.fetchCandles, parts.analyze, parts.analyzeShort, parts.WATCHLIST,
  parts.analyzeOptions, parts.BULL, parts.BEAR, parts.analyzeNews,
  'return { MIN_SCORE, fetchCandles, analyze, analyzeShort, WATCHLIST, analyzeOptions, analyzeNews };'].join('\n\n');
const E = new Function('yahooFinance', 'RSI', 'EMA', 'ATR', 'MACD', 'ADX', 'FINNHUB_KEY', 'claudeSentiment', 'fetch', body)(
  yahooFinance, RSI, EMA, ATR, MACD, ADX, FINNHUB_KEY, claudeSentiment, fetch);

const strictOK = (a) => { const [lo, hi] = a.side === 'SHORT' ? [33, 52] : [48, 67]; return a.rsi >= lo && a.rsi <= hi && a.adx >= 22 && a.relVol >= 1.3; };
const r1 = (v) => (v == null ? null : Math.round(v * 10) / 10);
(async () => {
  const rows = [];
  for (let i = 0; i < E.WATCHLIST.length; i += 6) {
    const batch = E.WATCHLIST.slice(i, i + 6);
    const res = await Promise.all(batch.map(async (symbol) => {
      try {
        const { candles, timeframe } = await E.fetchCandles(symbol);
        const L = E.analyze(symbol, candles, timeframe), S = E.analyzeShort(symbol, candles, timeframe);
        let opt = null;
        try { opt = await E.analyzeOptions(symbol, (L || S || {}).price); } catch (e) { opt = { err: String(e.message || e).slice(0, 60) }; }
        return { symbol, timeframe, bars: candles.length, L, S, opt };
      } catch (e) { return { symbol, err: String(e.message || e).slice(0, 80) }; }
    }));
    rows.push(...res);
  }
  const report = { sha1: crypto.createHash('sha1').update(raw.replace(/\r/g, '')).digest('hex'), at: new Date().toISOString(), MIN_SCORE: E.MIN_SCORE, symbols: [] };
  const flowCount = { bullish: 0, neutral: 0, bearish: 0, none: 0 };
  const pcrs = [];
  for (const r of rows) {
    const o = r.opt && !r.opt.err ? r.opt : null;
    if (o && o.pcr != null) pcrs.push(o.pcr);
    flowCount[o ? o.flowDir : 'none']++;
    const sides = [];
    for (const a of [r.L, r.S].filter(Boolean)) {
      const tech = a.passFilter && a.score >= E.MIN_SCORE && strictOK(a);
      sides.push({ side: a.side, score: a.score, passFilter: a.passFilter, rsi: r1(a.rsi), adx: r1(a.adx), relVol: r1(a.relVol), tech });
    }
    report.symbols.push({ symbol: r.symbol, tf: r.timeframe, bars: r.bars, err: r.err, pcr: o ? o.pcr : null, flowDir: o ? o.flowDir : (r.opt && r.opt.err) || null, sides });
  }
  // confluence for every tech-passer, exactly as scanCandidates does it
  const passers = report.symbols.flatMap((s) => s.sides.filter((x) => x.tech).map((x) => ({ ...x, symbol: s.symbol, pcr: s.pcr, flowDir: s.flowDir })));
  for (const p of passers) {
    let news = null;
    if (FINNHUB_KEY) { try { news = await E.analyzeNews(p.symbol); } catch (e) { news = { sentiment: 'ERR ' + String(e.message || e).slice(0, 40) }; } }
    const dir = p.side === 'SHORT' ? -1 : 1;
    const flowSign = p.flowDir === 'bullish' ? 1 : p.flowDir === 'bearish' ? -1 : 0;
    const newsSign = news ? (news.sentiment === 'Bullish' ? 1 : news.sentiment === 'Bearish' ? -1 : 0) : 0;
    p.news = news ? { sentiment: news.sentiment, kwScore: news.score, count: news.count, headline: (news.headline || '').slice(0, 90) } : null;
    p.vetoByFlow = flowSign !== 0 && flowSign !== dir;
    p.vetoByNews = newsSign !== 0 && newsSign !== dir;
    p.veto = p.vetoByFlow || p.vetoByNews;
  }
  if (process.argv[3] === 'allnews' && FINNHUB_KEY) {
    // keyword news sentiment for every name, sequential and paced (Finnhub free tier 60/min, shared with the live engine)
    const nc = { Bullish: 0, Neutral: 0, Bearish: 0, none: 0, err: 0 }; report.newsAll = [];
    for (const s of report.symbols) {
      let n = null; try { n = await E.analyzeNews(s.symbol); } catch (e) { nc.err++; }
      const k = n ? n.sentiment : 'none'; if (nc[k] != null) nc[k]++;
      report.newsAll.push(s.symbol + ':' + (n ? n.sentiment[0] + n.score : '-'));
      await new Promise((r) => setTimeout(r, 1500));
    }
    report.newsCount = nc;
    console.log('news sentiment across all names: ' + JSON.stringify(nc));
    console.log('news by symbol: ' + report.newsAll.join(' '));
  }
  pcrs.sort((a, b) => a - b);
  report.passers = passers;
  report.flowDirCount = flowCount;
  report.pcrs = pcrs;
  report.pcrMedian = pcrs.length ? pcrs[Math.floor(pcrs.length / 2)] : null;
  report.pcrBelow08 = pcrs.filter((x) => x < 0.8).length;
  report.pcrAbove115 = pcrs.filter((x) => x > 1.15).length;
  report.pcrN = pcrs.length;
  fs.writeFileSync('/tmp/vetoprobe.json', JSON.stringify(report, null, 1));
  console.log(JSON.stringify({ sha1: report.sha1.slice(0, 8), at: report.at, flowDirCount: flowCount, pcrN: report.pcrN, pcrMedian: report.pcrMedian, pcrBelow08: report.pcrBelow08, pcrAbove115: report.pcrAbove115 }));
  for (const p of passers) {
    const v = p.veto ? (p.vetoByFlow ? 'FLOW ' : '') + (p.vetoByNews ? 'NEWS' : '') : 'no';
    console.log('PASS ' + p.symbol.padEnd(5) + ' ' + p.side.padEnd(5) + ' score ' + p.score + ' rsi ' + p.rsi + ' adx ' + p.adx + ' rv ' + p.relVol +
      ' | pcr ' + p.pcr + ' flow ' + p.flowDir + ' | news ' + (p.news && p.news.sentiment) + ' (kw ' + (p.news && p.news.kwScore) + ', n ' + (p.news && p.news.count) + ') | veto ' + v);
  }
  console.log('timeframes: ' + JSON.stringify(report.symbols.reduce((m, s) => (m[s.tf || 'err'] = (m[s.tf || 'err'] || 0) + 1, m), {})));
  console.log('errors: ' + report.symbols.filter((s) => s.err).map((s) => s.symbol + ':' + s.err).join(' | '));
})().catch((e) => { console.error('FATAL ' + (e.stack || e)); process.exit(1); });
