type Listener = (event: any) => void;
const listeners = new Map<number, Set<Listener>>();

export function emit(userId: number, event: { type: string; [k: string]: unknown }) {
  for (const l of listeners.get(userId) ?? []) l(event);
}
export const listening = (userId: number) => listeners.has(userId);
export function subscribe(userId: number, l: Listener) {
  const set = listeners.get(userId) ?? new Set();
  listeners.set(userId, set.add(l));
  return () => { set.delete(l); if (!set.size) listeners.delete(userId); };
}
