/**
 * Prices sessions with the OCPI 2.2.1 tariff structure: a list of elements, each with price
 * components (FLAT, ENERGY, TIME, PARKING_TIME) and optional restrictions. For every moment and every
 * dimension, the first element whose restrictions match applies.
 * TIME is time spent charging, PARKING_TIME is idle time (connected, not charging). Prices exclude VAT.
 */
export type Dimension = 'FLAT' | 'ENERGY' | 'TIME' | 'PARKING_TIME';
export interface PriceComponent { type: Dimension; price: number; vat?: number; step_size: number }
export interface Restrictions {
  start_time?: string; end_time?: string; start_date?: string; end_date?: string;
  min_kwh?: number; max_kwh?: number; min_power?: number; max_power?: number;
  min_duration?: number; max_duration?: number; day_of_week?: string[];
}
export interface Price { excl_vat: number; incl_vat?: number }
export interface Tariff {
  currency: string; elements: { price_components: PriceComponent[]; restrictions?: Restrictions }[];
  min_price?: Price; max_price?: Price;
}
/** A known point of the session. `wh` is the energy delivered since the start. */
export interface Point { t: number; wh: number; idle: boolean }
/** MINIMUM and MAXIMUM lines are what a bound of the tariff adds or takes off. */
export interface CostLine { type: Dimension | 'MINIMUM' | 'MAXIMUM'; volume: number; unit: string; price: number; vat: number; amount: number }
export interface Cost { currency: string; lines: CostLine[]; excl_vat: number; vat: number; incl_vat: number; charging_s: number; idle_s: number }

const DAYS = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'];
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/, YMD = /^\d{4}-\d{2}-\d{2}$/;
const round = (n: number, d = 2) => Math.round((n + Number.EPSILON * Math.sign(n)) * 10 ** d + 1e-7) / 10 ** d;

export function validateTariff(input: any): Tariff {
  const fail = (m: string): never => { throw new Error(m); };
  const num = (v: any, what: string, max = 1e6) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? v : fail(`${what} must be a positive number`));
  if (!input || !Array.isArray(input.elements) || !input.elements.length || input.elements.length > 30) fail('A tariff needs at least one price');
  const elements = input.elements.map((e: any) => {
    if (!Array.isArray(e?.price_components) || !e.price_components.length) fail('Every tariff element needs at least one price');
    const seen = new Set();
    const price_components = e.price_components.map((c: any) => {
      if (!['FLAT', 'ENERGY', 'TIME', 'PARKING_TIME'].includes(c?.type)) fail('Unknown price type');
      if (seen.has(c.type)) fail('A price type can appear only once per element');
      seen.add(c.type);
      const out: PriceComponent = { type: c.type, price: num(c.price, 'Price'), step_size: Math.max(1, Math.round(num(c.step_size ?? 1, 'Step size'))) };
      if (c.vat != null) out.vat = num(c.vat, 'VAT', 100);
      return out;
    });
    const restrictions: any = {};
    for (const [k, v] of Object.entries<any>(e.restrictions ?? {})) {
      if (v == null || v === '' || (Array.isArray(v) && !v.length)) continue;
      if (k === 'start_time' || k === 'end_time') restrictions[k] = typeof v === 'string' && HHMM.test(v) ? v : fail('Times use the HH:MM format');
      else if (k === 'start_date' || k === 'end_date') restrictions[k] = typeof v === 'string' && YMD.test(v) && !Number.isNaN(Date.parse(v)) ? v : fail('Dates use the YYYY-MM-DD format');
      else if (['min_kwh', 'max_kwh', 'min_power', 'max_power', 'min_duration', 'max_duration'].includes(k)) restrictions[k] = num(v, k, 1e9);
      else if (k === 'day_of_week') restrictions[k] = Array.isArray(v) && v.every((d: any) => DAYS.includes(d)) ? v : fail('Unknown day of the week');
      else fail(`The restriction ${k} is not supported`);
    }
    return Object.keys(restrictions).length ? { price_components, restrictions } : { price_components };
  });
  const out: Tariff = { currency: 'EUR', elements };
  for (const k of ['min_price', 'max_price'] as const) {
    if (input[k] != null) {
      if (typeof input[k] !== 'object' || input[k].excl_vat == null) fail('A minimum or maximum price needs an amount without VAT');
      out[k] = { excl_vat: num(input[k].excl_vat, 'Minimum and maximum price') };
      if (input[k].incl_vat != null) out[k]!.incl_vat = num(input[k].incl_vat, 'Minimum and maximum price');
    }
  }
  if (out.max_price && !out.max_price.excl_vat) fail('A maximum price of 0 would make every session free. Leave it empty for no maximum');
  if (out.min_price && out.max_price && out.min_price.excl_vat > out.max_price.excl_vat) fail('The minimum price is above the maximum');
  return out;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function local(t: number, tz: string) {
  let f = formatters.get(tz);
  if (!f) formatters.set(tz, f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }));
  const p: Record<string, string> = {};
  for (const x of f.formatToParts(t)) p[x.type] = x.value;
  const date = `${p.year}-${p.month}-${p.day}`;
  return { date, time: `${p.hour}:${p.minute}`, day: DAYS[new Date(date + 'T00:00:00Z').getUTCDay()]! };
}

