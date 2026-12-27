import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { App, Charger, Client, Mailbox, Provider, sleep, until } from './lib/harness.ts';
process.env.DATABASE_URL ??= 'postgres://x/x'; process.env.APP_SECRET ??= 'x'.repeat(40);
const { totpAt } = await import('../src/server/crypto.ts');

const app = new App(), mail = new Mailbox();
before(async () => { await mail.listen(); await app.start({ SMTP_HOST: '127.0.0.1', SMTP_PORT: String(mail.port), OFFLINE_ALERT_SECONDS: '2', BALANCED_ALERT_SECONDS: '0.5', GRID_EVERY_MS: '50', OCPP_PING_MS: '300', OCPP_DEAD_MS: '900' }); });
after(async () => { await app.stop(); mail.server.close(); });
const code = (secret: string, shift = 0) => totpAt(secret, Math.floor(Date.now() / 30_000) + shift);

test('registration needs an unused invite', async () => {
  const c = new Client(app), invite = app.invite();
  const body = { invite, username: 'anna', email: 'anna@example.com', slug: 'anna', password: 'correct horse' };
  for (const [o, m] of [[{ invite: 'nope' }, /invite/], [{ password: 'short' }, /10/], [{ email: 'x' }, /email/i], [{ slug: 'A B' }, /address name/], [{ username: 'a b c' }, /Usernames/]] as const) {
    const r = await c.req('POST', '/api/auth/register', { ...body, ...o }); assert.equal(r.status, 400); assert.match(r.body.error, m);
  }
  const both = await Promise.all([c, new Client(app)].map((x, i) => x.req('POST', '/api/auth/register', { ...body, username: 'anna' + i, email: `a${i}@example.com`, slug: 'anna' + i })));
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 400]); // one invite, one account
  const taken = both[0]!.status === 200 ? 'anna0' : 'anna1', fresh = app.invite();
  assert.match((await c.req('POST', '/api/auth/register', { ...body, invite: fresh, slug: taken })).body.error, /taken/);
  assert.equal((await c.req('POST', '/api/auth/register', { ...body, invite: fresh })).status, 200); // a failed try does not burn the invite
  await app.sql`update invites set used_at = null, expires_at = now() - interval '1 second'`;
  assert.equal((await c.req('POST', '/api/auth/register', { ...body, invite: fresh, username: 'zed', email: 'z@example.com', slug: 'zed' })).status, 400);
});

test('login, logout and private pages', async () => {
  const u = await app.user(), c = new Client(app);
  assert.equal((await c.req('GET', '/api/overview')).status, 401);
  assert.equal((await c.req('POST', '/api/auth/login', { username: u.name, password: 'wrong wrong' })).status, 401);
  assert.equal((await c.req('POST', '/api/auth/login', { username: 'nobody', password: 'wrong wrong' })).body.error, 'Wrong username or password.');
  await c.ok('POST', '/api/auth/login', { username: u.name.toUpperCase(), password: 'correct horse' });
  assert.equal((await c.ok('GET', '/api/me')).username, u.name);
  const old = c.cookie; await c.ok('POST', '/api/auth/logout'); c.cookie = old;
  assert.equal((await c.req('GET', '/api/me')).status, 401);
  assert.equal((await u.req('POST', '/api/tags', { uid: 'X', name: 'X', route: 'local' }, { origin: 'https://evil.example' })).status, 403);
});

