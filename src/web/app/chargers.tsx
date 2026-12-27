import { useState } from 'preact/hooks';
import { ChargerSettings, Connectors } from './connector';
import { ago, type Any, api, Button, Dialog, Empty, eur, Field, Form, go, kwh, Link, Loading, span, tagName, TagPicture, toast, useData, useLive, when } from './lib';

const PROVIDER: Record<string, [string, string]> = { connected: ['ok', 'Connected'], connecting: ['warn', 'Connecting'], down: ['fault', 'Unreachable'], off: ['off', 'Not connected'] };
const Provider = ({ c }: { c: Any }) => {
  if (!c.provider_enabled) return <span class="muted">None</span>;
  if (!c.link.online) return <span class="status off">Waits for the charger</span>;
  if (c.link.providerRefused) return <span class="status warn">Answers “{c.link.providerRefused}”</span>;
  const [tone, label] = PROVIDER[c.link.provider]!;
  return <span class={`status ${tone}`} title={c.link.providerError ?? undefined}>{label}</span>;
};
const Online = ({ c }: { c: Any }) => <span class={`status ${c.link.online ? 'ok' : 'off'}`}>{c.link.online ? 'Online' : 'Offline'}</span>;

export function StartDialog({ chargers, active, initial, connector, onClose }: { chargers: Any[]; active: Any[]; initial?: number; connector?: number; onClose: () => void }) {
  const { data, error } = useData('/tags');
  const online = chargers.filter((c) => c.link.online);
  const [cid, setCid] = useState(initial ?? online[0]?.id), [tid, setTid] = useState<number | undefined>(), [via, setVia] = useState('');
  if (!data) return <Dialog title="Start a session" onClose={onClose}><Loading error={error} /></Dialog>;
  const tags = data.tags.filter((t: Any) => t.enabled && !(t.expires_at && Date.parse(t.expires_at) < Date.now()));
  const c = chargers.find((x) => x.id === cid), tag = tags.find((t: Any) => t.id === (tid ?? tags[0]?.id)), connectors = c?.connectors.filter((k: Any) => k.connector_id > 0 && !active.some((s) => s.charger_id === c.id && s.connector_id === k.connector_id)) ?? [];
  const handled = via || tag?.route;
  return (
    <Dialog title="Start a session" onClose={onClose}>
      {!tags.length ? <Empty title="You have no active tags yet"><p>Save the number of a charging card first.</p><Link class="btn btn-primary btn-sm" href="/app/tags">Go to tags</Link></Empty>
        : !online.length ? <Empty title="No charger is online"><p>A charger must be connected to start.</p></Empty>
          : <Form submit="Start charging" onSubmit={async (f) => { const r = await api('POST', `/chargers/${cid}/start`, { tag_id: tag.id, connector_id: Number(f.connector), route: handled }); toast(r.message); onClose(); }}>
            <Field label="Charger"><select class="input" value={cid} onChange={(e) => setCid(Number(e.currentTarget.value))}>{online.map((x) => <option value={x.id}>{x.name}</option>)}</select></Field>
            <Field label="Connector"><select class="input" name="connector" key={cid}>{(connectors.length ? connectors : [{ connector_id: connector ?? 1 }]).map((k: Any) => <option value={k.connector_id} selected={c?.id === initial && k.connector_id === connector}>{k.connector_id}{k.status ? ` (${k.status})` : ''}</option>)}</select></Field>
            <div class="tag-pick"><TagPicture form={tag.form} id={tag.id} image={tag.image} /><Field label="Tag"><select class="input" value={tag?.id} onChange={(e) => { setTid(Number(e.currentTarget.value)); setVia(''); }}>{tags.map((t: Any) => <option value={t.id}>{t.name}</option>)}</select></Field></div>
            <Field label="Handled by" hint={handled === 'provider' ? 'Your provider sees a normal card tap and bills that card.' : 'Your provider does not see this session.'}>
              <select class="input" value={handled} onChange={(e) => setVia(e.currentTarget.value)}><option value="local">This app</option><option value="provider" disabled={!c?.provider_enabled}>Your provider{c?.provider_enabled ? '' : ' (none set for this charger)'}</option></select></Field>
          </Form>}
    </Dialog>
  );
}

