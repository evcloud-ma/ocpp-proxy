/**
 * Decides how much current the chargers of one grid may offer, from what the whole home draws. Nothing here talks to a
 * charger or a database, so that the same code runs live and against recorded readings (tools/replay.ts).
 *
 * Each charger can have a share: how much of the available power it uses, also when it is alone. 0.7 always leaves 30%.
 * More than 1 goes past the limit on purpose, and so do shares that are more than 1 together. That works for a peak or an
 * average, which only cost money. It never works for a fuse, contracted power or an order: see `hard`. Chargers without
 * a share divide what the others leave of 100%. The lowest current comes first. When there is no room for that for all
 * cars, they take turns, and the shares hold for the energy they get.
 *
 * No country is built in. A grid has a list of limits, and the tightest one counts at every moment:
 *   the peak of the month, by quarter     { w: 2500, peak: true, minutes: 15 }
 *   hourly averages below a price step    { w: 5000, minutes: 60 }
 *   contracted power, another one at night { w: 3300, minutes: 0, when: [day] }, { w: 6000, minutes: 0, when: [night] }
 *   an order from the grid operator       { w: 4200, minutes: 0, of: 'car' }, given with the readings while it lasts
 * The main fuse is `fuse_a`, in amps per phase. It needs a meter that gives the current of each phase.
 * Prices by time of day are `hours`: when charging is allowed at all.
 */
export interface Hours { days?: number[]; from: string; to: string } // days: 0 is Sunday; "22:00" to "07:00" runs past midnight and belongs to the day it starts
export interface Limit {
  w: number;
  peak?: boolean; // or the highest peak of this month, when that is higher: it is paid already
  minutes: 0 | 15 | 30 | 60; // compared with the average over this long, by the clock. 0 is the power of this moment
  of?: 'home' | 'car'; // all the cars together
  when?: Hours[]; // always, when left out
}
export interface Rules {
  limits: Limit[];
  hours: Hours[] | null; timezone: string;
  margin_w: number;
  fuse_a: number | null; // per phase
  settle_s: number; // after a change, readings from before it say nothing: no new decision for this long
  raise_s: number; // there must be room for this long before the current goes up
  stop_s: number; start_s: number; // and before charging pauses or starts again
  turn_s: number; // how long a turn lasts at least, when there is no room for all cars
  stale_s: number; safe_a: number; // without news from the meter for this long, the cars together fall back to this current (0 pauses)
}
export const RULES: Rules = { limits: [], hours: null, timezone: 'UTC', margin_w: 100, fuse_a: null, settle_s: 30, raise_s: 60, stop_s: 15, start_s: 600, turn_s: 3600, stale_s: 60, safe_a: 6 };

export interface Car {
  id: number;
  share?: number; // of the available power, 1 is 100%. Without one, it gets what the others leave
  phases: 1 | 3; phase?: 1 | 2 | 3; // the phase that a charger on one phase uses
  min_a?: number; max_a: number;
  w: number | null; at: number; // the last power the charger reported: this can be minutes old
  allowed?: boolean; // false holds it back for a reason of its own
  idle?: boolean; // the car itself takes nothing, for example because it is full: others may use its room
  limit?: number; // what it is offered when it joins. Paused when left out
}
export interface Input {
  t: number; // now, in ms like all times here
  total_w: number; meter_t: number; // the whole home including the cars, below zero when it feeds in
  amps?: number[]; // of each phase
  peak_w: number; // the highest peak of this month so far
  volts: number | (number | null)[]; // one for all phases, or that of each phase. Null when it is not measured
  cars: Car[]; // those with a session. One that is missing has left
  orders?: Limit[]; // limits that come and go
}
/** Cars follow within 5 seconds, and the meter needs a moment too. */
const FOLLOWS = 10_000;
/** A car that takes less than this part of its limit leaves the rest to the others, until it takes nearly all of it. */
const SPARE = 0.85, HUNGRY = 0.9, FOLLOWING = 0.95;
export type Reason = 'start' | 'room' | 'busy' | 'pause' | 'turn' | 'not-allowed' | 'no-meter';
export interface Decision { id: number; limit: number; reason: Reason }

