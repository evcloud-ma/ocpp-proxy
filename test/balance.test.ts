import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Balancer, clock, type Limit, type Rules } from '../src/server/balance.ts';

const moment = (w = 2500): Limit => ({ w, peak: true, minutes: 0 }), quarter = (w = 2500): Limit => ({ w, peak: true, minutes: 15 });
const T0 = Date.UTC(2026, 11, 1, 1, 0);
/** Runs a home with a car that follows its limit after 3 s. `house` gives the other load in W at a second, `meter` false when the meter is silent. */
function home({ phases = 1, max_a = 16, ...rules }: Partial<Rules> & { phases?: 1 | 3; max_a?: number }, seconds: number, house: (s: number) => number, o: { limit?: number; peak?: number; meter?: (s: number) => boolean; allowed?: (s: number) => boolean; orders?: (s: number) => Limit[]; takes?: number; carEvery?: number; share?: number } = {}) {
  const b = new Balancer({ limits: [moment()], margin_w: 0, settle_s: 10, raise_s: 0, ...rules }), log: [number, number, string][] = [], quarters: number[] = [];
  let told = o.limit ?? 0, takes = told, at = -9, seen = 0, meterAt = T0, carW: number | null = null, carAt = 0, ws = 0;
  for (let s = 0; s < seconds; s++) {
    if (s && s % 900 === 0) { quarters.push(ws / 900); ws = 0; }
    if (s - at >= 3) takes = told;
    const t = T0 + s * 1000, car = Math.min(takes, o.takes ?? 99) * 230 * phases, total = house(s) + car; ws += Math.max(0, total);
    if (o.meter?.(s) ?? true) { seen = total; meterAt = t; }
    if (s % (o.carEvery ?? 600) === 0) { carW = car; carAt = t; }
    const [d] = b.step({ t, total_w: seen, meter_t: meterAt, peak_w: o.peak ?? 0, volts: 230, orders: o.orders?.(s), cars: [{ id: 1, phases, max_a, share: o.share, w: carW, at: carAt, limit: o.limit, allowed: o.allowed?.(s) ?? true }] });
    if (d) { told = d.limit; at = s; log.push([s, d.limit, d.reason]); }
  }
  return { log, quarters, b };
}