const urlOf = (v: string) => { try { return new URL(v); } catch { return null; } };
export function ChargerForm({ c, identity, onClose, saved }: { c?: Any; identity?: string; onClose: () => void; saved: (id?: number) => void }) {
  const { data: tariffs } = useData<Any[]>('/tariffs');
  const [fwd, setFwd] = useState(Boolean(c?.provider_enabled)), [mask, setMask] = useState(c?.mask_local !== false), [pw, setPw] = useState(false), [ppw, setPpw] = useState(false);
  const [purl, setPurl] = useState<string>(c?.provider_url ?? ''), was = urlOf(c?.provider_url ?? ''), next = urlOf(purl);
  const moved = Boolean(c?.has_provider_password && next && (was?.host !== next.host || (was.protocol === 'wss:' && next.protocol !== 'wss:'))), askPassword = !c?.has_provider_password || ppw || moved;
  return (
    <Dialog title={c ? 'Charger settings' : 'Add a charger'} onClose={onClose}>
      {!tariffs ? <Loading /> : <Form submit={c ? 'Save' : 'Add charger'} onSubmit={async (f) => {
        const body: Any = { name: f.name, identity: f.identity, tariff_id: f.tariff_id || null, provider_enabled: fwd, mask_local: mask, provider_url: f.provider_url ?? c?.provider_url, provider_identity: f.provider_identity ?? c?.provider_identity };
        if (f.password !== undefined && (f.password || c)) body.password = f.password;
        if (f.provider_password !== undefined && (f.provider_password || ppw)) body.provider_password = f.provider_password;
        const r = await api(c ? 'PUT' : 'POST', c ? `/chargers/${c.id}` : '/chargers', body); toast(c ? 'Saved.' : 'Charger added.'); saved(r.id);
      }}>
        <div class="field-row"><Field label="Name"><input class="input" name="name" defaultValue={c?.name ?? identity ?? ''} required maxLength={80} /></Field>
          <Field label="Charger ID" hint="The last part of the address the charger connects to."><input class="input mono" name="identity" defaultValue={c?.identity ?? identity ?? ''} required maxLength={64} /></Field></div>
        {!c || pw || !c.has_password ? <Field label="Charger password (optional)" hint="Recommended if the charger supports basic authentication. Without it, anyone who knows the charger’s address can connect in its place."><input class="input" name="password" type="text" autocomplete="off" minLength={8} /></Field>
          : <p class="small">This charger has a password. <button type="button" class="btn-plain" onClick={() => setPw(true)}>Change or remove it</button></p>}
        <Field label="Tariff for local tags"><select class="input" name="tariff_id" defaultValue={c?.tariff_id ?? ''}><option value="">No price</option>{tariffs.map((t) => <option value={t.id} selected={t.id === c?.tariff_id}>{t.name}</option>)}</select></Field>
        <label class="check"><input type="checkbox" checked={fwd} onChange={(e) => setFwd(e.currentTarget.checked)} /><span>Forward to an OCPP provider<span class="sub">Tags you have not saved are checked and billed there.</span></span></label>
        {fwd && <><Field label="Provider address" hint="Without the charger ID at the end."><input class="input mono" name="provider_url" placeholder="wss://ocpp.provider.com/1.6" value={purl} onInput={(e) => setPurl(e.currentTarget.value)} required /></Field>
          <Field label="Charger ID at the provider" hint="Leave it empty if it is the same."><input class="input mono" name="provider_identity" defaultValue={c?.provider_identity ?? ''} maxLength={64} /></Field>
          {askPassword ? <Field label="Provider password (optional)" hint={[moved && 'The address leads to another server, so the saved password is removed. Enter the one for the new address.', next?.protocol === 'ws:' && 'This address starts with ws://, so a password would be readable on the way. Use wss:// if the provider offers it.'].filter(Boolean).join(' ') || undefined}><input class="input" name="provider_password" type="text" autocomplete="off" /></Field> : <p class="small">A provider password is saved. <button type="button" class="btn-plain" onClick={() => setPpw(true)}>Change or remove it</button></p>}
          <label class="check"><input type="checkbox" checked={mask} onChange={(e) => setMask(e.currentTarget.checked)} /><span>Show as unavailable to the provider during local sessions<span class="sub">Otherwise the provider may offer a connector that you are using.</span></span></label></>}
      </Form>}
    </Dialog>
  );
}

