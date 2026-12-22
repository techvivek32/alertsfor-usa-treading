'use strict';
// tools/monitortest.cjs — live position management against simulateSymbol()'s rules.
// monitorPositions(), the New York calendar helpers, isUsMarketOpen() and BT are sliced VERBATIM
// from server.js; prices and the clock are faked.
//
//   node tools/monitortest.cjs [server.js]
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
const btSrc = slice('BT', /^const BT = \{/, /^\};/) + '\n};';
const calSrc = slice('calendar', /^function etDateStr\(/, /^const _dailyCache = /);
const openSrc = slice('isUsMarketOpen', /^function isUsMarketOpen\(/, /^\/\/ NEW alerts are issued only/);
const monSrc = slice('monitorPositions', /^function monitorPositions\(/, /^\/\/ Fill empty slots with the best fresh setups/);

function harness(nowIso, alerts) {
  let FIXED = new Date(nowIso).getTime();
  class FakeDate extends Date {
    constructor(...a) { if (a.length) super(...a); else super(FIXED); }
    static now() { return FIXED; }
  }
  const prices = {};
  const box = new Function('env', [
    'const { Date, currentPrice, console } = env;',
    'let activeAlerts = env.alerts, closedAlerts = [], stats = { wins: 0, losses: 0, scratches: 0 }, cooldowns = {}, stateDirty = false;',
    btSrc, calSrc, openSrc, monSrc,
    'return { monitorPositions, get: () => ({ activeAlerts, closedAlerts, stats, cooldowns, stateDirty }), BT };',
  ].join('\n'))({ Date: FakeDate, currentPrice: (s) => prices[s] ?? null, console: { log: () => {} }, alerts });
  return { box, prices, setNow: (iso) => { FIXED = new Date(iso).getTime(); } };
}
let fails = 0;
const check = (cond, msg) => { if (!cond) { fails++; console.log('FAIL ' + msg); } else console.log('ok   ' + msg); };
// a LONG at 100, daily ATR 2: stop 100 - 2.25*2 = 95.5 (R = 4.5), target 100 + 1.82*2 = 103.64
const long = () => ({ symbol: 'L', side: 'LONG', entry: 100, stop: 95.5, stop0: 95.5, target: 103.64, atr: 2, status: 'open', movedBE: false, stopMoves: 0, ext: 100, entryDay: '2026-12-14' });
const short = () => ({ symbol: 'S', side: 'SHORT', entry: 100, stop: 104.5, stop0: 104.5, target: 96.36, atr: 2, status: 'open', movedBE: false, stopMoves: 0, ext: 100, entryDay: '2026-12-14' });
const DAY = '2026-12-15T16:00:00Z'; // Tue 11:00 ET

{
  const h = harness(DAY, [long()]);
  check(h.box.BT.stopATR === 2.25 && h.box.BT.targetATR === 1.82, 'BT levels are 2.25 / 1.82 ATR');
  h.prices.L = 101.7; h.box.monitorPositions();                  // +1.7 = 0.38R: nothing yet
  check(h.box.get().activeAlerts[0].movedBE === false, '+0.38R: stop not moved');
  h.prices.L = 101.85; h.box.monitorPositions();                 // +0.41R
  let a = h.box.get().activeAlerts[0];
  check(a.movedBE && Math.abs(a.stop - 100.09) < 1e-9, '+0.4R: stop to entry + 0.02R = 100.09 (' + a.stop + ')');
  check(h.box.get().stateDirty, 'a stop move marks the state for saving');
  h.prices.L = 104.0; h.box.monitorPositions();                  // target 103.64 hit first
  check(h.box.get().closedAlerts[0]?.status === 'target' && h.box.get().stats.wins === 1, 'price through target: closed as target, a win');
}
{
  const h = harness(DAY, [{ ...long(), target: 120 }]);           // far target so the trail can work
  h.prices.L = 104.1; h.box.monitorPositions();                  // +0.91R: BE and trail from ext
  let a = h.box.get().activeAlerts[0];
  check(Math.abs(a.stop - (104.1 - 2)) < 1e-9, '+0.91R: trail 1 ATR behind the best price = 102.1 (' + a.stop + ')');
  h.prices.L = 103; h.box.monitorPositions();
  check(Math.abs(h.box.get().activeAlerts[0].stop - 102.1) < 1e-9, 'pullback: the trail never moves back');
  h.prices.L = 102.05; h.box.monitorPositions();
  const c = h.box.get().closedAlerts[0];
  check(c?.status === 'stop' && c.resultR > 0.05 && h.box.get().stats.wins === 1, 'trailed stop hit in profit: a win (' + c?.resultR + 'R)');
}
{
  const h = harness(DAY, [long()]);
  h.prices.L = 95.4; h.box.monitorPositions();
  const st = h.box.get();
  check(st.closedAlerts[0]?.status === 'stop' && st.stats.losses === 1, 'initial stop hit: a loss');
  check(st.cooldowns['L|LONG'] === '2026-12-15', 'a loss starts the cooldown for that symbol and side');
}
{
  const h = harness(DAY, [long()]);
  h.prices.L = 101.85; h.box.monitorPositions();                 // BE
  h.prices.L = 100.05; h.box.monitorPositions();                 // back below 100.09
  const st = h.box.get();
  check(st.closedAlerts[0]?.status === 'stop' && st.stats.scratches === 1 && st.stats.wins === 0, 'breakeven stop: a scratch, not a win');
}
{
  // entered Mon 2026-12-14; the 12th session after it is Wed 2026-12-30 (weekdays, holidays ignored)
  const h = harness('2026-12-29T20:56:00Z', [long()]);           // Tue 15:56 ET = 11 sessions
  h.prices.L = 100.5; h.box.monitorPositions();
  check(h.box.get().activeAlerts.length === 1, '11 sessions after entry at 15:56 ET: still open');
  h.setNow('2026-12-30T20:30:00Z'); h.box.monitorPositions();    // Wed 15:30 ET = 12 sessions, before 15:55
  check(h.box.get().activeAlerts.length === 1, '12th session, 15:30 ET: still open');
  h.setNow('2026-12-30T20:56:00Z'); h.box.monitorPositions();    // Wed 15:56 ET
  const c = h.box.get().closedAlerts[0];
  check(c?.status === 'time' && h.box.get().stats.wins === 1, '12th session at 15:56 ET: closed at the market as a time exit (' + c?.resultR + 'R)');
}
{
  const h = harness(DAY, [short()]);
  h.prices.S = 98.15; h.box.monitorPositions();                  // +0.41R for a short
  let a = h.box.get().activeAlerts[0];
  check(a.movedBE && Math.abs(a.stop - 99.91) < 1e-9, 'SHORT +0.4R: stop down to entry - 0.02R = 99.91 (' + a.stop + ')');
  h.prices.S = 96.3; h.box.monitorPositions();
  check(h.box.get().closedAlerts[0]?.status === 'target', 'SHORT through its target below: closed as target');
}
{
  const h = harness('2026-12-15T23:00:00Z', [long()]);           // 18:00 ET: market closed
  h.prices.L = 90; h.box.monitorPositions();
  check(h.box.get().activeAlerts.length === 1, 'outside regular hours nothing is managed (the backtest uses regular-session bars)');
}
console.log(fails ? 'RESULT: ' + fails + ' FAILED' : 'RESULT: all passed');
process.exit(fails ? 1 : 0);
