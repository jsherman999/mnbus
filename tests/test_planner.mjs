// Planner tests.
//   node tests/test_planner.mjs fixture <data-dir>   assertions against tests/make_fixture.py data
//   node tests/test_planner.mjs smoke <data-dir>     sample UMN trips against the real Metro Transit build
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { Network } from '../js/network.js';
import { Planner } from '../js/planner.js';
import { applyTripUpdates } from '../js/realtime.js';
import { pausedNote, dayLabel } from '../js/render.js';
import { formatClock, formatDuration, formatDistance, nowChicago, addDays, weekday, serviceDayStart, fmtPt, parsePt } from '../js/util.js';

const [mode = 'fixture', dir] = process.argv.slice(2);
if (!dir) {
  console.error('usage: node tests/test_planner.mjs fixture|smoke <data-dir>');
  process.exit(2);
}
const load = (f) => JSON.parse(readFileSync(join(dir, f), 'utf8'));
const t0 = Date.now();
const net = new Network(load('network.json'), load('timetable.json'), load('shapes.json'));
console.log(`loaded ${net.nStops} stops, ${net.patterns.length} patterns, ${net.routes.length} routes in ${Date.now() - t0} ms`);
const planner = new Planner(net);

const hm = (h, m = 0) => h * 3600 + m * 60;

function describe(it) {
  const lines = [`  ${formatClock(it.date, it.depart)} -> ${formatClock(it.date, it.arrive)} (${formatDuration(it.duration)}, ` +
    `${it.rides} vehicle${it.rides > 1 ? 's' : ''}, walk ${formatDistance(it.walkMeters)}) ${it.tags?.join(', ') || ''}`];
  for (const l of it.legs) {
    if (l.type === 'walk') {
      lines.push(`     walk ${formatDuration(l.end - l.start)} ${l.from.name} -> ${l.to.name}`);
    } else {
      lines.push(`     ${formatClock(it.date, l.start)} ride ${l.routeLabel} toward ${l.headsign}: ${l.from.name} -> ${l.to.name} ` +
        `(${formatClock(it.date, l.end)}, ${l.alight - l.board} stops, trip ${l.tripId})`);
    }
  }
  return lines.join('\n');
}

function run(name, q, opts) {
  const t = Date.now();
  const res = planner.plan(q, opts);
  const ms = Date.now() - t;
  console.log(`\n${name} [${q.mode} ${formatClock(q.date, q.secs)} ${q.date}] ${res.itineraries.length} options in ${ms} ms ` +
    `(access ${res.access}, egress ${res.egress}, walk-only ${formatDuration(res.walkOnly.secs)})`);
  for (const it of res.itineraries) console.log(describe(it));
  return { res, ms };
}

/** Timing consistency every itinerary must satisfy. */
function checkItinerary(it, q) {
  let clock = it.depart;
  for (const l of it.legs) {
    assert.ok(l.start >= clock - 1, `leg starts before previous ends (${l.type})`);
    assert.ok(l.end >= l.start, 'leg ends before it starts');
    clock = l.end;
  }
  assert.equal(clock, it.arrive);
  if (q.mode === 'arrive') assert.ok(it.arrive <= q.secs, 'arrive-by option arrives late');
  else assert.ok(it.depart >= q.secs - 1, 'option leaves before the requested time');
  for (let i = 1; i < it.legs.length; i++) {
    const a = it.legs[i - 1], b = it.legs[i];
    if (a.type === 'ride' && b.type === 'ride') assert.ok(b.start - a.end >= 120, 'transfer shorter than slack');
  }
}

const coffman = { lat: 44.9728, lon: -93.2353, name: 'Coffman Union' };
const nicollet = { lat: 44.9786, lon: -93.2735, name: 'Nicollet Mall' };
const dinkytown = { lat: 44.9806, lon: -93.2357, name: 'Dinkytown' };
const stPaul = { lat: 44.9848, lon: -93.1858, name: 'St Paul Student Center' };
const downtownMarquette = { lat: 44.9762, lon: -93.2702, name: 'Marquette & 7th' };

