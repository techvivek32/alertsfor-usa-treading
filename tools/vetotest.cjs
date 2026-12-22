'use strict';
// tools/vetotest.cjs — tests the confluence gate and candidate ranking, sliced VERBATIM
// from server.js (nothing hand-copied), with all network IO stubbed. No dependencies.
//
//   node tools/vetotest.cjs [server.js] [snapshot.json]
//
//   1. snapshot: the 44-name PCR + news reading of 2026-12-03. The old mirrored rule must
//      give 9 long / 37 short vetoes; the current thresholds 9 / 9 (6 flow + 3 news).
//   2. long veto + bonus: identical to the original rule for every input (fuzz).
//      shorts: never vetoed where the mirrored rule would not veto; every veto has a reason.
//   3. short edge cases at the thresholds.
//   4. scanCandidates() ranking: tech score first, confluence bonus only breaks ties;
//      vetoed names never issued; the funnel log names each veto.
const fs = require('fs');
const path = require('path');
const SERVER = process.argv[2] || path.join(__dirname, '..', 'server.js');
const SNAP = process.argv[3] || path.join(__dirname, 'veto-snapshot-2026-12-03.json');
const src = fs.readFileSync(SERVER, 'utf8').split(/\r?\n/);
const idx = (re, from = -1) => src.findIndex((l, i) => i > from && re.test(l));
const s = idx(/^const SHORT_VETO_PCR = /);
const scanEnd = idx(/^\/\/ Manage open positions/, s);
if (s < 0 || scanEnd < 0) throw new Error('slice markers missing');
const block = src.slice(s, scanEnd).join('\n');
const load = (env) => new Function('env', [
  'const { WATCHLIST, fetchCandles, fetchDailyCompleted, inCooldown, analyze, analyzeShort, marketRegime, getOptions, analyzeNews, MIN_SCORE, console } = env;',
  'let alertsScanned = 0;',
  block,
  'return { confluence, scanCandidates, SHORT_VETO_PCR, SHORT_VETO_NEWS_SCORE };',
].join('\n'))(env);
const { confluence, SHORT_VETO_PCR, SHORT_VETO_NEWS_SCORE } = load({ console });

// the rule that shipped in d381467 (plain mirror), verbatim semantics
function oldRule(a, opt, news) {
  const dir = a.side === 'SHORT' ? -1 : 1;
  const flowSign = opt ? (opt.flowDir === 'bullish' ? 1 : opt.flowDir === 'bearish' ? -1 : 0) : 0;
  const newsSign = news ? (news.sentiment === 'Bullish' ? 1 : news.sentiment === 'Bearish' ? -1 : 0) : 0;
  const veto = (flowSign !== 0 && flowSign !== dir) || (newsSign !== 0 && newsSign !== dir);
  let conf = 0;
  if (flowSign) conf += flowSign === dir ? 8 : -12;
  if (newsSign) conf += newsSign === dir ? 6 : -14;
  return { veto, conf };
}
// same derivations as analyzeOptions() / analyzeNews()
const flowDirOf = (pcr) => (pcr == null ? 'neutral' : pcr < 0.8 ? 'bullish' : pcr <= 1.15 ? 'neutral' : 'bearish');
const sentOf = (score) => (score >= 2 ? 'Bullish' : score <= -2 ? 'Bearish' : 'Neutral');
let fails = 0;
const check = (cond, msg) => { if (!cond) { fails++; console.log('FAIL ' + msg); } };