const mean = (list: number[]) => list.reduce((a, b) => a + b, 0) / list.length;
/** The voltage of a phase, 0 being the first. Without a phase or its value, the average of those that are measured. Only to turn W into A: it is never shown. */
const volt = (i: Input, phase?: number) => (typeof i.volts === 'number' ? i.volts : (phase === undefined ? undefined : i.volts[phase]) ?? mean(i.volts.filter((x) => x !== null)));
/** The power of a car for each amp. */
const perAmp = (i: Input, c: Car) => (c.phases === 3 ? 3 * volt(i) : volt(i, (c.phase ?? 1) - 1));

const minutes = (x: string) => Number(x.slice(0, 2)) * 60 + Number(x.slice(3, 5)), DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
/** Tells whether a moment is within any of the hours, on the clock of the home. */
export function clock(timezone: string) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  let at = NaN, day = 0, now = 0;
  return (t: number, hours: Hours[]) => {
    const m = Math.floor(t / 60_000);
    if (m !== at) { const p = Object.fromEntries(f.formatToParts(t).map((x) => [x.type, x.value])); at = m; day = DAYS.indexOf(p.weekday!); now = Number(p.hour) * 60 + Number(p.minute); }
    return hours.some((h) => {
      const a = minutes(h.from), b = minutes(h.to), on = (d: number) => !h.days || h.days.includes((d + 7) % 7);
      return a < b ? on(day) && now >= a && now < b : (on(day) && now >= a) || (on(day - 1) && now < b);
    });
  };
}

interface State {
  limit: number; changed: number; began: number;
  low?: number; high?: number; room?: number; // since when there is too little room, room for more, and room to start
  takes?: number; // the part of its limit that it takes when it follows it. Cars take a little less than they are offered
  own: number; // the most it takes by itself, in W, when that is less than its limit: its own maximum, or that of the charger
  cap: number; // what is left to a car that takes much less
  got: number; // energy for its share, to tell whose turn it is
  w: number;
}
/** Something that runs out. `room` is what a share of it comes to, for one car or for all together. Each amp of a car takes `per`. */
interface Pool { room: (share: number, c?: Car) => number; per: (c: Car) => number; hard: boolean; urgent: boolean }
/** Going past these has consequences at once, so no share can. */
const hard = (l: Limit) => l.of === 'car' || (!l.minutes && !l.peak);
interface Period { start: number; from: number; home: number; car: number; by: Map<number, number> }

export class Balancer {
  readonly rules: Rules;
  /** What each charger was told to offer. 0 is a pause. */
  readonly cars = new Map<number, State>();
  private changed = -Infinity;
  private last = { t: 0, home: 0, car: 0, by: [] as [number, number][] };
  private sums = new Map<number, Period>(); // energy of the running periods in Ws, by their length
  /** The averages of the periods that ended, in W by their length. */
  readonly finished = new Map<number, number>();
  private within: ReturnType<typeof clock>;
  private weights = new Map<number, number>();
  private past = -Infinity; // when shares last went past the limit
  /** The peak of the month without what shares of more than 100% added to it. Otherwise 130% would be 130% of ever more. */
  base: number | null;
  private seen = -1;
  constructor(rules: Partial<Rules> = {}, base: number | null = null) { this.base = base; this.rules = { ...RULES, ...rules }; this.within = clock(this.rules.timezone); }