export function Chargers({ me }: { me: Any }) {
  const { data, error, reload } = useData('/overview', ['charger', 'session', 'pending', 'grid']), active = useLive(data?.active);
  const [dialog, setDialog] = useState<Any | null>(null);
  if (!data) return <Loading error={error} />;
  const close = () => setDialog(null);
  return (
    <>
      <div class="head"><h1>Chargers</h1><div class="row"><button class="btn btn-secondary btn-sm" onClick={() => setDialog({ add: true })}>Add a charger</button></div></div>
      <section>
        {!data.chargers.length ? <Empty title="Connect your first charger"><p>Add it here, then enter this address in its OCPP settings:</p><span class="cmd gap-top">{me.wsUrl}<em>charger-id</em></span><button class="btn btn-primary btn-sm" onClick={() => setDialog({ add: true })}>Add a charger</button></Empty>
          : <div class="chargers">{data.chargers.map((c: Any) => <article key={c.id}><header><div><h2><Link class="link" href={`/app/chargers/${c.id}`}>{c.name}</Link></h2><span class="sub mono">{c.identity}</span></div>
            <div><Online c={c} />{!c.link.online && <span class="sub">{c.last_seen_at ? `Last seen ${ago(c.last_seen_at)}` : 'Never connected'}</span>}</div>
            <div><span class="muted small">Provider: </span><Provider c={c} />{c.queued > 0 && <span class="sub">{c.queued} messages waiting</span>}</div></header>
            <Connectors c={c} active={active} onStart={(connector) => setDialog({ start: true, id: c.id, connector })} /></article>)}</div>}
      </section>
      {data.pending.length > 0 && <section class="block"><h2>Trying to connect</h2><p class="muted small">These chargers used your address but are not added yet, so they were turned away.</p>
        <div class="table-wrap"><table><tbody>{data.pending.map((p: Any) => <tr><th scope="row" class="mono">{p.identity}</th><td>{p.attempts} {p.attempts === 1 ? 'attempt' : 'attempts'}, last {ago(p.last_at)}</td><td class="end"><button class="btn-plain" onClick={() => setDialog({ add: true, identity: p.identity })}>Add</button></td></tr>)}</tbody></table></div></section>}
      {dialog?.start && <StartDialog chargers={data.chargers} active={active} initial={dialog.id} connector={dialog.connector} onClose={close} />}
      {dialog?.add && <ChargerForm identity={dialog.identity} onClose={close} saved={(id) => { close(); void reload(); go(`/app/chargers/${id}`); }} />}
    </>
  );
}

const TEMPLATES: Record<string, unknown> = {
  GetConfiguration: {}, ChangeConfiguration: { key: 'HeartbeatInterval', value: '300' }, TriggerMessage: { requestedMessage: 'StatusNotification' }, Reset: { type: 'Soft' }, UnlockConnector: { connectorId: 1 },
  ChangeAvailability: { connectorId: 1, type: 'Operative' }, ClearCache: {}, GetDiagnostics: { location: 'ftp://example.com/' }, UpdateFirmware: { location: 'https://example.com/firmware.bin', retrieveDate: '2030-01-01T00:00:00Z' },
  GetLocalListVersion: {}, SendLocalList: { listVersion: 1, updateType: 'Full', localAuthorizationList: [] }, ReserveNow: { connectorId: 1, expiryDate: '2030-01-01T00:00:00Z', idTag: 'TAG', reservationId: 1 }, CancelReservation: { reservationId: 1 },
  SetChargingProfile: { connectorId: 1, csChargingProfiles: { chargingProfileId: 1, stackLevel: 0, chargingProfilePurpose: 'TxDefaultProfile', chargingProfileKind: 'Relative', chargingSchedule: { chargingRateUnit: 'A', chargingSchedulePeriod: [{ startPeriod: 0, limit: 16 }] } } },
  ClearChargingProfile: {}, GetCompositeSchedule: { connectorId: 1, duration: 3600 }, DataTransfer: { vendorId: 'vendor' }, RemoteStartTransaction: { connectorId: 1, idTag: 'TAG' }, RemoteStopTransaction: { transactionId: 1 },
};
function Commands({ c }: { c: Any }) {
  const [action, setAction] = useState('GetConfiguration'), [body, setBody] = useState('{}'), [out, setOut] = useState<unknown>(null);
  return (
    <section class="block"><h2>Send a command</h2><p class="muted small">For testing and setup. The charger’s answer appears below.</p>
      <div class="gap-top"><Form submit="Send" onSubmit={async () => { setOut(null); let payload; try { payload = JSON.parse(body); } catch { throw new Error('The payload is not valid JSON.'); } setOut((await api('POST', `/chargers/${c.id}/command`, { action, payload })).response); }}>
        <Field label="Command"><select class="input" value={action} onChange={(e) => { const a = e.currentTarget.value; setAction(a); setBody(JSON.stringify(TEMPLATES[a], null, 2)); }}>{Object.keys(TEMPLATES).map((a) => <option>{a}</option>)}</select></Field>
        <Field label="Payload"><textarea class="input" value={body} onInput={(e) => setBody(e.currentTarget.value)} spellcheck={false} /></Field>
      </Form></div>
      {out != null && <pre class="cmd gap-top" style="white-space:pre-wrap">{JSON.stringify(out, null, 2)}</pre>}
    </section>
  );
}

