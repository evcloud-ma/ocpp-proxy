import { type Car, Balancer, clock, type Decision, type Hours, type Limit, type Rules, RULES } from './balance.ts';
import { config } from './config.ts';
import { sql } from './db.ts';
import { emit } from './events.ts';
import { bad, str } from './http.ts';
import { linkOf } from './ocpp/gateway.ts';
import type { Session } from './ocpp/sessions.ts';

/**
 * Runs the balancer for each grid: a connection to the network with its own limits, meter and chargers. The meter readings
 * come in over the API and stay in memory. The limits go to the chargers, and never above the one that the owner set there.
 */
export interface GridRow { id: number; user_id: number; name: string; timezone: string; enabled: boolean; rules: Partial<Rules>; peak_w: number; peak_month: string | null; base_w: number | null }
interface Member { id: number; name: string; grid_share: number | null; grid_max_a: number; grid_phases: 1 | 3; grid_phase: 1 | 2 | 3 }
export interface Reading { total_w: number; amps?: number[]; volts: number | (number | null)[]; peak_w?: number; orders: Limit[] }
interface Told { session: number; decision: Decision & { at: number }; sent: number | null; tryAt: number; ignored: boolean; asked: number; connectors: number[]; seen: string; w: number | null; at: number }

const live = new Map<number, Live>();
const monthOf = (t: number, timeZone: string) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit' }).format(t);
/** Chargers may use a little more than they were told, and their meters are not exact. */
const FOLLOWED = 1.2;
const RETRY_MS = 10_000;

class Live {
  row: GridRow;
  reading: (Reading & { at: number }) | null = null;
  told = new Map<number, Told>();
  private members: Member[];
  private engine: Balancer;
  private busy = false;
  private shown = 0;
  private born = Date.now();
  private sending = new Map<number, Promise<void>>();
  constructor(row: GridRow, members: Member[]) { this.row = row; this.members = members; this.engine = new Balancer({ ...row.rules, timezone: row.timezone }, row.base_w); }

  set(row: GridRow, members: Member[]) {
    // Another peak setting or a new share starts from what is known, but the current of each charger stays as it is.
    const old = this.engine, same = JSON.stringify([row.rules, row.timezone]) === JSON.stringify([this.row.rules, this.row.timezone]);
    this.row = { ...row, peak_w: this.row.peak_w, peak_month: this.row.peak_month, base_w: this.row.base_w }; this.members = members;
    if (!same) { this.engine = new Balancer({ ...row.rules, timezone: row.timezone }, this.row.base_w); for (const [id, s] of old.cars) this.engine.cars.set(id, { ...s, changed: -Infinity, low: undefined, high: undefined, room: undefined }); }
  }
  meter(r: Reading) { this.reading = { ...r, at: Date.now() }; if (Date.now() - this.shown > 10_000) { this.shown = Date.now(); this.changed(); } }
  changed() { emit(this.row.user_id, { type: 'grid', id: this.row.id }); }

  async step() {
    if (this.busy) return;
    this.busy = true;
    try { await this.run(); } finally { this.busy = false; }
  }
  private async run() {
    const now = Date.now(), r = this.reading, cars = await this.cars(now), had = this.engine.cars.size;
    if (!cars.length && !had && !r) return;
    if (this.engine.metered && !r && now - this.born < this.engine.rules.stale_s * 1000) return; // just started: the first reading is on its way
    const peak = await this.peak(now, r);
    const out = this.engine.step({ t: now, total_w: r?.total_w ?? 0, meter_t: r?.at ?? 0, amps: r?.amps, volts: r?.volts ?? 230, peak_w: peak, orders: r?.orders, cars });
    if (this.engine.base !== null && Math.abs(this.engine.base - (this.row.base_w ?? -1)) >= 1) { this.row.base_w = this.engine.base; await sql`update grids set base_w = ${this.row.base_w} where id = ${this.row.id}`; }
    for (const d of out) { const t = this.told.get(d.id)!; t.decision = { ...d, at: now }; t.tryAt = 0; } // a new limit does not wait for the retry of an old one
    if (out.length) this.changed();
    // Many chargers report rarely. What a car takes of its new limit counts once the change has settled, so that is asked then.
    for (const c of cars) { const t = this.told.get(c.id)!, due = t.decision.at + this.engine.rules.settle_s * 1000; if (t.sent !== null && now >= due && t.at < due && t.asked < due) { t.asked = now; linkOf(c.id)?.report(t.connectors); } }
    // Those that go down are told first, and the others only after they answered.
    const order = [...cars].sort((a, b) => Number(this.rises(a.id)) - Number(this.rises(b.id)));
    let before: Promise<unknown> = Promise.resolve();
    for (const c of order) {
      const t = this.told.get(c.id)!, limit = this.engine.cars.get(c.id)!.limit;
      if (t.sent === limit || this.sending.has(c.id) || now < t.tryAt) continue;
      const wait = before, work = (async () => {
        await wait;
        const ok = await linkOf(c.id)?.balance(limit, c.phases).catch((e) => { console.error(`Balancing charger ${c.id}:`, e.message); return false; });
        if (ok) t.sent = limit; else { t.sent = null; t.tryAt = Date.now() + RETRY_MS; }
        t.decision.at = Date.now();
      })().finally(() => this.sending.delete(c.id));
      this.sending.set(c.id, work); before = work;
    }
  }
  private rises(id: number) { const t = this.told.get(id)!; return t.sent !== null && this.engine.cars.get(id)!.limit > t.sent; }

