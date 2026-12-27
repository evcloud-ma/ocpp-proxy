/** The arithmetic behind the graphs, kept apart from the drawing so that it can be tested. */
export type View = [from: number, to: number];
export interface Dot { t: number; v: number }
export const MIN_SPAN = 60_000;

/** Round values that cover the range, about `count` of them. */
export function ticks(lo: number, hi: number, count = 4): number[] {
  if (!(hi > lo)) hi = lo + 1;
  const raw = (hi - lo) / count, p = 10 ** Math.floor(Math.log10(raw)), step = ([1, 2, 2.5, 5, 10].find((m) => m * p >= raw * 0.999) ?? 10) * p;
  const first = Math.floor(lo / step + 1e-9), last = Math.ceil(hi / step - 1e-9), out: number[] = [];
  for (let i = first; i <= last; i++) out.push(Number((i * step).toPrecision(12)));
  return out;
}

const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 2880, 10080].map((m) => m * 60_000);
/** Whole minutes, hours or days inside the view. `offset` is the time zone's distance from UTC. */
export function timeTicks([a, b]: View, count: number, offset = 0): number[] {
  const step = STEPS.find((s) => (b - a) / s <= count) ?? Math.ceil((b - a) / count / 86_400_000) * 86_400_000, out: number[] = [];
  for (let t = Math.ceil((a + offset) / step) * step - offset; t <= b; t += step) out.push(t);
  return out;
}

/** Keeps a view inside the full range. The full range itself is `null`, so that it grows with a running session. */
export function clamp([a, b]: View, full: View): View | null {
  const span = Math.max(b - a, Math.min(MIN_SPAN, full[1] - full[0]));
  if (span >= (full[1] - full[0]) * 0.999) return null;
  const from = Math.min(Math.max(a, full[0]), full[1] - span);
  return [from, from + span];
}
/** Zooms around a moment, which stays where it is on the screen. A factor below 1 zooms in. */
export function zoom([a, b]: View, full: View, factor: number, at: number): View | null {
  const f = Math.max(factor, Math.min(1, MIN_SPAN / (b - a)));
  return clamp([at - (at - a) * f, at + (b - at) * f], full);
}

/** The position of the dot closest in time. */
export function nearest(dots: Dot[], t: number): number {
  let lo = 0, hi = dots.length - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (dots[mid]!.t < t) lo = mid + 1; else hi = mid; }
  return lo > 0 && t - dots[lo - 1]!.t <= dots[lo]!.t - t ? lo - 1 : lo;
}

/** The dots worth drawing: those on screen and one on each side. More than the screen can show are thinned to the first, lowest, highest and last of each step, so peaks stay. */
export function thin(dots: Dot[], [a, b]: View, steps: number): Dot[] {
  let from = dots.findIndex((d) => d.t >= a), to = dots.findLastIndex((d) => d.t <= b);
  if (from < 0) from = dots.length;
  from = Math.max(0, from - 1); to = Math.min(dots.length - 1, to + 1);
  if (to - from + 1 <= steps * 4) return dots.slice(from, to + 1);
  const out = [dots[from]!], width = (b - a) / steps;
  for (let i = from + 1; i < to;) {
    const step = Math.floor((dots[i]!.t - a) / width); let lo = i, hi = i, end = i;
    for (; end < to && Math.floor((dots[end]!.t - a) / width) === step; end++) { if (dots[end]!.v < dots[lo]!.v) lo = end; if (dots[end]!.v > dots[hi]!.v) hi = end; }
    for (const k of [...new Set([i, lo, hi, end - 1])].sort((x, y) => x - y)) out.push(dots[k]!);
    i = end;
  }
  out.push(dots[to]!);
  return out;
}

/** Lowest and highest value on screen, counting where the line crosses the edges. */
export function extent(dots: Dot[], [a, b]: View): [number, number] | null {
  let lo = Infinity, hi = -Infinity;
  const see = (v: number) => { lo = Math.min(lo, v); hi = Math.max(hi, v); };
  dots.forEach((d, i) => {
    if (d.t >= a && d.t <= b) see(d.v);
    const n = dots[i + 1];
    if (n) for (const edge of [a, b]) if (d.t < edge && n.t > edge) see(d.v + ((n.v - d.v) * (edge - d.t)) / (n.t - d.t));
  });
  return lo <= hi ? [lo, hi] : null;
}