test('charging starts after ten minutes of room, with what the home leaves', () => {
  assert.deepEqual(home({}, 900, () => 400).log, [[600, 9, 'start']]); // (2500 - 400) / 230
  assert.deepEqual(home({}, 900, () => 400, { peak: 4000 }).log, [[600, 15, 'start']]); // a peak that is there already may be used again
  assert.deepEqual(home({ limits: [moment(), { w: 3000, minutes: 0 }] }, 900, () => 400, { peak: 4000 }).log, [[600, 11, 'start']]);
  assert.deepEqual(home({}, 900, (s) => (s === 599 ? 2400 : 400)).log, []); // the ten minutes begin again
});
test('the current goes down at once, and up only after the room has been there', () => {
  const { log } = home({ raise_s: 30 }, 300, (s) => (s >= 60 && s < 120 ? 900 : 400), { limit: 9 });
  assert.deepEqual(log, [[60, 6, 'busy'], [150, 9, 'room']]);
});
test('exactly the lowest current is used, not skipped', () => {
  assert.deepEqual(home({}, 60, (s) => (s < 20 ? 200 : 1100), { limit: 10 }).log, [[20, 6, 'busy']]);
});
test('too little room at the end of a quarter is averaged out, earlier it pauses', () => {
  assert.deepEqual(home({ limits: [quarter()], max_a: 8 }, 900, (s) => (s >= 840 ? 1400 : 300), { limit: 8 }).log.filter((x) => x[2] === 'pause'), []);
  const long = home({ limits: [quarter()] }, 900, (s) => (s >= 300 ? 2400 : 400), { limit: 9 }); assert.equal(long.log.at(-1)![2], 'pause'); assert.ok(long.quarters.every((q) => q <= 2500));
  assert.equal(home({ max_a: 8 }, 900, (s) => (s >= 840 ? 1400 : 300), { limit: 8 }).log.find((x) => x[2] === 'pause')![0], 855);
});
test('without the meter it falls back to the safe current, and recovers', () => {
  const { log } = home({}, 400, () => 400, { limit: 9, meter: (s) => s < 50 || s > 200 });
  assert.deepEqual(log, [[110, 6, 'no-meter'], [201, 9, 'room']]);
  assert.deepEqual(home({ safe_a: 0 }, 200, () => 400, { limit: 9, meter: (s) => s < 50 }).log, [[110, 0, 'no-meter']]);
  assert.deepEqual(home({}, 900, () => 400, { meter: () => false }).log, []); // never starts blind
});
test('outside the allowed hours it pauses, and starts again by itself', () => {
  assert.deepEqual(home({}, 1500, () => 400, { limit: 9, allowed: (s) => s < 60 || s >= 300 }).log, [[60, 0, 'not-allowed'], [900, 9, 'start']]);
});
test('a car that takes less than offered does not raise the budget of the home', () => {
  const { quarters, b } = home({}, 3600, (s) => (s % 600 < 200 ? 1700 : 300), { limit: 9, takes: 7, carEvery: 60 });
  assert.ok(b.cars.get(1)!.limit <= 16); assert.ok(quarters.every((q) => q <= 2500), String(quarters));
});
test('three phases share the room, and need more of it', () => {
  assert.deepEqual(home({ phases: 3 }, 1000, () => 400).log, []); // 6 A on three phases is 4.1 kW
  assert.deepEqual(home({ phases: 3 }, 700, () => 400, { peak: 6000 }).log, [[600, 8, 'start']]);
});
test('feeding in adds room', () => { assert.deepEqual(home({}, 700, () => -1000).log, [[600, 15, 'start']]); });
test('by quarter: uses what is left of it and stays within the budget', () => {
  const load = (s: number) => (s % 900 < 300 ? 1000 : 300), one = home({ limits: [quarter()], margin_w: 50 }, 7200, load, { limit: 6 }), two = home({}, 7200, load, { limit: 6 });
  const sum = (x: number[]) => x.reduce((a, c) => a + c, 0);
  assert.ok(one.quarters.every((q) => q <= 2500), String(one.quarters)); assert.ok(sum(one.quarters) > sum(two.quarters));
});
test('by quarter: never above the hard limit, however little of the quarter is used', () => {
  const { log } = home({ limits: [quarter(), { w: 3000, minutes: 0 }] }, 900, (s) => (s < 700 ? 100 : 400), { limit: 6 });
  assert.ok(Math.max(...log.map((x) => x[1])) <= 12, JSON.stringify(log));
});
test('by the hour: a fixed step that the month\'s peak does not move', () => {
  const load = (s: number) => (s % 3600 < 900 ? 4500 : 500), { quarters } = home({ limits: [{ w: 5000, minutes: 60 }], margin_w: 50, max_a: 32 }, 7200, load, { limit: 6, peak: 9000 });
  const hour = (quarters[0]! + quarters[1]! + quarters[2]! + quarters[3]!) / 4;
  assert.ok(hour <= 5000 && hour > 4000, String(hour)); assert.ok(Math.max(...quarters) > 5000);
});
test('contracted power that differs by the hour of the day', () => {
  const day = { from: '08:00', to: '00:00' }, night = { from: '00:00', to: '08:00' }, rules = { timezone: 'Europe/Madrid', limits: [{ w: 3300, minutes: 0 as const, when: [day] }, { w: 5000, minutes: 0 as const, when: [night] }] };
  assert.deepEqual(home(rules, 5 * 3600 + 7200, () => 300, { limit: 16 }).log, [[6 * 3600, 13, 'busy']]); // it starts at 02:00 in Madrid
});
test('an order of the grid operator limits the car, whatever the home does', () => {
  const order: Limit[] = [{ w: 4200, minutes: 0, of: 'car' }], { log } = home({ limits: [{ w: 11000, minutes: 0 }], phases: 3, margin_w: 100 }, 900, () => 3000, { limit: 11, orders: (s) => (s >= 100 && s < 500 ? order : []) });
  assert.deepEqual(log, [[100, 6, 'busy'], [500, 11, 'room']]);
});
test('cheap hours alone need no limit', () => {
  const { log } = home({ limits: [], hours: [{ from: '03:00', to: '07:00' }, { from: '11:00', to: '17:00' }], timezone: 'Europe/Brussels' }, 6 * 3600, () => 9000);
  assert.deepEqual(log, [[3600 + 600, 16, 'start'], [5 * 3600, 0, 'not-allowed']]); // it starts at 02:00 in Brussels
});
test('hours past midnight belong to the day they start, and follow summer time', () => {
  const at = clock('Europe/Brussels'), friday = [{ days: [5], from: '22:00', to: '07:00' }];
  assert.deepEqual(['2026-12-04T20:59Z', '2026-12-04T21:00Z', '2026-12-05T05:59Z', '2026-12-05T06:00Z', '2026-12-04T03:00Z'].map((x) => at(Date.parse(x), friday)), [false, true, true, false, false]);
  assert.deepEqual(['2026-07-03T19:59Z', '2026-07-03T20:00Z', '2026-07-04T04:59Z', '2026-07-04T05:00Z'].map((x) => at(Date.parse(x), friday)), [false, true, true, false]);
});
test('contracted power does not wait for the last change to settle, an average does', () => {
  const load = (s: number) => (s < 100 ? 200 : s < 112 ? 700 : 1100), at = (l: Limit) => home({ limits: [l], settle_s: 30 }, 160, load, { limit: 10 }).log.map((x) => x.slice(0, 2));
  assert.deepEqual(at({ w: 2500, minutes: 0 }), [[100, 7], [112, 6]]);
  assert.deepEqual(at({ w: 2500, peak: true, minutes: 15 }).filter((x) => (x[0] as number) > 100 && (x[0] as number) < 130), []);
});