  /** The cars that this app can reach. What others draw counts as part of the home. */
  private async cars(now: number): Promise<Car[]> {
    const here = this.members.filter((m) => linkOf(m.id)?.online), out: Car[] = [];
    const rows = here.length ? await sql<(Session & { status: string | null })[]>`select s.*, k.status from sessions s left join connectors k on k.charger_id = s.charger_id and k.connector_id = s.connector_id where s.active and s.charger_id = any(${here.map((m) => m.id)}::bigint[]) order by s.id` : [];
    for (const m of here) {
      const mine = rows.filter((s) => s.charger_id === m.id); if (!mine.length) continue;
      const link = linkOf(m.id)!, last = mine.at(-1)!, offered = last.offered_a === null ? null : Math.floor(last.offered_a + 0.05), held = mine.every((s) => s.status === 'SuspendedEVSE');
      let t = this.told.get(m.id), limit: number | undefined;
      if (!t || t.session !== last.id || !this.engine.cars.has(m.id)) {
        // A session that just began may start at once. One that was running keeps what it has.
        const fresh = now - last.started_at.getTime() < 120_000, was = t?.sent ?? offered ?? (held ? 0 : 6);
        limit = Math.min(m.grid_max_a, fresh ? Math.max(6, was) : was);
        this.engine.cars.delete(m.id);
        this.told.set(m.id, t = { session: last.id, decision: { id: m.id, limit, reason: 'start', at: now }, sent: null, tryAt: 0, ignored: false, asked: 0, connectors: [], seen: '', w: null, at: 0 });
      }
      // By the clock of the server, because that of a charger may be wrong.
      const seen = mine.map((s) => `${s.last_sample_at?.getTime()}:${s.power_w}`).join(), told = this.engine.cars.get(m.id)?.limit ?? limit!;
      const draws = mine.map((s) => (s.currents ?? []).filter((a) => a !== null)).find((x) => x.length > 1)?.filter((a) => a! > 0.5).length;
      const phases = draws ? (draws === 1 ? 1 : 3) : m.grid_phases;
      t.connectors = mine.map((s) => s.connector_id);
      if (seen !== t.seen) {
        t.seen = seen; t.at = now; t.w = mine.some((s) => s.power_w !== null) ? mine.reduce((n, s) => n + (s.power_w ?? 0), 0) : null;
        const late = now - t.decision.at > config.grid.followMs, over = t.sent === told && t.w !== null && t.w > told * 230 * phases * FOLLOWED + 200;
        if (late && over) { if (!(await link.otherWay())) t.ignored = true; t.sent = null; } else if (late && t.w !== null) t.ignored = false;
      }
      out.push({ id: m.id, share: m.grid_share === null ? undefined : m.grid_share / 100, phases, phase: m.grid_phase, max_a: m.grid_max_a, w: t.w, at: t.at, idle: mine.every((s) => s.status === 'SuspendedEV' || s.status === 'Finishing'), limit });
    }
    for (const id of this.told.keys()) if (!out.some((c) => c.id === id) && !this.sending.has(id) && linkOf(id)?.online) { const t = this.told.get(id)!; t.session = 0; }
    return out;
  }
  /** The peak of the month as the meter knows it, or else the highest average that this app saw itself. */
  private async peak(now: number, r: Reading | null) {
    const month = monthOf(now, this.row.timezone), limit = (this.row.rules.limits ?? []).find((l) => l.peak), seen = this.engine.finished.get(limit?.minutes || 15) ?? 0;
    this.engine.finished.clear();
    if (month !== this.row.peak_month) this.engine.base = null;
    const own = Math.max(month === this.row.peak_month ? this.row.peak_w : 0, seen), next = r?.peak_w ?? own;
    if (month !== this.row.peak_month || Math.abs(next - this.row.peak_w) >= 1) { this.row.peak_w = next; this.row.peak_month = month; await sql`update grids set peak_w = ${next}, peak_month = ${month} where id = ${this.row.id}`; }
    return this.row.peak_w;
  }
  status() {
    return { reading: this.reading, chargers: Object.fromEntries([...this.told].filter(([, t]) => t.session).map(([id, t]) => [id, { limit: this.engine.cars.get(id)?.limit ?? t.decision.limit, reason: t.decision.reason, at: new Date(t.decision.at), confirmed: t.sent !== null, ignored: t.ignored }])) };
  }
}

