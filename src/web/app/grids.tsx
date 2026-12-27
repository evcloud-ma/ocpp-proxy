import { useState } from 'preact/hooks';
import { type Any, api, Button, Dialog, Empty, Field, Form, Link, Loading, toast, useData, ago } from './lib';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], WEEK = [1, 2, 3, 4, 5, 6, 0];
const kw = (w: number) => `${(w / 1000).toLocaleString('en-GB', { maximumFractionDigits: 2 })} kW`;
const KINDS: [string, string, Any][] = [
  ['peak', 'The peak of the month', { w: 2500, peak: true, minutes: 15 }], ['average', 'An average that costs more above a step', { w: 5000, minutes: 60 }], ['fixed', 'Power I may never exceed', { w: 9200, minutes: 0 }], ['car', 'Power for the chargers only', { w: 4200, minutes: 0, of: 'car' }],
];
const kind = (l: Any) => (l.of === 'car' ? 'car' : l.peak ? 'peak' : l.minutes ? 'average' : 'fixed');
const HINT: Record<string, string> = {
  peak: 'The highest peak so far this month may be used again, but never less than this.', average: 'The average stays below this.', fixed: 'Such as the power in your contract. Percentages above 100 do not go past it.', car: 'Whatever the rest of the home uses.',
};
const REASON: Record<string, string> = { start: 'charging', room: 'charging', busy: 'charging slower, the home needs power', pause: 'paused, there is no room', turn: 'taking turns', 'not-allowed': 'waiting for the hours you chose', 'no-meter': 'on the safe current, there are no readings' };
/** What balancing does with a charger now, in a few words. */
export const balancing = (b: Any) => (b.ignored ? 'The charger does not follow its limit' : `${b.limit ? `Up to ${b.limit} A` : 'On hold'}: ${b.limit || b.reason !== 'turn' ? REASON[b.reason] : 'waiting for its turn'}`);
const hoursText = (hours: Any[]) => hours.map((h) => `${h.from} to ${h.to}${h.days ? ` (${WEEK.filter((d) => h.days.includes(d)).map((d) => DAYS[d]).join(', ')})` : ''}`).join(', ');
function limitText(l: Any) {
  const over = l.minutes ? ` on average per ${l.minutes === 60 ? 'hour' : `${l.minutes} minutes`}` : '';
  return `${l.peak ? `The month’s peak, at least ${kw(l.w)}` : `${kw(l.w)}${l.of === 'car' ? ' for the chargers' : ''}`}${over}${l.when ? `, ${hoursText(l.when)}` : ''}`;
}

function Periods({ value, set }: { value: Any[]; set: (v: Any[]) => void }) {
  const edit = (i: number, o: Any) => set(value.map((h, j) => (j === i ? { ...h, ...o } : h)));
  return <div class="form">{value.map((h, i) => <div class="form"><div class="grid4"><Field label="From"><input class="input" type="time" required value={h.from} onChange={(e) => edit(i, { from: e.currentTarget.value })} /></Field><Field label="To"><input class="input" type="time" required value={h.to} onChange={(e) => edit(i, { to: e.currentTarget.value })} /></Field></div>
    <div class="days">{WEEK.map((d) => <label class="check"><input type="checkbox" checked={!h.days || h.days.includes(d)} onChange={(e) => { const days = WEEK.filter((x) => (x === d ? e.currentTarget.checked : !h.days || h.days.includes(x))); edit(i, { days: days.length === 7 ? undefined : days }); }} />{DAYS[d]}</label>)}</div>
    <button type="button" class="btn-plain danger" style="justify-self:start" onClick={() => set(value.filter((_, j) => j !== i))}>Remove these hours</button></div>)}
    <button type="button" class="btn-plain" style="justify-self:start" onClick={() => set([...value, { from: '22:00', to: '07:00' }])}>Add hours</button></div>;
}

