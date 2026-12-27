import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { App, BOOT, Charger, sleep, until } from './lib/harness.ts';

const app = new App();
before(() => app.start({ STALE_SESSION_SECONDS: '1' }));
after(() => app.stop());

/** A user with a charger and a local tag, already booted. */
async function setup(o: { charger?: any; tag?: any } = {}) {
  const u = await app.user();
  const { id } = await u.charger(o.charger);
  await u.tag('AABB', o.tag);
  const c = new Charger(app, `${u.name}/CP1`, { password: o.charger?.password });
  const boot = await c.boot();
  return { u, id, c, boot };
}

test('boot, heartbeat, status and other notifications without a provider', async () => {
  const { u, c, boot } = await setup();
  assert.equal(boot.payload.status, 'Accepted'); assert.equal(boot.payload.interval, 300);
  assert.ok(Math.abs(Date.parse(boot.payload.currentTime) - Date.now()) < 5000);
  assert.ok(Date.parse((await c.call('Heartbeat')).payload.currentTime));
  assert.deepEqual((await c.status(0, 'Available')).payload, {});
  assert.deepEqual((await c.status(1, 'Preparing')).payload, {});
  for (const a of ['DiagnosticsStatusNotification', 'FirmwareStatusNotification', 'SecurityEventNotification']) assert.deepEqual((await c.call(a, { status: 'Idle' })).payload, {});
  assert.equal((await c.call('DataTransfer', { vendorId: 'x' })).payload.status, 'UnknownVendorId');
  const o = (await u.overview()).chargers[0];
  assert.equal(o.vendor, 'Sim'); assert.equal(o.link.online, true); assert.equal(o.connectors[1].status, 'Preparing');
  c.close();
  await until(async () => !(await u.overview()).chargers[0].link.online, 'offline');
});

test('authorize: known, case-insensitive, blocked, expired and unknown tags', async () => {
  const { u, c } = await setup();
  await u.tag('B10C', { enabled: false }); await u.tag('01D', { expires_at: '2020-01-01' }); await u.tag('F0F0', { expires_at: '2099-01-01' });
  assert.equal(await c.auth('AABB'), 'Accepted'); assert.equal(await c.auth('aabb'), 'Accepted');
  assert.equal(await c.auth('B10C'), 'Blocked'); assert.equal(await c.auth('01D'), 'Expired'); assert.equal(await c.auth('NOPE'), 'Invalid');
  assert.match((await c.call('Authorize', { idTag: 'F0F0' })).payload.idTagInfo.expiryDate, /^2099/);
  const { seen } = await u.ok('GET', '/api/tags');
  assert.deepEqual(seen.map((s: any) => [s.uid, s.result, s.taps]), [['NOPE', 'Invalid', 1]]);
});

test('a full session is recorded with energy, price and idle time', async () => {
  const u = await app.user();
  const tariff = await u.ok('POST', '/api/tariffs', { name: 'T', data: { elements: [{ price_components: [{ type: 'ENERGY', price: 0.4, vat: 20, step_size: 1 }, { type: 'PARKING_TIME', price: 6, step_size: 1 }] }] } });
  await u.charger({ tariff_id: tariff.id }); await u.tag('AABB');
  const c = new Charger(app, `${u.name}/CP1`); await c.boot();
  const at = (min: number) => new Date(Date.now() - (120 - min) * 60_000).toISOString();
  const tx = (await c.start('AABB', 1000, { timestamp: at(0) })).payload;
  assert.equal(tx.idTagInfo.status, 'Accepted'); assert.ok(tx.transactionId >= 1_500_000_000 && tx.transactionId < 2 ** 31);
  await c.call('StatusNotification', { connectorId: 1, status: 'Charging', errorCode: 'NoError', timestamp: at(0) });
  await c.call('MeterValues', { connectorId: 1, transactionId: tx.transactionId, meterValue: [{ timestamp: at(60), sampledValue: [{ value: '11.0', unit: 'kWh' }, { value: '7400', measurand: 'Power.Active.Import', unit: 'W' }, { value: '80', measurand: 'SoC' }] }] });
  const live = (await u.overview()).active[0];
  assert.equal(live.last_wh, 11000); assert.equal(live.power_w, 7400); assert.equal(live.soc, 80); assert.ok(live.cost.excl_vat >= 4);
  await c.call('StatusNotification', { connectorId: 1, status: 'SuspendedEV', errorCode: 'NoError', timestamp: at(60) });
  assert.deepEqual((await c.stop(tx.transactionId, 11000, { timestamp: at(90), reason: 'EVDisconnected', idTag: 'AABB' })).payload, { idTagInfo: { status: 'Accepted' } });
  const [s] = await u.sessions();
  assert.equal(s.energy_wh, 10000); assert.equal(s.stop_reason, 'EVDisconnected'); assert.equal(s.active, false); assert.deepEqual(s.review, []);
  assert.deepEqual([s.cost.excl_vat, s.cost.incl_vat, s.cost.idle_s], [7, 7.8, 1800]);
  assert.equal(s.cost_total, 7.8);
  // Changing the tariff later must not change what was billed.
  await u.ok('PUT', `/api/tariffs/${tariff.id}`, { name: 'T', data: { elements: [{ price_components: [{ type: 'ENERGY', price: 9, step_size: 1 }] }] } });
  assert.equal((await u.sessions())[0].cost_total, 7.8);
});

