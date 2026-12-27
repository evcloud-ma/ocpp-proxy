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
  sample_count: number; energy_wh: number | null; stop_reason: string | null; review: string[]; tariff: Tariff | null; cost: any; cost_total: number | null;
}

const IDLE = new Set(['SuspendedEV', 'SuspendedEVSE', 'Finishing']);
interface SampleRow { ts: Date; wh: number | null; status: string | null }

/** Turns meter readings and status changes into the timeline that the tariff engine prices. */
export function timeline(s: Pick<Session, 'started_at' | 'meter_start'>, samples: SampleRow[], end: Date, endWh: number): Point[] {
  const start = s.started_at.getTime(), stop = Math.max(start, end.getTime());
  const hasStatus = samples.some((x) => x.status === 'Charging' || (x.status && IDLE.has(x.status)));
  const rows: { t: number; wh: number | null; idle: boolean }[] = [{ t: start, wh: 0, idle: false }];
  let idle = false, top = 0;
  const limit = Math.max(0, endWh - s.meter_start);
  for (const x of samples.map((x) => ({ ...x, t: Math.min(stop, Math.max(start, x.ts.getTime())) })).sort((a, b) => a.t - b.t)) {
    if (x.status) idle = IDLE.has(x.status);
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
    // Chargers that never report a status: no energy between two readings means idle.
    if (!hasStatus && delta === 0) for (let i = from; i < to; i++) rows[i]!.idle = true;
    from = to;
  }
  return rows as Point[];
}

export async function priceSession(s: Session, end: Date, endWh: number) {
  if (!s.tariff || s.route !== 'local' || s.auth_status !== 'Accepted') return null;
  const samples = await sql<SampleRow[]>`select ts, wh, status from samples where session_id = ${s.id} order by ts`;
  const [u] = await sql`select timezone from users where id = ${s.user_id}`;
  return computeCost(s.tariff, timeline(s, samples, end, endWh), u!.timezone);
}

/** A stored reading as the browser gets it: number, time in ms, meter, power, battery, connector status, offered current, then current, power and voltage per phase. */
export type Sample = [n: number, t: number, wh: number | null, power: number | null, soc: number | null, status: string | null, offered: number | null, currents: Phases, powers: Phases, volts: Phases];

/** Stores a reading under the session's next number. Counting and storing are one statement, so the numbers have no gaps. */
export async function addSample(sessionId: number, ts: Date, x: Partial<Omit<Reading, 'ts'>> & { status?: string | null }): Promise<Sample> {
  const { wh = null, power = null, soc = null, status = null, offered = null, currents = null, powers = null, volts = null } = x, list = (v: Phases) => (v ? sql.json(v) : null);
  const [r] = await sql`with s as (update sessions set sample_count = sample_count + 1 where id = ${sessionId} returning id, sample_count)
    insert into samples (session_id, n, ts, wh, power_w, soc, status, offered_a, currents, powers, volts) select id, sample_count, ${ts}::timestamptz, ${wh}::numeric, ${power}::numeric, ${soc}::numeric, ${status}::text, ${offered}::numeric, ${list(currents)}::jsonb, ${list(powers)}::jsonb, ${list(volts)}::jsonb from s returning n`;
  return [r!.n, ts.getTime(), wh, power, soc, status, offered, currents, powers, volts];
}

/** Sends new readings, and what they change on screen, straight to the open pages. Never holds up the charger. */
export function push(s: Session, samples: Sample[]) {
  if (!listening(s.user_id)) return;
  const { id, user_id, last_wh, power_w, soc, offered_a, currents } = s, sample_count = samples.at(-1)?.[0] ?? s.sample_count;
  priceSession({ ...s }, new Date(), last_wh ?? s.meter_start)
    .then((cost) => emit(user_id, { type: 'reading', id, samples, live: { last_wh, power_w, soc, offered_a, currents, cost, sample_count } }))
    .catch((e) => { console.error('Live reading:', e); emit(user_id, { type: 'session', id }); });
}

export async function addReadings(s: Session, readings: Reading[], received: Date) {
  const added: Sample[] = [];
  for (const r of readings) {
    if (r.offered != null) s.offered_a = r.offered;
    if (r.currents) s.currents = r.currents;
    if (r.wh == null && r.power == null && r.soc == null && r.offered == null && !r.currents && !r.volts) continue;
    const ts = r.ts ?? received;
    // A register below the last value is noise (some chargers send 0 while the meter restarts).
    const wh = r.wh != null && r.wh >= (s.last_wh ?? s.meter_start) ? r.wh : null;
    added.push(await addSample(s.id, ts, { ...r, wh }));
    if (wh != null) s.last_wh = wh;
    if (!s.last_sample_at || ts > s.last_sample_at) s.last_sample_at = ts;
    if (r.power != null) s.power_w = r.power;
    if (r.soc != null) s.soc = r.soc;
  }
  await sql`update sessions set last_wh = ${s.last_wh}, last_sample_at = ${s.last_sample_at}, power_w = ${s.power_w}, soc = ${s.soc}, offered_a = ${s.offered_a}, currents = ${s.currents ? sql.json(s.currents) : null} where id = ${s.id}`;
  push(s, added);
  if (!s.active) emit(s.user_id, { type: 'session', id: s.id }); // late readings of an ended session
}

/** Ends a session, computes energy and price, and notes anything a person should check. */
export async function closeSession(s: Session, o: { meterStop: number | null; at: Date | null; reason: string | null; review?: string[] }) {
  const review = new Set([...s.review.filter((r) => r !== 'missing-stop'), ...(o.review ?? [])]);
  const best = s.last_wh ?? s.meter_start;
  let stopWh = o.meterStop ?? best;
  if (o.meterStop != null && o.meterStop < best) { review.add('meter'); stopWh = best; }
  let at = o.at ?? new Date();
  if (at < s.started_at) { review.add('clock'); at = s.started_at; }
  const cost = await priceSession(s, at, stopWh);
  const [row] = await sql<Session[]>`update sessions set ${sql({
    active: false, stopped_at: at, meter_stop: stopWh, energy_wh: Math.max(0, stopWh - s.meter_start), stop_reason: o.reason,
    review: [...review], cost: cost ? sql.json(cost as any) : null, cost_total: cost ? cost.incl_vat : null, power_w: null,
  } as any)} where id = ${s.id} returning *`;
  // The provider was told that this connector is unavailable; it now has to hear its real state.
  if (s.active && s.route === 'local') await sql`update connectors k set provider_dirty = true from chargers c where c.id = k.charger_id and c.provider_enabled and c.mask_local and k.charger_id = ${s.charger_id} and k.connector_id = ${s.connector_id}`;
  emit(s.user_id, { type: 'session', id: s.id });
  if (s.active) notify(s.user_id, 'session_stop', sessionMail(row!));
  return row!;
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
