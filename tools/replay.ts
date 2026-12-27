/**
 * Runs the balancer against recorded readings, next to what really happened.
 *   node tools/replay.ts readings.csv total=sensor.a:kW car=sensor.b:W volts=sensor.c peak=sensor.d:kW night=sensor.e=0002
 * The file has the columns of a Home Assistant export: entity_id,state,last_changed. Only total and car are required.
 * rules='{"limits":[...],"hours":[...]}' replays other rules than the peak of the month by quarter: see src/server/balance.ts.
 * only='^new' runs some of the variants, so that several can run at once. Others: limit=<what the charger was told, in A>,
 * phases=1|3, max=16, floor=2500, feed=<delay of the meter in s>.
 */
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { Balancer, type Car, type Limit, type Rules } from '../src/server/balance.ts';

const Q = 900;
export interface Tick { house: Float64Array; car: Float64Array; volts: Float64Array; night: Uint8Array; valid: Uint8Array; peak0: number; start: number; limit: Float64Array | null }
export interface Result { name: string; kwh: number; changes: number; pauses: number; over_s: number; quarters: number; worst: number; peaks: Map<string, number> }

const local = new Intl.DateTimeFormat('en-CA', { timeZone: process.env.TZ_HOME ?? 'Europe/Brussels', year: 'numeric', month: '2-digit' });
/** Follows a car that takes `share` of its limit, 3 seconds after each change. `control` gets a view of each second and returns a new limit or null. */
export function simulate(name: string, d: Tick, share: number, control: ((s: number, total: number, car: number, peak: number) => number | null) | null, floor: number): Result {
  const r: Result = { name, kwh: 0, changes: 0, pauses: 0, over_s: 0, quarters: 0, worst: 0, peaks: new Map() };
  let told = 0, takes = 0, at = -9, ws = 0, cs = 0, n = 0, month = local.format(d.start * 1000), peak = d.peak0, before = -1;
  const wanted = windows(d);
  for (let s = 0; s < d.house.length; s++) {
    if ((d.start + s) % Q === 0) {
      if (n > Q * 0.9 && ws / n > (r.peaks.get(month) ?? 0)) r.peaks.set(month, ws / n);
      // A quarter counts against the car when the home alone would have stayed within the budget.
      const limit = Math.max(floor, peak), avg = ws / n, own = (ws - cs) / n;
      if (n > Q * 0.9 && avg > limit + 1 && cs / n > 50) { r.quarters++; r.worst = Math.max(r.worst, avg - Math.max(limit, own)); }
      if (n > Q * 0.9) peak = Math.max(peak, ws / n);
      const m = local.format((d.start + s) * 1000); if (m !== month) { month = m; peak = 0; }
      ws = 0; cs = 0; n = 0;
    }
    if (!d.valid[s]) continue;
    if (s - at >= 3) takes = told;
    const car = control ? (wanted[s] ? takes * d.volts[s]! * share : 0) : d.car[s]!, total = d.house[s]! + car;
    ws += Math.max(0, total); cs += car; n++;
    if (wanted[s]) { r.kwh += car / 3.6e6; if (car > 200 && total > Math.max(floor, peak)) r.over_s++; }
    if (control) {
      const next = control(s, total, car, peak);
      if (next !== null && next !== told) { if (!next) r.pauses++; r.changes++; told = next; at = s; }
    } else if (d.limit && wanted[s] && d.limit[s] !== before) { if (before >= 0) { r.changes++; } before = d.limit[s]!; }
    if (!control && wanted[s] && s && d.car[s - 1]! > 200 && car <= 200) r.pauses++;
  }
  return r;
}
/** The car wanted power from its first to its last draw in each stretch of allowed hours. Its real battery is not in the data. */
const cache = new WeakMap<Tick, Uint8Array>();
export function windows(d: Tick) {
  let w = cache.get(d); if (w) return w;
  w = new Uint8Array(d.house.length); let first = -1, last = -1;
  const close = () => { if (first >= 0) w!.fill(1, first, last + 1); first = last = -1; };
  for (let s = 0; s < w.length; s++) { if (d.car[s]! > 200) { if (last >= 0 && s - last > 6 * 3600) close(); if (first < 0) first = s; last = s; } else if (!d.night[s] && s && d.night[s - 1]) close(); }
  close(); cache.set(d, w); return w;
}