test('repeated messages are answered the same way and counted once', async () => {
  const { u, c } = await setup();
  const p = { connectorId: 1, idTag: 'AABB', meterStart: 5, timestamp: new Date().toISOString() };
  const a = await c.call('StartTransaction', p), b = await c.call('StartTransaction', p);
  assert.equal(a.payload.transactionId, b.payload.transactionId);
  const stop = { transactionId: a.payload.transactionId, meterStop: 105, timestamp: new Date().toISOString() };
  await c.call('StopTransaction', stop); await c.call('StopTransaction', { ...stop, meterStop: 999 });
  const all = await u.sessions();
  assert.equal(all.length, 1); assert.equal(all[0].energy_wh, 100);
});

test('a missing stop is closed at the last reading, and a late stop corrects it', async () => {
  const { u, c } = await setup();
  const first = (await c.start('AABB', 1000)).payload.transactionId;
  await c.meter(first, 3000);
  const second = (await c.start('AABB', 5000)).payload.transactionId;
  assert.notEqual(first, second);
  let s = (await u.sessions()).find((x) => x.tx_id === first);
  assert.equal(s.active, false); assert.deepEqual(s.review, ['missing-stop']); assert.equal(s.energy_wh, 2000);
  await c.stop(first, 4500);
  s = (await u.sessions()).find((x) => x.tx_id === first);
  assert.equal(s.energy_wh, 3500); assert.deepEqual(s.review, []);
  await c.stop(second, 6000);
  assert.equal((await u.sessions('?status=active')).length, 0);
});

test('a session whose connector is free again is closed for review', async () => {
  const { u, c } = await setup();
  const tx = (await c.start('AABB', 0)).payload.transactionId; await c.meter(tx, 700);
  await sleep(30); await c.status(1, 'Available');
  const s = await until(async () => (await u.sessions('?status=review'))[0], 'the review');
  assert.deepEqual(s.review, ['missing-stop']); assert.equal(s.energy_wh, 700);
});

test('sessions survive a charger reboot and a server crash', async () => {
  const { u, c } = await setup();
  const tx = (await c.start('AABB', 100)).payload.transactionId; await c.meter(tx, 200);
  c.close(); await c.boot();
  await c.meter(tx, 300);
  assert.equal((await u.sessions('?status=active')).length, 1);
  await app.halt('SIGKILL'); await app.boot();
  await c.connect();
  assert.equal(await c.auth('AABB'), 'Accepted');
  await c.stop(tx, 500, { reason: 'PowerLoss' });
  const [s] = await u.sessions();
  assert.equal(s.energy_wh, 400); assert.deepEqual(s.review, []);
});

test('wrong clocks and backwards meters are flagged, never negative', async () => {
  const { u, c } = await setup();
  const a = (await c.start('AABB', 1000, { timestamp: '1970-01-01T00:00:00Z' })).payload.transactionId;
  await c.stop(a, 2000);
  let [s] = await u.sessions();
  assert.deepEqual(s.review, ['clock']); assert.ok(Date.now() - Date.parse(s.started_at) < 10_000); assert.equal(s.energy_wh, 1000);
  const b = (await c.start('AABB', 5000)).payload.transactionId; await c.meter(b, 5600);
  await c.stop(b, 0);
  [s] = await u.sessions();
  assert.deepEqual(s.review, ['meter']); assert.equal(s.energy_wh, 600);
  const d = (await c.start('AABB', 100)).payload.transactionId;
  await c.stop(d, 200, { timestamp: new Date(Date.now() - 3600_000).toISOString() });
  [s] = await u.sessions(); assert.deepEqual(s.review, ['clock']);
});

