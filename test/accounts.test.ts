import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { App, Charger, Client, Mailbox, Provider, sleep, until } from './lib/harness.ts';
import { totpAt } from './lib/totp.ts';

const app = new App(), mail = new Mailbox();
before(async () => { await mail.listen(); await app.start({ SMTP_HOST: '127.0.0.1', SMTP_PORT: String(mail.port) }); });
after(async () => { await app.stop(); mail.server.close(); });
const mailsTo = (name: string) => mail.mails.map((m, i) => (m.to === `${name}@example.com` ? mail.text(i) : '')).filter(Boolean);
const code = (secret: string, offset = 0) => totpAt(secret, Math.floor(Date.now() / 30_000) + offset);
const login = (name: string, o: any = {}, from = '7.7.7.7') => { const c = new Client(app); return c.req('POST', '/api/auth/login', { username: name, password: 'correct horse', ...o }, { 'x-real-ip': from }).then((r) => ({ ...r, c })); };

test('a burst of wrong passwords is counted as it arrives, and a full queue is refused', async () => {
  const u = await app.user(), all = await Promise.all(Array.from({ length: 60 }, () => login(u.name, { password: 'wrong wrong' }, '1.1.1.1')));
  assert.ok(all.filter((r) => r.status === 401).length <= 15); assert.equal((await login(u.name, {}, '1.1.1.1')).status, 429);
  // Being right gives the attempt back.
  const v = await app.user(); for (let i = 0; i < 20; i++) assert.equal((await login(v.name, {}, '2.2.2.2')).status, 200);
  // Many addresses and names at once: some are turned away, the rest of the app goes on.
  const flood = Promise.all(Array.from({ length: 120 }, (_, i) => login('nobody' + i, {}, '3.3.3.' + i))); await sleep(50);
  const from = Date.now(); assert.equal((await fetch(app.url + '/api/auth/nothing')).status, 404); assert.ok(Date.now() - from < 1500);
  assert.ok((await flood).some((r) => r.status === 429));
});
test('wrong charger passwords are counted as they arrive', async () => {
  const u = await app.user(); await u.charger({ password: 'charger pass' });
  const attempt = async (password: string) => { const c = new Charger(app, `${u.name}/CP1`, { password }); try { await c.connect(); c.close(); return 'in'; } catch (e) { return /(\d{3})/.exec((e as Error).message)![1]!; } };
  const all = await Promise.all(Array.from({ length: 30 }, () => attempt('wrong'))); assert.ok(all.filter((r) => r === '401').length <= 10); assert.ok(all.includes('429'));
  assert.equal(await attempt('charger pass'), '429');
});

test('two-factor codes cannot be guessed, and the owner is told', async () => {
  const u = await app.user(), { secret } = await u.ok('POST', '/api/me/totp/setup');
  assert.equal((await u.req('POST', '/api/me/totp/enable', { code: code(secret, -1) })).status, 400); assert.equal((await u.req('POST', '/api/me/totp/enable', { code: code(secret, -1), password: 'nope' })).status, 400);
  const { recovery } = await u.ok('POST', '/api/me/totp/enable', { code: code(secret, -1), password: 'correct horse' });
  const wrong = String((Number(code(secret)) + 1) % 1e6).padStart(6, '0'), all = await Promise.all(Array.from({ length: 12 }, (_, i) => login(u.name, { code: wrong }, '4.4.4.' + i)));
  assert.ok(all.every((r) => r.status !== 200)); assert.ok(all.filter((r) => r.status === 401).length <= 6);
  assert.equal((await login(u.name, { code: code(secret) }, '4.4.5.1')).status, 429); await until(() => mailsTo(u.name).some((m) => /several wrong two-factor codes/.test(m)), 'the warning');
  assert.equal((await login(u.name, { code: recovery[0] }, '4.4.5.2')).status, 200);
  assert.throws(() => execFileSync(process.execPath, ['src/server/cli/reset-2fa.ts', 'nobody'], { env: app.env }));
  assert.match(execFileSync(process.execPath, ['src/server/cli/reset-2fa.ts', u.name.toUpperCase()], { env: app.env, encoding: 'utf8' }), /is off for/); assert.deepEqual((await login(u.name, {}, '4.4.5.3')).body, { ok: true });
});

