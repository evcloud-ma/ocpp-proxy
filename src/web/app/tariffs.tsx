import { useState } from 'preact/hooks';
import { type Any, api, Button, Dialog, Empty, eur, Field, Form, Loading, toast, useData } from './lib';

const PARTS: [string, string, string][] = [['ENERGY', 'Per kWh', 'kWh'], ['TIME', 'Per hour charging', 'h charging'], ['PARKING_TIME', 'Per hour idle', 'h idle'], ['FLAT', 'Per session', 'session']];
const DAYS = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'];
const cap = (s: string) => s[0] + s.slice(1, 3).toLowerCase();
const blank = () => ({ prices: {} as Any, steps: {} as Any, r: {} as Any });

function describe(e: Any) {
  const r = e.restrictions ?? {}, parts = [];
  if (r.start_time || r.end_time) parts.push(`${r.start_time ?? '00:00'} to ${r.end_time ?? '24:00'}`);
  if (r.day_of_week) parts.push(r.day_of_week.map(cap).join(', '));
  if (r.start_date || r.end_date) parts.push(`${r.start_date ? `from ${r.start_date}` : ''} ${r.end_date ? `before ${r.end_date}` : ''}`.trim());
  if (r.min_kwh != null) parts.push(`after ${r.min_kwh} kWh`); if (r.max_kwh != null) parts.push(`up to ${r.max_kwh} kWh`);
  if (r.min_duration != null) parts.push(`after ${r.min_duration / 60} min`); if (r.max_duration != null) parts.push(`first ${r.max_duration / 60} min`);
  if (r.min_power != null) parts.push(`from ${r.min_power} kW`); if (r.max_power != null) parts.push(`below ${r.max_power} kW`);
  return `${e.price_components.map((c: Any) => `${eur(c.price)} per ${PARTS.find((p) => p[0] === c.type)![2]}`).join(' + ')}${parts.length ? ` (${parts.join(', ')})` : ''}`;
}