test('API keys: the same API without a cookie, but never the account itself', async () => {
  const u = await app.user(), other = await app.user(), { id } = await u.charger({ identity: 'KEYED' });
  assert.equal((await u.req('POST', '/api/me/keys', { name: '' })).status, 400);
  const { key } = await u.ok('POST', '/api/me/keys', { name: 'Home automation' }); assert.match(key, /^ocpp_[\w-]{43}$/);
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => { const r = await fetch(app.url + path, { method, headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json() as any }; };
  assert.equal((await call('GET', '/api/overview')).body.chargers[0].id, id); assert.equal((await call('GET', '/api/me')).body.username, u.name);
  // It changes and controls things without the Origin header that a browser needs.
  assert.equal((await call('POST', '/api/tags', { uid: 'KEYTAG', name: 'By key', route: 'local' })).status, 200);
  const c = new Charger(app, `${u.name}/KEYED`); c.on.SetChargingProfile = () => ({ status: 'Accepted' }); await c.boot(); await c.status(1, 'Available');
  assert.equal((await call('POST', `/api/chargers/${id}/connectors/1/limits`, { limit_a: 9, phases: 1 })).status, 200); assert.equal(c.of('SetChargingProfile')[0].payload.csChargingProfiles.chargingSchedule.chargingSchedulePeriod[0].limit, 9);
  const ctl = new AbortController(), ev = await fetch(app.url + '/api/events', { headers: { authorization: `bearer ${key}` }, signal: ctl.signal }); assert.equal(ev.status, 200); ctl.abort();
  // The account stays out of reach, also with a valid cookie next to the key.
  for (const [m, p, b] of [['PATCH', '/api/me', { timezone: 'UTC' }], ['POST', '/api/me/password', { current: 'correct horse', password: 'another horse' }], ['POST', '/api/me/totp/setup'], ['GET', '/api/me/keys'], ['POST', '/api/me/keys', { name: 'x' }], ['DELETE', '/api/me/keys/1'], ['POST', '/api/auth/logout']] as const) assert.equal((await call(m, p, b, { cookie: u.cookie })).status, 403, p);
  for (const p of ['/api/me/%6beys', '/api/tags/../me/keys']) assert.equal((await call('GET', p)).status, 403, p); // however the address is written
  // Wrong keys never fall back to the cookie, and other accounts are separate.
  for (const authorization of ['Bearer nope', 'Bearer', 'Basic abc', '', `Bearer ${key}x`]) assert.equal((await call('GET', '/api/overview', undefined, { authorization, cookie: u.cookie })).status, 401, authorization);
  const theirs = await other.charger({ identity: 'THEIRS' }); assert.equal((await call('POST', `/api/chargers/${theirs.id}/discover`)).status, 404);
  const [k] = await u.ok('GET', '/api/me/keys'); assert.deepEqual([k.name, k.hint], ['Home automation', key.slice(-4)]); assert.ok(k.last_used_at); assert.ok(!JSON.stringify(await app.sql`select * from api_keys`).includes(key));
  assert.equal((await other.req('DELETE', `/api/me/keys/${k.id}`)).status, 404); await u.ok('DELETE', `/api/me/keys/${k.id}`); assert.equal((await call('GET', '/api/overview')).status, 401);
});

test('repeated wrong passwords are slowed down', async () => {
  const u = await app.user(), c = new Client(app); let last = 0;
  for (let i = 0; i < 16; i++) last = (await c.req('POST', '/api/auth/login', { username: u.name, password: 'bad' }, { 'x-real-ip': '9.9.9.' + i })).status;
  assert.equal(last, 429);
});

test('two-factor authentication and recovery codes', async () => {
  const u = await app.user(), login = (c: Client, o = {}) => c.req('POST', '/api/auth/login', { username: u.name, password: 'correct horse', ...o }, { 'x-real-ip': '8.8.8.8' });
  const { secret, qr } = await u.ok('POST', '/api/me/totp/setup'); assert.match(qr, /^data:image/);
  assert.equal((await u.req('POST', '/api/me/totp/enable', { password: 'correct horse', code: '000000' })).status, 400);
  assert.equal((await login(new Client(app))).body.ok, true); // not on until confirmed
  const first = code(secret), second = code(secret, 1); // calculated once: both stay valid when a new period of 30 seconds begins
  const { recovery } = await u.ok('POST', '/api/me/totp/enable', { password: 'correct horse', code: first }); assert.equal(recovery.length, 10);
  const c = new Client(app);
  assert.deepEqual((await login(c)).body, { totp: true }); assert.equal(c.cookie, '');
  assert.equal((await login(c, { code: first })).status, 401); // already used
  assert.equal((await login(c, { code: second })).status, 200);
  assert.equal((await login(new Client(app), { code: second })).status, 401);
  assert.equal((await login(new Client(app), { code: recovery[0].toUpperCase() })).status, 200);
  assert.equal((await login(new Client(app), { code: recovery[0] })).status, 401);
  assert.equal((await u.ok('GET', '/api/me')).recoveryLeft, 9);
  assert.ok(!JSON.stringify(await app.sql`select totp_secret from users`).includes(secret));
  assert.equal((await u.req('POST', '/api/me/totp/disable', { password: 'nope', code: recovery[1] })).status, 400);
  await u.ok('POST', '/api/me/totp/disable', { password: 'correct horse', code: recovery[1] });
  assert.equal((await login(new Client(app))).body.ok, true);
});

test('password reset by email works once, signs out other devices and keeps two-factor on', async () => {
  const u = await app.user(), c = new Client(app);
  const { secret } = await u.ok('POST', '/api/me/totp/setup'); await u.ok('POST', '/api/me/totp/enable', { password: 'correct horse', code: code(secret) });
  assert.deepEqual(await c.ok('POST', '/api/auth/forgot', { email: 'nobody@example.com' }), { ok: true });
  await c.ok('POST', '/api/auth/forgot', { email: `${u.name}@example.com` });
  await until(() => mail.mails.some((m) => m.to === `${u.name}@example.com`), 'the email');
  const token = mail.text().match(/reset\?token=([\w-]+)/)![1];
  assert.equal((await c.req('POST', '/api/auth/reset', { token, password: 'short' })).status, 400);
  await c.ok('POST', '/api/auth/reset', { token, password: 'a brand new one' });
  assert.equal((await c.req('POST', '/api/auth/reset', { token, password: 'a brand new one' })).status, 400);
  assert.equal((await u.req('GET', '/api/me')).status, 401);
  assert.deepEqual((await c.req('POST', '/api/auth/login', { username: u.name, password: 'a brand new one' })).body, { totp: true });
});

test('accounts cannot see or touch each other', async () => {
  const a = await app.user(), b = await app.user();
  const ch = await a.charger(), tag = await a.tag('AA'), tariff = await a.ok('POST', '/api/tariffs', { name: 'T', data: { elements: [{ price_components: [{ type: 'FLAT', price: 1, step_size: 1 }] }] } });
  const c = new Charger(app, `${a.name}/CP1`); await c.boot(); await c.start('AA');
  const [s] = await a.sessions(), body = { name: 'x', identity: 'x', uid: 'x', route: 'local', action: 'Reset', tag_id: tag.id, data: { elements: [{ price_components: [{ type: 'FLAT', price: 1 }] }] } };
  for (const [m, p] of [['PUT', `/api/chargers/${ch.id}`], ['DELETE', `/api/chargers/${ch.id}`], ['POST', `/api/chargers/${ch.id}/start`], ['POST', `/api/chargers/${ch.id}/command`], ['PUT', `/api/tags/${tag.id}`], ['DELETE', `/api/tags/${tag.id}`],
    ['PUT', `/api/tariffs/${tariff.id}`], ['DELETE', `/api/tariffs/${tariff.id}`], ['GET', `/api/sessions/${s.id}`], ['POST', `/api/sessions/${s.id}/stop`], ['POST', `/api/sessions/${s.id}/close`]] as const) assert.equal((await b.req(m, p, m === 'GET' || m === 'DELETE' ? undefined : body)).status, 404, `${m} ${p}`);
  assert.equal((await b.req('POST', '/api/tags', { uid: 'q', name: 'q', route: 'local', tariff_id: tariff.id })).status, 404);
  const mine = await b.charger();
  assert.equal((await b.req('POST', `/api/chargers/${mine.id}/start`, { tag_id: tag.id })).status, 404);
  assert.equal((await b.sessions()).length, 0); assert.equal((await b.ok('GET', `/api/logs?charger=${ch.id}`)).length, 0); assert.equal((await b.ok('GET', '/api/tags')).tags.length, 0);
});

test('input checks', async () => {
  const u = await app.user(); await u.charger(); await u.tag('AA');
  for (const o of [{ identity: 'a b' }, { identity: 'a/b' }, { name: '' }, { identity: 'CP1' }, { password: 'short' }, { provider_enabled: true }, { provider_url: 'http://x' }, { provider_url: 'nonsense' }, { provider_url: 'ws://a:b@c' }]) assert.equal((await u.req('POST', '/api/chargers', { name: 'N', identity: 'N1', ...o })).status, 400, JSON.stringify(o));
  for (const o of [{ uid: 'aa' }, { uid: 'x'.repeat(21) }, { uid: 'é' }, { route: 'moon' }, { expires_at: 'soon' }]) assert.equal((await u.req('POST', '/api/tags', { name: 'N', uid: 'N1', route: 'local', ...o })).status, 400, JSON.stringify(o));
  for (const p of ['/api/sessions?from=garbage', '/api/sessions/abc', '/api/sessions/1e99', '/api/nothing']) assert.ok([400, 404].includes((await u.req('GET', p)).status), p);
  assert.equal((await fetch(app.url + '/api/tags', { method: 'POST', headers: { origin: app.url, cookie: u.cookie, 'content-type': 'application/json' }, body: '{bad' })).status, 400);
});

test('tags have a kind and a private picture', async () => {
  const u = await app.user(), other = await app.user(), png = Buffer.from('89504e470d0a1a0a0000', 'hex'), get = (c: Client, id: number) => fetch(`${app.url}/api/tags/${id}/picture`, { headers: { cookie: c.cookie } });
  const { id } = await u.tag('AA', { form: 'fob', picture: png.toString('base64') });
  const r = await get(u, id); assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'image/png'); assert.match(r.headers.get('cache-control')!, /^private/); assert.deepEqual(Buffer.from(await r.arrayBuffer()), png);
  assert.equal((await get(other, id)).status, 404); assert.equal((await get(new Client(app), id)).status, 401);
  const one = async () => (await u.ok('GET', '/api/tags')).tags[0], t = await one(); assert.equal(t.form, 'fob'); assert.ok(t.image);
  await u.ok('PUT', `/api/tags/${id}`, { ...t, enabled: false }); assert.equal((await one()).image, t.image); // untouched by other edits
  for (const picture of [Buffer.from('<svg onload="alert(1)"/>').toString('base64'), 'A'.repeat(430_000), 5, '']) assert.equal((await u.req('PUT', `/api/tags/${id}`, { ...t, picture })).status, 400);
  assert.equal((await u.req('POST', '/api/tags', { uid: 'BB', name: 'x', route: 'local', form: 'toaster' })).status, 400);
  assert.equal((await u.req('POST', '/api/tags', { uid: 'BB', name: 'x', route: 'local', picture: 'AAAA' })).status, 400); assert.equal((await u.ok('GET', '/api/tags')).tags.length, 1); // nothing half saved
  assert.equal((await other.req('PUT', `/api/tags/${id}`, { ...t, picture: null })).status, 404); assert.equal((await one()).image, t.image);
  await u.ok('PUT', `/api/tags/${id}`, { ...t, picture: null }); assert.equal((await one()).image, null); assert.equal((await get(u, id)).status, 404);
});