  /** Cheap hours alone need no meter. */
  get metered() { return this.rules.limits.length > 0 || this.rules.fuse_a !== null; }
  /** Returns the limits that have to change. Those that go down come first, so that the room is there for the others. */
  step(i: Input): Decision[] {
    const r = this.rules, settled = this.changed + r.settle_s * 1000, state = (c: Car) => this.cars.get(c.id)!, out: Decision[] = [], metered = this.metered;
    const blind = metered && (i.t - i.meter_t > r.stale_s * 1000 || (r.fuse_a !== null && !i.amps?.length));
    const set = (c: Car, limit: number, reason: Reason) => {
      const s = state(c); if (s.limit === limit) return;
      // The time that there has been too little room keeps counting while the current goes down to the minimum.
      if (!limit) delete s.low;
      delete s.high; delete s.room;
      if (!s.limit) s.began = i.t;
      out[limit < s.limit ? 'unshift' : 'push']({ id: c.id, limit, reason }); s.limit = limit; s.changed = this.changed = i.t;
    };
    this.join(i);
    // The meter tells of a new peak after the quarter: one that shares went past the limit in, or the one after it, does not count.
    if (this.base === null || i.peak_w < this.seen) this.base = i.peak_w; else if (this.seen >= 0 && i.peak_w > this.seen && i.t - this.past > 1_800_000) this.base = i.peak_w;
    this.seen = i.peak_w;
    const limits = [...r.limits, ...(i.orders ?? [])].filter((l) => !l.when || this.within(i.t, l.when)), car = [...this.cars.values()].reduce((n, s) => n + s.w, 0);
    this.count(i, car);
    const open = !r.hours || this.within(i.t, r.hours), allowed = i.cars.filter((c) => open && c.allowed !== false);
    for (const c of i.cars) if (state(c).limit && !allowed.includes(c)) set(c, 0, 'not-allowed');
    if (out.length) return out;
    const running = allowed.filter((c) => state(c).limit > 0);
    if (blind) {
      for (const c of i.cars) { const s = state(c); delete s.low; delete s.high; delete s.room; }
      const safe: Pool[] = [{ room: () => r.safe_a, per: () => 1, hard: true, urgent: true }], on = this.fitting(running, safe), to = this.divide(on, safe);
      for (const c of running) set(c, Math.min(state(c).limit, to.get(c.id) ?? 0), 'no-meter');
      return out;
    }
    // An average can wait until the last change has settled. Contracted power and a fuse cannot: a breaker may trip.
    const urgent = limits.some((l) => hard(l) && l.of !== 'car' && i.total_w > l.w) || (r.fuse_a !== null && (i.amps ?? []).some((a) => a > r.fuse_a!));
    if ((metered ? i.meter_t : i.t) < (urgent ? Math.min(settled, this.changed + FOLLOWS) : settled)) return out;

    const held = (c: Car, k: 'low' | 'high' | 'room', on: boolean, s: number) => { const x = state(c); if (!on) { delete x[k]; return false; } return i.t - (x[k] ??= i.t) >= s * 1000; };
    if (this.total(running) > 1 && car > 0) this.past = i.t;
    const pools = this.pools(limits, i, car, this.total(running)), strict = pools.filter((p) => p.urgent);
    let on = running;
    // At the lowest current, an average may still end well. A limit on the power of this moment may not wait.
    const stay = new Set(this.fitting(running, strict));
    for (const c of running) if (held(c, 'low', !stay.has(c), r.stop_s)) { set(c, 0, 'pause'); on = on.filter((x) => x !== c); }
    // Those that wait start when there is room next to the ones that run.
    const waiting = allowed.filter((c) => !state(c).limit && !out.some((d) => d.id === c.id)), next = new Set(this.fitting(waiting, pools, on)), begin: Car[] = [];
    for (const c of waiting) if (held(c, 'room', next.has(c), r.start_s)) begin.push(c);
    // Without that room, one that got less than its share takes the place of the one that got the most.
    let turn: Car | undefined;
    const first = this.order(waiting)[0], most = this.order(on).at(-1);
    if (first && most && !next.has(first) && !out.length && i.t - state(most).began >= r.turn_s * 1000 && this.behind(first) < this.behind(most) && this.fitting([first], pools, on.filter((c) => c !== most)).length) {
      on = on.filter((c) => c !== most); set(most, 0, 'turn'); turn = first; begin.push(first);
    }
    on = [...on, ...begin];
    const to = this.divide(on, pools);
    for (const c of on) {
      const s = state(c), a = to.get(c.id)!;
      if (begin.includes(c)) set(c, a, c === turn ? 'turn' : 'start');
      else { const up = held(c, 'high', a > s.limit, r.raise_s); if (a < s.limit) set(c, a, 'busy'); else if (up) set(c, a, 'room'); }
    }
    return out;
  }
  /** Keeps up with the cars that come and go, and with what each of them takes. */
  private join(i: Input) {
    const dt = this.last.t ? (i.t - this.last.t) / 1000 : 0;
    for (const [id, s] of this.cars) s.got += (s.w * dt) / this.weights.get(id)!;
    for (const id of [...this.cars.keys()]) if (!i.cars.some((c) => c.id === id)) this.cars.delete(id);
    // A new car starts level with the one that is furthest behind. It does not get a turn for all the time it was away.
    const old = i.cars.filter((c) => this.cars.has(c.id)).map((c) => this.behind(c)), level = old.length ? Math.min(...old) : 0;
    const set = i.cars.filter((c) => c.share !== undefined && !c.idle), rest = Math.max(0, 1 - this.total(set)) / Math.max(1, i.cars.filter((c) => c.share === undefined && !c.idle).length);
    this.weights = new Map(i.cars.map((c) => [c.id, Math.max(0.01, c.share ?? rest)]));
    for (const c of i.cars) {
      let s = this.cars.get(c.id);
      if (!s) this.cars.set(c.id, (s = { limit: c.limit ?? 0, changed: -Infinity, began: i.t, own: Infinity, cap: Infinity, got: level, w: 0 }));
      const offered = s.limit * perAmp(i, c), known = c.w !== null && c.at >= s.changed + this.rules.settle_s * 1000;
      if (known && offered && !c.idle) {
        const takes = Math.min(1, Math.max(0, c.w! / offered));
        if (takes < SPARE) s.cap = Math.ceil((takes * s.limit) / SPARE); else if (takes > HUNGRY) s.cap = Infinity;
        if (takes >= SPARE) s.takes = Math.max(s.takes ?? 0, takes);
        if (takes < (s.takes ?? 1) * FOLLOWING) s.own = c.w!; else if (c.w! > s.own / FOLLOWING) s.own = Infinity;
      }
      // The power of a car is only known now and then. In between it follows its limit, up to what it takes by itself: a
      // car that takes 10 A of 16 A still takes 10 A when the limit goes down to 10 A.
      s.w = c.idle ? 0 : known ? c.w! : Math.min(offered * (s.takes ?? 1), s.own);
    }
  }
  /** All shares together. Below 100% the rest stays unused, or goes to the cars without a share. */
  private total(cars: Car[]) { return cars.reduce((n, c) => n + (c.idle ? 0 : (c.share ?? 0)), 0); }
  private behind(c: Car) { return this.cars.get(c.id)!.got; }
  private order(cars: Car[]) { return [...cars].sort((a, b) => this.behind(a) - this.behind(b)); }
  private pools(limits: Limit[], i: Input, car: number, total: number): Pool[] {
    const r = this.rules, out: Pool[] = limits.map((l) => {
      const target = this.target(l, i), low = this.target(l, { ...i, peak_w: this.base ?? i.peak_w }), house = l.of === 'car' ? 0 : i.total_w - car;
      // A peak that is there already may be used in full. Going past the limit counts from the one below it.
      const room = (share: number, c?: Car) => (l.peak && share > 1 ? Math.max(this.room(l, i, target, house, 1, c), this.room(l, i, low, house, share, c)) : this.room(l, i, target, house, share, c));
      const most = Math.max(target, total > 1 && !hard(l) ? low + ((total - 1) * this.available(l, i, low, house)) / (l.minutes * 60 || 1) : 0);
      // For an average, an amp counts as what the car really takes of it. A limit with consequences counts it in full.
      // What a car may take is given for the nominal voltage: 4.2 kW has to leave 6 A on three phases.
      return { room, per: (c) => (l.of === 'car' ? 230 * c.phases : perAmp(i, c) * (hard(l) ? 1 : this.cars.get(c.id)!.takes ?? 1)), hard: hard(l), urgent: !l.minutes || this.ends(l, i) > most };
    });
    if (r.fuse_a !== null) i.amps!.forEach((a, k) => {
      const on = (c: Car) => c.phases === 3 || (c.phase ?? 1) === k + 1, cars = i.cars.filter(on).reduce((n, c) => n + this.cars.get(c.id)!.w / perAmp(i, c), 0);
      const left = r.fuse_a! - r.margin_w / volt(i, k) - (a - cars);
      out.push({ room: (share) => Math.max(0, left) * share + Math.min(0, left), per: (c) => (on(c) ? 1 : 0), hard: true, urgent: true });
    });
    return out;
  }
  private fits(to: Map<Car, number>, pools: Pool[]) {
    const total = Math.max(1, this.total([...to.keys()]));
    return pools.every((p) => { let n = 0; for (const [c, a] of to) if (!c.idle) n += a * p.per(c); return n <= p.room(p.hard ? 1 : total); });
  }
  /** The cars that can have their lowest current next to those of `base`. The one that got the least comes first. */
  private fitting(cars: Car[], pools: Pool[], base: Car[] = []) {
    const to = new Map(base.map((c) => [c, c.min_a ?? 6])), out: Car[] = [];
    for (const c of this.order(cars)) { to.set(c, c.min_a ?? 6); if (this.fits(to, pools)) out.push(c); else to.delete(c); }
    return out;
  }
  /** Divides the room. Each next amp goes to the car that is furthest below its share. */
  private divide(cars: Car[], pools: Pool[]) {
    const to = new Map(cars.map((c) => [c, c.min_a ?? 6])), most = new Map<Car, number>(), total = this.total(cars);
    for (const c of cars) {
      const min = c.min_a ?? 6, share = c.share ?? Math.max(0, 1 - total), all = pools.filter((p) => p.per(c));
      let max = c.max_a;
      if (!all.length) max = Math.floor(Math.min(1, share) * max);
      else if (share !== 1 || total > 1) for (const p of all) max = Math.min(max, Math.floor(p.room(p.hard ? Math.min(1, share) : share, c) / p.per(c) + 1e-9));
      if (cars.length > 1) max = Math.min(max, c.idle ? min : this.cars.get(c.id)!.cap);
      most.set(c, Math.max(min, max));
    }
    for (let open = [...cars]; open.length;) {
      const c = open.reduce((a, b) => ((to.get(b)! * b.phases) / this.weights.get(b.id)! < (to.get(a)! * a.phases) / this.weights.get(a.id)! ? b : a)), a = to.get(c)!;
      if (a < most.get(c)!) { to.set(c, a + 1); if (this.fits(to, pools)) continue; to.set(c, a); }
      open = open.filter((x) => x !== c);
    }
    return new Map([...to].map(([c, a]) => [c.id, a]));
  }
  /** Adds up the energy of the running periods. They follow the clock, like those of the meter. */
  private count(i: Input, car: number) {
    const l = this.last;
    for (const m of [15, 30, 60]) {
      const start = Math.floor(i.t / (m * 60_000)) * m * 60_000; let s = this.sums.get(m);
      // Counted from its beginning, or nearly: a period that was only seen in part says nothing.
      if (s && s.start !== start && s.from - s.start < m * 6000) this.finished.set(m, s.home / (m * 60));
      if (!s || s.start !== start) this.sums.set(m, (s = { start, from: i.t, home: 0, car: 0, by: new Map() }));
      const d = l.t ? (i.t - Math.max(l.t, start)) / 1000 : 0; s.home += l.home * d; s.car += l.car * d; for (const [id, w] of l.by) s.by.set(id, (s.by.get(id) ?? 0) + w * d);
    }
    this.last = { t: i.t, home: Math.max(0, i.total_w), car, by: [...this.cars].map(([id, x]) => [id, x.w]) };
  }
  private target(l: Limit, i: Input) { return (l.peak ? Math.max(l.w, i.peak_w) : l.w) - (l.of === 'car' ? 0 : this.rules.margin_w); }
  private used(l: Limit, i: Input) { const s = this.sums.get(l.minutes)!; return { ws: s[l.of ?? 'home'], left: (s.start + l.minutes * 60_000 - i.t) / 1000 }; }
  /** The average this period ends with if nothing changes. Hoping that a peak is short gives fewer pauses, but more periods above the limit. */
  private ends(l: Limit, i: Input) { const { ws, left } = this.used(l, i); return (ws + this.last[l.of ?? 'home'] * left) / (l.minutes * 60); }
  /** What the cars can have of this whole period, in Ws, or of this moment, in W: all that the home leaves. */
  private available(l: Limit, i: Input, target: number, house: number) {
    if (!l.minutes) return Math.max(0, target - house);
    const { ws, left } = this.used(l, i);
    return Math.max(0, target * (l.minutes * 60 + Math.max(0, 60 - left)) - ws + this.sums.get(l.minutes)!.car - house * Math.max(60, left));
  }
  private room(l: Limit, i: Input, target: number, house: number, share: number, c?: Car) {
    if (!l.minutes) return target - house + (share - 1) * Math.max(0, target - house);
    // What is left of this period, over the time that is left. Less than a minute would swing, so its last minute goes on into
    // the next period, which has all of its budget. Otherwise the current would drop at the end of each period for nothing.
    const { ws, left } = this.used(l, i), s = this.sums.get(l.minutes)!, over = Math.max(60, left);
    // It still may not take more than what is really left of this one.
    if (share === 1 && !c) return Math.min(Math.max(0, Math.min((target * (l.minutes * 60 + over - left) - ws) / over, (target * l.minutes * 60 - ws) / Math.max(15, left))), target * 2) - house;
    // A share is of the whole period. As a share of what is left, it would always end at 100%.
    return Math.min((share * this.available(l, i, target, house) - (c ? s.by.get(c.id) ?? 0 : s.car)) / over, target * 2 * Math.max(1, share) - house);
  }
}