const MORE: [string, string, string, number][] = [
  ['margin_w', 'Margin (W)', 'Kept free below each limit.', 100], ['settle_s', 'Wait after a change (s)', 'Raise it for fewer changes.', 30], ['raise_s', 'Room needed before going up (s)', '', 60], ['stop_s', 'Too little room before a pause (s)', '', 15],
  ['start_s', 'Room needed before starting again (s)', '', 600], ['turn_s', 'Shortest turn (s)', 'When there is no room for all cars.', 3600], ['stale_s', 'Readings are missing after (s)', '', 60], ['safe_a', 'Current without readings (A)', 'For all chargers together. 0 pauses.', 6],
];
function GridForm({ g, me, onClose, saved }: { g?: Any; me: Any; onClose: () => void; saved: () => void }) {
  const all = useData('/overview'), [limits, setLimits] = useState<Any[]>(g?.rules.limits ?? [KINDS[0]![2]]), [hours, setHours] = useState<Any[]>(g?.rules.hours ?? []);
  const [mine, setMine] = useState<Record<number, Any>>(() => Object.fromEntries((g?.chargers ?? []).map((c: Any) => [c.id, c])));
  const zones: string[] = (Intl as any).supportedValuesOf?.('timeZone') ?? [me.timezone], zone = g?.timezone ?? me.timezone;
  const edit = (i: number, o: Any) => setLimits(limits.map((l, j) => (j === i ? { ...l, ...o } : l))), put = (id: number, o: Any) => setMine({ ...mine, [id]: { ...mine[id], ...o } });
  const shares = Object.values(mine).map((c) => c.share), sum = shares.reduce((n: number, s) => n + (s ?? 0), 0);
  return (
    <Dialog title={g ? 'Edit grid' : 'New grid'} onClose={onClose}>{!all.data ? <Loading error={all.error} /> : <Form submit="Save grid" onSubmit={async (f) => {
      const rules: Any = { limits, hours: hours.length ? hours : null, fuse_a: f.fuse_a ? Number(f.fuse_a) : null }; for (const [k] of MORE) rules[k] = Number(f[k]);
      await api(g ? 'PUT' : 'POST', g ? `/grids/${g.id}` : '/grids', { name: f.name, timezone: f.timezone, enabled: 'enabled' in f, rules, chargers: Object.entries(mine).map(([id, c]) => ({ id: Number(id), share: c.share ?? null, max_a: c.max_a, phases: c.phases, phase: c.phase })) });
      toast('Grid saved.'); saved();
    }}>
      <div class="field-row"><Field label="Name"><input class="input" name="name" defaultValue={g?.name ?? ''} placeholder="Home" required maxLength={80} /></Field>
        <Field label="Time zone"><select class="input" name="timezone">{[...new Set([zone, ...zones])].map((z) => <option selected={z === zone}>{z}</option>)}</select></Field></div>
      <label class="check"><input type="checkbox" name="enabled" defaultChecked={g?.enabled ?? false} /><span>Balance the chargers<span class="sub">Never above the limit that you set on a charger. Sessions of your provider are included.</span></span></label>

      <h3>Limits</h3>
      {limits.map((l, i) => <fieldset class="element" key={i}><legend class="small" style="font-weight:600">Limit {i + 1}</legend>
        <Field label="Kind" hint={HINT[kind(l)]}><select class="input" value={kind(l)} onChange={(e) => { const k = KINDS.find((x) => x[0] === e.currentTarget.value)!; setLimits(limits.map((x, j) => (j === i ? { ...k[2], ...(x.when ? { when: x.when } : {}) } : x))); }}>{KINDS.map(([k, label]) => <option value={k}>{label}</option>)}</select></Field>
        <div class="field-row"><Field label="Power (kW)"><input class="input" type="number" min="0" max="1000" step="any" required value={l.w / 1000} onChange={(e) => edit(i, { w: Math.round(Number(e.currentTarget.value) * 1000) })} /></Field>
          <Field label="Counted"><select class="input" value={String(l.minutes)} onChange={(e) => edit(i, { minutes: Number(e.currentTarget.value) })}>{(kind(l) === 'average' ? [15, 30, 60] : kind(l) === 'peak' ? [15, 30, 60, 0] : [0]).map((m) => <option value={m}>{m ? `Average of ${m} minutes` : 'At every moment'}</option>)}</select></Field></div>
        <details open={Boolean(l.when)}><summary class="small">Only at some hours</summary><div class="gap-top"><Periods value={l.when ?? []} set={(v) => edit(i, { when: v.length ? v : undefined })} /></div></details>
        <button type="button" class="btn-plain danger" style="justify-self:start" onClick={() => setLimits(limits.filter((_, j) => j !== i))}>Remove this limit</button></fieldset>)}
      <button type="button" class="btn-plain" style="justify-self:start" onClick={() => setLimits([...limits, KINDS[2]![2]])}>Add a limit</button>
      <Field label="Main fuse (A per phase)" hint="Optional. Your meter has to send the current of each phase."><input class="input" name="fuse_a" type="number" min="6" max="400" step="any" defaultValue={g?.rules.fuse_a ?? ''} /></Field>

      <h3>Charge only at these hours</h3>
      {!hours.length && <p class="hint">At all hours.</p>}<Periods value={hours} set={setHours} />

      <h3>Chargers</h3>
      <p class="hint">The share is how much of the available power a charger uses: 70% always leaves 30%, and 130% goes past the monthly peak or average on purpose. Leave it empty to divide what is left evenly.</p>
      {!all.data.chargers.length && <p class="hint">Add a charger first.</p>}
      {all.data.chargers.map((c: Any) => { const m = mine[c.id], other = c.grid_id && c.grid_id !== g?.id; return <fieldset class="element" key={c.id}><label class="check"><input type="checkbox" checked={Boolean(m)} onChange={(e) => { const { [c.id]: _, ...rest } = mine; setMine(e.currentTarget.checked ? { ...rest, [c.id]: { share: null, max_a: 16, phases: 1, phase: 1 } } : rest); }} /><span>{c.name}{other && <span class="sub">Now on another grid. Choosing it here moves it.</span>}</span></label>
        {m && <div class="grid4"><Field label="Share (%)"><input class="input" type="number" min="1" max="300" step="any" placeholder="Even" value={m.share ?? ''} onChange={(e) => put(c.id, { share: e.currentTarget.value ? Number(e.currentTarget.value) : null })} /></Field>
          <Field label="At most (A)"><input class="input" type="number" min="6" max="80" step="1" required value={m.max_a} onChange={(e) => put(c.id, { max_a: Number(e.currentTarget.value) })} /></Field>
          <Field label="Phases"><select class="input" value={String(m.phases)} onChange={(e) => put(c.id, { phases: Number(e.currentTarget.value) })}><option value="1">One</option><option value="3">Three</option></select></Field>
          {m.phases === 1 && <Field label="Connected to"><select class="input" value={String(m.phase)} onChange={(e) => put(c.id, { phase: Number(e.currentTarget.value) })}>{[1, 2, 3].map((p) => <option value={p}>L{p}</option>)}</select></Field>}</div>}</fieldset>; })}
      {sum > 100 && <p class="hint">Together {sum}%: the monthly peak or average will be exceeded when these chargers are all in use.{shares.includes(null) ? ' Nothing is left for a charger without a share, so it only gets the lowest current, when there is room.' : ''}</p>}

      <details><summary class="small">Timing and margins</summary><div class="grid4 gap-top">{MORE.map(([k, label, hint, d]) => <Field label={label} hint={hint || undefined}><input class="input" name={k} type="number" min="0" step="any" required defaultValue={g?.rules[k] ?? d} /></Field>)}</div></details>
    </Form>}</Dialog>
  );
}