test('session filters and totals', async () => {
  const u = await app.user(); const ch = await u.charger(); const a = await u.tag('AA'); await u.tag('BB');
  const c = new Charger(app, `${u.name}/CP1`); await c.boot();
  for (const [tag, day, wh] of [['AA', 5, 100], ['AA', 3, 200], ['BB', 3, 400]] as const) {
    const at = Date.now() - day * 86400_000, tx = (await c.start(tag, 0, { timestamp: new Date(at).toISOString() })).payload.transactionId;
    await c.stop(tx, wh, { timestamp: new Date(at + 1000).toISOString() });
  }
  const sum = async (q: string) => (await u.ok('GET', '/api/sessions?' + q)).totals;
  assert.deepEqual(await sum(''), { count: 3, energy_wh: 700, cost_total: null });
  assert.equal((await sum(`tag=${a.id}`)).energy_wh, 300); assert.equal((await sum(`charger=${ch.id}&route=provider`)).count, 0);
  assert.equal((await sum(`from=${new Date(Date.now() - 4 * 86400_000).toISOString()}`)).energy_wh, 600); assert.equal((await sum(`to=${new Date(Date.now() - 4 * 86400_000).toISOString()}`)).energy_wh, 100);
  assert.equal((await u.ok('GET', '/api/sessions?limit=1&offset=1')).sessions.length, 1);
});

