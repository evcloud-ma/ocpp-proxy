type Listener = (event: any) => void;
const listeners = new Map<number, Set<Listener>>();

export function emit(userId: number, event: { type: string; [k: string]: unknown }) {
  for (const l of listeners.get(userId) ?? []) l(event);
}
/** Open streams of live events. `who` is the sign-in or the API key they belong to, and they end together with it. */
const streams = new Map<number, Set<{ who: string; end: () => void }>>();
export function openStream(userId: number, who: string, end: () => void) {
  const set = streams.get(userId) ?? new Set(), s = { who, end };
  if (set.size >= 20) return null;
  streams.set(userId, set.add(s));
  return () => { set.delete(s); if (!set.size && streams.get(userId) === set) streams.delete(userId); };
}
export function endStreams(userId: number, which: (who: string) => boolean) {
  for (const s of [...(streams.get(userId) ?? [])]) if (which(s.who)) s.end();
}
export const listening = (userId: number) => listeners.has(userId);
export function subscribe(userId: number, l: Listener) {
  const set = listeners.get(userId) ?? new Set();
  listeners.set(userId, set.add(l));
  return () => { set.delete(l); if (!set.size) listeners.delete(userId); };
}