interface Sim { share?: number; phases?: 1 | 3; phase?: 1 | 2 | 3; max_a?: number; takes?: number; from?: number; until?: number; idle?: (s: number) => boolean }
/** Runs several cars on one grid. Each follows its limit after 3 s, and reports a minute after each change. */
function grid(rules: Partial<Rules>, seconds: number, house: (s: number) => number, sims: Sim[], amps?: (s: number) => number[]) {
  const b = new Balancer({ limits: [{ w: 10_000, minutes: 0 }], margin_w: 0, settle_s: 10, raise_s: 0, start_s: 60, ...rules }), log: [number, number, number, string][] = [], over: number[] = [];
  const cars = sims.map((x, k) => ({ id: k + 1, told: 0, at: -99, takes: 0, w: null as number | null, wAt: 0, wh: 0, ...x, max: x.max_a ?? 16 }));
  for (let s = 0; s < seconds; s++) {
    const t = T0 + s * 1000, here = cars.filter((c) => s >= (c.from ?? 0) && s < (c.until ?? Infinity)), l = amps?.(s) ?? [0, 0, 0]; let total = house(s);
    for (const c of here) {
      if (s - c.at >= 3) c.takes = c.told;
      const a = c.idle?.(s) ? 0 : Math.min(c.takes, sims[c.id - 1]!.takes ?? 99), w = a * 230 * (c.phases ?? 1); total += w; c.wh += w / 3600;
      for (let k = 0; k < 3; k++) if (c.phases === 3 || (c.phase ?? 1) === k + 1) l[k]! += a;
      if (s % 60 === 0 || s - c.at === 12) { c.w = w; c.wAt = t; }
    }
    if (total > 10_000 || l.some((a) => a > 25)) over.push(s);
    for (const d of b.step({ t, total_w: total, meter_t: t, amps: l, peak_w: 0, volts: 230, cars: here.map((c) => ({ id: c.id, share: c.share, phases: c.phases ?? 1, phase: c.phase, max_a: c.max, w: c.w, at: c.wAt, idle: c.idle?.(s) })) })) {
      const c = cars[d.id - 1]!; c.told = d.limit; c.at = s; log.push([s, d.id, d.limit, d.reason]);
    }
  }
  return { log, over, told: cars.map((c) => c.told), wh: cars.map((c) => Math.round(c.wh)) };
}
const room = (amps: number): Partial<Rules> => ({ limits: [{ w: amps * 230, minutes: 0 }] });