test('API keys can be revoked along with a password change or reset, and open streams end', async () => {
  const u = await app.user(), key = async (name: string) => (await u.ok('POST', '/api/me/keys', { name })).key, a = await key('a'), b = await key('b'), ids = (await u.ok('GET', '/api/me/keys')).map((k: any) => k.id);
  const works = async (k: string) => (await fetch(app.url + '/api/me', { headers: { authorization: `Bearer ${k}` } })).status;
  const stream = async (headers: Record<string, string>) => { const s = { open: true }, r = await fetch(app.url + '/api/events', { headers }); void (async () => { for await (const _ of r.body!); s.open = false; })().catch(() => { s.open = false; }); return s; };
  const other = (await login(u.name)).c, sa = await stream({ authorization: `Bearer ${a}` }), sb = await stream({ authorization: `Bearer ${b}` }), so = await stream({ cookie: other.cookie }), mine = await stream({ cookie: u.cookie });
  assert.equal((await u.req('POST', '/api/me/password', { current: 'wrong', password: 'another horse', revoke_keys: ids })).status, 400); assert.equal(await works(a), 200);
  await u.ok('POST', '/api/me/password', { current: 'correct horse', password: 'another horse', revoke_keys: [ids[0]] });
  assert.deepEqual([await works(a), await works(b)], [401, 200]); await until(() => !sa.open && !so.open, 'the streams to end'); assert.ok(sb.open && mine.open);
  const out = await stream({ cookie: u.cookie }); await u.ok('POST', '/api/auth/logout'); await until(() => !out.open && !mine.open, 'signed out'); assert.ok(sb.open);
  const token = async () => { const n = mailsTo(u.name).length; await u.ok('POST', '/api/auth/forgot', { email: `${u.name}@example.com` }); return (await until(() => mailsTo(u.name)[n], 'the email')).match(/reset\?token=([\w-]+)/)![1]; };
  await u.ok('POST', '/api/auth/reset', { token: await token(), password: 'third horse!' }); assert.equal(await works(b), 200);
  await u.ok('POST', '/api/auth/reset', { token: await token(), password: 'fourth horse', revoke_keys: true }); assert.equal(await works(b), 401); await until(() => !sb.open);
});

test('a charger that is replaced from another address is reported, unless its line was dead', async () => {
  const u = await app.user(), { id } = await u.charger(), at = (from: string) => new Charger(app, `${u.name}/CP1`, { from }).connect();
  const about = () => mail.mails.filter((m) => m.to === `${u.name}@example.com`).length;
  await at('192.0.2.1'); await at('192.0.2.1'); await sleep(200); assert.equal(about(), 0);
  const last = await at('192.0.2.2'); await until(() => about() === 1, 'the email');
  assert.match(mail.text(mail.mails.findIndex((m) => m.to.startsWith(u.name))), /192\.0\.2\.2[^]*192\.0\.2\.1/);
  assert.equal((await u.ok('GET', `/api/logs?charger=${id}&text=replaced`)).length, 2);
  (last.ws as any)._socket.pause(); await at('192.0.2.3'); await sleep(3300); assert.equal(about(), 1);
});