test('readings are numbered, pushed to open pages, and fetched from any number on', async () => {
  const u = await app.user(), id = await u.charger({ identity: 'LIVE' }); await u.tag('LIVETAG');
  const t = await u.ok('POST', '/api/tariffs', { name: 'T', data: { elements: [{ price_components: [{ type: 'ENERGY', price: 0.5, step_size: 1, vat: 0 }] }] } });
  await u.ok('PUT', `/api/chargers/${id.id}`, { name: 'Garage', identity: 'LIVE', tariff_id: t.id });
  const ctl = new AbortController(), r = await fetch(app.url + '/api/events', { headers: { cookie: u.cookie }, signal: ctl.signal }); let got = '';
  (async () => { for await (const x of r.body!) got += Buffer.from(x).toString(); })().catch(() => {});
  const events = () => got.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6))).filter((e) => e.type === 'reading');
  const c = new Charger(app, `${u.name}/LIVE`); await c.boot(); const now = Date.now(), at = (s: number) => new Date(now - 3600_000 + s * 1000).toISOString();
  const tx = (await c.start('LIVETAG', 1000, { timestamp: at(0) })).payload.transactionId;
  const meter = (s: number, wh: number, power: number) => c.call('MeterValues', { connectorId: 1, transactionId: tx, meterValue: [{ timestamp: at(s), sampledValue: [{ value: String(wh) }, { value: String(power), measurand: 'Power.Active.Import' }] }] });
  await meter(60, 2000, 7000); await until(() => events().length === 1, 'the first push');
  const [e] = events(); assert.deepEqual(e.samples, [[1, now - 3540_000, 2000, 7000, null, null, null, null, null, null, 0]]); assert.equal(e.live.last_wh, 2000); assert.equal(e.live.sample_count, 1); assert.equal(e.live.cost.incl_vat, 0.5);
  await c.status(1, 'SuspendedEV'); await meter(120, 3000, 0); await meter(90, 2500, 5000); await until(() => events().length === 4, 'all pushes');
  assert.deepEqual(events().map((x) => x.samples[0][0]).sort(), [1, 2, 3, 4]);
  const [s] = await u.sessions(), get = (after: number) => u.ok('GET', `/api/sessions/${s.id}/readings?after=${after}`);
  assert.equal(s.sample_count, 4); const all = await get(0); assert.equal(all.count, 4); assert.deepEqual(all.readings.map((x: any) => x[0]), [1, 2, 3, 4]); assert.equal(all.readings[1][5], 'SuspendedEV');
  assert.equal(all.readings[3][1], now - 3510_000); assert.deepEqual((await get(3)).readings, [all.readings[3]]); assert.deepEqual((await get(4)).readings, []); // the late one has the highest number
  // many at once: still no gaps and nothing twice
  await Promise.all(Array.from({ length: 30 }, (_, i) => meter(200 + i, 4000 + i, 7000))); assert.deepEqual((await get(0)).readings.map((x: any) => x[0]), Array.from({ length: 34 }, (_, i) => i + 1));
  assert.equal((await (await app.user()).req('GET', `/api/sessions/${s.id}/readings`)).status, 404); ctl.abort();
});

