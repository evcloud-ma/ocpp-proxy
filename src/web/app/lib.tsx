import type { ComponentChildren } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';

export type Any = Record<string, any>;

export class ApiError extends Error { status: number; constructor(status: number, m: string) { super(m); this.status = status; } }
export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  let r: Response;
  try { r = await fetch('/api' + path, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); }
  catch { throw new ApiError(0, 'The server cannot be reached. Check your connection.'); }
  const data = await r.json().catch(() => null);
  if (!r.ok) {
    if (r.status === 401 && !path.startsWith('/auth/') && path !== '/me') location.assign('/app/login');
    throw new ApiError(r.status, data?.error ?? 'Something went wrong. Try again.');
  }
  return data;
}

// ---- routing ----
export function go(path: string, replace = false) {
  history[replace ? 'replaceState' : 'pushState'](null, '', path);
  dispatchEvent(new PopStateEvent('popstate'));
  scrollTo(0, 0);
}
export function usePath() {
  const [path, set] = useState(location.pathname + location.search);
  useEffect(() => { const f = () => set(location.pathname + location.search); addEventListener('popstate', f); return () => removeEventListener('popstate', f); }, []);
  return path;
}
export function Link({ href, children, ...rest }: Any) {
  return <a href={href} {...rest} onClick={(e: MouseEvent) => { if (e.metaKey || e.ctrlKey || e.shiftKey || e.button) return; e.preventDefault(); go(href); }}>{children}</a>;
}

// ---- live updates ----
type Listener = (e: Any) => void;
const listeners = new Set<Listener>();
let source: EventSource | null = null, retry: number | undefined, lost = false, hidden = 0;
const tell = (e: Any) => { for (const x of [...listeners]) x(e); };
function connect() {
  source?.close(); clearTimeout(retry);
  const mine = source = new EventSource('/api/events');
  mine.onmessage = (m) => tell(JSON.parse(m.data));
  // The browser gives up for good when it gets an error page, for example while the server restarts.
  mine.onerror = () => { lost = true; if (mine === source && mine.readyState === EventSource.CLOSED) { clearTimeout(retry); retry = window.setTimeout(() => { if (listeners.size) connect(); }, 4000); } };
  mine.onopen = () => { if (lost) { lost = false; tell({ type: 'reconnected' }); } };
}
// A phone cuts the connection of an app in the background, often without saying so.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) hidden = Date.now();
  else if (listeners.size && hidden && Date.now() - hidden > 20_000) { lost = true; connect(); }
});
export function useEvents(fn: Listener) {
  const ref = useRef(fn); ref.current = fn;
  useEffect(() => {
    const l: Listener = (e) => ref.current(e);
    listeners.add(l);
    if (!source) connect();
    return () => { listeners.delete(l); if (!listeners.size) { source?.close(); source = null; clearTimeout(retry); } };
  }, []);
}
/** Running sessions with the values that were pushed since they were loaded. */
export function useLive<T extends Any>(list: T[] | undefined): T[] {
  const [, draw] = useState(0), pushed = useRef(new Map<number, Any>()), from = useRef(list);
  useEvents((e) => { if (e.type === 'reading' && e.live.sample_count >= (pushed.current.get(e.id)?.sample_count ?? 0)) { pushed.current.set(e.id, e.live); draw((n) => n + 1); } });
  if (from.current !== list) { from.current = list; for (const s of list ?? []) if ((pushed.current.get(s.id)?.sample_count ?? 0) <= s.sample_count) pushed.current.delete(s.id); }
  return (list ?? []).map((s) => { const l = s.active ? pushed.current.get(s.id) : undefined; return l && l.sample_count >= s.sample_count ? { ...s, ...l, ...(s.energy_wh != null && l.last_wh != null ? { energy_wh: l.last_wh - s.meter_start } : {}) } : s; });
}
/** Loads data, and again whenever one of the given live events arrives. */
export function useData<T = any>(path: string | null, events: string[] = []) {
  const [state, set] = useState<{ data: T | null; error: string | null }>({ data: null, error: null });
  const timer = useRef<number | undefined>(undefined), current = useRef(path);
  current.current = path;
  const load = useCallback(async () => {
    if (!path) return;
    try { const data = await api<T>('GET', path); if (current.current === path) set({ data, error: null }); }
    catch (e) { if (current.current === path) set((s) => ({ ...s, error: (e as Error).message })); }
  }, [path]);
  useEffect(() => { void load(); }, [load]);
  useEvents((e) => { if (events.includes(e.type) || e.type === 'reconnected') { clearTimeout(timer.current); timer.current = window.setTimeout(load, 250); } });
  return { ...state, reload: load };
}

