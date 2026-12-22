'use strict';
// tools/slottest.cjs — tests the per-side slot cap and the 9:45-15:45 ET issuing window.
// isUsMarketOpen(), inIssueWindow(), MAX_PER_SIDE / MAX_ALERTS and backfillAlerts() are sliced
// VERBATIM from server.js; the scanner, issueAlert and Claude are stubbed; the clock is faked.
//
//   node tools/slottest.cjs [server.js]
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
const clockSrc = slice('clock', /^function isUsMarketOpen\(/, /^\/\/ Router: prefer/);
const maxSrc = src.filter((l) => /^const (MAX_PER_SIDE|MAX_ALERTS) = /.test(l)).join('\n');
if ((maxSrc.match(/^const /gm) || []).length !== 2) throw new Error('MAX_PER_SIDE / MAX_ALERTS not found');
const backfillSrc = slice('backfillAlerts', /^async function backfillAlerts\(/, /^\/\/ One management tick/);

function build(nowIso, scanResult, open) {
  const FIXED = new Date(nowIso).getTime();
  class FakeDate extends Date {
    constructor(...a) { if (a.length) super(...a); else super(FIXED); }
    static now() { return FIXED; }
  }
  const calls = { scans: 0, issued: [] };
  const env = {
    Date: FakeDate,
    scanCandidates: async () => { calls.scans++; return scanResult.map((a) => ({ ...a })); },
    issueAlert: async (a) => { calls.issued.push(a.symbol + ':' + a.side[0]); return { symbol: a.symbol, side: a.side, score: a.score }; },
    claudeBestTrade: async () => null,
    console: { log: () => {} },
  };
  const api = new Function('env', [
    'const { Date, scanCandidates, issueAlert, claudeBestTrade, console } = env;',
    'let managing = false, lastBackfillAt = 0, alertsUpdatedAt = null, bestTrade = null, stateDirty = false;',
    'const stats = { wins: 0, losses: 0, scratches: 0 };',
    'const activeAlerts = env.open;',
    maxSrc, clockSrc, backfillSrc,
    'return { backfillAlerts, inIssueWindow, isUsMarketOpen, MAX_PER_SIDE, MAX_ALERTS, activeAlerts };',
  ].join('\n'))({ ...env, open: open.map((a) => ({ ...a })) });
  return { api, calls };
}
let fails = 0;
const check = (cond, msg) => { if (!cond) { fails++; console.log('FAIL ' + msg); } else console.log('ok   ' + msg); };
const L = (symbol, score) => ({ symbol, side: 'LONG', score });
const S = (symbol, score) => ({ symbol, side: 'SHORT', score });

(async () => {
  // ---- window (Wed 2026-12-02 is EST = UTC-5; Wed 2026-07-15 is EDT = UTC-4) ----
  const w = (iso) => build(iso, [], []).api.inIssueWindow();
  check(w('2026-12-02T14:44:00Z') === false, '09:44 ET winter: closed for new alerts');
  check(w('2026-12-02T14:45:00Z') === true, '09:45 ET winter: open');
  check(w('2026-12-02T20:44:00Z') === true, '15:44 ET winter: open');
  check(w('2026-12-02T20:45:00Z') === false, '15:45 ET winter: closed');
  check(w('2026-12-03T12:55:00Z') === false, '07:55 ET pre-market (when the all-short slate was issued): closed');
  check(w('2026-07-15T13:45:00Z') === true, '09:45 ET summer (EDT): open');
  check(w('2026-07-15T13:44:00Z') === false, '09:44 ET summer (EDT): closed');
  check(w('2026-12-05T16:00:00Z') === false, 'Saturday: closed');
  const { api: mo } = build('2026-12-02T14:35:00Z', [], []);
  check(mo.isUsMarketOpen() === true && mo.inIssueWindow() === false, '09:35 ET: market open (open alerts managed) but no new alerts yet');
  check(mo.MAX_PER_SIDE === 3 && mo.MAX_ALERTS === 6, 'caps: 3 per side, 6 in all');

  const OPEN = '2026-12-03T16:00:00Z'; // 11:00 ET
  // ---- 1. shorts already hold their 3 slots: only longs may join ----
  let t = build(OPEN, [S('S1', 99), S('S2', 95), L('L1', 80), L('L2', 75), L('L3', 74), L('L4', 73)], [S('A', 90), S('B', 88), S('C', 85)]);
  await t.api.backfillAlerts();
  check(t.calls.issued.join() === 'L1:L,L2:L,L3:L', '3 shorts open: the next three longs are issued, no 4th short (' + t.calls.issued + ')');

  // ---- 2. empty book, a short-heavy scan: 3 shorts + every long there is ----
  t = build(OPEN, [S('S1', 99), S('S2', 98), S('S3', 97), S('S4', 96), S('S5', 95), L('L1', 80)], []);
  await t.api.backfillAlerts();
  check(t.calls.issued.join() === 'S1:S,S2:S,S3:S,L1:L', 'empty book, 5 shorts + 1 long: 3 best shorts + the long (' + t.calls.issued + ')');

  // ---- 3. the same both ways round ----
  t = build(OPEN, [L('L1', 99), L('L2', 98), L('L3', 97), L('L4', 96), S('S1', 70)], []);
  await t.api.backfillAlerts();
  check(t.calls.issued.join() === 'L1:L,L2:L,L3:L,S1:S', 'empty book, 4 longs + 1 short: 3 best longs + the short (' + t.calls.issued + ')');

  // ---- 4. one symbol, one side across open alerts ----
  t = build(OPEN, [S('AAPL', 99), L('MSFT', 80)], [L('AAPL', 90)]);
  await t.api.backfillAlerts();
  check(t.calls.issued.join() === 'MSFT:L', 'open LONG AAPL blocks a SHORT AAPL (' + t.calls.issued + ')');

  // ---- 5. a full book does not scan ----
  t = build(OPEN, [L('X', 99)], [L('a', 1), L('b', 1), L('c', 1), S('d', 1), S('e', 1), S('f', 1)]);
  await t.api.backfillAlerts();
  check(t.calls.scans === 0 && t.calls.issued.length === 0, '6 open: no scan, nothing issued');

  // ---- 6. outside the window nothing scans or issues ----
  t = build('2026-12-03T12:55:00Z', [S('S1', 99), L('L1', 90)], []);
  await t.api.backfillAlerts();
  check(t.calls.scans === 0 && t.calls.issued.length === 0, 'pre-market: no scan, nothing issued');

  // ---- 7. mixed book fills only the open room on each side ----
  t = build(OPEN, [S('S1', 99), S('S2', 98), L('L1', 97), L('L2', 96), L('L3', 95)], [S('A', 90), S('B', 88), L('C', 85)]);
  await t.api.backfillAlerts();
  check(t.calls.issued.join() === 'S1:S,L1:L,L2:L', '2S+1L open: one more short, two more longs (' + t.calls.issued + ')');

  console.log(fails ? 'RESULT: ' + fails + ' FAILED' : 'RESULT: all passed');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error('FATAL ' + (e.stack || e)); process.exit(1); });
