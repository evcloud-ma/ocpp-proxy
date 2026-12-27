import { config } from '../config.ts';
import { sql } from '../db.ts';
import { emit, listening } from '../events.ts';
import { notify } from '../notify.ts';
import { computeCost, type Point, type Tariff } from '../tariff.ts';
import type { Phases, Reading } from './meter.ts';

export interface Session {
  id: number; user_id: number; charger_id: number | null; charger_name: string; charger_identity: string; connector_id: number;
  tag_id: number | null; tag_name: string | null; id_tag: string; route: 'local' | 'provider'; source: string;
  tx_id: number; provider_tx_id: number | null; auth_status: string; active: boolean; started_at: Date; stopped_at: Date | null;
  meter_start: number; meter_stop: number | null; last_wh: number | null; last_sample_at: Date | null; power_w: number | null; soc: number | null;
  offered_a: number | null; currents: (number | null)[] | null;
  sample_count: number; energy_wh: number | null; reported_start: number | null; reported_stop: number | null; reviewed_at: Date | null; readings_rev: number; stop_reason: string | null; review: string[]; tariff: Tariff | null; cost: any; cost_total: number | null;
}

/** States in which nothing is charged. Others only say so on a charger that also reports when it does charge. */
const IDLE = new Set(['SuspendedEV', 'SuspendedEVSE', 'Finishing', 'Faulted', 'Unavailable']);
/** Two readings without any energy in between, this far apart, mean idle whatever the charger calls it. */
const QUIET_MS = 15 * 60_000;
interface SampleRow { ts: Date; wh: number | null; status: string | null }

/** Turns meter readings and status changes into the timeline that the tariff engine prices. */
export function timeline(s: Pick<Session, 'started_at' | 'meter_start'>, samples: SampleRow[], end: Date, endWh: number): Point[] {
  const start = s.started_at.getTime(), stop = Math.max(start, end.getTime());
  const tells = samples.some((x) => x.status === 'Charging'), hasStatus = tells || samples.some((x) => x.status && IDLE.has(x.status));
  const rows: { t: number; wh: number | null; idle: boolean }[] = [{ t: start, wh: 0, idle: false }];
  let idle = false, top = 0;
  const limit = Math.max(0, endWh - s.meter_start);
  for (const x of samples.map((x) => ({ ...x, t: Math.min(stop, Math.max(start, x.ts.getTime())) })).sort((a, b) => a.t - b.t)) {
    if (x.status && (tells || IDLE.has(x.status))) idle = x.status !== 'Charging';
    let wh: number | null = null;
    if (x.wh != null) { const d = x.wh - s.meter_start; if (d >= top && d <= limit) wh = top = d; }
    if (wh == null && !x.status) continue;
    rows.push({ t: x.t, wh, idle });
  }
  rows.push({ t: stop, wh: limit, idle });
  // Between two readings, energy flowed while charging, not while idle.
  let from = 0;
  for (let to = 1; to < rows.length; to++) {
    if (rows[to]!.wh == null) continue;
    const base = rows[from]!.wh!, delta = rows[to]!.wh! - base;
    const span = (i: number, all: boolean) => (all || !rows[i]!.idle ? rows[i + 1]!.t - rows[i]!.t : 0);
    let sum = 0;
    for (let i = from; i < to; i++) sum += span(i, false);
    const all = sum === 0;
    if (all) sum = rows[to]!.t - rows[from]!.t;
    let acc = 0;
    for (let i = from; i < to - 1; i++) { acc += span(i, all); rows[i + 1]!.wh = base + (sum ? (delta * acc) / sum : 0); }
    // Chargers that never report a status, or not each change of it: no energy between two readings means idle.
    if (delta === 0 && (!hasStatus || rows[to]!.t - rows[from]!.t >= QUIET_MS)) for (let i = from; i < to; i++) rows[i]!.idle = true;
    from = to;
  }
  return rows as Point[];
}

/** `removed`: numbers of the readings to leave out, instead of those that are marked. */
export async function priceSession(s: Session, end: Date, endWh: number, removed?: number[]) {
  if (!s.tariff || s.route !== 'local' || s.auth_status !== 'Accepted') return null;
  const samples = await sql<SampleRow[]>`select ts, case when ${removed ? sql`n <> all(${removed}::int[])` : sql`flag = 0`} then wh end wh, status from samples where session_id = ${s.id} order by ts`;
  const [u] = await sql`select timezone from users where id = ${s.user_id}`;
  return computeCost(s.tariff, timeline(s, samples, end, endWh), u!.timezone);
}

