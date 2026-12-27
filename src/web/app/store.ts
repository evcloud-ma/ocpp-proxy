import { useEffect, useMemo, useState } from 'preact/hooks';
import { type Any, api, useEvents } from './lib';

/** Values for L1, L2 and L3. */
export type Phases = (number | null)[] | null;
/** One reading: number, time in ms, meter, power, battery, connector status, offered current, then current, power and voltage per phase, and whether the meter value counts (0), looks wrong (1) or was taken out (2). */
export type Sample = [n: number, t: number, wh: number | null, power: number | null, soc: number | null, status: string | null, offered: number | null, currents: Phases, powers: Phases, volts: Phases, flag?: number];

/** The readings of one session, in order of time. Loaded once; after that only the missing ones are fetched. */
export class Store {
  rows: Sample[] = []; have = 0; loaded = false; error: string | null = null; watchers = new Set<() => void>();
  private rev: number | undefined; private stale = false;
  private want = 0; private busy = false; private load: (after: number) => Promise<{ count: number; readings: Sample[] }>;
  constructor(load: Store['load']) { this.load = load; }

  /** Adds readings that follow on from what is here. Returns false when some are missing in between. */
  private add(list: Sample[]): boolean {
    const fresh = list.filter((x) => x[0] > this.have).sort((a, b) => a[0] - b[0]);
    if (!fresh.length) return true;
    if (fresh.some((x, i) => x[0] !== this.have + 1 + i)) return false;
    const last = this.rows.at(-1), late = fresh.some((x, i) => x[1] < (i ? fresh[i - 1]![1] : last?.[1] ?? -Infinity));
    this.rows = [...this.rows, ...fresh];
    if (late) this.rows.sort((a, b) => a[1] - b[1] || a[0] - b[0]); // a charger may hand in old readings afterwards
    this.have += fresh.length;
    return true;
  }
  private tell() { for (const w of this.watchers) w(); }

  /** Makes sure that everything up to number `count` is here. */
  async upTo(count: number) {
    this.want = Math.max(this.want, count);
    if (this.busy || (this.loaded && this.have >= this.want)) return;
    this.busy = true;
    try {
      do {
        const r = await this.load(this.have), before = this.have;
        if (!this.add(r.readings)) throw new Error('Some readings are missing. Reload the page.');
        this.want = Math.max(this.want, r.count);
        if (this.have === before) this.want = before; // the server has nothing more
      } while (this.have < this.want);
      this.loaded = true; this.error = null;
    } catch (e) { this.error = (e as Error).message; } finally { this.busy = false; this.tell(); }
    if (this.stale) this.again();
  }
  /** Loads everything anew when the marks of older readings changed, which the server counts in `rev`. */
  version(rev: number) {
    const known = this.rev; this.rev = rev;
    if (known !== undefined && known !== rev) this.again();
  }
  private again() {
    this.stale = this.busy;
    if (this.busy) return;
    this.rows = []; this.have = 0; this.loaded = false; this.tell();
    void this.upTo(this.want);
  }
  /** Takes readings that the server pushed. */
  push(list: Sample[]) {
    if (!list.length) return;
    if (this.loaded && !this.busy && this.add(list)) return this.tell();
    void this.upTo(Math.max(...list.map((x) => x[0])));
  }
}

const stores = new Map<number, Store>();
const open = (id: number) => {
  const s = stores.get(id) ?? new Store((after) => api('GET', `/sessions/${id}/readings?after=${after}`));
  stores.delete(id); stores.set(id, s); // the most recently opened comes last
  for (const old of stores.keys()) { if (stores.size <= 20) break; if (!stores.get(old)!.watchers.size) stores.delete(old); }
  return s;
};
/** Nothing of one account may be left for the next. */
export const forget = () => stores.clear();

export function useReadings(s: Any): Store {
  const store = useMemo(() => open(s.id), [s.id]), [, draw] = useState(0);
  useEffect(() => { const w = () => draw((n) => n + 1); store.watchers.add(w); return () => { store.watchers.delete(w); }; }, [store]);
  useEffect(() => { store.version(s.readings_rev ?? 0); }, [store, s.readings_rev]);
  useEffect(() => { void store.upTo(s.sample_count); }, [store, s.sample_count]);
  useEvents((e) => { if (e.type === 'reading' && e.id === s.id) store.push(e.samples); else if (e.type === 'reconnected') void store.upTo(store.have + 1); });
  return store;
}
