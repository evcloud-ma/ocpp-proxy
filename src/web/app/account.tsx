import { useId, useRef, useState } from 'preact/hooks';
import { rich } from './markup';
import { ago, type Any, api, Button, Field, Form, Loading, toast, useData, when } from './lib';

const NOTES: [string, string, string][] = [['offline_in_session', 'A charger goes silent during a session', 'After 5 minutes without any sign of life, or 2 with load balancing.'], ['fault', 'A connector reports a fault', ''], ['charger_offline', 'A charger goes offline', 'After 5 minutes, even without a session.'], ['provider_down', 'A provider cannot be reached', ''], ['provider_lost', 'A provider does not take a session', 'After a day of trying. Its record there is incomplete.'], ['charger_replaced', 'A charger connects from another place', 'While its earlier connection still worked. Someone else may be using its address.'], ['session_start', 'A session starts', ''], ['session_stop', 'A session ends', 'With energy and price.']];

function TwoFactor({ me, changed }: { me: Any; changed: () => Promise<void> }) {
  const [setup, setSetup] = useState<Any | null>(null), [codes, setCodes] = useState<string[] | null>(null), [off, setOff] = useState(false);
  if (codes) return <div class="notice"><strong>Keep these recovery codes safe</strong><p>Each one replaces a code from your app once, if you lose your phone. They are not shown again.</p><div class="codes gap-top">{codes.map((c) => <span>{c}</span>)}</div><button class="btn btn-primary btn-sm gap-top" onClick={() => { setCodes(null); void changed(); }}>I saved them</button></div>;
  if (me.totp) return <><p><span class="status ok">On</span> <span class="muted">{me.recoveryLeft} recovery codes left</span></p>{off ? <div class="gap-top"><Form submit="Turn off" onSubmit={async (f) => { await api('POST', '/me/totp/disable', f); setOff(false); await changed(); }}><Field label="Current password"><input class="input" type="password" name="password" autocomplete="current-password" required /></Field><Field label="Code from your app, or a recovery code"><input class="input" name="code" autocomplete="one-time-code" required /></Field></Form></div> : <button class="btn-plain" onClick={() => setOff(true)}>Turn off</button>}</>;
  if (!setup) return <><p class="muted">Ask for a code from an authenticator app each time you sign in.</p><div class="gap-top"><Button onClick={async () => setSetup(await api('POST', '/me/totp/setup'))}>Set up</Button></div></>;
  return <div class="stack"><p>Scan this with your authenticator app, then enter the code it shows.</p><img class="qr" src={setup.qr} alt="QR code for your authenticator app" /><p class="small">Or enter this key by hand:<span class="cmd">{setup.secret}</span></p>
    <Form submit="Turn on" onSubmit={async (f) => { const r = await api('POST', '/me/totp/enable', f); setSetup(null); setCodes(r.recovery); }}><Field label="Current password"><input class="input" type="password" name="password" autocomplete="current-password" required /></Field><Field label="Code"><input class="input" name="code" inputMode="numeric" autocomplete="one-time-code" required /></Field></Form></div>;
}