test('readings from before the numbering get their numbers in order of time', async () => {
  const old = await new App().start();
  try {
    const u = await old.user(), { id } = await u.charger(); await u.tag('T'); const c = new Charger(old, `${u.name}/CP1`); await c.boot(); await c.start('T', 0); await c.start('T', 0, { connectorId: 2 });
    await old.halt();
    await old.sql.unsafe(`alter table samples drop column n, drop column offered_a, drop column currents, drop column powers, drop column volts; alter table connectors add column limits jsonb; drop table api_keys; alter table users drop column report_header, drop column report_notes; alter table chargers drop column provider_boot; alter table provider_queue drop column next_at, drop column tried_at; alter table samples drop column flag; alter table sessions drop column reported_start, drop column reported_stop, drop column reviewed_at, drop column readings_rev; drop table server_state; alter table chargers drop column grid_id, drop column grid_share, drop column grid_max_a, drop column grid_phases, drop column grid_phase, drop column balanced; drop table grids; alter table sessions drop column sample_count; delete from samples; delete from migrations where version >= 4`);
    await old.sql`insert into samples (session_id, ts, wh) select s.id, now() - n * interval '1 minute', 100 - n from sessions s, generate_series(1, 50) n where s.connector_id = 1`;
    await old.boot();
    const list = await u.sessions(`?charger=${id}`), one = list.find((x) => x.connector_id === 1), two = list.find((x) => x.connector_id === 2);
    assert.deepEqual([one.sample_count, two.sample_count], [50, 0]);
    const rows = (await u.ok('GET', `/api/sessions/${one.id}/readings`)).readings; assert.deepEqual(rows.map((x: any) => x[0]), Array.from({ length: 50 }, (_, i) => i + 1)); assert.deepEqual([rows[0][2], rows[49][2]], [50, 99]);
  } finally { await old.stop(); }
});

