import { useEffect, useState } from 'preact/hooks';
import { ago, type Any, api, Button, dayStart, Dialog, Empty, Field, Form, kwh, Link, Loading, TagPicture, toast, useData, useEvents, zone } from './lib';

const FORMS: [string, string][] = [['card', 'Card'], ['fob', 'Key fob'], ['sticker', 'Sticker'], ['wristband', 'Wristband'], ['phone', 'Phone'], ['other', 'Other']];

/** Shrinks a photo in the browser. Drawing it again also drops its location and camera data. */
async function shrink(file: File): Promise<string> {
  const img = await createImageBitmap(file).catch(() => { throw new Error('This picture cannot be read. Try a JPEG or PNG file.'); });
  const k = Math.min(1, 640 / Math.max(img.width, img.height)), c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(img.width * k)); c.height = Math.max(1, Math.round(img.height * k));
  const g = c.getContext('2d')!; g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.85);
}

/** Reads a card on a charger: the next tap is refused there, and its number appears here. */
function ReadCard({ onRead }: { onRead: (uid: string) => void }) {
  const { data } = useData('/overview', ['charger']);
  const [cid, setCid] = useState<number | undefined>(), [wait, setWait] = useState<number | null>(null), [left, setLeft] = useState(0), [done, setDone] = useState('');
  useEffect(() => {
    if (wait === null) return;
    const until = Date.now() + 60_000, t = setInterval(() => { const n = Math.ceil((until - Date.now()) / 1000); setLeft(n); if (n <= 0) { setWait(null); setDone('No card was read. Some chargers only read cards while a car is plugged in.'); } }, 500);
    setLeft(60);
    return () => { clearInterval(t); void api('POST', `/chargers/${wait}/read-tag`, { cancel: true }).catch(() => {}); };
  }, [wait]);
  useEvents((e) => { if (e.type === 'tag-read' && e.charger === wait) { setWait(null); setDone(`Read ${e.uid}. The charger was told to refuse it, so nothing starts.`); onRead(e.uid); } });
  const all: Any[] = data?.chargers ?? [], online = all.filter((c) => c.link.online), id = online.some((c) => c.id === cid) ? cid : online[0]?.id, name = all.find((c) => c.id === wait)?.name;
  if (!data) return null;
  if (!all.length) return <p class="hint">To read the UID from a card, add a charger first.</p>;
  return <div class="read-card">{wait !== null ? <><p role="status"><strong>Tap the card on {name ?? 'the charger'} now.</strong> {left} s left</p><button type="button" class="btn-plain" onClick={() => setWait(null)}>Cancel</button></>
    : <><Field label="Read the card on"><select class="input" value={id ?? ''} disabled={!online.length} onChange={(e) => setCid(Number(e.currentTarget.value))}>{!online.length && <option value="">No charger is online</option>}{all.map((c) => <option value={c.id} disabled={!c.link.online} selected={c.id === id}>{c.name}{c.link.online ? '' : ' (offline)'}</option>)}</select></Field>
      <Button disabled={!id} onClick={async () => { setDone(''); await api('POST', `/chargers/${id}/read-tag`, {}); setWait(id); }}>Read from charger</Button>{done && <p class="hint" role="status">{done}</p>}</>}</div>;
}