interface Ctx { t: number; kwh: number; seconds: number; kw: number | null }
function matches(r: Restrictions | undefined, c: Ctx, tz: string) {
  if (!r) return true;
  if (r.start_time || r.end_time || r.start_date || r.end_date || r.day_of_week) {
    const l = local(c.t, tz);
    const from = r.start_time ?? '00:00', to = r.end_time && r.end_time !== '00:00' ? r.end_time : '24:00';
    if (from < to ? l.time < from || l.time >= to : l.time < from && l.time >= to) return false;
    if (r.start_date && l.date < r.start_date) return false;
    if (r.end_date && l.date >= r.end_date) return false;
    if (r.day_of_week && !r.day_of_week.includes(l.day)) return false;
  }
  if (r.min_kwh != null && c.kwh < r.min_kwh) return false;
  if (r.max_kwh != null && c.kwh >= r.max_kwh) return false;
  if (r.min_duration != null && c.seconds < r.min_duration) return false;
  if (r.max_duration != null && c.seconds >= r.max_duration) return false;
  if (r.min_power != null && (c.kw == null || c.kw < r.min_power)) return false;
  if (r.max_power != null && c.kw != null && c.kw >= r.max_power) return false;
  return true;
}

/** Moments at which a time, energy or duration restriction may start or stop matching. */
function cutTimes(tariff: Tariff, a: Point, b: Point, start: number, tz: string): number[] {
  const cuts: number[] = [];
  let clock = false;
  for (const { restrictions: r } of tariff.elements) {
    if (!r) continue;
    if (r.start_time || r.end_time || r.start_date || r.end_date || r.day_of_week) clock = true;
    for (const s of [r.min_duration, r.max_duration]) if (s != null) cuts.push(start + s * 1000);
    for (const k of [r.min_kwh, r.max_kwh]) {
      if (k != null && b.wh > a.wh) cuts.push(a.t + ((k * 1000 - a.wh) / (b.wh - a.wh)) * (b.t - a.t));
    }
  }
  if (clock) {
    // Every local HH:MM boundary falls on a UTC quarter hour or on an odd minute set by the user.
    const marks = new Set(['00:00', ...tariff.elements.flatMap((e) => [e.restrictions?.start_time, e.restrictions?.end_time]).filter(Boolean) as string[]]);
    const minutes = new Set([...marks].map((m) => Number(m.slice(3)) % 15));
    for (let t = Math.ceil(a.t / 60000) * 60000; t < b.t; t += 60000) {
      if (minutes.has((t / 60000) % 15) && marks.has(local(t, tz).time)) cuts.push(t);
    }
  }
  return [...new Set(cuts.filter((t) => t > a.t && t < b.t))].sort((x, y) => x - y);
}

