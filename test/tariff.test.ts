import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.DATABASE_URL ??= 'postgres://x/x'; process.env.APP_SECRET ??= 'x'.repeat(40);
const { computeCost, validateTariff } = await import('../src/server/tariff.ts');
const { timeline } = await import('../src/server/ocpp/sessions.ts');
const { totpAt, checkTotp } = await import('../src/server/crypto.ts');
const { parseTime, readMeterValues } = await import('../src/server/ocpp/meter.ts');
const { isPrivate } = await import('../src/server/ocpp/gateway.ts');

const T0 = Date.UTC(2026, 5, 1, 10, 0); // Monday 12:00 in Paris
const H = 3600_000;
const t = (elements: any[], extra = {}) => validateTariff({ elements, ...extra });
const c = (type: string, price: number, o = {}) => ({ type, price, step_size: 1, ...o });
const pts = (...p: [number, number, boolean?][]) => p.map(([h, kwh, idle]) => ({ t: T0 + h * H, wh: kwh * 1000, idle: idle ?? false }));
const cost = (tariff: any, points: any, tz = 'Europe/Paris') => computeCost(tariff, points, tz);

test('flat, energy, time and idle prices add up', () => {
  const r = cost(t([{ price_components: [c('FLAT', 1), c('ENERGY', 0.3), c('TIME', 2), c('PARKING_TIME', 6)] }]), pts([0, 0], [2, 20, true], [2.5, 20]));
  assert.equal(r.excl_vat, 1 + 6 + 4 + 3);
  assert.equal(r.charging_s, 7200); assert.equal(r.idle_s, 1800);
});
test('VAT is applied per component', () => {
  const r = cost(t([{ price_components: [c('ENERGY', 0.5, { vat: 20 }), c('FLAT', 1, { vat: 10 })] }]), pts([0, 0], [1, 10]));
  assert.deepEqual([r.excl_vat, r.vat, r.incl_vat], [6, 1.1, 7.1]);
});
test('time-of-day restrictions split a session at the local time', () => {
  const tariff = t([{ price_components: [c('ENERGY', 1)], restrictions: { start_time: '13:00', end_time: '14:00' } }, { price_components: [c('ENERGY', 0.1)] }]);
  assert.equal(cost(tariff, pts([0, 0], [4, 40])).excl_vat, 10 + 3); // 13:00-14:00 local is 1 h of 4
  assert.equal(cost(tariff, pts([0, 0], [4, 40]), 'UTC').excl_vat, 10 + 3); // 10-14 UTC also contains it
  assert.equal(cost(tariff, pts([2, 0], [4, 40]), 'Europe/Paris').excl_vat, 4); // 14:00-16:00 local
});
test('overnight windows and weekdays', () => {
  const night = t([{ price_components: [c('ENERGY', 0.1)], restrictions: { start_time: '22:00', end_time: '06:00' } }, { price_components: [c('ENERGY', 1)] }]);
  const from = (h: number, d: number, kwh: number) => [{ t: T0 + h * H, wh: 0, idle: false }, { t: T0 + (h + d) * H, wh: kwh * 1000, idle: false }];
  assert.equal(cost(night, from(9, 2, 20)).excl_vat, 10 + 1); // 21:00-23:00
  assert.equal(cost(night, from(17, 2, 20)).excl_vat, 1 + 10); // 05:00-07:00
  const sunday = t([{ price_components: [c('ENERGY', 9)], restrictions: { day_of_week: ['SUNDAY'] } }, { price_components: [c('ENERGY', 1)] }]);
  assert.equal(cost(sunday, from(-13, 2, 20)).excl_vat, 90 + 10); // 23:00 Sunday to 01:00 Monday
});
test('daylight saving change does not lose or double an hour', () => {
  const s = Date.UTC(2026, 9, 24, 23, 0); // 01:00 in Paris; clocks go back at 03:00
  const r = cost(t([{ price_components: [c('TIME', 1)], restrictions: { start_time: '02:00', end_time: '03:00' } }]), [{ t: s, wh: 0, idle: false }, { t: s + 4 * H, wh: 1, idle: false }]);
  assert.equal(r.excl_vat, 2);
});
test('energy and duration thresholds', () => {
  const tiers = t([{ price_components: [c('ENERGY', 0.5)], restrictions: { max_kwh: 10 } }, { price_components: [c('ENERGY', 0.2)] }]);
  assert.equal(cost(tiers, pts([0, 0], [1, 30])).excl_vat, 5 + 4);
  const free = t([{ price_components: [c('PARKING_TIME', 0)], restrictions: { max_duration: 5400 } }, { price_components: [c('PARKING_TIME', 10)] }]);
  assert.equal(cost(free, pts([0, 0], [1, 5, true], [2, 5])).excl_vat, 5);
});
test('step size rounds the total up once', () => {
  const kwh = t([{ price_components: [c('ENERGY', 1, { step_size: 1000 })] }]);
  assert.equal(cost(kwh, pts([0, 0], [1, 4.2], [2, 7.1])).excl_vat, 8);
  assert.equal(cost(kwh, pts([0, 0], [1, 7])).excl_vat, 7);
  assert.equal(cost(t([{ price_components: [c('TIME', 6, { step_size: 600 })] }]), pts([0, 0], [0.51, 1])).excl_vat, 4);
});
test('minimum and maximum price', () => {
  const e = [{ price_components: [c('ENERGY', 0.5, { vat: 20 })] }];
  assert.deepEqual([cost(t(e, { min_price: { excl_vat: 5 } }), pts([0, 0], [1, 2]))].map((r) => [r.excl_vat, r.incl_vat])[0], [5, 6]);
  assert.equal(cost(t(e, { max_price: { excl_vat: 5 } }), pts([0, 0], [1, 40])).incl_vat, 6);
  assert.equal(cost(t(e, { min_price: { excl_vat: 5 } }), pts([0, 0], [1, 0])).excl_vat, 5);
});
test('a session without energy or duration costs only the flat fee', () => {
  assert.equal(cost(t([{ price_components: [c('FLAT', 1.5), c('ENERGY', 3)] }]), pts([0, 0], [0, 0])).excl_vat, 1.5);
});
test('invalid tariffs are refused', () => {
  for (const bad of [null, {}, { elements: [] }, { elements: [{ price_components: [] }] }, { elements: [{ price_components: [c('ENERGY', -1)] }] }, { elements: [{ price_components: [c('WATER', 1)] }] },
    { elements: [{ price_components: [c('ENERGY', Number.NaN)] }] }, { elements: [{ price_components: [c('ENERGY', 1)], restrictions: { start_time: '25:00' } }] },
    { elements: [{ price_components: [c('ENERGY', 1)], restrictions: { min_current: 5 } }] }, { elements: [{ price_components: [c('ENERGY', 1), c('ENERGY', 2)] }] }]) assert.throws(() => validateTariff(bad));
});
test('malformed times, dates and bounds are refused', () => {
  const p = { price_components: [c('ENERGY', 1)] };
  for (const restrictions of [{ start_time: ['12:00'] }, { end_date: ['2026-01-01'] }, { start_date: '2026-13-01' }]) assert.throws(() => validateTariff({ elements: [{ ...p, restrictions }] }), JSON.stringify(restrictions));
  for (const extra of [{ max_price: { excl_vat: 0 } }, { max_price: 5 }, { min_price: { incl_vat: 5 } }, { min_price: { excl_vat: '5' } }, { min_price: { excl_vat: 6 }, max_price: { excl_vat: 5 } }]) assert.throws(() => t([p], extra), JSON.stringify(extra));
  assert.ok(t([p], { min_price: { excl_vat: 0 }, max_price: null }));
});
test('timeline: status changes decide what is idle', () => {
  const at = (h: number) => new Date(T0 + h * H);
  const p = timeline({ started_at: at(0), meter_start: 1000 }, [{ ts: at(0), wh: null, status: 'Charging' }, { ts: at(1), wh: 6000, status: null }, { ts: at(2), wh: null, status: 'SuspendedEV' }, { ts: at(3), wh: 11000, status: null }], at(4), 11000);
  const r = computeCost(t([{ price_components: [c('ENERGY', 1), c('TIME', 1), c('PARKING_TIME', 1)] }]), p, 'UTC');
  assert.deepEqual([r.charging_s, r.idle_s], [7200, 7200]);
  assert.equal(p.find((x) => x.idle)!.wh, 10000); // all energy was delivered before the car paused
});
test('timeline: without statuses, no energy means idle, and wild samples are ignored', () => {
  const at = (h: number) => new Date(T0 + h * H);
  const p = timeline({ started_at: at(0), meter_start: 0 }, [{ ts: at(1), wh: 5000, status: null }, { ts: at(2), wh: 5000, status: null }, { ts: at(-9), wh: 99999, status: null }, { ts: at(2.5), wh: 10, status: null }], at(3), 5000);
  const r = computeCost(t([{ price_components: [c('PARKING_TIME', 1)] }]), p, 'UTC');
  assert.deepEqual([r.charging_s, r.idle_s], [3600, 7200]);
});
test('TOTP matches RFC 6238 and codes work once', () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.equal(totpAt(secret, Math.floor(59 / 30)), '287082');
  assert.equal(totpAt(secret, Math.floor(1111111109 / 30)), '081804');
  const now = 1111111109_000, step = checkTotp(secret, '081 804', 0, now)!;
  assert.ok(step); assert.equal(checkTotp(secret, '081804', step, now), null);
});
test('timestamps', () => {
  const now = Date.UTC(2026, 11, 1);
  assert.equal(parseTime('2026-11-30T10:00:00', now)?.toISOString(), '2026-11-30T10:00:00.000Z');
  assert.equal(parseTime('2026-11-30T10:00:00+02:00', now)?.toISOString(), '2026-11-30T08:00:00.000Z');
  for (const bad of ['1970-01-01T00:00:00Z', '2030-01-01T00:00:00Z', 'garbage', '', null, 5]) assert.equal(parseTime(bad, now), null);
});
test('meter values: units, phases, defaults and rubbish', () => {
  const r = (...sampledValue: any[]) => readMeterValues([{ timestamp: 'x', sampledValue }])[0]!;
  assert.equal(r({ value: '1234' }).wh, 1234);
  assert.equal(r({ value: '1.5', unit: 'kWh', measurand: 'Energy.Active.Import.Register' }).wh, 1500);
  assert.equal(r({ value: '100', phase: 'L1' }, { value: '200', phase: 'L2' }).wh, 300);
  assert.equal(r({ value: '100', phase: 'L1' }, { value: '350' }).wh, 350);
  assert.equal(r({ value: '7.4', unit: 'kW', measurand: 'Power.Active.Import' }).power, 7400);
  assert.equal(r({ value: 'deadbeef', format: 'SignedData' }, { value: 'abc' }, null).wh, null);
  assert.equal(r({ value: '55', measurand: 'SoC', unit: 'Percent' }).soc, 55);
  const flow = r({ value: '10.1', measurand: 'Current.Import', phase: 'L1' }, { value: '9', measurand: 'Current.Import', phase: 'L2-N' }, { value: '16', measurand: 'Current.Offered', phase: 'L1' }, { value: '16', measurand: 'Current.Offered', phase: 'L2' });
  assert.deepEqual([flow.currents, flow.offered], [[10.1, 9, null], 16]); assert.equal(r({ value: '1' }).currents, null);
  assert.deepEqual(readMeterValues('nope'), []);
});
test('private addresses are recognised', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.18.0.2', '192.168.1.1', '169.254.169.254', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:172.18.0.2', '0.0.0.0']) assert.ok(isPrivate(ip), ip);
  for (const ip of ['8.8.8.8', '130.110.248.36', '2606:4700::1111']) assert.ok(!isPrivate(ip), ip);
});

