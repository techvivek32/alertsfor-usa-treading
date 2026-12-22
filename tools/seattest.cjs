'use strict';
// tools/seattest.cjs — both sides reach the book in a one-sided tape.
// The real scanCandidates(), confluence(), MAX_* constants, inIssueWindow() and backfillAlerts()
// are sliced VERBATIM from server.js; candles, scores, options, news and issueAlert are stubbed.
//
//   node tools/seattest.cjs [server.js]
const fs = require('fs');
const path = require('path');
const SERVER = process.argv[2] || path.join(__dirname, '..', 'server.js');
const src = fs.readFileSync(SERVER, 'utf8').split(/\r?\n/);
function slice(name, start, end) {
  const s = src.findIndex((l) => start.test(l));
  if (s < 0) throw new Error(name + ': start not found');
  if (src.findIndex((l, i) => i > s && start.test(l)) >= 0) throw new Error(name + ': start not unique');
  const e = src.findIndex((l, i) => i > s && end.test(l));
  if (e < 0) throw new Error(name + ': end not found');
  return src.slice(s, e).join('\n');
}
const scanSrc = slice('scan', /^const SHORT_VETO_PCR = /, /^\/\/ Manage open positions/);
const clockSrc = slice('clock', /^function isUsMarketOpen\(/, /^\/\/ Router: prefer/);
const maxSrc = src.filter((l) => /^const (MAX_PER_SIDE|MAX_ALERTS) = /.test(l)).join('\n');
const backfillSrc = slice('backfillAlerts', /^async function backfillAlerts\(/, /^\/\/ One management tick/);

const FIXED = new Date('2026-12-03T16:00:00Z').getTime(); // Thu 11:00 ET
class FakeDate extends Date {
  constructor(...a) { if (a.length) super(...a); else super(FIXED); }
  static now() { return FIXED; }
}
function build(cands, open) {
  const by = {};
  for (const c of cands) by[c.symbol] = c;
  const calls = { options: [], issued: [], logs: [] };
  const mk = (sym, side) => {
    const c = by[sym];
    if (!c || c.side !== side) return null;
    return { symbol: sym, side, price: 100, passFilter: true, score: c.score, rsi: side === 'SHORT' ? 45 : 55, adx: 30, relVol: 2 };
  };
  const env = {
    Date: FakeDate,
    WATCHLIST: cands.map((c) => c.symbol),
    fetchCandles: async () => ({ candles: [], timeframe: '15m' }),
    analyze: (sym) => mk(sym, 'LONG'),
    analyzeShort: (sym) => mk(sym, 'SHORT'),
    marketRegime: async () => ({ checkedAt: 1, strongDown: true }),
    getOptions: async (sym) => { calls.options.push(sym); return { pcr: 1.0, flowDir: 'neutral' }; },
    analyzeNews: async () => ({ score: 0, sentiment: 'Neutral', engine: 'keyword' }),
    issueAlert: async (a) => { calls.issued.push(a.symbol + ':' + a.side[0]); return { symbol: a.symbol, side: a.side, score: a.score }; },
    claudeBestTrade: async () => null,
    MIN_SCORE: 70,
    console: { log: (m) => calls.logs.push(m) },
    open: open.map((a) => ({ ...a })),
  };
  const api = new Function('env', [
    'const { Date, WATCHLIST, fetchCandles, analyze, analyzeShort, marketRegime, getOptions, analyzeNews, issueAlert, claudeBestTrade, MIN_SCORE, console } = env;',
    'let alertsScanned = 0, managing = false, lastBackfillAt = 0, alertsUpdatedAt = null, bestTrade = null;',
    'const stats = { wins: 0, losses: 0, scratches: 0 };',
    'const activeAlerts = env.open;',
    maxSrc, clockSrc, scanSrc, backfillSrc,
    'return { backfillAlerts, scanCandidates, activeAlerts };',
  ].join('\n'))(env);
  return { api, calls };
}
let fails = 0;
const check = (cond, msg) => { if (!cond) { fails++; console.log('FAIL ' + msg); } else console.log('ok   ' + msg); };
const L = (symbol, score) => ({ symbol, side: 'LONG', score });
const S = (symbol, score) => ({ symbol, side: 'SHORT', score });
const shorts = (n, top) => Array.from({ length: n }, (_, i) => S('S' + (i + 1), top - i));
const longs = (n, top) => Array.from({ length: n }, (_, i) => L('L' + (i + 1), top - i));

(async () => {
  // reviewer CASE 3: empty book, 10 shorts 99..90 outscore 5 longs 85..81
  let t = build([...shorts(10, 99), ...longs(5, 85)], []);
  await t.api.backfillAlerts();
  check(t.calls.issued.join() === 'S1:S,S2:S,S3:S,L1:L,L2:L,L3:L', 'empty book, 10 strong shorts + 5 longs: 3 shorts AND 3 longs (' + t.calls.issued + ')');
  check(t.calls.options.length <= 8, 'enrichment stays at most 8 (' + t.calls.options.length + ')');
  check(/checked 8 \(L:4 S:4\) vetoed:0/.test(t.calls.logs[0] || ''), 'funnel log shows 4 seats per side: ' + (t.calls.logs[0] || '').slice(0, 120));

  // reviewer CASE 1: 3 shorts open and still passing, 6 more shorts outscore 5 longs
  t = build([S('A', 99), S('B', 98), S('C', 97), ...shorts(6, 96), ...longs(5, 85)], [S('A', 99), S('B', 98), S('C', 97)]);
  await t.api.backfillAlerts();
  check(t.calls.issued.join() === 'L1:L,L2:L,L3:L', 'shorts full: three longs issued (' + t.calls.issued + ')');
  check(t.calls.options.every((s) => s.startsWith('L')), 'shorts full: no option fetch spent on shorts (' + t.calls.options + ')');

  // reviewer CASE 2: 7 passing shorts, 1 long
  t = build([...shorts(7, 99), L('L1', 80)], []);
  await t.api.backfillAlerts();
  check(t.calls.issued.join() === 'S1:S,S2:S,S3:S,L1:L', '7 shorts + 1 long: 3 shorts + the long (' + t.calls.issued + ')');

  // mirror: longs dominate
  t = build([...longs(9, 99), S('S1', 72)], []);
  await t.api.backfillAlerts();
  check(t.calls.issued.join() === 'L1:L,L2:L,L3:L,S1:S', '9 longs + 1 short: 3 longs + the short (' + t.calls.issued + ')');

  // a held symbol never takes a seat
  t = build([S('AAPL', 99), ...longs(2, 80)], [L('AAPL', 90)]);
  await t.api.backfillAlerts();
  check(!t.calls.options.includes('AAPL') && t.calls.issued.join() === 'L1:L,L2:L', 'held AAPL is not enriched or issued (' + t.calls.issued + ')');

  // scanCandidates() with no opts (any other caller) still returns both sides, ≤4 each
  t = build([...shorts(6, 99), ...longs(6, 90)], []);
  const out = await t.api.scanCandidates();
  check(out.filter((a) => a.side === 'SHORT').length === 4 && out.filter((a) => a.side === 'LONG').length === 4, 'no opts: 4 per side returned');

  console.log(fails ? 'RESULT: ' + fails + ' FAILED' : 'RESULT: all passed');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error('FATAL ' + (e.stack || e)); process.exit(1); });