test('silence during a session sends one email, and the charger can come back', async () => {
  const u = await app.user(); await u.charger({ name: 'Silent one' }); await u.tag('AA', { name: 'Blue card' });
  const c = new Charger(app, `${u.name}/CP1`); await c.boot();
  const tx = (await c.start('AA')).payload.transactionId;
  c.ws.pause(); // still connected, but no longer answers pings
  const mine = () => mail.mails.map((m, i) => (m.to === `${u.name}@example.com` ? mail.text(i) : '')).filter((t) => t.includes('silent'));
  await until(() => mine().length, 'the alert', 9000); assert.match(mine()[0]!, /Silent one/); assert.match(mine()[0]!, /Blue card/);
  await sleep(800); assert.equal(mine().length, 1);
  assert.equal((await u.overview()).chargers[0].link.online, false);
  await c.connect(); await c.stop(tx, 1500);
  assert.equal((await u.sessions())[0].energy_wh, 500);
});

test('answering pings keeps a quiet charger online, and faults are emailed', async () => {
  const u = await app.user(); await u.charger({ name: 'Quiet' });
  const c = new Charger(app, `${u.name}/CP1`); await c.boot(); await sleep(1500);
  assert.equal(c.closed, null); assert.equal((await u.overview()).chargers[0].link.online, true);
  await c.status(1, 'Faulted', 'GroundFailure');
  await until(() => mail.mails.some((m, i) => m.to === `${u.name}@example.com` && mail.text(i).includes('GroundFailure')), 'the fault email');
});

test('live updates arrive over the event stream', async () => {
  const u = await app.user(); await u.charger();
  const ctl = new AbortController(), r = await fetch(app.url + '/api/events', { headers: { cookie: u.cookie }, signal: ctl.signal });
  let got = ''; (async () => { for await (const x of r.body!) got += Buffer.from(x).toString(); })().catch(() => {});
  const c = new Charger(app, `${u.name}/CP1`); await c.boot();
  await until(() => got.includes('"type":"charger"') && got.includes('BootNotification'), 'events'); ctl.abort();
});

