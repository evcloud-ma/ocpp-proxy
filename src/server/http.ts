export class Failure extends Error { status: number; constructor(status: number, message: string) { super(message); this.status = status; } }
/** Counts attempts per key over some time. Every attempt counts when it arrives, so that a burst cannot slip through. */
export class Limiter {
  private seen = new Map<string, { n: number; until: number }>();
  /** Counts one more attempt. Returns null when there were too many, or else a function that gives this one back. */
  take(key: string, max: number, seconds: number): (() => void) | null {
    const now = Date.now();
    let c = this.seen.get(key);
    if (!c || c.until < now) { this.seen.delete(key); this.trim(now); this.seen.set(key, c = { n: 0, until: now + seconds * 1000 }); }
    if (c.n >= max) return null;
    c.n++;
    return () => { c.n = Math.max(0, c.n - 1); };
  }
  /** Whether the next attempt would be refused. Counts nothing. */
  full(key: string, max: number) { const c = this.seen.get(key); return c !== undefined && c.until >= Date.now() && c.n >= max; }
  private trim(now: number) {
    if (this.seen.size < 10_000) return;
    for (const [k, c] of this.seen) if (c.until < now) this.seen.delete(k);
    for (const k of this.seen.keys()) { if (this.seen.size < 10_000) break; this.seen.delete(k); } // the oldest first
  }
}
export const bad = (message: string): never => { throw new Failure(400, message); };
export const missing = (what: string): never => { throw new Failure(404, `${what} not found.`); };

export function str(v: unknown, what: string, min = 1, max = 200, trim = true): string {
  if (typeof v !== 'string') return bad(`${what} is missing.`);
  const s = trim ? v.trim() : v;
  if (s.includes('\u0000')) bad(`${what} contains characters that are not allowed.`);
  if (s.length < min) bad(min > 1 && s.length ? `${what} needs at least ${min} characters.` : `${what} is missing.`);
  if (s.length > max) bad(`${what} is too long.`);
  return s;
}
export const opt = (v: unknown, what: string, max = 200) => (v == null || v === '' ? null : str(v, what, 1, max));
export const id = (v: unknown, what = 'Item'): number => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : missing(what); };
export const date = (v: unknown, what: string): Date | null => {
  if (v == null || v === '') return null;
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? bad(`${what} is not a valid date.`) : d;
};