/** A stored reading as the browser gets it: number, time in ms, meter, power, battery, connector status, offered current, then current, power and voltage per phase, and whether the meter value counts (0), looks wrong (1) or was taken out (2). */
export type Sample = [n: number, t: number, wh: number | null, power: number | null, soc: number | null, status: string | null, offered: number | null, currents: Phases, powers: Phases, volts: Phases, flag: number];

/** Stores a reading under the session's next number. Counting and storing are one statement, so the numbers have no gaps. */
export async function addSample(sessionId: number, ts: Date, x: Partial<Omit<Reading, 'ts'>> & { status?: string | null; flag?: number }): Promise<Sample> {
  const { wh = null, power = null, soc = null, status = null, offered = null, currents = null, powers = null, volts = null, flag = 0 } = x, list = (v: Phases) => (v ? sql.json(v) : null);
  const [r] = await sql`with s as (update sessions set sample_count = sample_count + 1 where id = ${sessionId} returning id, sample_count)
    insert into samples (session_id, n, ts, wh, power_w, soc, status, offered_a, currents, powers, volts, flag) select id, sample_count, ${ts}::timestamptz, ${wh}::numeric, ${power}::numeric, ${soc}::numeric, ${status}::text, ${offered}::numeric, ${list(currents)}::jsonb, ${list(powers)}::jsonb, ${list(volts)}::jsonb, ${flag}::smallint from s returning n`;
  return [r!.n, ts.getTime(), wh, power, soc, status, offered, currents, powers, volts, flag];
}

/** Sends new readings, and what they change on screen, straight to the open pages. Never holds up the charger. */
export function push(s: Session, samples: Sample[]) {
  if (!listening(s.user_id)) return;
  const { id, user_id, last_wh, power_w, soc, offered_a, currents } = s, sample_count = samples.at(-1)?.[0] ?? s.sample_count;
  priceSession({ ...s }, new Date(), last_wh ?? s.meter_start)
    .then((cost) => emit(user_id, { type: 'reading', id, samples, live: { last_wh, power_w, soc, offered_a, currents, cost, sample_count } }))
    .catch((e) => { console.error('Live reading:', e); emit(user_id, { type: 'session', id }); });
}

/** The most energy in Wh that can have flowed in some time at some power, with room for inexact clocks. */
const atMost = (watts: number, ms: number) => (watts * Math.max(0, ms)) / 3600_000 + config.readingSlackWh;
/** No connector delivers more than this. */
const HARD_W = 500_000;
/** Chargers round, and do not always round the same way. */
const ROUNDING_WH = 100;

/**
 * Tells wrong meter values from good ones by what is physically possible: a meter never runs backwards, and never
 * faster than the connector can deliver or than the power that the charger reports. How usual a value is says nothing.
 */
async function judge(s: Session) {
  const [m] = await sql`select max(power_w) peak, (select ts from samples where session_id = ${s.id} and flag = 0 and wh is not null order by n desc limit 1) last from samples where session_id = ${s.id}`;
  let peak: number | null = m!.peak, last: Date = m!.last ?? s.started_at, doubt: { n: number; wh: number; ts: Date } | null = null;
  return {
    /** 'ok', 'suspect', 'noise' (not worth storing), or 'confirms' when it shows that the previous suspect was right. */
    check(r: Reading, wh: number, ts: Date, received: Date) {
      if (r.power != null && r.power <= HARD_W) peak = Math.max(peak ?? 0, r.power);
      const from = s.last_wh ?? s.meter_start, delta = wh - from;
      if (delta < 0) return wh === 0 || delta >= -ROUNDING_WH || ts < last ? 'noise' : 'suspect';
      // A charger whose clock stands still is judged by when the readings arrive.
      const ms = (ts > last ? ts : received).getTime() - last.getTime(), soft = peak === null ? HARD_W : Math.min(HARD_W, Math.max(2 * peak, 25_000));
      if (delta <= atMost(soft, ms)) return 'ok';
      if (delta > atMost(HARD_W, ms) || !doubt || wh < doubt.wh) return 'suspect';
      return wh - doubt.wh <= atMost(soft, ts.getTime() - doubt.ts.getTime()) ? 'confirms' : 'suspect';
    },
    good(ts: Date) { last = ts > last ? ts : last; doubt = null; },
    doubted(n: number, wh: number, ts: Date) { doubt = { n, wh, ts }; },
    async recall() { const [d] = await sql`select n, wh, ts from samples where session_id = ${s.id} and flag = 1 and wh >= ${s.last_wh ?? s.meter_start} order by n desc limit 1`; doubt = (d as any) ?? null; },
    get doubt() { return doubt; },
  };
}
/** Marks or unmarks the session, depending on whether any of its readings look wrong. */
async function markReadings(s: Session) {
  const [r] = await sql`update sessions set readings_rev = readings_rev + 1, review = case when exists (select 1 from samples where session_id = ${s.id} and flag = 1)
    then array_append(array_remove(review, 'readings'), 'readings') else array_remove(review, 'readings') end where id = ${s.id} returning review, readings_rev`;
  s.review = r!.review; s.readings_rev = r!.readings_rev;
  emit(s.user_id, { type: 'session', id: s.id });
}