const soft = (amps: number, minutes: 0 | 15 = 0): Partial<Rules> => ({ limits: [{ w: amps * 230, minutes, peak: true }] });
test('a share holds for one charger too, and may go past a peak but not past a hard limit', () => {
  const at = (rules: Partial<Rules>) => [1, 0.7, 1.3, undefined].map((share) => grid(rules, 100, () => 0, [{ share, max_a: 32 }]).told[0]);
  assert.deepEqual(at(soft(20)), [20, 14, 26, 20]); assert.deepEqual(at(room(20)), [20, 14, 20, 20]);
  assert.deepEqual(grid(room(9), 100, () => 0, [{ share: 0.5 }]).told, [6]); // a car cannot take less
  assert.deepEqual(grid(room(5), 100, () => 0, [{ share: 0.5 }]).told, [0]);
  assert.deepEqual(grid({ limits: [] }, 100, () => 0, [{ share: 0.5 }]).told, [8]); // without a limit it is a part of its own maximum
});
test('a share of an average holds for the whole quarter', () => {
  for (const [share, amps] of [[0.7, 14], [1, 20], [1.3, 26]] as const) {
    const { wh } = grid(soft(20, 15), 8 * 900, () => 460, [{ share, max_a: 40 }]), mean = wh[0]! / (8 * 900 - 60) * 3600 / 230;
    assert.ok(Math.abs(mean - (amps * 18) / 20) < 0.7, `${share}: ${mean}`); // the home takes 2 A of the 20
  }
});
test('130% does not grow with the peak it makes, 100% may use that peak', () => {
  const run = (share: number, base: number | null, pause = false) => { // the meter reports each quarter as the new peak
    const b = new Balancer({ limits: [{ w: 2300, peak: true, minutes: 15 }], margin_w: 0, start_s: 60 }, base); let told = 0, ws = 0, peak = 0, max = 0;
    for (let s = 0; s < 40 * 900; s++) {
      if (s && s % 900 === 0) { peak = Math.max(peak, ws / 900); max = Math.max(max, ws / 900); ws = 0; }
      const w = told * 230, t = T0 + s * 1000; ws += w;
      if (pause && s % 14400 > 7200) told = 0;
      for (const d of b.step({ t, total_w: w, meter_t: t, peak_w: peak, volts: 230, cars: pause && s % 14400 > 7200 ? [] : [{ id: 1, phases: 1, max_a: 32, share, w, at: t }] })) told = d.limit;
    }
    return max / 230;
  };
  for (const pause of [false, true]) { const max = run(1.3, null, pause); assert.ok(Math.abs(max - 13) < 0.6, String(max)); }
  assert.ok(run(1, null) <= 10.1);
});
test('each charger gets its share of the available power', () => {
  const at = (rules: Partial<Rules>, ...shares: (number | undefined)[]) => grid(rules, 200, () => 0, shares.map((share) => ({ share, max_a: 40 }))).told;
  assert.deepEqual(at(soft(40), 0.5, 0.3), [20, 12]);
  assert.deepEqual(at(soft(30), 0.7, 0.3), [21, 9]);
  assert.deepEqual(at(soft(20), 0.8, 0.5), [16, 10]); // 130% together
  assert.deepEqual(at(soft(20), 1, 1, 0.5), [20, 20, 10]);
  assert.deepEqual(at(soft(12), 0.7, 0.3), [6, 6]); // the lowest current comes first
  assert.deepEqual(at(soft(30), undefined, undefined), [15, 15]); // without a share: evenly
  assert.deepEqual(at(soft(30), 0.6, undefined), [18, 12]);
  assert.deepEqual(at(room(30), 2, 1), [20, 10]); // a hard limit keeps the proportion, not the total
});
test('shares count in power, not in amps', () => { assert.deepEqual(grid(room(48), 200, () => 0, [{ phases: 3, max_a: 32 }, { max_a: 32 }]).told, [8, 24]); });
test('what one car cannot use goes to the other, up to its own share', () => {
  assert.deepEqual(grid(room(30), 600, () => 0, [{ max_a: 32, takes: 7 }, { max_a: 32 }]).told, [9, 21]);
  assert.deepEqual(grid(room(30), 600, () => 0, [{ max_a: 32, share: 0.5, takes: 7 }, { max_a: 32, share: 0.5 }]).told, [9, 15]);
  assert.deepEqual(grid(room(30), 600, () => 0, [{ max_a: 32, idle: (s) => s > 200 }, { max_a: 32 }]).told, [6, 30]);
  const later = grid(room(30), 900, () => 0, [{ max_a: 32, until: 300 }, { max_a: 32 }]); assert.equal(later.told[1], 30);
});
test('without room for all, cars take turns and the shares hold for the energy', () => {
  const { log, wh, told } = grid(room(9), 24 * 3600, () => 0, [{ share: 2 }, { share: 1 }]);
  assert.equal(told.filter((a) => a).length, 1); assert.ok(Math.abs(wh[0]! / wh[1]! - 2) < 0.25, String(wh)); assert.ok(log.filter((x) => x[3] === 'turn').length <= 48);
  for (let k = 1; k < log.length; k++) if (log[k]![3] === 'turn' && log[k]![2]) assert.deepEqual([log[k - 1]![2], log[k - 1]![0]], [0, log[k]![0]]); // the other stops first
});
test('a car that joins late does not take over for the time it was away', () => {
  const { wh } = grid(room(9), 16 * 3600, () => 0, [{}, { from: 8 * 3600 }]), hour = 9 * 230;
  assert.ok(Math.abs(wh[1]! - 4 * hour) <= hour * 1.1, String(wh));
});
test('when the home takes the room, one car pauses and the other goes on', () => {
  const { log, told } = grid(room(16), 400, (s) => (s < 200 ? 0 : 7 * 230), [{ share: 2 }, { share: 1 }]);
  assert.equal(log.filter((x) => x[2] === 0).length, 1); assert.deepEqual([...told].sort((a, b) => a - b), [0, 9]);
});
test('the fuse is kept on every phase', () => {
  const house = (s: number) => (s < 200 ? [4, 0, 10] : [4, 0, 19]), { told, log, over } = grid({ limits: [], fuse_a: 25 }, 400, () => 0, [{ phases: 3 }, { phase: 2, max_a: 32 }], house);
  assert.deepEqual(log.filter((x) => x[0] < 200).at(-1)!.slice(0, 1), [60]); assert.deepEqual(told, [6, 19]); assert.ok(over.every((s) => s < 205), String(over));
  assert.deepEqual(new Balancer({ fuse_a: 25, start_s: 0 }).step({ t: T0, total_w: 0, meter_t: T0, peak_w: 0, volts: 230, cars: [{ id: 1, phases: 1, max_a: 16, w: null, at: 0, limit: 10 }] }), [{ id: 1, limit: 6, reason: 'no-meter' }]); // it cannot tell without the phases
});
test('without the meter, the cars share the safe current', () => {
  const step = (safe_a: number) => new Balancer({ safe_a, limits: [quarter()] }).step({ t: T0 + 100_000, total_w: 0, meter_t: T0, peak_w: 0, volts: 230, cars: [1, 2].map((id) => ({ id, phases: 1 as const, max_a: 16, w: null, at: 0, limit: 10 })) }).map((d) => d.limit).sort((a, b) => a - b);
  assert.deepEqual([step(6), step(14), step(0)], [[0, 6], [7, 7], [0, 0]]);
});