/** The new balancer. It sees the meter `feed` seconds late, and the car only every `every` seconds and shortly after a change. */
export function balancer(d: Tick, { phases = 1, max_a = 16, share, ...rules }: Partial<Rules> & Partial<Pick<Car, 'phases' | 'max_a' | 'share'>>, feed = 2, every = 60, orders?: (t: number) => Limit[]) {
  const b = new Balancer(rules), late: number[] = []; let car: number | null = null, carAt = 0, changed = -99;
  return (s: number, total: number, now: number, peak: number) => {
    late.push(total); const seen = late.length > feed ? late.shift()! : late[0]!, t = (d.start + s) * 1000;
    if ((d.start + s) % every === 0 || s - changed === b.rules.settle_s) { car = now; carAt = t; }
    const [x] = b.step({ t, total_w: seen, meter_t: t - feed * 1000, peak_w: peak, volts: d.volts[s]!, orders: orders?.(t), cars: [{ id: 1, phases, max_a, share, w: car, at: carAt, allowed: !!d.night[s] }] });
    if (x) changed = s;
    return x ? x.limit : null;
  };
}
/** The rules of the owner's automations: follow the room at once, stop after 15 s below 6 A, start after 10 minutes above it. */
export function automation(d: Tick, floor: number) {
  let on = false, set = 0, low = 0, high = 0, amps = 0, same = 0, was = 0;
  return (s: number, total: number, car: number, peak: number) => {
    const house = total - car, a = Math.max(0, Math.trunc((Math.max(floor, peak) - (house > 0 ? house : Math.max(floor, peak))) / d.volts[s]!));
    same = a === amps ? same + 1 : 0; amps = a; low = a < 6 ? low + 1 : 0; high = a > 6 ? high + 1 : 0;
    if (same === 1 && a > 6) set = a;
    const night = d.night[s]!, began = night && !was; was = night;
    if (on && (!night || (low === 15 && total > peak))) on = false; else if (!on && night && (began || high === 600)) on = true;
    return on ? Math.max(6, set) : 0;
  };
}

export async function load(file: string, roles: Record<string, string>): Promise<Tick> {
  const want = new Map<string, { role: string; scale: number }>();
  for (const role of ['total', 'car', 'volts', 'peak', 'limit', 'night']) { const v = roles[role]; if (v) { const [id, unit] = v.split(/[:=]/); want.set(id!, { role, scale: unit === 'kW' ? 1000 : 1 }); } }
  const rows: Record<string, [number, number][]> = {}, night = roles.night?.split('=')[1];
  for await (const line of createInterface({ input: createReadStream(file) })) {
    const [id, state, at] = line.split(',').map((x) => x.trim().replace(/^"|"$/g, '')), w = want.get(id!); if (!w || !at) continue;
    const t = /^\d+(\.\d+)?$/.test(at) ? Number(at) : Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(at) ? at : at.replace(' ', 'T') + 'Z') / 1000;
    const v = w.role === 'night' ? Number(state === night) : state === '' ? NaN : Number(state) * w.scale; // unknown and unavailable are NaN: a gap
    if (Number.isFinite(t)) (rows[w.role] ??= []).push([t, v]);
  }
  for (const k of ['total', 'car']) if (!rows[k]?.length) throw new Error(`No readings of "${k}" (${roles[k] ?? 'not given'}) in ${file}`);
  for (const k in rows) rows[k]!.sort((a, b) => a[0] - b[0]);
  const start = Math.ceil(Math.max(rows.total![0]![0], rows.car![0]![0])), end = Math.floor(rows.total!.at(-1)![0]), n = end - start + 1;
  // A home always moves a little: more than 5 minutes without a new total is a gap, not a steady load. Others are sent on change only.
  const fill = (r: [number, number][] | undefined, other: number, max = Infinity) => { const o = new Float64Array(n).fill(other); if (r) for (let s = 0, j = 0; s < n; s++) { while (j + 1 < r.length && r[j + 1]![0] <= start + s) j++; if (r[j]![0] <= start + s) o[s] = start + s - r[j]![0] > max ? NaN : r[j]![1]; } return o; };
  const total = fill(rows.total, NaN, 300), car = fill(rows.car, NaN), volts = fill(rows.volts, 230), at = fill(rows.night, 1), peaks = fill(rows.peak, 0);
  // The two meters do not report at the same moment. The right shift is the one that leaves the calmest home.
  let shift = 0, best = Infinity;
  for (let k = -20; k <= 20; k++) { let sum = 0, c = 0; for (let s = 21; s < n - 21; s++) { const x = total[s]! - car[s + k]! - (total[s - 1]! - car[s + k - 1]!); if (car[s]! !== car[s - 1]! || total[s] !== total[s - 1]) if (x === x) { sum += Math.min(Math.abs(x), 3000); c++; } } if (c && sum / c < best - 1e-9) { best = sum / c; shift = k; } }
  const house = new Float64Array(n), moved = new Float64Array(n), valid = new Uint8Array(n); let negative = 0, ok = 0;
  for (let s = 0; s < n; s++) { const c = car[Math.min(n - 1, Math.max(0, s + shift))]!, h = total[s]! - c; moved[s] = c; if (h === h) { valid[s] = 1; ok++; if (h < -100) negative++; house[s] = Math.max(0, h); } if (!(volts[s]! > 100)) volts[s] = 230; }
  console.log(`${(n / 86400).toFixed(1)} days, ${(100 * ok / n).toFixed(1)}% usable, total every ${(n / rows.total!.length).toFixed(1)} s, car every ${(n / rows.car!.length).toFixed(1)} s, shift ${shift} s, car above total ${(100 * negative / Math.max(1, ok)).toFixed(1)}% of the time`);
  return { house, car: moved.map((x) => (x === x ? x : 0)), volts, night: Uint8Array.from(at, (x) => (x === 1 ? 1 : 0)), valid, peak0: peaks.find((x) => x > 0) ?? 0, start, limit: rows.limit ? fill(rows.limit, 0) : null };
}

