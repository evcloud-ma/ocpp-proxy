import { useEffect, useRef, useState } from 'preact/hooks';
import { balancing } from './grids';
import { type Any, api, Button, Connector, EndSession, eur, kwh, Link, span, tagName, TagPicture, toast } from './lib';
import { Readings } from './readings';

const value = (c: Any, key: string): string | undefined => c.config?.keys.find((k: Any) => k.key === key)?.value ?? undefined;
/** What this charger can do, going only by what it answered. `undefined` means it did not say. */
export function abilities(c: Any) {
  const s: Record<string, boolean | undefined> = c.config?.supports ?? {}, profiles = value(c, 'SupportedFeatureProfiles');
  const hinted = /smart ?charging/i.test(profiles ?? '') || s.GetCompositeSchedule === true || Boolean(c.config?.keys.some((k: Any) => /^(ChargeProfileMaxStackLevel|ChargingSchedule\w+|MaxChargingProfilesInstalled)$/.test(k.key)));
  const phases = value(c, 'ConnectorSwitch3to1PhaseSupported'), units = value(c, 'ChargingScheduleAllowedChargingRateUnit') ?? '', watts = /power|\bw\b/i.test(units) && !/current|\ba\b/i.test(units);
  return {
    known: Boolean(c.config), limits: s.SetChargingProfile ?? hinted, unlimit: s.ClearChargingProfile === true, phases: phases === undefined ? undefined : /^true$/i.test(phases), watts,
    availability: s.ChangeAvailability !== false, unlock: s.UnlockConnector !== false, reset: s.Reset !== false, refresh: s.TriggerMessage !== false, configure: s.ChangeConfiguration !== false,
  };
}

/** Sends a standard command and says plainly what the charger answered. */
export async function send(c: Any, action: string, payload: unknown, done: string) {
  const { status } = (await api('POST', `/chargers/${c.id}/command`, { action, payload })).response;
  if (status === 'Scheduled') return toast('The charger will do this when the session ends.');
  if (status === 'NotSupported' || status === 'NotImplemented') throw new Error('This charger does not support that.');
  if (status !== 'Accepted' && status !== 'Unlocked') throw new Error(status === 'UnlockFailed' ? 'The charger could not unlock the cable.' : 'The charger refused.');
  toast(done);
}

function Choice({ label, options, current, onPick, hint }: { label: string; options: [any, string][]; current: any; onPick: (v: any) => Promise<unknown>; hint?: string }) {
  return <div class="choice" role="group" aria-label={label}><span class="small">{label}</span><div class="seg">{options.map(([v, text]) => <Button key={text} aria-pressed={v === current} onClick={() => (v === current ? undefined : onPick(v))}>{text}</Button>)}</div>{hint && <span class="hint">{hint}</span>}</div>;
}

const LOWEST = 6, HIGHEST = 80; // the server accepts the same range
/**
 * A slider with a number next to it. Both show the current that the charger reports; nothing is remembered here.
 * A new value is sent once it has settled, and stays on screen until the charger reports again.
 */