const copy = async (text: string) => { await navigator.clipboard.writeText(text); toast('Copied.'); };
/** A new password signs out other devices, but API keys only go when they are picked here. */
function Password({ keys, reload }: { keys: Any[]; reload: () => Promise<void> }) {
  return <Form submit="Change password" onSubmit={async (f, el) => {
    const revoke_keys = keys.filter((k) => `key-${k.id}` in f).map((k) => k.id);
    await api('POST', '/me/password', { current: f.current, password: f.password, revoke_keys }); el.reset(); await reload();
    toast(`Password changed. Other devices were signed out.${revoke_keys.length ? ` Deleted ${revoke_keys.length === 1 ? 'one API key' : `${revoke_keys.length} API keys`}.` : ''}`);
  }}>
    <Field label="Current password"><input class="input" name="current" type="password" autocomplete="current-password" required /></Field>
    <Field label="New password" hint="At least 10 characters."><input class="input" name="password" type="password" autocomplete="new-password" minLength={10} required /></Field>
    {keys.length > 0 && <fieldset class="picks-keys"><legend class="small">Also delete these API keys</legend>{keys.map((k) => <label class="check" key={k.id}><input type="checkbox" name={`key-${k.id}`} /><span>{k.name}<span class="sub">Ends with {k.hint}. {k.last_used_at ? `Used ${ago(k.last_used_at)}` : 'Never used'}.</span></span></label>)}
      <span class="hint">Keys keep working after a password change. Delete them if someone else may have used your account.</span></fieldset>}
  </Form>;
}
function Keys({ keys: { data, error, reload } }: { keys: { data: Any[] | null; error: string | null; reload: () => Promise<void> } }) {
  const [fresh, setFresh] = useState<string | null>(null), url = `${location.origin}/api`;
  if (!data) return <Loading error={error} />;
  return (
    <div class="stack">
      <p class="muted">Let your own scripts or home automation read your chargers and control them. A key can do everything you can do in this app, except change your account. Keep it secret.</p>
      {fresh ? <div class="notice"><strong>Copy your new key now</strong><p>It is not shown again.</p><span class="cmd gap-top">{fresh}</span><div class="row gap-top"><Button kind="primary" onClick={() => copy(fresh)}>Copy key</Button><Button onClick={() => setFresh(null)}>Done</Button></div></div>
        : <Form submit="Create key" onSubmit={async (f) => { setFresh((await api('POST', '/me/keys', f)).key); await reload(); }}><Field label="Name" hint="For example the device that will use it."><input class="input" name="name" maxLength={60} required /></Field></Form>}
      {data.length > 0 && <div class="table-wrap"><table class="keys"><tbody>{data.map((k) => <tr key={k.id}><th scope="row">{k.name}<span class="sub mono">ends with {k.hint}</span></th><td>{k.last_used_at ? `Used ${ago(k.last_used_at)}` : 'Never used'}<span class="sub">Created {when(k.created_at)}</span></td>
        <td class="end"><Button kind="danger" onClick={async () => { if (!confirm(`Delete the key "${k.name}"? Whatever uses it stops working at once.`)) return; await api('DELETE', `/me/keys/${k.id}`); await reload(); toast('Key deleted.'); }}>Delete</Button></td></tr>)}</tbody></table></div>}
      <div class="api-help">
        <h3>How to use a key</h3>
        <p>Send it with every request, in the <code>Authorization</code> header:</p>
        <pre class="cmd">{`curl ${url}/overview \\\n  -H "Authorization: Bearer YOUR_KEY"`}</pre>
        <p>That lists your chargers, connectors and running sessions with their numbers. To change something, send JSON. This limits connector 1 of charger 3 to 10 A on one phase:</p>
        <pre class="cmd">{`curl -X POST ${url}/chargers/3/connectors/1/limits \\\n  -H "Authorization: Bearer YOUR_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '{"limit_a": 10, "phases": 1}'`}</pre>
        <p>Use <code>{'{"paused": true}'}</code> or <code>{'{"paused": false}'}</code> there to pause and resume. The charger gets the current and the phases together, so send both: if one is missing, the app uses what the charger reports, or refuses the request when it does not say.</p>
        <h3>Find the other calls</h3>
        <p>This app uses the same API. Open your browser’s developer tools, go to the Network tab, do what you need in the app, and look at the request. Copy its address, method and body, but send your key instead of the cookie.</p>
        <ul>
          <li>Leave out <code>Content-Type</code> when a request has no body.</li>
          <li>An error comes back as <code>{'{"error": "…"}'}</code> with status 400 or higher. 401 means the key is wrong or deleted.</li>
          <li>Send a new limit only when it changes, and leave the charger some seconds to react.</li>
          <li><code>GET /api/events</code> stays open and pushes every new reading, so you do not have to keep asking.</li>
          <li>Calls can change when the app is updated.</li>
        </ul>
      </div>
    </div>
  );
}

