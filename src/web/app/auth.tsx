import { useState } from 'preact/hooks';
import { api, Field, Form, go, Link } from './lib';

export function Login({ done }: { done: () => Promise<void> }) {
  const [creds, setCreds] = useState<Record<string, string> | null>(null);
  if (creds) return (
    <div class="auth"><h1>Two-factor code</h1><p class="lead">Enter the code from your authenticator app, or one of your recovery codes.</p>
      <Form key="code" submit="Sign in" onSubmit={async (f) => { await api('POST', '/auth/login', { ...creds, code: f.code }); await done(); }} extra={<button type="button" class="btn-plain" onClick={() => setCreds(null)}>Back</button>}>
        <Field label="Code"><input class="input" name="code" autocomplete="one-time-code" autofocus required /></Field>
      </Form></div>
  );
  return (
    <div class="auth"><h1>Sign in</h1><p class="lead">Your chargers, tags and sessions.</p>
      <Form key="login" submit="Sign in" onSubmit={async (f) => { const r = await api('POST', '/auth/login', f); if (r.totp) setCreds(f); else await done(); }}>
        <Field label="Username or email"><input class="input" name="username" autocomplete="username" required autofocus /></Field>
        <Field label="Password"><input class="input" name="password" type="password" autocomplete="current-password" required /></Field>
      </Form>
      <p class="auth-alt"><Link class="link" href="/app/forgot">I forgot my password</Link></p><p class="auth-alt"><Link class="link" href="/app/register">I have an invite code</Link></p></div>
  );
}
export function Register({ done }: { done: () => Promise<void> }) {
  const [slug, setSlug] = useState('');
  return (
    <div class="auth"><h1>Create your account</h1><p class="lead">You need an invite code. Each code works once.</p>
      <Form submit="Create account" onSubmit={async (f) => { await api('POST', '/auth/register', { ...f, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }); await done(); }}>
        <Field label="Invite code"><input class="input mono" name="invite" defaultValue={new URLSearchParams(location.search).get('invite') ?? ''} required /></Field>
        <Field label="Username"><input class="input" name="username" autocomplete="username" minLength={3} maxLength={40} required /></Field>
        <Field label="Email"><input class="input" name="email" type="email" autocomplete="email" required /></Field>
        <Field label="Password" hint="At least 10 characters."><input class="input" name="password" type="password" autocomplete="new-password" minLength={10} required /></Field>
        <Field label="Address name for your chargers" hint={<>Lowercase letters, digits and dashes. It cannot be changed later.<br /><span class="mono">{location.host}/ws/{slug || 'your-name'}/…</span></>}><input class="input" name="slug" value={slug} onInput={(e) => setSlug(e.currentTarget.value.toLowerCase())} pattern="[a-z0-9][a-z0-9\-]{1,30}[a-z0-9]" title="3 to 32 lowercase letters, digits or dashes" required /></Field>
      </Form><p class="auth-alt"><Link class="link" href="/app/login">I already have an account</Link></p></div>
  );
}
export function Forgot() {
  const [sent, setSent] = useState(false);
  return (
    <div class="auth"><h1>Reset your password</h1>
      {sent ? <p class="lead">If this address belongs to an account, a link is on its way. It works for one hour.</p> : <><p class="lead">We will email you a link to choose a new one.</p>
        <Form submit="Send the link" onSubmit={async (f) => { await api('POST', '/auth/forgot', f); setSent(true); }}><Field label="Email"><input class="input" name="email" type="email" autocomplete="email" required autofocus /></Field></Form></>}
      <p class="auth-alt"><Link class="link" href="/app/login">Back to sign in</Link></p></div>
  );
}
export function Reset() {
  return (
    <div class="auth"><h1>Choose a new password</h1><p class="lead">This signs you out on every device.</p>
      <Form submit="Save password" onSubmit={async (f) => { await api('POST', '/auth/reset', { password: f.password, token: new URLSearchParams(location.search).get('token') ?? '', revoke_keys: 'revoke' in f }); go('/app/login'); }}>
        <Field label="New password" hint="At least 10 characters."><input class="input" name="password" type="password" autocomplete="new-password" minLength={10} required autofocus /></Field>
        <label class="check"><input type="checkbox" name="revoke" /><span>Also delete all my API keys<span class="sub">Do this if someone else may have used your account. Otherwise they keep working.</span></span></label>
      </Form></div>
  );
}
