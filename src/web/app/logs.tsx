import { useEffect, useRef, useState } from 'preact/hooks';
import { type Any, api, Field, go, Loading, toast, useData, useEvents, zone } from './lib';

const time = (d: string) => new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 1 } as any).format(new Date(d));
const day = (d: string) => new Intl.DateTimeFormat('en-GB', { timeZone: zone, day: '2-digit', month: 'short' }).format(new Date(d));
const WAY: Record<string, string> = { 'charger in': 'Charger → app', 'charger out': 'App → charger', 'provider in': 'Provider → app', 'provider out': 'App → provider' };
// The numbers of tags are only shown where a tag is edited. Also finds them in JSON that is quoted inside JSON.
const hideTags = (t: string) => t.replace(/(\\*"(?:parent)?idTag\\*"\s*:\s*\\*")[^"\\]+/gi, '$1hidden');
const pretty = (t: string) => { try { return JSON.stringify(JSON.parse(t), null, 2); } catch { return t; } };
const ACTIONS = ['Authorize', 'BootNotification', 'StartTransaction', 'StopTransaction', 'MeterValues', 'StatusNotification', 'DataTransfer', 'RemoteStartTransaction', 'RemoteStopTransaction', 'GetConfiguration', 'ChangeConfiguration', 'TriggerMessage', 'Reset'];

/** A message. The list holds only the start of a long one, so the rest is loaded when it is opened. */
function Entry({ l, name }: { l: Any; name: string | null }) {
  const [full, setFull] = useState<string | null>(null);
  const open = async (e: Event) => { if (!(e.currentTarget as HTMLDetailsElement).open || !l.cut || full !== null) return; try { setFull((await api('GET', `/logs/${l.id}?ts=${encodeURIComponent(l.ts)}`)).payload); } catch (x) { toast((x as Error).message); } };
  return <details onToggle={open}>
    <summary><span title={day(l.ts)}>{time(l.ts)}</span><span>{WAY[`${l.peer} ${l.dir}`]}{name && <span class="sub">{name}</span>}</span><span class={l.kind === 'error' || l.kind === 'invalid' ? 'bad' : ''}>{l.action ?? 'Unreadable'}{l.kind === 'result' ? ' ✓' : l.kind === 'error' ? ' error' : ''}</span><span class="body">{hideTags(l.payload)}</span></summary>
    <pre>{day(l.ts)} {time(l.ts)}{'\n'}{pretty(hideTags(full ?? l.payload))}{l.cut && full === null ? '…' : ''}</pre></details>;
}

export function Logs({ search }: { search: string }) {
  const p = new URLSearchParams(search), charger = p.get('charger') ?? '', action = p.get('action') ?? '', peer = p.get('peer') ?? '', text = p.get('text') ?? '', beats = p.get('heartbeats') === '1';
  const { data: over } = useData('/overview');
  const [rows, setRows] = useState<Any[] | null>(null), [error, setError] = useState(''), [live, setLive] = useState(true), [more, setMore] = useState(true);
  const query = p.toString(), latest = useRef(query); latest.current = query;
  const load = async (before?: string) => {
    try {
      const r: Any[] = await api('GET', `/logs?${query}&limit=100${before ? `&before=${encodeURIComponent(before)}` : ''}`);
      if (latest.current !== query) return;
      setMore(r.length === 100); setError(''); setRows((old) => (before ? [...(old ?? []), ...r] : r));
    } catch (e) { setError((e as Error).message); }
  };
  useEffect(() => { setRows(null); void load(); }, [query]);
  useEvents((e) => {
    if (e.type === 'reconnected' && live) return void load();
    if (e.type !== 'log' || !live) return;
    const l = e.entry;
    if ((charger && String(l.charger_id) !== charger) || (action && l.action !== action) || (peer && l.peer !== peer) || (!beats && l.action === 'Heartbeat') || (text && !l.payload.toLowerCase().includes(text.toLowerCase()))) return;
    setRows((old) => (old ? [l, ...old].slice(0, 1000) : old));
  });
  const set = (k: string, v: string) => { const n = new URLSearchParams(query); if (v) n.set(k, v); else n.delete(k); go(`/app/logs${n.size ? `?${n}` : ''}`, true); };
  const name = (id: number) => over?.chargers.find((c: Any) => c.id === id)?.name ?? `Charger ${id}`;
  return (
    <>
      <div class="head"><div><h1>OCPP log</h1><p>Messages are kept for 90 days, heartbeats for 7.</p></div><label class="check"><input type="checkbox" checked={live} onChange={(e) => { setLive(e.currentTarget.checked); if (e.currentTarget.checked) void load(); }} />Follow live</label></div>
      <div class="filters">
        <Field label="Charger"><select class="input" value={charger} onChange={(e) => set('charger', e.currentTarget.value)}><option value="">All</option>{over?.chargers.map((c: Any) => <option value={c.id}>{c.name}</option>)}</select></Field>
        <Field label="Message"><select class="input" value={action} onChange={(e) => set('action', e.currentTarget.value)}><option value="">All</option>{ACTIONS.map((a) => <option>{a}</option>)}</select></Field>
        <Field label="Connection"><select class="input" value={peer} onChange={(e) => set('peer', e.currentTarget.value)}><option value="">Both</option><option value="charger">Charger</option><option value="provider">Provider</option></select></Field>
        <Field label="Contains"><input class="input" type="search" value={text} onChange={(e) => set('text', e.currentTarget.value)} /></Field>
        <label class="check" style="padding-bottom:.5rem"><input type="checkbox" checked={beats} onChange={(e) => set('heartbeats', e.currentTarget.checked ? '1' : '')} />Show heartbeats</label>
      </div>
      {error && <p class="error" role="alert">{error}</p>}
      {!rows ? !error && <Loading /> : !rows.length ? <p class="muted">No messages match.</p> : <div class="log">{rows.map((l) => <Entry key={`${l.ts}${l.msg_id}${l.dir}${l.peer}`} l={l} name={charger ? null : name(l.charger_id)} />)}</div>}
      {rows && rows.length > 0 && more && <button class="btn btn-secondary btn-sm gap-top" onClick={() => { setLive(false); void load(rows.at(-1)!.ts); }}>Load older</button>}
    </>
  );
}