function Amps({ offered, waiting, stamp, running, onSet }: { offered: number | null; waiting?: number; stamp: number; running: boolean; onSet: (a: number | null) => Promise<unknown> }) {
  const [draft, setDraft] = useState<number | null>(null), [typed, setTyped] = useState<string | null>(null), timer = useRef<number | undefined>(undefined), turn = useRef(0), sent = useRef(0);
  const drop = () => { sent.current = 0; setDraft(null); };
  // A report that was already on its way when the value was sent does not count.
  useEffect(() => { if (sent.current && Date.now() - sent.current > 1500) drop(); }, [stamp, offered]);
  const send = async (a: number | null) => {
    clearTimeout(timer.current); const mine = ++turn.current; sent.current = 0;
    try { await onSet(a); if (mine !== turn.current) return; if (a === null || !running) return drop(); sent.current = Date.now(); timer.current = window.setTimeout(drop, 15_000); }
    catch (e) { toast((e as Error).message); if (mine === turn.current) drop(); }
  };
  const settle = (a: number) => { turn.current++; sent.current = 0; setDraft(a); clearTimeout(timer.current); timer.current = window.setTimeout(() => void send(a), 600); };
  const commit = (text: string) => {
    setTyped(null); if (!text.trim()) return;
    const a = Number(text); if (!Number.isInteger(a) || a < LOWEST || a > HIGHEST) return toast(`Enter a whole number from ${LOWEST} to ${HIGHEST}.`);
    settle(a);
  };
  const shown = draft ?? waiting ?? (offered === null ? null : Math.round(offered)), top = [32, 40, 63, HIGHEST].find((m) => m >= (shown ?? 0)) ?? HIGHEST;
  return (
    <div class="choice" role="group" aria-label="Charging current"><span class="small">Charging current</span>
      <div class="amps">
        <input type="range" class={shown === null ? 'unset' : ''} aria-label="Charging current in amps" aria-valuetext={shown === null ? 'Not reported' : `${shown} A`} min={LOWEST} max={top} step={1} value={shown ?? LOWEST} onInput={(e) => { setTyped(null); settle(e.currentTarget.valueAsNumber); }} />
        <span class="amps-number"><input type="number" class="input" aria-label="Charging current, number" inputMode="numeric" min={LOWEST} max={HIGHEST} step={1} placeholder="–" value={typed ?? shown ?? ''} onInput={(e) => setTyped(e.currentTarget.value)} onChange={(e) => commit(e.currentTarget.value)} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} /> A</span>
        <button type="button" class="btn btn-secondary btn-sm" onClick={() => { setTyped(null); void send(null); }}>Remove limits</button>
      </div>
      <span class="hint">{offered !== null ? 'What the charger offers per phase right now. Move the slider to limit it. The charger may offer less by its own rules.' : running ? 'This charger does not report the current it offers. You can still set a limit.' : 'The charger reports its current while a session runs. A limit you set now counts for the next one.'}</span>
    </div>
  );
}