if (import.meta.main) {
  const [file, ...args] = process.argv.slice(2), o = Object.fromEntries(args.map((a) => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]));
  if (!file) { console.log('Usage: node tools/replay.ts readings.csv total=sensor.a:kW car=sensor.b:W ...'); process.exit(2); }
  const d = await load(file, o), floor = Number(o.floor ?? 2500), feed = Number(o.feed ?? 2), peak = (minutes: 0 | 15): Limit[] => [{ w: floor, peak: true, minutes }], base: Parameters<typeof balancer>[1] = { limits: peak(15), timezone: process.env.TZ_HOME ?? 'Europe/Brussels', ...(o.rules ? JSON.parse(o.rules) : {}), phases: o.phases === '3' ? 3 as const : 1 as const, max_a: Number(o.max ?? 16) }, share = Number(o.share ?? 0.945);
  const news = (name: string, rules: Parameters<typeof balancer>[1], every = 60) => simulate(name, d, share, balancer(d, { ...base, ...rules }, feed, every), floor);
  const all: [string, (name: string) => Result][] = [['recorded', (n) => simulate(n, d, share, null, floor)], ...(base!.phases === 1 ? [['automation, simulated', (n: string) => simulate(n, d, share, automation(d, floor), floor)] as [string, (n: string) => Result]] : []),
    ['new', (n) => news(n, {})], ['new, car every 10 min', (n) => news(n, {}, 600)], ['new, share of 70%', (n) => news(n, { share: 0.7 })], ['new, share of 130%', (n) => news(n, { share: 1.3 })], ['new, no margin', (n) => news(n, { margin_w: 0 })], ['new, by the moment', (n) => news(n, { limits: peak(0), margin_w: 0, settle_s: 10, raise_s: 10 })],
    ['new, by the moment, slow', (n) => news(n, { limits: peak(0), margin_w: 0 })]];
  const out = all.filter(([n]) => !o.only || new RegExp(o.only).test(n)).map(([n, run]) => run(n));
  const months = [...new Set(out.flatMap((r) => [...r.peaks.keys()]))].sort();
  console.table(Object.fromEntries(out.map((r) => [r.name, { 'car kWh': +r.kwh.toFixed(1), changes: r.name === 'recorded' && !d.limit ? '?' : r.changes, pauses: r.pauses, 'min above budget': +(r.over_s / 60).toFixed(1), 'quarters above by car': r.quarters, 'worst W': Math.round(r.worst), ...Object.fromEntries(months.map((m) => [`peak ${m} kW`, +((r.peaks.get(m) ?? 0) / 1000).toFixed(2)])) }])));
}