export async function addReadings(s: Session, readings: Reading[], received: Date) {
  const added: Sample[] = [], meter = readings.some((r) => r.wh != null) ? await judge(s) : null;
  let marked = false;
  if (meter && s.review.includes('readings')) await meter.recall();
  for (const r of readings) {
    if (r.offered != null) s.offered_a = r.offered;
    if (r.currents) s.currents = r.currents;
    if (r.wh == null && r.power == null && r.soc == null && r.offered == null && !r.currents && !r.volts) continue;
    const ts = r.ts ?? received;
    // The start was reported without a meter value, so the first reading has to do.
    if (r.wh != null && !s.meter_start && !s.last_wh && s.review.includes('meter')) { s.meter_start = s.last_wh = r.wh; await sql`update sessions set meter_start = ${r.wh} where id = ${s.id}`; }
    // Some chargers send 0 while the meter restarts. That is noise, like a value that is rounded another way.
    const says = r.wh == null ? 'noise' : meter!.check(r, r.wh, ts, received), wh = says === 'noise' ? null : r.wh, flag = says === 'suspect' ? 1 : 0;
    const sample = await addSample(s.id, ts, { ...r, wh, flag });
    added.push(sample);
    if (says === 'suspect') { marked = true; meter!.doubted(sample[0], wh!, ts); }
    else if (wh != null) {
      if (says === 'confirms') { marked = true; const { n } = meter!.doubt!; await sql`update samples set flag = 0 where session_id = ${s.id} and n = ${n}`; for (const x of added) if (x[0] === n) x[10] = 0; }
      s.last_wh = wh; meter!.good(ts);
    }
    if (!s.last_sample_at || ts > s.last_sample_at) s.last_sample_at = ts;
    if (r.power != null) s.power_w = r.power;
    if (r.soc != null) s.soc = r.soc;
  }
  await sql`update sessions set last_wh = ${s.last_wh}, last_sample_at = ${s.last_sample_at}, power_w = ${s.power_w}, soc = ${s.soc}, offered_a = ${s.offered_a}, currents = ${s.currents ? sql.json(s.currents) : null} where id = ${s.id}`;
  if (marked) await markReadings(s);
  push(s, added);
  if (!s.active) emit(s.user_id, { type: 'session', id: s.id }); // late readings of an ended session
}

/**
 * The last moment at which something is known about a session whose end was never reported: its last reading or status,
 * or when its connector was free again, if the charger was connected all along. Never the moment someone looks.
 */
async function lastKnown(s: Session): Promise<Date> {
  const [r] = await sql`select max(x.ts) filter (where x.status is distinct from 'Available') last, min(x.ts) filter (where x.status = 'Available') free, (select connected_at from chargers where id = ${s.charger_id}) since from samples x where x.session_id = ${s.id}`;
  const last: Date = r!.last && r!.last > s.started_at ? r!.last : s.started_at;
  return r!.free && r!.free > last && r!.since && r!.since <= last ? r!.free : last;
}