export function Charger({ id, me }: { id: number; me: Any }) {
  const { data, error, reload } = useData('/overview', ['charger', 'session', 'grid']), active = useLive(data?.active);
  const recent = useData(`/sessions?charger=${id}&limit=5`, ['session']), latest = useLive(recent.data?.sessions);
  const [dialog, setDialog] = useState<Any | null>(null);
  if (!data) return <Loading error={error} />;
  const c = data.chargers.find((x: Any) => x.id === id);
  if (!c) return <Empty title="Charger not found"><Link class="btn btn-primary btn-sm" href="/app">Back to chargers</Link></Empty>;
  const url = me.wsUrl + encodeURIComponent(c.identity);
  return (
    <>
      <div class="head"><div><h1>{c.name}</h1><Online c={c} /></div><div class="row"><Link class="btn btn-secondary btn-sm" href={`/app/logs?charger=${id}`}>OCPP log</Link><button class="btn btn-secondary btn-sm" onClick={() => setDialog({ edit: true })}>Settings</button></div></div>
      {!c.connected_at && !c.last_seen_at && <p class="notice" style="margin-bottom:2rem"><strong>Waiting for the first connection</strong>Enter the address below in the charger’s OCPP settings, then restart it.</p>}
      <Connectors c={c} active={active} open onStart={(connector) => setDialog({ start: true, connector })} />
      <dl class="facts block">
        <div><dt>Address</dt><dd><span class="mono">{url}</span>{!c.has_password && <span class="sub">No password: anyone who knows this address can connect as this charger. Set one here and in the charger, if it supports it.</span>}</dd></div>
        <div><dt>Last seen</dt><dd>{c.link.online ? 'Connected now' : ago(c.last_seen_at)}{c.secure === false && c.last_seen_at && <span class="sub">Unencrypted (ws://)</span>}</dd></div>
        <div><dt>Model</dt><dd>{[c.vendor, c.model].filter(Boolean).join(' ') || 'Not reported yet'}</dd></div>
        <div><dt>Serial number and firmware</dt><dd>{[c.serial, c.firmware].filter(Boolean).join(', ') || 'Not reported yet'}</dd></div>
        <div><dt>Provider</dt><dd><Provider c={c} />{c.link.providerError && <span class="sub">{c.link.providerError}</span>}{c.provider_enabled && <span class="sub mono">{c.provider_url}</span>}{c.queued > 0 && <span class="sub">{c.queued} messages waiting to be sent</span>}</dd></div>
      </dl>
      <section class="block"><div class="head"><h2>Latest sessions</h2><Link class="link" href={`/app/sessions?charger=${id}`}>All sessions</Link></div>
        {!recent.data ? <Loading error={recent.error} /> : !recent.data.sessions.length ? <p class="muted">No sessions yet.</p> : <div class="table-wrap"><table><tbody>{latest.map((s: Any) => <tr><th scope="row"><Link class="link" href={`/app/sessions/${s.id}`}>{when(s.started_at)}</Link></th><td>{tagName(s)}</td><td>{s.active ? 'Running' : span(s.started_at, s.stopped_at)}</td><td class="amount">{kwh(s.energy_wh)} kWh</td></tr>)}</tbody></table></div>}
      </section>
      <ChargerSettings c={c} />
      {c.link.online && <Commands c={c} />}
      <section class="block"><Button kind="danger" onClick={async () => { if (confirm(`Remove ${c.name}? Its sessions stay in your history.`)) { await api('DELETE', `/chargers/${id}`); toast('Charger removed.'); go('/app'); } }}>Remove this charger</Button></section>
      {dialog?.edit && <ChargerForm c={c} onClose={() => setDialog(null)} saved={() => { setDialog(null); void reload(); }} />}
      {dialog?.start && <StartDialog chargers={data.chargers} active={active} initial={id} connector={dialog.connector} onClose={() => setDialog(null)} />}
    </>
  );
}