export function computeCost(tariff: Tariff, points: Point[], tz: string): Cost {
  const lines = new Map<string, { c: PriceComponent; volume: number }>();
  const last: Partial<Record<Dimension, { c: PriceComponent; volume: number }>> = {};
  let lastTime: Dimension | null = null, charging_s = 0, idle_s = 0;
  const add = (type: Dimension, volume: number, ctx: Ctx) => {
    for (const e of tariff.elements) {
      const c = e.price_components.find((x) => x.type === type);
      if (!c || !matches(e.restrictions, ctx, tz)) continue;
      const k = `${type}|${c.price}|${c.vat ?? 0}|${c.step_size}`;
      let line = lines.get(k);
      if (!line) lines.set(k, line = { c, volume: 0 });
      line.volume += volume;
      last[type] = line;
      if (type === 'TIME' || type === 'PARKING_TIME') lastTime = type;
      return;
    }
  };
  const start = points[0]!.t;
  add('FLAT', 1, { t: start, kwh: 0, seconds: 0, kw: null });
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!, b = points[i]!;
    const total = b.t - a.t, energy = Math.max(0, b.wh - a.wh);
    if (total <= 0) {
      if (energy > 0) add('ENERGY', energy, { t: a.t, kwh: a.wh / 1000, seconds: (a.t - start) / 1000, kw: null });
      continue;
    }
    const kw = energy / 1000 / (total / 3600_000);
    if (a.idle) idle_s += total / 1000; else charging_s += total / 1000;
    const edges = [a.t, ...cutTimes(tariff, a, b, start, tz), b.t];
    for (let j = 1; j < edges.length; j++) {
      const from = edges[j - 1]!, to = edges[j]!, mid = (from + to) / 2;
      const ctx: Ctx = { t: mid, kwh: (a.wh + (energy * (mid - a.t)) / total) / 1000, seconds: (mid - start) / 1000, kw };
      if (energy > 0) add('ENERGY', (energy * (to - from)) / total, ctx);
      add(a.idle ? 'PARKING_TIME' : 'TIME', (to - from) / 1000, ctx);
    }
  }
  // OCPI: step_size rounds up the session total of a dimension, billed at the last component used.
  // When both TIME and PARKING_TIME are billed, only the last of the two is rounded.
  const roundUp = (type: Dimension) => {
    const l = last[type];
    if (!l || l.c.step_size <= 1) return;
    const sum = [...lines.values()].filter((x) => x.c.type === type).reduce((s, x) => s + x.volume, 0);
    l.volume += Math.ceil(sum / l.c.step_size - 1e-6) * l.c.step_size - sum;
  };
  roundUp('ENERGY');
  if (lastTime) roundUp(lastTime);

  const out: CostLine[] = [...lines.values()].filter((l) => l.volume > 0).map(({ c, volume }) => {
    const v = c.type === 'FLAT' ? volume : c.type === 'ENERGY' ? volume / 1000 : volume / 3600;
    return { type: c.type, volume: round(v, 4), unit: c.type === 'FLAT' ? 'session' : c.type === 'ENERGY' ? 'kWh' : 'h', price: c.price, vat: c.vat ?? 0, amount: round(v * c.price) };
  });
  let excl = round(out.reduce((s, l) => s + l.amount, 0));
  let incl = round(excl + out.reduce((s, l) => s + round((l.amount * l.vat) / 100), 0));
  // The VAT of a bound follows from the rates, never from amounts that were rounded to cents before.
  const rates = new Set(tariff.elements.flatMap((e) => e.price_components.map((c) => c.vat ?? 0)));
  let exact = 0, weighted = 0;
  for (const { c, volume } of lines.values()) { const amount = c.price * (c.type === 'FLAT' ? volume : c.type === 'ENERGY' ? volume / 1000 : volume / 3600); exact += amount; weighted += amount * (c.vat ?? 0); }
  const rate = rates.size > 1 && exact > 0 ? weighted / exact : [...rates][0] ?? 0;
  const bound = (type: 'MINIMUM' | 'MAXIMUM', p: Price | undefined, worse: (a: number, b: number) => boolean) => {
    if (!p) return;
    if (worse(excl, p.excl_vat)) {
      const to = round(p.excl_vat), change = round(to - excl);
      out.push({ type, volume: 1, unit: 'session', price: change, vat: round(rate, 4), amount: change });
      excl = to; incl = round(p.incl_vat ?? p.excl_vat * (1 + rate / 100));
    } else if (p.incl_vat != null && worse(incl, p.incl_vat)) incl = round(p.incl_vat);
  };
  bound('MINIMUM', tariff.min_price, (a, b) => a < b);
  bound('MAXIMUM', tariff.max_price, (a, b) => a > b);
  return { currency: tariff.currency, lines: out, excl_vat: excl, vat: round(incl - excl), incl_vat: incl, charging_s: Math.round(charging_s), idle_s: Math.round(idle_s) };
}