function Controls({ c, k, s }: { c: Any; k: Any; s?: Any }) {
  const can = abilities(c), n = k.connector_id, held = k.status === 'SuspendedEVSE' || (s?.offered_a === 0 && k.status !== 'SuspendedEV'), out = k.status === 'Unavailable';
  const flows: number[] = (s?.currents ?? []).filter((a: number | null) => a != null), used = flows.length > 1 ? flows.filter((a) => a > 0.5).length : 0;
  // The charger gets both values at once. What neither it nor the owner said yet has to be chosen first, so the other one waits.
  const [wanted, setWanted] = useState<{ limit_a?: number; phases?: number }>({}), choosePhases = can.phases !== false || can.watts;
  // Until the charger reports again, what it just accepted is newer than its last report.
  const accepted = useRef<Any | null>(null), stamp = s?.sample_count ?? 0;
  useEffect(() => { setWanted({}); accepted.current = null; }, [s?.id]);
  const limit = async (pick: typeof wanted) => {
    const next = { ...wanted, ...pick }, offered = s?.offered_a ?? 0, last = accepted.current, recent = last && last.stamp === stamp ? last.change : {};
    const change: typeof wanted = { ...(offered >= LOWEST ? { limit_a: Math.floor(offered + 0.05) } : {}), ...(used ? { phases: used === 1 ? 1 : 3 } : {}), ...recent, ...next };
    if (!s && (change.limit_a === undefined || (choosePhases && change.phases === undefined))) { setWanted(next); return toast(change.phases === undefined ? 'Now choose the phases.' : 'Now choose the charging current.'); }
    try { const r = await api('POST', `/chargers/${c.id}/connectors/${n}/limits`, change); setWanted({}); accepted.current = { stamp, change: { limit_a: r.limit_a, ...(r.phases ? { phases: r.phases } : {}) } }; toast(r.warning ?? `The charger accepted a limit of ${r.limit_a} A${r.phases ? ` on ${r.phases === 1 ? 'one phase' : 'three phases'}` : ''}.`); }
    catch (e) { setWanted(change.limit_a === undefined || change.phases === undefined ? next : {}); throw e; }
  };
  const set = async (change: Any, done: string) => { await api('POST', `/chargers/${c.id}/connectors/${n}/limits`, change); toast(done); };
  if (!c.link.online) return <p class="muted small">The controls come back when the charger is online.</p>;
  return (
    <div class="controls">
      {!can.known && <p class="muted small">The app has not explored this charger yet. More controls may appear after that.</p>}
      {can.limits && <Amps offered={s?.offered_a ?? null} waiting={wanted.limit_a} stamp={s?.sample_count ?? 0} running={Boolean(s)} onSet={(v) => { if (v) return limit({ limit_a: v }); setWanted({}); accepted.current = null; return set({ limit_a: null }, 'Limits removed. The charger decides.'); }} />}
      {can.limits && choosePhases && <Choice label="Phases" current={wanted.phases ? wanted.phases : used ? (used === 1 ? 1 : 3) : null} options={[[1, '1 phase'], [3, '3 phases']]} hint={wanted.limit_a && !wanted.phases ? `Choose the phases to send the limit of ${wanted.limit_a} A.` : wanted.phases && !wanted.limit_a ? 'Choose the charging current to send this to the charger.' : `${used ? 'Marked: what the car draws on right now, as reported by the charger.' : 'The charger reports the phases while the car draws current.'}${can.phases ? '' : ' It does not say whether it can switch, so check the result.'}`}
        onPick={(v) => limit({ phases: v })} />}
      {can.limits && c.provider_enabled && <p class="hint">Your limit comes before the limits of your provider, but the provider can still set another one for a single session.</p>}
      <div class="row">
        {!can.limits && can.unlimit && <Button onClick={() => set({ limit_a: null }, 'Limits removed. The charger decides.')}>Remove limits</Button>}
        {(can.limits || (can.unlimit && held)) && s && (held ? <Button key="resume" onClick={async () => { const { released, limit_a } = await api('POST', `/chargers/${c.id}/connectors/${n}/limits`, { paused: false }); toast(released ? `The charger allows charging again${limit_a ? `, with a limit of ${limit_a} A for this session` : ''}.` : 'The charger accepted this but still holds charging back. One of its own settings or schedules may be the reason.'); }}>Resume charging</Button>
          : <Button key="pause" onClick={() => set({ paused: true }, 'The charger accepted the pause.')}>Pause charging</Button>)}
        {can.unlock && <Button onClick={async () => { if (!s || confirm('Unlocking the cable ends the running session on most chargers. Continue?')) await send(c, 'UnlockConnector', { connectorId: n }, 'Cable unlocked.'); }}>Unlock cable</Button>}
        {can.availability && <Button onClick={() => send(c, 'ChangeAvailability', { connectorId: n, type: out ? 'Operative' : 'Inoperative' }, out ? 'Back in service.' : 'Taken out of service.')}>{out ? 'Put back in service' : 'Take out of service'}</Button>}
        {can.refresh && <Button onClick={async () => { await send(c, 'TriggerMessage', { requestedMessage: 'StatusNotification', connectorId: n }, 'Refreshed.'); if (s) await send(c, 'TriggerMessage', { requestedMessage: 'MeterValues', connectorId: n }, 'Refreshed.'); }}>Refresh</Button>}
      </div>
    </div>
  );
}

