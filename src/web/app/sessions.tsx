import { useMemo, useState } from 'preact/hooks';
import { type Any, api, Button, dayStart, Empty, eur, Field, go, kwh, Link, Loading, REVIEW, route, span, tagName, toast, today, useData, useLive, when } from './lib';
import { downloadCsv, printReport, reportHtml } from './report';
import { Readings } from './readings';

const KEYS = ['from', 'to', 'charger', 'tag', 'route', 'status'] as const;
const PAGE = 50, MAX = 10_000;
const monthEdges = (back: number) => { const [y, m] = today().split('-').map(Number) as [number, number]; const iso = (d: number, mm: number) => new Date(Date.UTC(y, mm, d)).toISOString().slice(0, 10); return { from: iso(1, m - 1 - back), to: iso(0, m - back) }; };

export function Sessions({ search, me }: { search: string; me: Any }) {
  const q = useMemo(() => { const p = new URLSearchParams(search), o: Any = {}; for (const k of KEYS) if (p.get(k)) o[k] = p.get(k); return o; }, [search]);
  const [page, setPage] = useState(0);
  const { data: over } = useData('/overview'), { data: tags } = useData('/tags');
  const api_q = (extra: Any) => { const p = new URLSearchParams(); for (const k of KEYS) if (q[k]) p.set(k, k === 'from' ? dayStart(q[k]) : k === 'to' ? dayStart(q[k], 1) : q[k]); for (const [k, v] of Object.entries(extra)) p.set(k, String(v)); return `/sessions?${p}`; };
  const { data, error } = useData(api_q({ limit: PAGE, offset: page * PAGE }), ['session']), rows = useLive(data?.sessions as Any[] | undefined);
  // The total grows along with the running sessions on this page.
  const grown = rows.reduce((sum, s, i) => sum + (s.energy_wh ?? 0) - (data.sessions[i].energy_wh ?? 0), 0);
  const set = (o: Any) => { const p = new URLSearchParams(); for (const [k, v] of Object.entries({ ...q, ...o })) if (v) p.set(k, String(v)); setPage(0); go(`/app/sessions${p.size ? `?${p}` : ''}`, true); };
  const all = async () => {
    const r = await api('GET', api_q({ limit: MAX }));
    if (r.totals.count > MAX) throw new Error('There are more than 10,000 sessions. Choose a shorter period.');
    if (!r.sessions.length) throw new Error('No sessions match these filters.');
    return r.sessions.reverse() as Any[];
  };
  const period = q.from || q.to ? `${q.from ?? 'Start'} to ${q.to ?? today()}` : 'All sessions', name = `charging-sessions${q.from ? `-${q.from}` : ''}${q.to ? `-${q.to}` : ''}`;
  const filters = [q.charger && `Charger: ${over?.chargers.find((c: Any) => String(c.id) === q.charger)?.name ?? q.charger}`, q.tag && `Tag: ${tags?.tags.find((t: Any) => String(t.id) === q.tag)?.name ?? q.tag}`, q.route && `Handled by: ${route(q.route)}`, q.status && `State: ${{ active: 'running', done: 'ended', review: 'to review' }[q.status as string]}`].filter(Boolean) as string[];
  return (
    <>
      <div class="head"><h1>Sessions</h1><div class="row"><Button onClick={async () => downloadCsv(await all(), name)}>Export CSV</Button><Button onClick={async () => printReport(reportHtml(await all(), { period, filters, username: me.username, name }))}>Print or save PDF</Button></div></div>
      <div class="filters">
        <Field label="From"><input class="input" type="date" value={q.from ?? ''} onChange={(e) => set({ from: e.currentTarget.value })} /></Field>
        <Field label="To"><input class="input" type="date" value={q.to ?? ''} onChange={(e) => set({ to: e.currentTarget.value })} /></Field>
        <Field label="Charger"><select class="input" value={q.charger ?? ''} onChange={(e) => set({ charger: e.currentTarget.value })}><option value="">All</option>{over?.chargers.map((c: Any) => <option value={c.id}>{c.name}</option>)}</select></Field>
        <Field label="Tag"><select class="input" value={q.tag ?? ''} onChange={(e) => set({ tag: e.currentTarget.value })}><option value="">All</option>{tags?.tags.map((t: Any) => <option value={t.id}>{t.name}</option>)}</select></Field>
        <Field label="Handled by"><select class="input" value={q.route ?? ''} onChange={(e) => set({ route: e.currentTarget.value })}><option value="">All</option><option value="local">This app</option><option value="provider">Provider</option></select></Field>
        <Field label="State"><select class="input" value={q.status ?? ''} onChange={(e) => set({ status: e.currentTarget.value })}><option value="">All</option><option value="active">Running</option><option value="done">Ended</option><option value="review">To review</option></select></Field>
        <div class="row"><button class="btn-plain" onClick={() => set(monthEdges(0))}>This month</button><button class="btn-plain" onClick={() => set(monthEdges(1))}>Last month</button>{Object.keys(q).length > 0 && <button class="btn-plain" onClick={() => go('/app/sessions', true)}>Clear</button>}</div>
      </div>
      {!data ? <Loading error={error} /> : <>
        <div class="totals"><div><b>{data.totals.count}</b><span>sessions</span></div><div><b>{kwh(data.totals.energy_wh + grown)} kWh</b><span>energy</span></div>{data.totals.cost_total != null && <div><b>{eur(data.totals.cost_total)}</b><span>incl. VAT, ended sessions</span></div>}</div>
        {!data.sessions.length ? <Empty title="No sessions here"><p>{Object.keys(q).length ? 'Try a longer period or fewer filters.' : 'Sessions appear as soon as a charger reports one.'}</p></Empty>
          : <div class="table-wrap"><table><thead><tr><th>Start</th><th>Duration</th><th>Charger</th><th>Tag</th><th>Handled by</th><th class="end">Energy</th><th class="amount">Price</th></tr></thead><tbody>{rows.map((s: Any) => <tr>
            <th scope="row" class="nowrap"><Link class="link" href={`/app/sessions/${s.id}`}>{when(s.started_at)}</Link></th><td class="nowrap">{s.active ? <span class="status busy">Running</span> : span(s.started_at, s.stopped_at)}</td><td>{s.charger_name}<span class="sub">Connector {s.connector_id}</span></td><td>{tagName(s)}{s.tag_name && <span class="sub mono">{s.id_tag}</span>}</td>
            <td>{route(s.route)} {s.review.length > 0 && <span class="chip warn">To review</span>}{s.auth_status !== 'Accepted' && <span class="sub">Refused: {s.auth_status}</span>}</td><td class="end num nowrap">{kwh(s.energy_wh)} kWh</td><td class="amount">{eur(s.cost_total)}</td></tr>)}</tbody></table></div>}
        {data.totals.count > PAGE && <div class="row gap-top"><button class="btn btn-secondary btn-sm" disabled={!page} onClick={() => setPage(page - 1)}>Newer</button><span class="muted">Page {page + 1} of {Math.ceil(data.totals.count / PAGE)}</span><button class="btn btn-secondary btn-sm" disabled={(page + 1) * PAGE >= data.totals.count} onClick={() => setPage(page + 1)}>Older</button></div>}
      </>}
    </>
  );
}

