export class Failure extends Error { status: number; constructor(status: number, message: string) { super(message); this.status = status; } }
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
