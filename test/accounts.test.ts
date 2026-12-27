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