function Grid({ g, edit, reload }: { g: Any; edit: () => void; reload: () => void }) {
  const r = g.reading, late = !r || Date.now() - r.at > g.rules.stale_s * 1000, metered = g.rules.limits.length > 0 || g.rules.fuse_a !== null;
  return (
    <section class="block"><div class="head"><div><h2>{g.name}</h2><span class={`status ${!g.enabled ? 'off' : metered && late ? 'warn' : ''}`}>{!g.enabled ? 'Balancing is off' : metered && late ? 'No readings from the meter' : 'Balancing'}</span></div>
      <div class="row"><button class="btn btn-secondary btn-sm" onClick={edit}>Edit</button><Button kind="danger" onClick={async () => { if (confirm(`Delete ${g.name}? Its chargers go back to their own limits.`)) { await api('DELETE', `/grids/${g.id}`); reload(); } }}>Delete</Button></div></div>
      <dl class="facts">
        <div><dt>Home now</dt><dd class="num">{r ? kw(r.total_w) : '–'}{r && <span class="sub">{ago(new Date(r.at).toISOString())}</span>}</dd></div>
        {g.rules.limits.some((l: Any) => l.peak) && <div><dt>Peak of this month</dt><dd class="num">{kw(g.peak_w)}</dd></div>}
        <div><dt>Limits</dt><dd>{g.rules.limits.map((l: Any) => <div>{limitText(l)}</div>)}{g.rules.fuse_a !== null && <div>{g.rules.fuse_a} A per phase</div>}{!metered && 'None'}</dd></div>
        <div><dt>Charging hours</dt><dd>{g.rules.hours ? hoursText(g.rules.hours) : 'All'}</dd></div>
        <div><dt>Address for readings</dt><dd class="mono small">/api/grids/{g.id}/meter</dd></div>
      </dl>
      {g.chargers.length > 0 ? <div class="table-wrap"><table><thead><tr><th>Charger</th><th>Share</th><th>Now</th></tr></thead><tbody>{g.chargers.map((c: Any) => <tr><th scope="row"><Link class="link" href={`/app/chargers/${c.id}`}>{c.name}</Link></th><td class="num">{c.share === null ? 'Even' : `${c.share}%`}</td><td>{!c.online ? <span class="status warn">{c.now ? `Offline during a session, last limit ${c.now.limit} A` : 'Offline'}</span> : c.now ? balancing(c.now) : 'No session'}</td></tr>)}</tbody></table></div> : <p class="muted small">No chargers on this grid yet.</p>}
    </section>
  );
}

export function Grids({ me }: { me: Any }) {
  const { data, error, reload } = useData<Any[]>('/grids', ['grid', 'charger', 'session']), [dialog, setDialog] = useState<Any | null>(null);
  if (!data) return <Loading error={error} />;
  return (
    <>
      <div class="head"><div><h1>Grids</h1><p>One for each home. Its chargers share the power that the rest of the home leaves.</p></div><button class="btn btn-primary btn-sm" onClick={() => setDialog({})}>New grid</button></div>
      {!data.length ? <Empty title="No grids"><p>Add your home here to keep charging below a monthly peak, a contract or a fuse, or to charge only at cheap hours.</p></Empty> : data.map((g) => <Grid key={g.id} g={g} edit={() => setDialog({ g })} reload={() => void reload()} />)}
      {dialog && <GridForm g={dialog.g} me={me} onClose={() => setDialog(null)} saved={() => { setDialog(null); void reload(); }} />}
    </>
  );
}