function Details({ s }: { s: Any }) {
  const flows = s.currents?.map((a: number | null, i: number) => (a == null ? null : `L${i + 1} ${a.toFixed(1)}`)).filter(Boolean);
  return (
    <>
    <dl class="facts">
      <div><dt>Tag</dt><dd class="tag-cell">{s.tag_form && <TagPicture form={s.tag_form} id={s.tag_id} image={s.tag_image} />}{tagName(s)}</dd></div>
      <div><dt>Handled by</dt><dd>{s.route === 'local' ? 'This app' : 'Provider'}</dd></div>
      <div><dt>Energy</dt><dd class="num">{kwh((s.last_wh ?? s.meter_start) - s.meter_start)} kWh</dd></div>
      <div><dt>Time</dt><dd class="num">{span(s.started_at)}</dd></div>
      {s.cost && <div><dt>Price so far</dt><dd class="num">{eur(s.cost.incl_vat)}</dd></div>}
      {s.power_w != null && <div><dt>Power</dt><dd class="num">{kwh(s.power_w, 1)} kW</dd></div>}
      {flows?.length > 0 && <div><dt>Current drawn</dt><dd class="num">{flows.join(', ')} A</dd></div>}
      {s.offered_a != null && <div><dt>Current offered</dt><dd class="num">{s.offered_a.toFixed(1)} A</dd></div>}
      {s.soc != null && <div><dt>Battery</dt><dd class="num">{s.soc}%</dd></div>}
      <div><dt>Session</dt><dd><Link class="link" href={`/app/sessions/${s.id}`}>Open details</Link></dd></div>
    </dl>
    <Readings s={s} title={<h3>Readings</h3>} />
    </>
  );
}

/** The connectors of a charger, each with its running session and controls folded underneath. */
export function Connectors({ c, active, onStart, open }: { c: Any; active: Any[]; onStart: (connector: number) => void; open?: boolean }) {
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 30_000); return () => clearInterval(t); }, []);
  const mine = active.filter((s) => s.charger_id === c.id), rows: Any[] = c.connectors.filter((k: Any) => k.connector_id > 0);
  for (const s of mine) if (!rows.some((k) => k.connector_id === s.connector_id)) rows.push({ connector_id: s.connector_id, status: 'Not reported yet' });
  if (!rows.length && c.link.online) rows.push({ connector_id: 1, status: 'Not reported yet' });
  if (!rows.length) return <p class="muted small">No connectors reported yet.</p>;
  return <div class="conns">{rows.map((k) => <Row key={k.connector_id} c={c} k={k} s={mine.find((s) => s.connector_id === k.connector_id)} onStart={onStart} open={open} />)}</div>;
}
function Row({ c, k, s, onStart, open: first }: { c: Any; k: Any; s?: Any; onStart: (connector: number) => void; open?: boolean }) {
  const [open, setOpen] = useState(Boolean(first)), body = `c${c.id}-${k.connector_id}`;
  return (
    <div class="conn">
      <div class="conn-head">
        <button type="button" class="conn-toggle" aria-expanded={open} aria-controls={body} onClick={() => setOpen(!open)}>
          <Connector k={k} />
          {s && <span class="num">{kwh((s.last_wh ?? s.meter_start) - s.meter_start)} kWh, {span(s.started_at)}{s.cost ? `, ${eur(s.cost.incl_vat)}` : ''}</span>}
        </button>
        {s ? <EndSession id={s.id} online={c.link.online} />
          : c.link.online && !['Faulted', 'Unavailable'].includes(k.status) && <button type="button" class="btn btn-primary btn-sm" onClick={() => onStart(k.connector_id)}>Start</button>}
      </div>
      {open && <div class="conn-body" id={body}>{s && c.balance && <p class="small">{c.link.online ? balancing(c.balance) : `Offline: load balancing cannot change its limit of ${c.balance.limit} A`}. <Link class="link" href="/app/grids">Load balancing</Link></p>}{s ? <Details s={s} /> : <p class="muted small">No session is running.</p>}<Controls c={c} k={k} s={s} /></div>}
    </div>
  );
}

// ---- settings the charger listed itself ----