function TariffForm({ t, onClose, saved }: { t?: Any; onClose: () => void; saved: () => void }) {
  const [els, setEls] = useState<Any[]>(() => t ? t.data.elements.map((e: Any) => ({ prices: Object.fromEntries(e.price_components.map((c: Any) => [c.type, c.price])), steps: Object.fromEntries(e.price_components.map((c: Any) => [c.type, c.step_size])), r: { ...e.restrictions } })) : [blank()]);
  const vat0 = t?.data.elements[0]?.price_components[0]?.vat ?? '';
  const edit = (i: number, k: 'prices' | 'r', o: Any) => setEls(els.map((e, j) => (j === i ? { ...e, [k]: { ...e[k], ...o } } : e)));
  const n = (v: unknown) => (v === '' || v == null ? undefined : Number(v));
  const R = ({ i, k, label, scale = 1 }: { i: number; k: string; label: string; scale?: number }) => <Field label={label}><input class="input" type="number" min="0" step="any" value={els[i].r[k] != null ? els[i].r[k] / scale : ''} onChange={(e) => edit(i, 'r', { [k]: n(e.currentTarget.value) === undefined ? undefined : n(e.currentTarget.value)! * scale })} /></Field>;
  return (
    <Dialog title={t ? 'Edit tariff' : 'New tariff'} onClose={onClose}><Form submit="Save tariff" onSubmit={async (f) => {
      const vat = n(f.vat), elements = els.map((e) => ({ price_components: PARTS.filter(([k]) => n(e.prices[k]) !== undefined).map(([type]) => ({ type, price: Number(e.prices[type]), step_size: e.steps[type] ?? 1, ...(vat !== undefined ? { vat } : {}) })), restrictions: e.r }));
      const price = (v?: number) => (v === undefined ? undefined : { excl_vat: v });
      await api(t ? 'PUT' : 'POST', t ? `/tariffs/${t.id}` : '/tariffs', { name: f.name, data: { elements, min_price: price(n(f.min)), max_price: price(n(f.max)) } }); toast('Tariff saved. Running and past sessions keep their price.'); saved();
    }}>
      <Field label="Name"><input class="input" name="name" defaultValue={t?.name ?? ''} placeholder="Home" required maxLength={80} /></Field>
      <p class="hint">Prices are in euros, without VAT. If several rules set the same kind of price, the first one that matches is used.</p>
      {els.map((e, i) => <fieldset class="element" key={i}><legend class="small" style="font-weight:600">{els.length > 1 ? `Rule ${i + 1}` : 'Prices'}</legend>
        <div class="grid4">{PARTS.map(([k, label]) => <Field label={label}><input class="input" type="number" min="0" step="any" placeholder="–" value={e.prices[k] ?? ''} onChange={(x) => edit(i, 'prices', { [k]: x.currentTarget.value })} /></Field>)}</div>
        <details open={Object.values(e.r).some((v) => v != null)}><summary class="small" style="cursor:pointer">Only apply when…</summary><div class="form gap-top">
          <div class="grid4"><Field label="From time"><input class="input" type="time" value={e.r.start_time ?? ''} onChange={(x) => edit(i, 'r', { start_time: x.currentTarget.value })} /></Field><Field label="To time"><input class="input" type="time" value={e.r.end_time ?? ''} onChange={(x) => edit(i, 'r', { end_time: x.currentTarget.value })} /></Field>
            <Field label="From date"><input class="input" type="date" value={e.r.start_date ?? ''} onChange={(x) => edit(i, 'r', { start_date: x.currentTarget.value })} /></Field><Field label="Before date"><input class="input" type="date" value={e.r.end_date ?? ''} onChange={(x) => edit(i, 'r', { end_date: x.currentTarget.value })} /></Field></div>
          <div class="days">{DAYS.map((d) => <label class="check"><input type="checkbox" checked={e.r.day_of_week?.includes(d) ?? false} onChange={(x) => edit(i, 'r', { day_of_week: x.currentTarget.checked ? [...(e.r.day_of_week ?? []), d] : e.r.day_of_week.filter((y: string) => y !== d) })} />{cap(d)}</label>)}</div>
          <div class="grid4">{R({ i, k: 'min_kwh', label: 'After kWh' })}{R({ i, k: 'max_kwh', label: 'Up to kWh' })}{R({ i, k: 'min_duration', label: 'After minutes', scale: 60 })}{R({ i, k: 'max_duration', label: 'Up to minutes', scale: 60 })}</div>
        </div></details>
        {els.length > 1 && <button type="button" class="btn-plain danger" style="justify-self:start" onClick={() => setEls(els.filter((_, j) => j !== i))}>Remove this rule</button>}</fieldset>)}
      <button type="button" class="btn-plain" style="justify-self:start" onClick={() => setEls([...els, blank()])}>Add a rule</button>
      <div class="grid4"><Field label="VAT (%)"><input class="input" name="vat" type="number" min="0" max="100" step="any" defaultValue={vat0} /></Field><Field label="Minimum price"><input class="input" name="min" type="number" min="0" step="any" defaultValue={t?.data.min_price?.excl_vat ?? ''} /></Field><Field label="Maximum price"><input class="input" name="max" type="number" min="0" step="any" defaultValue={t?.data.max_price?.excl_vat ?? ''} /></Field></div>
    </Form></Dialog>
  );
}

export function Tariffs() {
  const { data, error, reload } = useData<Any[]>('/tariffs');
  const [dialog, setDialog] = useState<Any | null>(null);
  if (!data) return <Loading error={error} />;
  return (
    <>
      <div class="head"><div><h1>Tariffs</h1><p>Used for local tags only. Your provider bills everything else.</p></div><button class="btn btn-primary btn-sm" onClick={() => setDialog({})}>New tariff</button></div>
      {!data.length ? <Empty title="No tariffs"><p>Without one, sessions record energy and time but no price. After you create a tariff, choose it in a charger’s settings or on a tag.</p></Empty>
        : <div class="table-wrap"><table><thead><tr><th>Name</th><th>Prices, excl. VAT</th><th /></tr></thead><tbody>{data.map((t) => <tr><th scope="row">{t.name}</th><td>{t.data.elements.map((e: Any) => <div>{describe(e)}</div>)}</td><td class="end nowrap"><button class="btn-plain" onClick={() => setDialog({ t })}>Edit</button><Button kind="danger" onClick={async () => { if (confirm(`Delete ${t.name}? Chargers and tags that use it will have no price.`)) { await api('DELETE', `/tariffs/${t.id}`); await reload(); } }}>Delete</Button></td></tr>)}</tbody></table></div>}
      {dialog && <TariffForm t={dialog.t} onClose={() => setDialog(null)} saved={() => { setDialog(null); void reload(); }} />}
    </>
  );
}