/** A text with a little Markdown, and below it how it will look on paper. */
function RichText({ label, hint, value, onInput, rows, max }: { label: string; hint: string; value: string; onInput: (v: string) => void; rows: number; max: number }) {
  const ref = useRef<HTMLTextAreaElement>(null), id = useId();
  const put = (from: number, to: number, text: string, select: [number, number]) => {
    const el = ref.current!; el.focus(); el.setSelectionRange(from, to);
    // This old command is the only way that keeps "undo" working.
    if (!document.execCommand('insertText', false, text)) { el.setRangeText(text, from, to); onInput(el.value); }
    el.setSelectionRange(...select);
  };
  const around = (a: string, b: string, sample: string) => { const el = ref.current!, from = el.selectionStart, to = el.selectionEnd, t = el.value.slice(from, to) || sample; put(from, to, a + t + b, [from + a.length, from + a.length + t.length]); };
  const lines = (mark: string) => {
    const el = ref.current!, from = el.value.lastIndexOf('\n', el.selectionStart - 1) + 1, next = el.value.indexOf('\n', el.selectionEnd), to = next < 0 ? el.value.length : next;
    const old = el.value.slice(from, to).split('\n'), on = old.every((l) => l.startsWith(mark)), t = old.map((l) => (on ? l.slice(mark.length) : mark + l)).join('\n');
    put(from, to, t, [from + t.length, from + t.length]);
  };
  const tools: [string, () => void][] = [['Bold', () => around('**', '**', 'text')], ['Italic', () => around('*', '*', 'text')], ['Heading', () => lines('# ')], ['List', () => lines('- ')], ['Link', () => around('[', '](https://)', 'text')]];
  return (
    <div class="rich-edit">
      <label class="small" style="font-weight:500" for={id}>{label}</label>
      <div class="row" role="group" aria-label={`Format: ${label}`}>{tools.map(([name, run]) => <button type="button" class="btn btn-secondary btn-sm" onClick={run}>{name}</button>)}</div>
      <textarea id={id} aria-describedby={`${id}-hint`} ref={ref} class="input" rows={rows} maxLength={max} value={value} onInput={(e) => onInput(e.currentTarget.value)} />
      <span class="hint" id={`${id}-hint`}>{hint}</span>
      {value.trim() && <div><span class="hint">Preview</span><div class="paper" dangerouslySetInnerHTML={{ __html: rich(value) }} /></div>}
    </div>
  );
}
function Report({ me, changed }: { me: Any; changed: () => Promise<void> }) {
  const [header, setHeader] = useState<string>(me.report.header), [notes, setNotes] = useState<string>(me.report.notes);
  return <Form submit="Save report texts" onSubmit={async () => { await api('PATCH', '/me', { report: { header, notes } }); await changed(); toast('Report texts saved.'); }}>
    <RichText label="Top right of the report" hint="For example your name and address. Your username is shown while this is empty." value={header} onInput={setHeader} rows={5} max={2000} />
    <RichText label="Above the list of sessions" hint="Shown after the table by tag and charger. Leave it empty to show nothing." value={notes} onInput={setNotes} rows={7} max={10000} />
  </Form>;
}

export function Account({ me, changed }: { me: Any; changed: () => Promise<void> }) {
  const [email, setEmail] = useState(me.email), keys = useData<Any[]>('/me/keys');
  const zones: string[] = (Intl as any).supportedValuesOf?.('timeZone') ?? [me.timezone];
  return (
    <>
      <div class="head"><h1>Account</h1></div>
      <section class="split"><header><h2>Profile</h2></header><Form submit="Save profile" onSubmit={async (f) => { await api('PATCH', '/me', { email: f.email, timezone: f.timezone, ...(f.password ? { password: f.password } : {}) }); await changed(); toast('Profile saved.'); }}>
        <Field label="Username"><input class="input" value={me.username} disabled /></Field><Field label="Email"><input class="input" name="email" type="email" value={email} onInput={(e) => setEmail(e.currentTarget.value)} required /></Field>
        {email !== me.email && <Field label="Current password" hint="Needed to change your email."><input class="input" name="password" type="password" autocomplete="current-password" required /></Field>}
        <Field label="Time zone" hint="Used for reports and time-of-day prices."><select class="input" name="timezone">{[...new Set([me.timezone, ...zones])].map((z) => <option selected={z === me.timezone}>{z}</option>)}</select></Field>
        <Field label="Charger address"><span class="cmd">{me.wsUrl}<em>charger-id</em></span></Field></Form></section>
      <section class="split block" id="report-texts"><header><h2>PDF report</h2></header><Report me={me} changed={changed} /></section>
      <section class="split block"><header><h2>Email me when</h2></header><Form submit="Save email choices" onSubmit={async (f) => { await api('PATCH', '/me', { notify: Object.fromEntries(NOTES.map(([k]) => [k, k in f])) }); await changed(); toast('Email choices saved.'); }}>{NOTES.map(([k, label, hint]) => <label class="check"><input type="checkbox" name={k} defaultChecked={me.notify[k]} /><span>{label}{hint && <span class="sub">{hint}</span>}</span></label>)}</Form></section>
      <section class="split block"><header><h2>Two-factor authentication</h2></header><div><TwoFactor me={me} changed={changed} /></div></section>
      <section class="split block"><header><h2>Password</h2></header><Password keys={keys.data ?? []} reload={keys.reload} /></section>
      <section class="split block" id="api"><header><h2>API keys</h2></header><Keys keys={keys} /></section>
    </>
  );
}