test('private provider addresses are refused in production settings', async () => {
  const strict = await new App().start({ ALLOW_PRIVATE_PROVIDERS: 'false' });
  try {
    const u = await strict.user(), p = await new Provider().listen();
    for (const url of ['ws://127.0.0.1:1/x', 'ws://10.0.0.1/x', 'ws://[::1]/x', 'ws://169.254.169.254/x', 'ws://2130706433/x']) assert.equal((await u.req('POST', '/api/chargers', { name: 'N', identity: 'N1', provider_enabled: true, provider_url: url })).status, 400, url);
    await u.charger({ provider_enabled: true, provider_url: `ws://localhost:${p.port}/x` }); await u.tag('AA');
    const c = new Charger(strict, `${u.name}/CP1`); await c.boot();
    assert.equal(await c.auth('AA'), 'Accepted'); assert.equal(p.connections, 0);
    assert.match((await u.overview()).chargers[0].link.providerError, /not public/);
  } finally { await strict.stop(); }
});

test('the texts of the report are kept as typed, per user', async () => {
  const u = await app.user(), other = await app.user(), header = 'Anna\n\n  Street 1 <b>\n', notes = '# Note\n- **x**';
  assert.deepEqual((await u.ok('GET', '/api/me')).report, { header: '', notes: '' });
  await u.ok('PATCH', '/api/me', { report: { header, notes } }); await u.ok('PATCH', '/api/me', { report: { notes: '' } });
  assert.deepEqual((await u.ok('GET', '/api/me')).report, { header, notes: '' }); assert.deepEqual((await other.ok('GET', '/api/me')).report, { header: '', notes: '' });
  for (const report of [{ header: 'x'.repeat(2001) }, { notes: 'x'.repeat(10_001) }, { header: 5 }]) assert.equal((await u.req('PATCH', '/api/me', { report })).status, 400);
});

test('a balanced charger that is lost during a session is reported sooner, with the limit it keeps', async () => {
  const u = await app.user(), sims: Charger[] = []; await u.tag('AABB');
  const add = async (name: string, session = true) => {
    const { id } = await u.charger({ name, identity: name }), c = new Charger(app, `${u.name}/${name}`); sims.push(c);
    c.on.SetChargingProfile = () => ({ status: 'Accepted' }); c.on.TriggerMessage = () => ({ status: 'Accepted' });
    await c.boot(); await c.status(1, session ? 'Charging' : 'Available'); if (session) await c.start('AABB');
    return id;
  };
  const balanced = await add('Balanced'), idle = await add('Idle', false); await add('Plain');
  const { id } = await u.ok('POST', '/api/grids', { name: 'Home', timezone: 'UTC', enabled: true, rules: { limits: [{ w: 2990, minutes: 15, peak: true }], margin_w: 0, settle_s: 1, raise_s: 0, start_s: 0 }, chargers: [{ id: balanced }, { id: idle }] });
  const meter = setInterval(() => void u.req('POST', `/api/grids/${id}/meter`, { total_w: 1000 }).catch(() => {}), 100);
  await until(async () => (await u.overview()).chargers.find((c: any) => c.id === balanced).balance?.confirmed, 'a limit');
  await sleep(700); const limit = (await u.overview()).chargers.find((c: any) => c.id === balanced).balance.limit;
  const mine = () => mail.mails.map((m, i) => (m.to === `${u.name}@example.com` ? mail.text(i) : '')).filter(Boolean);
  for (const c of sims) c.close();
  await until(() => mine().some((t) => t.includes('Plain went silent')), 'both mails', 9000); clearInterval(meter);
  const all = mine(); assert.equal(all.length, 2, all.join('\n---\n')); // nothing about the one without a session
  assert.match(all[0]!, /Balanced lost its connection/); assert.ok(all[0]!.replace(/=?\s+/g, ' ').includes(`up to ${limit} A`), all[0]); assert.match(all[0]!.replace(/\s+/g, ' '), /when Home uses more/);
  await sleep(600); assert.equal(mine().length, 2); // once
});