/** "MeterValueSampleInterval" becomes "Meter value sample interval". */
const words = (key: string) => { const t = key.replace(/[_.-]+/g, ' ').replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').split(' ').map((w) => (/^[A-Z\d]{2,}$/.test(w) ? w : w.toLowerCase())).join(' '); return t.charAt(0).toUpperCase() + t.slice(1); };
const isSwitch = (v: string | null) => /^(true|false)$/i.test(v ?? '');
function Setting({ c, k, locked }: { c: Any; k: Any; locked: boolean }) {
  const [draft, setDraft] = useState<string | null>(null);
  useEffect(() => setDraft(null), [k.value]); // the fresh value has arrived
  const save = async (v: string) => { const r = await api('POST', `/chargers/${c.id}/config`, { key: k.key, value: v }); setDraft(r.value ?? v); toast(r.status === 'RebootRequired' ? 'Saved. Restart the charger to apply it.' : r.value != null && r.value !== v ? `The charger kept ${r.value}.` : 'Saved.'); };
  const label = <>{words(k.key)}<span class="sub mono">{k.key}</span></>;
  if (k.readonly || locked) return <tr><th scope="row">{label}</th><td class="wide">{k.value || '–'}</td><td /></tr>;
  if (isSwitch(k.value)) {
    const on = /^true$/i.test(k.value), lower = k.value === k.value.toLowerCase(), v = String(!on);
    return <tr><th scope="row">{label}</th><td>{on ? 'On' : 'Off'}</td><td class="end"><Button onClick={() => save(lower ? v : v.charAt(0).toUpperCase() + v.slice(1))}>{on ? 'Turn off' : 'Turn on'}</Button></td></tr>;
  }
  const number = /^-?\d+(\.\d+)?$/.test(k.value ?? '');
  return <tr><th scope="row">{label}</th><td class="wide"><input class="input" aria-label={words(k.key)} inputMode={number ? 'decimal' : undefined} value={draft ?? k.value ?? ''} onInput={(e) => setDraft(e.currentTarget.value)} /></td>
    <td class="end">{draft !== null && draft !== (k.value ?? '') && <Button onClick={() => { if (number && !/^-?\d+(\.\d+)?$/.test(draft)) throw new Error('Enter a number.'); return save(draft); }}>Save</Button>}</td></tr>;
}

export function ChargerSettings({ c }: { c: Any }) {
  const can = abilities(c), keys: Any[] = c.config?.keys ?? [], editable = keys.filter((k) => !k.readonly), fixed = keys.filter((k) => k.readonly);
  const table = (list: Any[]) => <div class="table-wrap"><table class="settings"><tbody>{list.map((k) => <Setting key={k.key} c={c} k={k} locked={!c.link.online || !can.configure} />)}</tbody></table></div>;
  const supports = Object.entries(c.config?.supports ?? {}) as [string, boolean][];
  return (
    <section class="block"><div class="head"><h2>Charger controls</h2>{c.link.online && <div class="row">
      <Button onClick={async () => { await api('POST', `/chargers/${c.id}/discover`); toast('The charger was explored again.'); }}>{c.config ? 'Explore again' : 'Explore this charger'}</Button>
      {can.reset && <><Button onClick={async () => { if (confirm('Restart the charger? A running session usually ends.')) await send(c, 'Reset', { type: 'Soft' }, 'The charger is restarting.'); }}>Restart</Button>
        <Button kind="danger" onClick={async () => { if (confirm('Force a restart at once? A running session may lose its last readings.')) await send(c, 'Reset', { type: 'Hard' }, 'The charger is restarting.'); }}>Force restart</Button></>}</div>}</div>
      {!c.config ? <p class="muted">The app asks the charger what it supports a few seconds after it connects.</p> : <>
        {!keys.length ? <p class="muted">This charger did not list any settings.</p> : editable.length ? table(editable) : <p class="muted">This charger does not let its settings be changed.</p>}
        {fixed.length > 0 && <details class="gap-top"><summary>Read-only settings ({fixed.length})</summary>{table(fixed)}</details>}
        {supports.length > 0 && <details class="gap-top"><summary>Commands tested so far ({supports.length})</summary><p class="muted small">Learned from the charger’s own answers. Commands that would disturb it are only marked once you use them.</p>
          <ul class="supports">{supports.sort().map(([a, yes]) => <li><span class={`status ${yes ? 'ok' : 'off'}`}>{a}{yes ? '' : ' (not supported)'}</span></li>)}</ul></details>}</>}
    </section>
  );
}