test('a start from before the charger was last here has a wrong clock, one from while it was away does not', async () => {
  const { u, c } = await setup(), ago = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
  const seen = async (h: number) => { await app.halt(); await app.sql`update chargers set last_seen_at = ${ago(h)}`; await app.boot(); await c.connect(); };
  await seen(5); const a = { timestamp: ago(27 * 24) }, tx = (await c.start('AABB', 1000, a)).payload.transactionId;
  assert.equal((await c.start('AABB', 1000, a)).payload.transactionId, tx); // the same message again
  await c.stop(tx, 2000); let [s] = await u.sessions(); assert.deepEqual(s.review, ['clock']); assert.ok(Date.now() - Date.parse(s.started_at) < 60_000);
  await c.stop((await c.start('AABB', 2000, { timestamp: ago(3) })).payload.transactionId, 3000, { timestamp: ago(1) });
  s = (await u.sessions()).find((x: any) => x.meter_start === 2000); assert.deepEqual([s.review, s.started_at.slice(0, 16)], [[], ago(3).slice(0, 16)]);
});

test('stops for unknown transactions are kept for review', async () => {
  const { u, c } = await setup();
  assert.equal((await c.stop(4242, 900)).type, 3); assert.equal((await c.stop(-1, 900)).type, 3);
  const all = await u.sessions();
  assert.equal(all.length, 2); assert.ok(all.every((s) => s.review.includes('missing-start') && s.energy_wh === 0));
});

test('two connectors run separate sessions; meter values without a transaction find the right one', async () => {
  const { u, c } = await setup(); await u.tag('CCDD');
  const a = (await c.start('AABB', 0)).payload.transactionId, b = (await c.start('CCDD', 0, { connectorId: 2 })).payload.transactionId;
  assert.notEqual(a, b);
  await c.meter(undefined, 111); await c.meter(undefined, 222, { connectorId: 2 });
  const act = (await u.overview()).active;
  assert.deepEqual(act.map((s: any) => [s.id_tag, s.last_wh]), [['AABB', 111], ['CCDD', 222]]);
  await c.stop(b, 300, { transactionData: [{ timestamp: new Date().toISOString(), sampledValue: [{ value: '290' }] }] });
  assert.equal((await u.sessions('?status=active')).length, 1);
  await c.stop(a, 200);
});

test('a refused tag that charges anyway is recorded without a price', async () => {
  const { u, c } = await setup();
  const r = (await c.start('GHOST')).payload;
  assert.equal(r.idTagInfo.status, 'Invalid');
  await c.stop(r.transactionId, 1500, { reason: 'DeAuthorized' });
  const [s] = await u.sessions();
  assert.equal(s.auth_status, 'Invalid'); assert.deepEqual(s.review, ['not-authorized']); assert.equal(s.cost_total, null); assert.equal(s.energy_wh, 500);
});

test('a tag blocked during its session can still stop it', async () => {
  const { u, c } = await setup();
  const tx = (await c.start('AABB')).payload.transactionId;
  const t = (await u.ok('GET', '/api/tags')).tags[0];
  await u.ok('PUT', `/api/tags/${t.id}`, { ...t, enabled: false });
  assert.equal(await c.auth('AABB'), 'Accepted');
  await c.stop(tx, 1100);
  assert.equal(await c.auth('AABB'), 'Blocked');
});

test('starting and stopping from the app', async () => {
  const { u, id, c } = await setup();
  const [t] = (await u.ok('GET', '/api/tags')).tags;
  await u.ok('POST', `/api/chargers/${id}/start`, { tag_id: t.id, connector_id: 1 });
  assert.deepEqual(c.of('RemoteStartTransaction')[0]!.payload, { connectorId: 1, idTag: 'AABB' });
  const tx = (await c.start('AABB')).payload.transactionId;
  const [s] = await u.sessions(); assert.equal(s.source, 'app');
  assert.equal((await u.req('POST', `/api/chargers/${id}/start`, { tag_id: t.id })).status, 409);
  await u.ok('POST', `/api/sessions/${s.id}/stop`);
  assert.deepEqual(c.of('RemoteStopTransaction')[0]!.payload, { transactionId: tx });
  await c.stop(tx, 1200, { reason: 'Remote' });
  assert.equal((await u.req('POST', `/api/sessions/${s.id}/stop`)).status, 400);
  c.on.RemoteStartTransaction = () => ({ status: 'Rejected' });
  assert.match((await u.req('POST', `/api/chargers/${id}/start`, { tag_id: t.id })).body.error, /refused/);
  c.on.RemoteStartTransaction = () => undefined;
  assert.match((await u.req('POST', `/api/chargers/${id}/start`, { tag_id: t.id })).body.error, /No answer/);
  assert.match((await u.req('POST', `/api/chargers/${id}/start`, { tag_id: t.id, route: 'provider' })).body.error, /no provider/);
  c.close(); await until(async () => !(await u.overview()).chargers[0].link.online);
  assert.match((await u.req('POST', `/api/chargers/${id}/start`, { tag_id: t.id })).body.error, /offline/);
});