test('charger addresses cannot be found by trying', async () => {
  const u = await app.user(); await u.charger(); const at = (id: string, from: string) => new Charger(app, `${u.name}/${id}`, { from }).connect().then(() => 'ok', (e) => String(e.message));
  const a = '198.51.100.1', b = '198.51.100.2';
  for (let i = 0; i < 40; i++) assert.match(await at('NEW', a), /404/); // one charger that is not added yet
  assert.equal(await at('CP1', a), 'ok');
  const tries = await Promise.all(Array.from({ length: 40 }, (_, i) => at(`X${i}`, a))); assert.equal(tries.filter((t) => t.includes('429')).length, 11);
  assert.equal(await at('CP1', a), 'ok'); assert.match(await at('NEW', a), /404/); // both keep working
  await Promise.all(Array.from({ length: 31 }, (_, i) => at(`X${i}`, b))); assert.match(await at('CP1', b), /429/);
});

test('a saved provider password never goes to another server', async () => {
  const p = await new Provider().listen(), q = await new Provider().listen(), u = await app.user(), base = { name: 'G', identity: 'CP1', provider_enabled: true };
  const { id } = await u.charger({ ...base, provider_url: p.url, password: 'charger pass', provider_password: 'secret' }), c = await new Charger(app, `${u.name}/CP1`, { password: 'charger pass' }).connect();
  await until(() => p.auth, 'the password'); const path = p.url.replace('/ocpp', '/other');
  await u.ok('PUT', `/api/chargers/${id}`, { ...base, provider_url: path }); await until(() => p.connections === 2); assert.ok(p.auth); // same server
  await u.ok('PUT', `/api/chargers/${id}`, { ...base, provider_url: q.url }); await until(() => q.connections === 1); assert.equal(q.auth, undefined);
  await u.ok('PUT', `/api/chargers/${id}`, { ...base, provider_url: p.url }); await until(() => p.connections === 3); assert.equal(p.auth, undefined); // gone for good
  await u.ok('PUT', `/api/chargers/${id}`, { ...base, provider_url: q.url, provider_password: 'another' }); await until(() => q.connections === 2); assert.ok(q.auth); c.close();
});

test('a provider password needs a charger password', async () => {
  const u = await app.user(), base = { name: 'G', identity: 'CP1', provider_enabled: true, provider_url: 'ws://127.0.0.1:9/ocpp' };
  assert.match((await u.req('POST', '/api/chargers', { ...base, provider_password: 'secret' })).body.error, /charger password first/);
  const { id } = await u.ok('POST', '/api/chargers', { ...base, password: 'charger pass', provider_password: 'secret' });
  assert.match((await u.req('PUT', `/api/chargers/${id}`, { ...base, password: '' })).body.error, /provider password first/);
  await u.ok('PUT', `/api/chargers/${id}`, base); await u.ok('PUT', `/api/chargers/${id}`, { ...base, password: '', provider_password: '' });
});

test('with another APP_SECRET, two-factor users still get in with a recovery code', async () => {
  const own = await new App().start();
  try {
    const u = await own.user(), { secret } = await u.ok('POST', '/api/me/totp/setup'), { recovery } = await u.ok('POST', '/api/me/totp/enable', { code: code(secret, -1), password: 'correct horse' });
    await own.halt(); own.env.APP_SECRET = 'y'.repeat(40); await own.boot();
    const enter = (code: string) => new Client(own).req('POST', '/api/auth/login', { username: u.name, password: 'correct horse', code }).then((r) => r.status);
    assert.equal(await enter(code(secret)), 401); assert.equal(await enter(recovery[0]), 200); assert.equal(await enter(recovery[0]), 401);
  } finally { await own.stop(); }
});

test('whoever runs the server hears once that backups stopped', async () => {
  let name = '';
  const own = await new App().start({ SMTP_HOST: '127.0.0.1', SMTP_PORT: String(mail.port), JOBS_HOURLY_MS: '150' }), heard = () => mailsTo(name).filter((m) => m.includes('backup')).length;
  try {
    ({ name } = await own.user()); await sleep(500); assert.equal(heard(), 0);
    await own.sql`update server_state set at = now() - interval '2 days'`; await until(() => heard() === 1, 'the email'); await sleep(600); assert.equal(heard(), 1);
  } finally { await own.stop(); }
});