test('meter values per phase: current, power and voltage', () => {
  const r = (...sampledValue: any[]) => readMeterValues([{ timestamp: 'x', sampledValue }])[0]!, v = (measurand: string, value: string, phase?: string, unit?: string) => ({ measurand, value, phase, unit });
  const a = r(v('Current.Import', '10.5', 'L1'), v('Current.Import', '0', 'L2'), v('Power.Active.Import', '2.4', 'L1-N', 'kW'), v('Power.Active.Import', '2400'), v('Voltage', '229', 'L1-N'), v('Voltage', '231', 'L2-N'), v('Voltage', '400', 'L1-L2'));
  assert.deepEqual([a.currents, a.powers, a.volts, a.power], [[10.5, 0, null], [2400, null, null], [229, 231, null], 2400]);
  const b = r(v('Current.Import', '16'), v('Voltage', '230'), v('Power.Active.Import', '3680')); assert.deepEqual([b.currents, b.powers, b.volts], [[16, null, null], null, [230, null, null]]);
  const c = r({ value: '5' }); assert.deepEqual([c.currents, c.powers, c.volts], [null, null, null]);
});

test('a minimum or maximum carries the VAT of the tariff, and the lines add up', () => {
  const e = (vat: number, ...more: any[]) => [{ price_components: [c('ENERGY', 0.3, { vat }), ...more] }], adds = (r: any) => assert.equal(Math.round(r.lines.reduce((s: number, l: any) => s + l.amount, 0) * 100) / 100, r.excl_vat);
  for (const kwh of [0, 0.05, 0.1, 0.2, 1]) { const r = cost(t(e(20), { min_price: { excl_vat: 1 } }), pts([0, 0], [1, kwh])); assert.deepEqual([r.excl_vat, r.vat, r.incl_vat], [1, 0.2, 1.2], String(kwh)); adds(r); assert.equal(r.lines.at(-1)!.type, 'MINIMUM'); }
  const max = cost(t(e(20), { max_price: { excl_vat: 5 } }), pts([0, 0], [1, 40])); assert.deepEqual([max.excl_vat, max.incl_vat], [5, 6]); adds(max);
  const mixed = cost(t(e(20, c('FLAT', 0.3, { vat: 0 })), { min_price: { excl_vat: 10 } }), pts([0, 0], [1, 1])); assert.deepEqual([mixed.excl_vat, mixed.incl_vat], [10, 11]); adds(mixed);
});