test('every central system command reaches the charger, one at a time', async () => {
  const { u, id, c } = await setup();
  const all = ['CancelReservation', 'ChangeAvailability', 'ChangeConfiguration', 'ClearCache', 'ClearChargingProfile', 'DataTransfer', 'GetCompositeSchedule', 'GetConfiguration', 'GetDiagnostics', 'GetLocalListVersion', 'RemoteStartTransaction', 'RemoteStopTransaction', 'ReserveNow', 'Reset', 'SendLocalList', 'SetChargingProfile', 'TriggerMessage', 'UnlockConnector', 'UpdateFirmware'];
  let busy = 0, most = 0;
  for (const a of all) c.on[a] = async (p) => { most = Math.max(most, ++busy); await sleep(5); busy--; return { status: 'Accepted', echo: p }; };
  const r = await Promise.all(all.map((action) => u.ok('POST', `/api/chargers/${id}/command`, { action, payload: { k: action } })));
  r.forEach((x, i) => assert.deepEqual(x.response, { status: 'Accepted', echo: { k: all[i] } }));
  assert.equal(most, 1);
  assert.equal((await u.req('POST', `/api/chargers/${id}/command`, { action: 'Explode' })).status, 400);
  c.on.Reset = (_p, i) => JSON.stringify([4, i, 'NotSupported', 'no', {}]);
  const e = await u.req('POST', `/api/chargers/${id}/command`, { action: 'Reset', payload: { type: 'Soft' } });
  assert.equal(e.status, 502); assert.match(e.body.error, /NotSupported/);
  c.on.ChangeConfiguration = () => ({ status: 'Accepted' });
  await u.ok('POST', `/api/chargers/${id}/command`, { action: 'ChangeConfiguration', payload: { key: 'AuthorizationKey', value: 'topsecret' } });
  const logs = JSON.stringify(await u.ok('GET', '/api/logs'));
  assert.ok(logs.includes('AuthorizationKey') && !logs.includes('topsecret'));
});

test('malformed frames never break the connection', async () => {
  const { u, c } = await setup();
  for (const f of ['', 'hello', '{}', '[]', 'null', '[2]', '[2,null,"Heartbeat",{}]', '[9,"x",{}]', '[3,"nobody-asked",{}]', '[4,"nobody",1,2,3]', '[2,"\\u0000","Heartbeat",{}]']) c.ws.send(f);
  assert.equal((await c.call('', {}, { id: 'bad1', raw: '[2,"bad1",5,{}]' })).code, 'FormationViolation');
  assert.equal((await c.call('', {}, { id: 'bad2', raw: '[2,"bad2","Heartbeat",[1]]' })).code, 'FormationViolation');
  assert.equal((await c.call('MakeCoffee')).code, 'NotImplemented');
  assert.ok((await c.call('Heartbeat', {}, { id: 77 })).raw.startsWith('[3,77,'));
  assert.ok((await c.call('Heartbeat', {}, { id: 'np', raw: '[2,"np","Heartbeat"]' })).payload.currentTime);
  for (const [a, p] of [['Authorize', {}], ['StatusNotification', {}], ['MeterValues', { connectorId: 1, meterValue: 'x' }], ['BootNotification', {}], ['StopTransaction', {}], ['StartTransaction', { connectorId: 'z', idTag: 5 }]] as const) assert.equal((await c.call(a, p)).type, 3, a);
  assert.equal(await c.auth('AABB'), 'Accepted');
  assert.ok((await u.ok('GET', '/api/logs?limit=200')).some((l: any) => l.kind === 'invalid'));
});

test('a new connection replaces the old one', async () => {
  const { u, c } = await setup();
  const again = new Charger(app, `${u.name}/CP1`); await again.boot();
  await until(() => c.closed, 'the old connection to close');
  assert.equal(await again.auth('AABB'), 'Accepted');
  await sleep(100); assert.equal((await u.overview()).chargers[0].link.online, true);
});