(async () => {
  // ---- 1. snapshot ---------------------------------------------------------
  const r = JSON.parse(fs.readFileSync(SNAP, 'utf8'));
  const newsBy = {};
  for (const t of r.newsAll) { const [sym, v] = t.split(':'); newsBy[sym] = v === '-' ? null : Number(v.slice(1)); }
  const tally = { oldL: 0, oldS: 0, newL: 0, newS: 0, newSflow: 0, newSnews: 0 };
  const shortV = [];
  for (const sy of r.symbols) {
    const opt = sy.pcr == null ? null : { pcr: sy.pcr, flowDir: flowDirOf(sy.pcr) };
    const sc = newsBy[sy.symbol];
    const news = sc == null ? null : { score: sc, sentiment: sentOf(sc), engine: 'keyword' };
    const L = { side: 'LONG' }, S = { side: 'SHORT' };
    if (oldRule(L, opt, news).veto) tally.oldL++;
    if (oldRule(S, opt, news).veto) tally.oldS++;
    const nl = confluence(L, opt, news), ns = confluence(S, opt, news);
    if (nl.veto) tally.newL++;
    if (ns.veto) { tally.newS++; shortV.push(sy.symbol + '(' + ns.why + ')'); }
    if (ns.why.includes('pcr')) tally.newSflow++;
    if (ns.why.includes('news')) tally.newSnews++;
  }
  console.log('snapshot ' + r.at + ': ' + JSON.stringify(tally));
  console.log('short vetoes: ' + shortV.join(' '));
  check(tally.oldL === 9 && tally.oldS === 37, 'old rule should reproduce 9 / 37');
  check(tally.newL === 9 && tally.newS === 9, 'current rule should give 9 / 9');
  check(tally.newSflow === 6 && tally.newSnews === 3, 'short vetoes should split 6 flow / 3 news');

  // ---- 2. fuzz -------------------------------------------------------------
  const pcrs = [null, 0, 0.1, SHORT_VETO_PCR - 0.01, SHORT_VETO_PCR, SHORT_VETO_PCR + 0.01, 0.6, 0.79, 0.8, 0.81, 1.0, 1.15, 1.16, 1.5, 3];
  const scores = [-9, -3, -2, -1, 0, 1, 2, 3, SHORT_VETO_NEWS_SCORE - 1, SHORT_VETO_NEWS_SCORE, SHORT_VETO_NEWS_SCORE + 1];
  let n = 0;
  for (const pcr of pcrs) for (const optNull of [false, true]) for (const sc of scores) for (const newsNull of [false, true]) for (const eng of ['keyword', 'claude']) for (const lab of ['Bullish', 'Neutral', 'Bearish']) {
    const opt = optNull ? null : { pcr, flowDir: flowDirOf(pcr) };
    const news = newsNull ? null : { score: sc, sentiment: eng === 'keyword' ? sentOf(sc) : lab, engine: eng };
    const o = oldRule({ side: 'LONG' }, opt, news), c = confluence({ side: 'LONG' }, opt, news);
    n++;
    check(o.veto === c.veto && o.conf === c.conf, 'LONG differs pcr=' + pcr + ' news=' + JSON.stringify(news));
    const so = oldRule({ side: 'SHORT' }, opt, news), sn = confluence({ side: 'SHORT' }, opt, news);
    check(!(sn.veto && !so.veto), 'SHORT newly vetoed pcr=' + pcr + ' news=' + JSON.stringify(news));
    check(sn.veto === (sn.why.length > 0) && c.veto === (c.why.length > 0), 'veto/reason mismatch');
  }
  console.log('fuzz cases: ' + n);

  // ---- 3. short edge cases ---------------------------------------------------
  const S = { side: 'SHORT' };
  const kw = (score) => ({ score, sentiment: sentOf(score), engine: 'keyword' });
  const op = (pcr) => ({ pcr, flowDir: flowDirOf(pcr) });
  const cases = [
    ['pcr just under the line vetoes', confluence(S, op(+(SHORT_VETO_PCR - 0.01).toFixed(2)), null), { veto: true, conf: -12 }],
    ['pcr on the line does not', confluence(S, op(SHORT_VETO_PCR), null), { veto: false, conf: 0 }],
    ['pcr 0.61 (typical): no veto, no penalty', confluence(S, op(0.61), null), { veto: false, conf: 0 }],
    ['pcr 1.3 bearish flow agrees +8', confluence(S, op(1.3), null), { veto: false, conf: 8 }],
    ['pcr null', confluence(S, { pcr: null, flowDir: 'neutral' }, null), { veto: false, conf: 0 }],
    ['news one under the line: no veto', confluence(S, null, kw(SHORT_VETO_NEWS_SCORE - 1)), { veto: false, conf: 0 }],
    ['news on the line vetoes', confluence(S, null, kw(SHORT_VETO_NEWS_SCORE)), { veto: true, conf: -14 }],
    ['news -3 agrees +6', confluence(S, null, kw(-3)), { veto: false, conf: 6 }],
    ['claude Bullish vetoes at score 0', confluence(S, null, { score: 0, sentiment: 'Bullish', engine: 'claude' }), { veto: true, conf: -14 }],
    ['claude Neutral with keyword 12: no veto', confluence(S, null, { score: 12, sentiment: 'Neutral', engine: 'claude' }), { veto: false, conf: 0 }],
    ['both disagree', confluence(S, op(0.2), kw(10)), { veto: true, conf: -26 }],
    ['both agree', confluence(S, op(1.4), kw(-4)), { veto: false, conf: 14 }],
  ];
  for (const [name, got, want] of cases) check(got.veto === want.veto && got.conf === want.conf, name + ': got ' + JSON.stringify(got));
  console.log('edge cases: ' + cases.length + '  thresholds: PCR < ' + SHORT_VETO_PCR + ', keyword news >= ' + SHORT_VETO_NEWS_SCORE);

  // ---- 4. ranking through the real scanCandidates() ------------------------------
  async function scan(cands) {
    const logs = [];
    const bySym = {};
    for (const c of cands) bySym[c.symbol] = c;
    const env = {
      WATCHLIST: cands.map((c) => c.symbol),
      fetchCandles: async () => ({ candles: [], timeframe: '1d' }),
      fetchDailyCompleted: async () => new Array(80).fill({}),
      inCooldown: () => false,
      analyze: (sym) => (bySym[sym].side === 'LONG' ? { symbol: sym, side: 'LONG', price: 100, passFilter: true, score: bySym[sym].score, rsi: 55, adx: 30, relVol: 2 } : null),
      analyzeShort: (sym) => (bySym[sym].side === 'SHORT' ? { symbol: sym, side: 'SHORT', price: 100, passFilter: true, score: bySym[sym].score, rsi: 45, adx: 30, relVol: 2 } : null),
      // both gates open: these cases test ranking and the veto, not the SPY gate (seattest does)
      marketRegime: async () => ({ checkedAt: 1, strong: true, strongDown: true }),
      getOptions: async (sym) => op(bySym[sym].pcr),
      analyzeNews: async (sym) => kw(bySym[sym].kw),
      MIN_SCORE: 70,
      console: { log: (m) => logs.push(m) },
    };
    const out = await load(env).scanCandidates();
    return { order: out.map((a) => a.symbol), out, log: logs[0] || '' };
  }
  let t = await scan([
    { symbol: 'WEAKL', side: 'LONG', score: 72, pcr: 0.55, kw: 3 },   // typical inputs: long gets +14
    { symbol: 'STRS', side: 'SHORT', score: 84, pcr: 0.55, kw: 3 },   // same inputs: short gets 0
  ]);
  check(t.order.join() === 'STRS,WEAKL', 'stronger short must outrank a weaker long with the usual bonus, got ' + t.order);
  t = await scan([
    { symbol: 'L80', side: 'LONG', score: 80, pcr: 1.0, kw: 0 },
    { symbol: 'L75', side: 'LONG', score: 75, pcr: 0.5, kw: 5 },
  ]);
  check(t.order.join() === 'L80,L75', 'longs rank on tech score, got ' + t.order);
  t = await scan([
    { symbol: 'TIE0', side: 'LONG', score: 78, pcr: 1.0, kw: 0 },
    { symbol: 'TIE14', side: 'LONG', score: 78, pcr: 0.5, kw: 5 },
  ]);
  check(t.order.join() === 'TIE14,TIE0', 'equal tech score: bonus breaks the tie, got ' + t.order);
  t = await scan([
    { symbol: 'GS', side: 'SHORT', score: 90, pcr: 0.21, kw: 0 },
    { symbol: 'ARM', side: 'SHORT', score: 88, pcr: 0.6, kw: 11 },
    { symbol: 'OKS', side: 'SHORT', score: 75, pcr: 0.6, kw: 3 },
  ]);
  check(t.order.join() === 'OKS', 'vetoed shorts must not issue, got ' + t.order);
  check(/vetoed:2 \(GS:S pcr0\.21, ARM:S news\+11\)/.test(t.log), 'funnel log must name both vetoes: ' + t.log);
  check(t.out[0].finalScore === 75, 'non-vetoed short with typical inputs keeps its tech score, got ' + t.out[0].finalScore);
  console.log('ranking cases: 4  sample log: ' + t.log);

  console.log(fails ? 'RESULT: ' + fails + ' FAILED' : 'RESULT: all passed');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error('FATAL ' + (e.stack || e)); process.exit(1); });