function TagForm({ t, uid, onClose, saved }: { t?: Any; uid?: string; onClose: () => void; saved: () => void }) {
  const { data: tariffs } = useData<Any[]>('/tariffs');
  const [number, setNumber] = useState(t?.uid ?? uid ?? '');
  const [via, setVia] = useState(t?.route ?? 'local');
  const [form, setForm] = useState(t?.form ?? 'card'), [pic, setPic] = useState<string | null | undefined>(undefined), [picError, setPicError] = useState('');
  const expiry = t?.expires_at ? new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(Date.parse(t.expires_at) - 1) : '';
  return (
    <Dialog title={t ? 'Edit tag' : 'Save a tag'} onClose={onClose}>{!tariffs ? <Loading /> : <Form submit={t ? 'Save' : 'Save tag'} onSubmit={async (f) => {
      await api(t ? 'PUT' : 'POST', t ? `/tags/${t.id}` : '/tags', { uid: f.uid, name: f.name, route: via, enabled: t ? t.enabled : true, form, picture: pic?.split(',')[1] ?? pic, tariff_id: f.tariff_id || null, expires_at: f.expires ? dayStart(f.expires, 1) : null }); toast('Tag saved.'); saved();
    }}>
      <div class="field-row"><Field label="Name"><input class="input" name="name" defaultValue={t?.name ?? ''} placeholder="Blue card" required maxLength={80} /></Field>
        <Field label="UID" hint="As the charger reads it."><input class="input mono" name="uid" value={number} onInput={(e) => setNumber(e.currentTarget.value)} required maxLength={20} /></Field></div>
      <ReadCard onRead={setNumber} />
      <div class="tag-look"><TagPicture form={form} id={t?.id} image={pic === undefined ? t?.image : null} src={pic ?? undefined} large />
        <div class="form"><Field label="Kind"><select class="input" value={form} onChange={(e) => setForm(e.currentTarget.value)}>{FORMS.map(([k, label]) => <option value={k}>{label}</option>)}</select></Field>
          <div class="row"><label class="btn btn-secondary btn-sm file">{pic || (pic === undefined && t?.image) ? 'Change picture' : 'Add a picture'}<input type="file" accept="image/*" onChange={async (e) => { const el = e.currentTarget, f = el.files?.[0]; el.value = ''; if (!f) return; setPicError(''); try { setPic(await shrink(f)); } catch (x) { setPicError((x as Error).message); } }} /></label>
            {(pic || (pic === undefined && t?.image)) && <button type="button" class="btn-plain" onClick={() => setPic(null)}>Remove</button>}</div>{picError && <p class="error" role="alert">{picError}</p>}</div></div>
      <Field label="Handled by" hint={via === 'local' ? 'Accepted here on every charger you own. Your provider does not see it.' : 'Always checked and billed by the provider of the charger.'}><select class="input" value={via} onChange={(e) => setVia(e.currentTarget.value)}><option value="local">This app</option><option value="provider">Your provider</option></select></Field>
      {via === 'local' && <Field label="Tariff"><select class="input" name="tariff_id"><option value="">Same as the charger</option>{tariffs.map((x) => <option value={x.id} selected={x.id === t?.tariff_id}>{x.name}</option>)}</select></Field>}
      <Field label="Valid until (optional)"><input class="input" name="expires" type="date" defaultValue={expiry} /></Field>
    </Form>}</Dialog>
  );
}

export function Tags() {
  const { data, error, reload } = useData('/tags', ['tag', 'session', 'reading']);
  const [dialog, setDialog] = useState<Any | null>(null);
  if (!data) return <Loading error={error} />;
  return (
    <>
      <div class="head"><h1>Tags</h1><button class="btn btn-primary btn-sm" onClick={() => setDialog({})}>Save a tag</button></div>
      {!data.tags.length ? <Empty title="No tags saved yet"><p>Enter a card’s UID, or tap the card on one of your chargers and pick it from the list below.</p></Empty>
        : <div class="table-wrap"><table><thead><tr><th>Tag</th><th>Handled by</th><th>State</th><th class="end">Sessions</th><th class="end">Energy</th><th /></tr></thead><tbody>{data.tags.map((t: Any) => {
          const expired = t.expires_at && Date.parse(t.expires_at) < Date.now();
          return <tr><th scope="row"><div class="tag-cell"><TagPicture form={t.form} id={t.id} image={t.image} /><div>{t.name}</div></div></th><td>{t.route === 'local' ? 'This app' : 'Provider'}</td><td><span class={`status ${!t.enabled || expired ? 'fault' : 'ok'}`}>{!t.enabled ? 'Blocked' : expired ? 'Expired' : 'Active'}</span></td>
            <td class="end num"><Link class="link" href={`/app/sessions?tag=${t.id}`}>{t.sessions}</Link></td><td class="end num">{kwh(t.energy_wh)} kWh</td>
            <td class="end nowrap"><button class="btn-plain" onClick={() => setDialog({ t })}>Edit</button><Button kind="plain" onClick={async () => { await api('PUT', `/tags/${t.id}`, { ...t, enabled: !t.enabled }); await reload(); }}>{t.enabled ? 'Block' : 'Unblock'}</Button><Button kind="danger" onClick={async () => { if (confirm(`Delete ${t.name}? Its sessions stay in your history.`)) { await api('DELETE', `/tags/${t.id}`); await reload(); } }}>Delete</Button></td></tr>;
        })}</tbody></table></div>}
      <section class="block"><h2>Recently tapped, not saved</h2>{!data.seen.length ? <p class="muted">Unknown cards tapped on your chargers appear here.</p>
        : <div class="table-wrap"><table><thead><tr><th>Tag</th><th>Charger</th><th>Last answer</th><th>Last tap</th><th /></tr></thead><tbody>{data.seen.map((s: Any) => <tr><th scope="row">{s.uid ? 'Unknown tag' : 'No tag'}</th><td>{s.charger ?? '–'}</td><td>{s.result}</td><td>{ago(s.last_at)}</td><td class="end">{s.uid && s.uid.length <= 20 && <button class="btn-plain" onClick={() => setDialog({ uid: s.uid })}>Save</button>}</td></tr>)}</tbody></table></div>}</section>
      {dialog && <TagForm t={dialog.t} uid={dialog.uid} onClose={() => setDialog(null)} saved={() => { setDialog(null); void reload(); }} />}
    </>
  );
}