test('each charger counts with the voltage of its own phase', () => {
  // 2,400 W is 10 A at 240 V, but 11 A at 210 V. Three phases use the average.
  const limit = (volts: number | (number | null)[], phases: 1 | 3, phase?: 1 | 2 | 3) => new Balancer({ limits: [{ w: phases * 2400, minutes: 0 }], margin_w: 0, start_s: 0 }).step({ t: T0, total_w: 0, meter_t: T0, peak_w: 0, volts, cars: [{ id: 1, phases, phase, max_a: 32, w: 0, at: 0 }] })[0]!.limit;
  assert.deepEqual([limit([240, 210, 240], 1, 1), limit([240, 210, 240], 1, 2), limit([240, 210, 240], 1), limit([240, 210, 240], 3), limit([240], 1, 2), limit(210, 1, 1), limit([240, null, 240], 1, 2), limit([210, null, null], 3)], [10, 11, 10, 10, 10, 11, 10, 11]);
});

test('a car or charger with a lower maximum of its own does not make the current dip at each quarter', () => {
  // The charger stops at 10 A, whatever it is told, and its reading comes in a moment after the change has settled.
  for (const own of [10, 32]) {
    const b = new Balancer({ limits: [quarter()], margin_w: 50, raise_s: 30 }), takes: number[] = [], quarters: number[] = []; let told = 10, at = -99, w = 0, carAt = 0, ws = 0;
    for (let s = 0; s < 4 * 3600; s++) {
      if (s && s % 900 === 0) { quarters.push(ws / 900); ws = 0; }
      const a = Math.min(told, own) * 0.95, car = a * 230, t = T0 + s * 1000; ws += 500 + car; if (s > 1800) takes.push(Math.min(told, own));
      if (s % 60 === 7 || s - at === 32) { w = car; carAt = t; }
      for (const d of b.step({ t, total_w: 500 + car, meter_t: t, peak_w: 2900, volts: 230, cars: [{ id: 1, phases: 1, max_a: 16, w, at: carAt, limit: 10 }] })) { told = d.limit; at = s; }
    }
    assert.ok(Math.min(...takes) >= (own === 10 ? 10 : 9), `${own} A: down to ${Math.min(...takes)} A`);
    assert.ok(Math.max(...quarters) <= 2900, `${Math.max(...quarters)} W`);
    if (own === 32) assert.ok(quarters.slice(2).every((x) => x > 2780), `uses the budget: ${quarters.map(Math.round)}`);
  }
});