test('timeline: a fault is not charging time, and neither is a long time without energy', () => {
  const at = (h: number) => new Date(T0 + h * H), on = (status: string, h: number) => ({ ts: at(h), wh: null, status }), wh = (v: number, h: number) => ({ ts: at(h), wh: v, status: null });
  const time = (rows: any[], end: number, endWh: number) => { const r = computeCost(t([{ price_components: [c('TIME', 6), c('PARKING_TIME', 1)] }]), timeline({ started_at: at(0), meter_start: 0 }, rows, at(end), endWh), 'UTC'); return [r.charging_s / 3600, r.idle_s / 3600]; };
  assert.deepEqual(time([on('Charging', 0), wh(7000, 1), on('Faulted', 1)], 3, 7000), [1, 2]);
  assert.deepEqual(time([on('Charging', 0), wh(7000, 1), on('Unavailable', 1), on('Charging', 2), wh(14_000, 3)], 3, 14_000), [2, 1]);
  assert.deepEqual(time([on('Preparing', 0), wh(7000, 1)], 1, 7000), [1, 0]); // never says that it charges
  assert.deepEqual(time([on('Charging', 0), wh(7000, 1), wh(7000, 3)], 3, 7000), [1, 2]); // says so, but nothing flows
  assert.deepEqual(time([on('Charging', 0), wh(7000, 1), wh(7000, 1.1), wh(8000, 2)], 2, 8000), [2, 0]); // a short dip
});