/** Reads the grids again after something about them changed. */
export async function loadGrids() {
  const rows = await sql<GridRow[]>`select * from grids where enabled`, members = await sql<(Member & { grid_id: number })[]>`select id, name, grid_id, grid_share, grid_max_a, grid_phases, grid_phase from chargers where grid_id is not null`;
  for (const id of live.keys()) if (!rows.some((g) => g.id === id)) live.delete(id);
  for (const g of rows) { const mine = members.filter((m) => m.grid_id === g.id), l = live.get(g.id); if (l) l.set(g, mine); else live.set(g.id, new Live(g, mine)); }
}
/** Chargers that no longer belong to a running grid get their own limits back, as soon as they can be reached. */
async function release() {
  for (const c of await sql`select c.id from chargers c left join grids g on g.id = c.grid_id where c.balanced is not null and g.enabled is not true`) {
    const l = linkOf(c.id);
    if (l?.online) await l.balance(null).catch((e) => console.error(`Releasing charger ${c.id}:`, e.message));
  }
}
export function startGrids() {
  let releasing = false, loaded = false;
  const load = () => loadGrids().then(() => { loaded = true; }).catch((e) => console.error('Grids:', e));
  void load();
  const steps = setInterval(() => { if (!loaded) return void load(); for (const l of live.values()) l.step().catch((e) => console.error(`Grid ${l.row.id}:`, e)); }, config.grid.everyMs);
  const releases = setInterval(async () => { if (releasing) return; releasing = true; try { await release(); } catch (e) { console.error('Grids:', e); } finally { releasing = false; } }, config.grid.releaseMs);
  return () => { clearInterval(steps); clearInterval(releases); };
}
export const gridStatus = (id: number) => live.get(id)?.status() ?? null;
export function gridMeter(id: number, r: Reading) { live.get(id)?.meter(r); return live.has(id); }

// ---- what the owner may enter ----