const LINE: Record<string, string> = { FLAT: 'Session fee', ENERGY: 'Energy', TIME: 'Charging time', PARKING_TIME: 'Idle time' };
export function Session({ id }: { id: number }) {
  const { data, error, reload } = useData(`/sessions/${id}`, ['session']), list = useMemo(() => (data ? [data as Any] : undefined), [data]), [s] = useLive(list);
  if (!s) return <Loading error={error} />;
  const wh = s.energy_wh ?? (s.last_wh ?? s.meter_start) - s.meter_start;
  return (
    <>
      <div class="head"><div><h1>{kwh(wh)} kWh on {s.charger_name}</h1><p>{when(s.started_at)}{s.active ? ', still running' : ` to ${when(s.stopped_at)}`}</p></div>{s.active && <div class="row"><Button kind="primary" onClick={async () => { await api('POST', `/sessions/${id}/stop`); toast('The charger is stopping the session.'); }}>Stop charging</Button><Button kind="plain" onClick={async () => { if (confirm('Close this session with the last known reading? Use this only if the charger will not report the end.')) { await api('POST', `/sessions/${id}/close`); await reload(); } }}>Close by hand</Button></div>}</div>
      {s.review.length > 0 && <div class="notice bad" style="margin-bottom:2rem"><strong>Check this session</strong>{s.review.map((r: string) => <p>{REVIEW[r] ?? r}</p>)}</div>}
      <dl class="facts"><div><dt>Tag</dt><dd>{tagName(s)}<span class="sub mono">{s.id_tag}</span></dd></div><div><dt>Handled by</dt><dd>{s.route === 'local' ? 'This app' : 'Provider'}<span class="sub">{{ app: 'Started from the dashboard', provider: 'Started remotely by the provider', tap: 'Started at the charger', import: 'Added by hand' }[s.source as string]}</span></dd></div>
        <div><dt>Duration</dt><dd>{span(s.started_at, s.stopped_at)}</dd></div><div><dt>Connector</dt><dd>{s.connector_id}</dd></div><div><dt>Meter</dt><dd class="num">{s.meter_start} to {s.meter_stop ?? s.last_wh ?? '–'} Wh</dd></div><div><dt>Answer to the tag</dt><dd>{s.auth_status}</dd></div>
        <div><dt>Transaction number</dt><dd class="num">{s.tx_id}{s.provider_tx_id != null && s.provider_tx_id !== s.tx_id && <span class="sub">At the provider: {s.provider_tx_id}</span>}</dd></div><div><dt>Stop reason</dt><dd>{s.stop_reason ?? '–'}</dd></div></dl>
      {s.cost && <section class="block"><h2>Price{s.active ? ' so far' : ''}</h2><div class="table-wrap" style="max-width:40rem"><table><tbody>{s.cost.lines.map((l: Any) => <tr><th scope="row">{LINE[l.type]}</th><td class="num">{l.type === 'FLAT' ? '' : `${l.volume.toLocaleString('en-GB', { maximumFractionDigits: 3 })} ${l.unit} × ${eur(l.price)}`}</td><td class="amount">{eur(l.amount)}</td></tr>)}
        <tr><th scope="row">VAT</th><td /><td class="amount">{eur(s.cost.vat)}</td></tr><tr class="total"><th scope="row">Total incl. VAT</th><td /><td class="amount">{eur(s.cost.incl_vat)}</td></tr></tbody></table></div></section>}
      {s.sample_count > 0 && <section class="block"><Readings s={s} title={<h2>Readings</h2>} /></section>}
    </>
  );
}