// ---- interface pieces ----
let show: (m: string) => void = () => {};
export const toast = (m: string) => show(m);
export function Toaster() {
  const [m, set] = useState(''); const t = useRef<number | undefined>(undefined);
  show = (x) => { set(x); clearTimeout(t.current); t.current = window.setTimeout(() => set(''), 5000); };
  return <div role="status" aria-live="polite">{m && <div class="toast">{m}</div>}</div>;
}
export function Button({ onClick, children, kind = 'secondary', ...rest }: Any) {
  const [busy, set] = useState(false);
  const cls = kind === 'plain' ? 'btn-plain' : kind === 'danger' ? 'btn-plain danger' : `btn btn-${kind} btn-sm`;
  return <button type="button" class={cls} disabled={busy} {...rest} onClick={async () => { set(true); try { await onClick(); } catch (e) { toast((e as Error).message); } finally { set(false); } }}>{children}</button>;
}
export function Field({ label, hint, children }: { label: string; hint?: ComponentChildren; children: ComponentChildren }) {
  return <label class="field"><span class="small" style="font-weight:500">{label}</span>{children}{hint && <span class="hint">{hint}</span>}</label>;
}
export function Form({ onSubmit, children, submit, extra }: { onSubmit: (f: Record<string, string>, el: HTMLFormElement) => Promise<unknown>; children: ComponentChildren; submit: string; extra?: ComponentChildren }) {
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  return (
    <form class="form" onSubmit={async (e) => {
      e.preventDefault(); const el = e.currentTarget as HTMLFormElement; setBusy(true); setError('');
      try { await onSubmit(Object.fromEntries(new FormData(el)) as Record<string, string>, el); } catch (x) { setError((x as Error).message); } finally { setBusy(false); }
    }}>
      {children}
      {error && <p class="error" role="alert">{error}</p>}
      <div class="row"><button class="btn btn-primary btn-sm" disabled={busy}>{submit}</button>{extra}</div>
    </form>
  );
}
export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ComponentChildren }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} onClose={onClose} aria-label={title}><div class="head" style="margin-bottom:0"><h2>{title}</h2><button type="button" class="btn-plain" style="margin-bottom:1.25rem" onClick={onClose}>Close</button></div>{children}</dialog>;
}
/** Ends a session: asks whether the charger should stop, or only the record here should be closed. */
export function EndSession({ id, online = true }: { id: number; online?: boolean }) {
  const [open, setOpen] = useState(false), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  // Errors are shown in the dialog, because a toast would be hidden behind it.
  const end = async (how: 'stop' | 'close', done: string) => {
    setBusy(true); setError('');
    try { await api('POST', `/sessions/${id}/${how}`); setOpen(false); toast(done); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return <><button type="button" class="btn btn-secondary btn-sm" onClick={() => { setError(''); setOpen(true); }}>End session</button>
    {open && <Dialog title="End session" onClose={() => setOpen(false)}>
      <div class="ways">
        <section><h3>Stop charging</h3><p>Tells the charger to stop. The session ends here once the charger confirms it, with its final meter value. This is the normal way.</p>
          {!online && <p class="hint">Not possible now: the charger is offline.</p>}
          <button type="button" class="btn btn-primary btn-sm" disabled={busy || !online} onClick={() => end('stop', 'The charger is stopping the session.')}>Stop charging</button></section>
        <section><h3>Close by hand</h3><p>Only closes the session in this app, with the last known reading. The charger is not told, so <strong>the car may keep charging</strong>. Use this only if the charger will never report the end. The session is marked for review.</p>
          <button type="button" class="btn btn-secondary btn-sm" disabled={busy} onClick={() => end('close', 'Session closed in the app.')}>Close by hand</button></section>
      </div>
      {error && <p class="error" role="alert">{error}</p>}
    </Dialog>}</>;
}
export const Loading = ({ error }: { error?: string | null }) => (error ? <p class="error" role="alert">{error}</p> : <p class="muted">Loading…</p>);
export const Empty = ({ title, children }: { title: string; children: ComponentChildren }) => <div class="empty"><strong>{title}</strong>{children}</div>;

// ---- formatting ----
export const kwh = (wh: number | null | undefined, d = 2) => ((wh ?? 0) / 1000).toLocaleString('en-GB', { minimumFractionDigits: d, maximumFractionDigits: d });
export const eur = (n: number | null | undefined) => (n == null ? '–' : new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'EUR' }).format(n));
export let zone: string | undefined;
export const setZone = (z: string) => { zone = z; };
export const when = (d: string | null, seconds = false) => (d ? new Intl.DateTimeFormat('en-GB', { timeZone: zone, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}) }).format(new Date(d)) : '–');
export const span = (a: string, b?: string | null) => { const m = Math.max(0, Math.round(((b ? Date.parse(b) : Date.now()) - Date.parse(a)) / 60_000)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`; };
export const ago = (d: string | null) => { if (!d) return 'never'; const s = (Date.now() - Date.parse(d)) / 1000; return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : when(d); };
/** The UTC instant at which a calendar day starts in the account's time zone. */
export function dayStart(day: string, add = 0) {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const target = Date.UTC(y, m - 1, d + add);
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  let t = target;
  for (let i = 0; i < 3; i++) { const p: Any = {}; for (const x of f.formatToParts(t)) p[x.type] = x.value; t += target - Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute); }
  return new Date(t).toISOString();
}
export const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

export const REVIEW: Record<string, string> = {
  'missing-stop': 'The charger never reported the end. The last reading was used.', 'missing-start': 'Only the end was reported, so the energy is unknown.',
  readings: 'Some meter readings cannot be right and were left out: the meter ran backwards, or faster than the charger can deliver.',
  meter: 'The meter value at the start or the end was missing or cannot be right.', clock: 'The charger sent a wrong date, so the time it was received was used.',
  'not-authorized': 'The tag was refused, but the charger reported a session.', 'closed-by-hand': 'Closed by hand.', 'provider-lost': 'The provider did not take all messages of this session, so its own record may be incomplete.',
};
const TONE: Record<string, string> = { Available: 'ok', Preparing: 'warn', Charging: 'busy', SuspendedEV: 'warn', SuspendedEVSE: 'warn', Finishing: 'warn', Reserved: 'warn', Unavailable: 'off', Faulted: 'fault' };
const NAME: Record<string, string> = { SuspendedEV: 'Paused by the car', SuspendedEVSE: 'Paused by the charger' };
export const Connector = ({ k }: { k: Any }) => <span class={`status ${TONE[k.status] ?? 'off'}`} title={k.info || undefined}>{k.connector_id ? `${k.connector_id}: ` : 'Station: '}{NAME[k.status] ?? k.status}{k.status === 'Faulted' && k.error_code && k.error_code !== 'NoError' ? ` (${k.error_code})` : ''}</span>;
export const route = (r: string) => (r === 'local' ? 'Local' : 'Provider');
/** The UID itself is only shown where a tag is edited. */
export const tagName = (s: Any) => s.tag_name || (s.id_tag ? 'Unknown tag' : 'No tag');

const SHAPES: Record<string, ComponentChildren> = {
  card: <><rect x="4" y="9" width="40" height="26" rx="3" /><path d="M4 16h40M9 29h10" /></>,
  fob: <><circle cx="24" cy="9" r="4.5" /><path d="M24 13.500c8 3 11 8 11 14a11 11 0 0 1-22 0c0-6 3-11 11-14z" /><circle cx="24" cy="27" r="4" /></>,
  sticker: <><path d="M24 6a16 16 0 1 0 16 16c-9 0-16-7-16-16z" /><path d="M24 6c0 9 7 16 16 16" /></>,
  wristband: <><path d="M18 14V4h12v10M18 30v10h12V30" /><rect x="14" y="14" width="20" height="16" rx="4" /></>,
  phone: <><rect x="14" y="4" width="20" height="36" rx="3" /><path d="M22 35h4" /></>,
  other: <><path d="M17 16a10 10 0 0 0 0 12M31 16a10 10 0 0 1 0 12M12 11a17 17 0 0 0 0 22M36 11a17 17 0 0 1 0 22" /><circle cx="24" cy="22" r="2.500" /></>,
};
/** The photo of a tag, or a drawing of its kind. */
export function TagPicture({ form, id, image, src, large }: { form: string; id?: number; image?: string | null; src?: string; large?: boolean }) {
  const url = src ?? (image ? `/api/tags/${id}/picture?v=${image}` : null);
  return <span class={`tag-pic${large ? ' large' : ''} ${form}`}>{url ? <img src={url} alt="" /> : <svg viewBox="0 0 48 44" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">{SHAPES[form] ?? SHAPES.other}</svg>}</span>;
}