if (mode === 'fixture') {
  const monday = '20260928';
  {
    const q = { from: coffman, to: nicollet, date: monday, secs: hm(8), mode: 'depart' };
    const { res } = run('coffman -> nicollet', q);
    assert.ok(res.itineraries.length >= 2, 'expected several departures');
    for (const it of res.itineraries) checkItinerary(it, q);
    const first = res.itineraries[0];
    assert.equal(first.legs[1].routeLabel, 'Green');
    assert.ok(first.depart >= hm(8) && first.arrive <= hm(8, 30), 'first option should arrive by 8:30');
    // departures increase
    for (let i = 1; i < res.itineraries.length; i++) assert.ok(res.itineraries[i].depart >= res.itineraries[i - 1].depart);
  }
  {
    const q = { from: coffman, to: nicollet, date: monday, secs: hm(9), mode: 'arrive' };
    const { res } = run('coffman -> nicollet arrive by 9', q);
    assert.ok(res.itineraries.length >= 2);
    for (const it of res.itineraries) checkItinerary(it, q);
    assert.ok(res.itineraries[0].arrive > hm(8, 45), 'latest option should arrive close to 9:00');
  }
  {
    const q = { from: dinkytown, to: stPaul, date: monday, secs: hm(12), mode: 'depart' };
    const { res } = run('dinkytown -> st paul', q);
    assert.ok(res.itineraries.length >= 1);
    for (const it of res.itineraries) checkItinerary(it, q);
    assert.ok(res.itineraries.some((it) => it.legs.some((l) => l.routeLabel === '121')), 'campus connector expected');
  }
  {
    // Route 3 runs past midnight (24:10, 24:30) on weekday service.
    const q = { from: dinkytown, to: downtownMarquette, date: monday, secs: hm(23, 58), mode: 'depart' };
    const { res } = run('dinkytown -> downtown after midnight', q);
    assert.ok(res.itineraries.length >= 1, 'late-night trip expected');
    for (const it of res.itineraries) checkItinerary(it, q);
    assert.ok(res.itineraries[0].legs[1].start >= hm(24), 'should use the 24:xx trip');
    // Same trip seen from the next service day (00:05 Tuesday) via the previous day's service
    const q2 = { from: dinkytown, to: downtownMarquette, date: '20260929', secs: hm(0, 5), mode: 'depart' };
    const { res: r2 } = run('same, queried as tuesday 00:05', q2);
    assert.ok(r2.itineraries.length >= 1 && r2.itineraries[0].legs[1].start < hm(1));
  }
  {
    // Thanksgiving: weekday service removed, Saturday service added (no 121/route 3)
    const q = { from: dinkytown, to: stPaul, date: '20261126', secs: hm(12), mode: 'depart' };
    const { res } = run('thanksgiving', q);
    const sameDay = res.itineraries.filter((it) => it.depart < 86400);
    assert.ok(!sameDay.some((it) => it.legs.some((l) => l.routeLabel === '121')), 'no 121 on holiday');
    assert.ok(res.itineraries.every((it) => it.depart >= 86400), 'only next-morning service remains');
  }
  {
    // Excluding the Green Line forces a bus-only answer (or none)
    const q = { from: coffman, to: nicollet, date: monday, secs: hm(8), mode: 'depart' };
    const { res } = run('without green line', q, { excludeRoutes: new Set([0]) });
    assert.ok(!res.itineraries.some((it) => it.legs.some((l) => l.routeLabel === 'Green')));
  }
  // ---- live data
  const ride = (it) => it.legs.find((l) => l.type === 'ride');
  const at = (date, secs) => serviceDayStart(date) / 1000 + secs;
  const live = (tripId, date, updates, rel = 0) => applyTripUpdates(net, net.compile(date), {
    timestamp: 1, tripUpdates: [{ trip: { tripId, startDate: date, rel }, updates }],
  });
  const update = (stop, extra) => ({ stopId: String(net.stopId[stop]), arr: null, dep: null, rel: 0, ...extra });
  const morning = { from: coffman, to: nicollet, date: monday, secs: hm(8), mode: 'depart' };
  {
    // Stops the live feed marks as skipped can't be used to get on or off, in either search direction
    const l = ride(planner.plan(morning).itineraries[0]);
    for (const [end, pt] of [['from', l.from], ['to', l.to]]) {
      const timetable = live(l.tripId, monday, [update(pt.stop, { rel: 1 })]);
      for (const q of [morning, { ...morning, mode: 'arrive', secs: hm(8, 40) }]) {
        const { itineraries } = planner.plan({ ...q, timetable });
        assert.ok(itineraries.length, 'other trips still found');
        for (const it of itineraries) {
          for (const x of it.legs) assert.ok(x.type !== 'ride' || x.tripId !== l.tripId || x[end].stop !== pt.stop, `skipped stop used (${end}, ${q.mode})`);
        }
      }
    }
  }
  {
    // A bus running early: the prediction wins over the timetable at earlier stops
    const l = ride(planner.plan(morning).itineraries[0]);
    const mid = Math.max(1, l.board + 1), pat = net.patterns[l.pattern], n = pat.stops.length, row = l.trip * n;
    const sched = net.compile(monday).patterns[l.pattern].dep[row + mid];
    const cp = live(l.tripId, monday, [update(pat.stops[mid], { arr: { time: at(monday, sched - 240), delay: null } })]).patterns[l.pattern];
    assert.equal(cp.arr[row + mid], sched - 240, 'early prediction kept');
    for (let i = 1; i < n; i++) assert.ok(cp.arr[row + i] >= cp.dep[row + i - 1] && cp.dep[row + i] >= cp.arr[row + i], 'times stay in order');
  }
  {
    // "Arrive by" later today must not offer trips that have already left
    const q = { ...morning, mode: 'arrive', secs: hm(9) };
    const { itineraries } = planner.plan({ ...q, earliest: hm(8, 25) });
    assert.ok(itineraries.length >= 1);
    for (const it of itineraries) { checkItinerary(it, q); assert.ok(it.depart >= hm(8, 25), 'option already left'); }
    const late = planner.plan({ ...q, earliest: hm(8, 59) });
    assert.equal(late.itineraries.length, 0);
    assert.ok(late.tooLate, 'explains why nothing was found');
  }
  {
    // A chosen trip keeps its directions after its leave time, and follows live data
    const it = planner.plan(morning).itineraries[0], l = ride(it);
    const later = { ...morning, secs: it.depart + 90 };
    assert.ok(!planner.plan(later).itineraries.some((x) => x.signature === it.signature), 'search no longer returns it');
    const same = planner.retime(it, later);
    assert.deepEqual([same.signature, same.depart, same.arrive, same.warning], [it.signature, it.depart, it.arrive, '']);
    const delayed = live(l.tripId, monday, [update(l.from.stop, { dep: { delay: 300, time: null } })]);
    const lateBus = planner.retime(it, { ...later, timetable: delayed });
    assert.deepEqual([lateBus.depart, ride(lateBus).start, lateBus.arrive], [it.depart, l.start + 300, it.arrive + 300], 'delay shown, leave time kept');
    // once on board, the boarding time is history and only the arrival moves
    const riding = planner.retime(lateBus, { ...morning, secs: ride(lateBus).start + 60 });
    assert.equal(ride(riding).start, l.start + 300);
    assert.equal(planner.retime(it, { ...later, timetable: live(l.tripId, monday, [], 3) }).warning, 'cancelled');
    assert.equal(planner.retime(it, { ...later, timetable: live(l.tripId, monday, [update(l.to.stop, { rel: 1 })]) }).warning, 'skipped');
  }
  {
    // ...including across midnight, when "today" changes under it
    const it = planner.plan({ from: dinkytown, to: downtownMarquette, date: monday, secs: hm(23, 58), mode: 'depart' }).itineraries[0];
    const next = planner.retime(it, { from: dinkytown, to: downtownMarquette, date: '20260929', secs: it.depart - 86400 + 120, mode: 'depart' });
    assert.deepEqual([next.date, next.depart, next.arrive], ['20260929', it.depart - 86400, it.arrive - 86400]);
  }
  console.log('live-data and chosen-trip tests passed');

  // Campus routes off for a break. Add a second campus route, 120, that stops from Dec 21 to Jan 15.
  {
    const nj = load('network.json'), tj = load('timetable.json');
    const r121 = nj.routes.findIndex((r) => r.id === '121');
    const wk = nj.services.findIndex((sv) => sv.id === 'WK');
    const breakDays = [];
    for (let d = '20261221'; d <= '20270115'; d = addDays(d, 1)) breakDays.push(d);
    const term = nj.services.push({ ...nj.services[wk], id: 'TERM', rem: [...(nj.services[wk].rem || []), ...breakDays] }) - 1;
    const r120 = nj.routes.push({ ...nj.routes[r121], id: '120', label: '120' }) - 1;
    nj.patterns.forEach((pt, i) => {
      if (pt.r !== r121) return;
      nj.patterns.push({ ...pt, r: r120 });
      tj.patterns.push({ ...tj.patterns[i], v: tj.patterns[i].v.map(() => term) });
    });
    const n2 = new Network(nj, tj, null);
    const off = (d) => Object.fromEntries(n2.pausedRoutes(d).map((x) => [n2.routes[x.route].label, x.next]));
    const text = (d, day) => pausedNote(n2, n2.pausedRoutes(d), day).replace(/<svg.*?<\/svg>|<[^>]+>/g, '');
    assert.deepEqual(off('20260928'), {}, 'ordinary Monday');
    assert.deepEqual(off('20260926'), {}, 'ordinary Saturday: never runs, so not a break');
    assert.deepEqual(off('20260927'), {}, 'ordinary Sunday');
    assert.deepEqual(off('20261126'), { 121: '20261127', 120: '20261127' }, 'Thanksgiving');
    assert.deepEqual(off('20261221'), { 120: '20270118' }, 'break weekday');
    assert.deepEqual(off('20261226'), { 121: '20261228', 120: '20270118' }, 'break Saturday lists every route that is off');
    assert.deepEqual(off('20270115'), { 120: '20270118' }, 'last day of the break');
    assert.deepEqual(off('20270116'), {}, 'the weekend after it is an ordinary one');
    assert.deepEqual(off('20270118'), {}, 'back to normal');
    assert.deepEqual(off('20280101'), {}, 'past the published schedule');
    assert.equal(text('20261221'), "Campus bus 120 isn't running until Mon, Jan 18.");
    assert.equal(text('20261126'), 'No campus buses until Fri, Nov 27.');
    assert.equal(text('20261226', 'today'), 'No campus buses today. Off until Mon, Dec 28: 121. Off until Mon, Jan 18: 120.');
    assert.equal(text('20260928'), '');
    // a route with no return date yet
    nj.services[term].end = '20261218';
    const n3 = new Network(nj, tj, null);
    assert.deepEqual(n3.pausedRoutes('20261221').map((x) => x.next), [null]);
    assert.match(pausedNote(n3, n3.pausedRoutes('20261221')), /isn't running through Fri, Dec 31 at least/);
    // only worth mentioning on trips the route would have covered directly
    const route = n2.routes[r120];
    assert.ok(n2.routeLinks(route, coffman, stPaul));
    assert.ok(!n2.routeLinks(route, coffman, downtownMarquette));
    assert.ok(!n2.routeLinks(route, coffman, { lat: coffman.lat + 0.001, lon: coffman.lon }), 'close enough to walk');
    console.log('break-notice tests passed');
  }
  // Trip links survive any place name, read back the way the app does
  for (const name of ['Comstock Hall', '50% Off Books', '100%', '%20 & Co', 'A, B + C #4 = D?', 'Café %E9']) {
    const hash = `from=${fmtPt({ lat: 44.97237, lon: -93.23685, name })}&to=${fmtPt(stPaul)}`;
    assert.deepEqual(parsePt(new URLSearchParams(hash).get('from')), { lat: 44.97237, lon: -93.23685, name });
  }
  assert.equal(parsePt('nonsense'), null);

  // "Tomorrow" means the day after today, whatever date was searched
  {
    const at = (date, h) => ({ date, depart: hm(h) });
    assert.equal(dayLabel(at('20260928', 9), '20260928'), '');
    assert.equal(dayLabel(at('20260928', 24.5), '20260928'), 'Tomorrow');
    assert.equal(dayLabel(at('20261005', 24.5), '20260928'), 'Tue, Oct 6', 'future search running past midnight');
    assert.equal(dayLabel(at('20261005', 9), '20260928'), '');
    assert.equal(dayLabel(at('20260929', -0.5), '20260928'), 'Today', 'arrive just after midnight, leave tonight');
    assert.equal(dayLabel(at('20260930', -0.5), '20260928'), 'Tomorrow');
    assert.equal(dayLabel(at('20261005', -0.5), '20260928'), 'Sun, Oct 4');
  }
  console.log('trip link and day label tests passed');
  console.log('\nfixture tests passed');
} else {
  // Smoke tests on the real feed: next weekday at 8:00 AM and a Saturday evening.
  let date = nowChicago().date;
  while (weekday(date) > 4 || !net.hasService(date)) date = addDays(date, 1);
  let sat = date;
  while (weekday(sat) !== 5) sat = addDays(sat, 1);
  const places = {
    'Coffman Union': coffman,
    'Target Field': { lat: 44.9817, lon: -93.2776, name: 'Target Field' },
    'St Paul Student Center': stPaul,
    'Pioneer Hall area': { lat: 44.9706, lon: -93.2305, name: 'Pioneer Hall area' },
    'MSP Airport Terminal 1': { lat: 44.8808, lon: -93.2050, name: 'MSP Terminal 1' },
    'Mall of America': { lat: 44.8549, lon: -93.2422, name: 'Mall of America' },
    'Dinkytown': dinkytown,
    'Union Depot St Paul': { lat: 44.9480, lon: -93.0860, name: 'Union Depot' },
  };
  const pairs = [
    ['Coffman Union', 'Target Field'], ['Dinkytown', 'St Paul Student Center'],
    ['Pioneer Hall area', 'MSP Airport Terminal 1'], ['St Paul Student Center', 'Mall of America'],
    ['Coffman Union', 'Union Depot St Paul'],
  ];
  let worst = 0, failures = 0;
  for (const [a, b] of pairs) {
    for (const [d, secs, m] of [[date, hm(8), 'depart'], [date, hm(17, 30), 'arrive'], [sat, hm(21), 'depart']]) {
      const q = { from: places[a], to: places[b], date: d, secs, mode: m };
      const { res, ms } = run(`${a} -> ${b}`, q);
      worst = Math.max(worst, ms);
      if (!res.itineraries.length) { failures++; console.log('  !! no itinerary'); }
      for (const it of res.itineraries) checkItinerary(it, q);
    }
  }
  console.log(`\nsmoke: slowest plan ${worst} ms, ${failures} queries without results`);
  if (failures > 2) process.exit(1);
}