test('charger passwords', async () => {
  const { u, id } = await setup({ charger: { password: 'charger-pass' } });
  for (const o of [{}, { password: 'wrong' }]) await assert.rejects(new Charger(app, `${u.name}/CP1`, o).connect(), /401/);
  const good = new Charger(app, `${u.name}/CP1`, { password: 'charger-pass', user: 'whatever' }); await good.connect();
  await u.ok('PUT', `/api/chargers/${id}`, { name: 'G', identity: 'CP1', password: 'another-pass' });
  await until(() => good.closed, 'disconnection after the password change');
  await assert.rejects(good.connect(), /401/);
});

test('addresses and subprotocols', async () => {
  const { u } = await setup();
  const connect = (path: string, protocols?: string[]) => new Charger(app, path, { protocols }).connect();
  await connect(`${u.name}/CP1/`); await connect(`${u.name.toUpperCase()}/CP1`); await connect(`${u.name}/CP1`, []);
  await connect(`${u.name}/CP1`, ['ocpp2.0.1', 'ocpp1.6']);
  const wrong = new Charger(app, `${u.name}/CP1`, { protocols: ['ocpp2.0.1'] });
  await wrong.connect().catch(() => {}); await until(() => wrong.closed);
  for (const p of ['nobody/CP1', `${u.name}`, `${u.name}/a/b`, `${u.name}/%E0%A4%A`, `${u.name}/%20`, '..%2f/CP1']) await assert.rejects(connect(p), /40[04]/, p);
  const other = new WebSocket(`ws://127.0.0.1:${app.port}/`); await assert.rejects(new Promise((_, r) => other.once('error', r)), /404/);
});

test('unknown chargers show up for adding, and the same ID works for two users', async () => {
  const a = await app.user(), b = await app.user();
  await assert.rejects(new Charger(app, `${a.name}/TEST`).connect(), /404/); await assert.rejects(new Charger(app, `${a.name}/TEST`).connect(), /404/);
  assert.deepEqual((await a.overview()).pending.map((p: any) => [p.identity, p.attempts]), [['TEST', 2]]);
  assert.equal((await b.overview()).pending.length, 0);
  for (const u of [a, b]) { await u.charger({ identity: 'TEST' }); await u.tag('T1'); }
  const [ca, cb] = [new Charger(app, `${a.name}/TEST`), new Charger(app, `${b.name}/TEST`)];
  await Promise.all([ca.boot(), cb.boot()]);
  await ca.start('T1');
  assert.equal((await a.sessions()).length, 1); assert.equal((await b.sessions()).length, 0); assert.equal(cb.closed, null);
  assert.equal((await a.overview()).pending.length, 0);
});

test('ten chargers with twenty sessions at once', async () => {
  const u = await app.user(); await u.tag('AABB');
  await Promise.all(Array.from({ length: 10 }, async (_, i) => {
    await u.charger({ identity: `L${i}`, name: `L${i}` });
    const c = new Charger(app, `${u.name}/L${i}`); await c.boot();
    for (const connectorId of [1, 2]) {
      const tx = (await c.start('AABB', 0, { connectorId })).payload.transactionId;
      for (let k = 1; k <= 20; k++) await c.meter(tx, k * 100, { connectorId });
      await c.stop(tx, 2100);
    }
  }));
  const { sessions, totals } = await u.ok('GET', '/api/sessions?limit=100');
  assert.equal(sessions.length, 20); assert.equal(new Set(sessions.map((s: any) => s.tx_id)).size, 20); assert.equal(totals.energy_wh, 42000);
  assert.ok(sessions.every((s: any) => !s.review.length));
});

test('heartbeats are logged apart from other messages', async () => {
  const { u, c } = await setup();
  await c.call('Heartbeat'); await c.call('BootNotification', BOOT);
  const plain = await u.ok('GET', '/api/logs'), withBeats = await u.ok('GET', '/api/logs?heartbeats=1');
  assert.ok(plain.length >= 4 && plain.every((l: any) => l.action !== 'Heartbeat'));
  assert.equal(withBeats.filter((l: any) => l.action === 'Heartbeat').length, 2);
  const boot = plain.filter((l: any) => l.action === 'BootNotification');
  assert.deepEqual([...new Set(boot.map((l: any) => `${l.dir} ${l.kind}`))].sort(), ['in call', 'out result']);
});

test('a running session tells whether its charger can be reached', async () => {
  const { u, c } = await setup(); await c.start('AABB'); const [s] = await u.sessions();
  const online = async () => (await u.ok('GET', `/api/sessions/${s.id}`)).charger_online;
  assert.equal(await online(), true);
  c.close(); await until(async () => (await online()) === false, 'offline');
});