const number = (v: unknown, what: string, min: number, max: number): number => (typeof v === 'number' && v >= min && v <= max ? v : bad(`${what} must be between ${min} and ${max}.`));
function hoursInput(v: unknown): Hours[] {
  if (!Array.isArray(v) || !v.length || v.length > 20) return bad('Enter between 1 and 20 periods.');
  return v.map((h: any) => {
    for (const t of [h?.from, h?.to]) if (typeof t !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) bad('Enter times as hours and minutes, such as 22:00.');
    if (h.from === h.to) bad('A period has to end at another time than it starts.');
    if (h.days != null && (!Array.isArray(h.days) || !h.days.length || !h.days.every((d: unknown) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6))) bad('Choose at least one day.');
    return { from: h.from, to: h.to, ...(h.days ? { days: [...new Set<number>(h.days)].sort() } : {}) };
  });
}
export function limitInput(l: any): Limit {
  const w = number(l?.w, 'A limit in W', 0, 1_000_000);
  if (![0, 15, 30, 60].includes(l.minutes)) bad('A limit counts for this moment, or on average over 15, 30 or 60 minutes.');
  if (l.of !== undefined && l.of !== 'home' && l.of !== 'car') bad('A limit is for the whole home or for the cars.');
  if (l.peak !== undefined && typeof l.peak !== 'boolean') bad('Whether a limit follows the peak of the month is true or false.');
  if (l.peak && l.of === 'car') bad('The peak of the month is about the whole home.');
  return { w, minutes: l.minutes, ...(l.peak ? { peak: true } : {}), ...(l.of === 'car' ? { of: 'car' as const } : {}), ...(l.when ? { when: hoursInput(l.when) } : {}) };
}
/** The numbers of the rules, with the least and the most they may be. */
const RANGES: [keyof Rules, string, number, number][] = [
  ['margin_w', 'The margin', 0, 5000], ['settle_s', 'The wait after a change', 1, 600], ['raise_s', 'The wait before going up', 0, 3600], ['stop_s', 'The wait before a pause', 0, 900], ['start_s', 'The wait before starting again', 0, 7200],
  ['turn_s', 'A turn', 60, 86_400], ['stale_s', 'The time without readings', 10, 3600], ['safe_a', 'The current without readings', 0, 400],
];
export function gridInput(b: any) {
  const r = b.rules ?? {}, rules: any = {};
  if (typeof r !== 'object' || Array.isArray(r)) bad('The rules must be an object.');
  if (r.limits !== undefined && (!Array.isArray(r.limits) || r.limits.length > 10)) bad('A grid can have up to 10 limits.');
  rules.limits = (r.limits ?? []).map(limitInput);
  rules.hours = r.hours == null ? null : hoursInput(r.hours);
  rules.fuse_a = r.fuse_a == null ? null : number(r.fuse_a, 'The main fuse', 6, 400);
  for (const [k, what, min, max] of RANGES) rules[k] = r[k] === undefined ? RULES[k] : number(r[k], what, min, max);
  const timezone = str(b.timezone, 'Time zone', 1, 60);
  try { clock(timezone); } catch { bad('Unknown time zone.'); }
  const chargers = b.chargers ?? [];
  if (!Array.isArray(chargers) || chargers.length > 50) bad('The chargers must be a list.');
  return {
    set: { name: str(b.name, 'Name', 1, 80), timezone, enabled: b.enabled === true, rules },
    chargers: chargers.map((c: any) => ({
      id: Number.isSafeInteger(c?.id) ? (c.id as number) : bad('Unknown charger.'),
      grid_share: c.share == null ? null : number(c.share, 'The share of a charger, in %,', 1, 300),
      grid_max_a: Number.isInteger(c.max_a ?? 16) ? number(c.max_a ?? 16, 'The highest current of a charger', 6, 80) : bad('The highest current of a charger must be a whole number.'),
      grid_phases: c.phases === 3 ? 3 : c.phases === undefined || c.phases === 1 ? 1 : bad('Choose one or three phases.'),
      grid_phase: [1, 2, 3].includes(c.phase ?? 1) ? (c.phase ?? 1) : bad('A phase is 1, 2 or 3.'),
    })),
  };
}
export function readingInput(b: any): Reading {
  const amps = b.amps === undefined ? undefined : Array.isArray(b.amps) && b.amps.length >= 1 && b.amps.length <= 3 ? b.amps.map((a: unknown) => number(a, 'The current of a phase, in A,', -1000, 1000)) : bad('The currents must be a list of 1 to 3 phases.');
  if (b.orders !== undefined && (!Array.isArray(b.orders) || b.orders.length > 10)) bad('The orders must be a list of up to 10 limits.');
  const volt = (x: unknown) => number(x, 'The voltage', 90, 300), volts = b.volts === undefined ? 230 : !Array.isArray(b.volts) ? volt(b.volts) : b.volts.length <= 3 && b.volts.some((x: unknown) => x !== null) ? b.volts.map((x: unknown) => (x === null ? null : volt(x))) : bad('The voltages must be a list of 1 to 3 phases, with null for one that is not measured.');
  return { total_w: number(b.total_w, 'The power of the home, total_w,', -1e6, 1e6), amps, volts, ...(b.peak_w === undefined ? {} : { peak_w: number(b.peak_w, 'The peak of the month', 0, 1e6) }), orders: (b.orders ?? []).map(limitInput) };
}