/** Ends a session, computes energy and price, and notes anything a person should check. */
export async function closeSession(s: Session, o: { meterStop: number | null; at: Date | null; reason: string | null; review?: string[] }) {
  const review = new Set([...s.review.filter((r) => r !== 'missing-stop'), ...(o.review ?? [])]);
  const best = s.last_wh ?? s.meter_start, stop = o.meterStop;
  let stopWh = stop ?? best;
  if (stop != null) {
    const above = stop < best ? (await sql`select count(*)::int n from samples where session_id = ${s.id} and flag = 0 and wh > ${stop + ROUNDING_WH}`)[0]!.n : 0;
    // Several readings outvote the last word of the charger, but a single one does not.
    if (stop < s.meter_start || above > 1 || stop - s.meter_start > atMost(HARD_W, Date.now() - s.started_at.getTime())) { review.add('meter'); stopWh = best; }
    else if (above) { await sql`update samples set flag = 1 where session_id = ${s.id} and flag = 0 and wh > ${stop + ROUNDING_WH}`; await markReadings(s); review.add('readings'); }
  }
  let at = o.at ?? await lastKnown(s);
  if (at < s.started_at) { review.add('clock'); at = s.started_at; }
  const cost = await priceSession(s, at, stopWh);
  const [row] = await sql<Session[]>`update sessions set ${sql({
    active: false, stopped_at: at, meter_stop: stopWh, energy_wh: Math.max(0, stopWh - s.meter_start), stop_reason: o.reason, reported_stop: stop,
    review: [...review], cost: cost ? sql.json(cost as any) : null, cost_total: cost ? cost.incl_vat : null, power_w: null,
  } as any)} where id = ${s.id} returning *`;
  // The provider was told that this connector is unavailable; it now has to hear its real state.
  if (s.active && s.route === 'local') await sql`update connectors k set provider_dirty = true from chargers c where c.id = k.charger_id and c.provider_enabled and c.mask_local and k.charger_id = ${s.charger_id} and k.connector_id = ${s.connector_id}`;
  emit(s.user_id, { type: 'session', id: s.id });
  if (s.active) notify(s.user_id, 'session_stop', sessionMail(row!));
  return row!;
}

export interface Correction { remove?: number[]; meter_start?: number; meter_stop?: number }
/** What an ended session comes to when some readings are left out or other meter values are used. */
export async function correct(s: Session, c: Correction) {
  const start = c.meter_start ?? s.meter_start, stop = c.meter_stop ?? s.meter_stop ?? start;
  const energy_wh = Math.max(0, stop - start), cost = await priceSession({ ...s, meter_start: start }, s.stopped_at ?? s.started_at, stop, c.remove);
  return { meter_start: start, meter_stop: stop, energy_wh, cost: cost ?? null, cost_total: cost ? cost.incl_vat : null };
}
/** Saves the outcome of a review. Without a list, readings that look wrong stay out. */
export async function review(s: Session, c: Correction) {
  const { cost, ...sums } = await correct(s, c);
  await sql.begin(async (tx) => {
    if (c.remove) await tx`update samples set flag = case when n = any(${c.remove}::int[]) then 2 else 0 end where session_id = ${s.id}`;
    else await tx`update samples set flag = 2 where session_id = ${s.id} and flag = 1`;
    await tx`update sessions set ${tx({ ...sums, cost: cost ? sql.json(cost as any) : null, last_wh: sums.meter_stop, reviewed_at: new Date(), review: [] } as any)}, readings_rev = readings_rev + 1,
      reported_start = coalesce(reported_start, meter_start) where id = ${s.id}`;
  });
  emit(s.user_id, { type: 'session', id: s.id });
}

const who = (s: Session) => s.tag_name ?? (s.id_tag ? 'Unknown tag' : 'No tag');
export const sessionMail = (s: Session) => ({
  subject: `Session ended on ${s.charger_name}: ${((s.energy_wh ?? 0) / 1000).toFixed(2)} kWh`,
  lines: [
    `Charger: ${s.charger_name}, connector ${s.connector_id}`, `Tag: ${who(s)}`,
    `Energy: ${((s.energy_wh ?? 0) / 1000).toFixed(3)} kWh`,
    ...(s.cost ? [`Price: €${s.cost.incl_vat.toFixed(2)} incl. VAT`] : []),
    ...(s.stop_reason ? [`Stop reason: ${s.stop_reason}`] : []),
    ...(s.review.length ? ['This session needs a review: some of its data was missing or looked wrong.'] : []),
  ],
});
export const startMail = (s: Session) => ({
  subject: `Session started on ${s.charger_name}`, lines: [`Charger: ${s.charger_name}, connector ${s.connector_id}`, `Tag: ${who(s)}`, `Handled by: ${s.route === 'local' ? 'this app' : 'your provider'}`],
});
