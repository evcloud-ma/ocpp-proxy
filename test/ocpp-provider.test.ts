import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { App, BOOT, Charger, Provider, sleep, until } from './lib/harness.ts';

const app = new App();
before(() => app.start());
after(() => app.stop());

async function setup(o: { provider?: Provider; charger?: any; listen?: boolean; password?: string } = {}) {
  const u = await app.user(), p = o.provider ?? new Provider();
  if (o.listen !== false) await p.listen(); else p.port = await (await import('./lib/harness.ts')).freePort();
  const { id } = await u.charger({ provider_enabled: true, provider_url: p.url, password: o.password, ...o.charger });
  const tag = await u.tag('LOCAL');
  const c = new Charger(app, `${u.name}/CP1`, { password: o.password });
  const boot = await c.boot();
  return { u, p, id, c, boot, tag };
}
const linkOf = async (u: any) => (await u.overview()).chargers[0];

test('messages and answers pass through byte for byte', async () => {
  const { p, c, boot } = await setup();
  assert.equal(p.path, '/ocpp/CP1');
  assert.equal(boot.payload.interval, 77); assert.equal(p.frames[0], c.sent[0]); assert.equal(c.frames[0], p.sent[0]);
  p.on.DataTransfer = (_x, i) => `[3, "${i}", {"status":"Accepted",  "data":"é\\u00e9 1.50"}]`;
  const odd = '[2,  "odd-1","DataTransfer",{"vendorId":"V","data":"1.0", "n":1.10}]';
  const r = await c.call('DataTransfer', {}, { id: 'odd-1', raw: odd });
  assert.equal(p.frames.at(-1), odd); assert.equal(r.raw, p.sent.at(-1));
  for (const a of ['Heartbeat', 'StatusNotification', 'MeterValues', 'DiagnosticsStatusNotification', 'FirmwareStatusNotification', 'VendorThing']) {
    await c.call(a, { connectorId: 0, status: 'Available', errorCode: 'NoError' });
    assert.equal(p.frames.at(-1), c.sent.at(-1), a);
  }
  p.on.VendorThing = (_x, i) => `[4,"${i}","NotSupported","nope",{"why":1}]`;
  const e = await c.call('VendorThing'); assert.equal(e.type, 4); assert.equal(e.raw, p.sent.at(-1));
});

test('provider commands reach the charger and its answers come back unchanged', async () => {
  const { p, c } = await setup();
  for (const a of ['GetConfiguration', 'ChangeConfiguration', 'ChangeAvailability', 'ClearCache', 'Reset', 'UnlockConnector', 'TriggerMessage', 'GetDiagnostics', 'UpdateFirmware', 'GetLocalListVersion', 'SendLocalList', 'ReserveNow', 'CancelReservation', 'SetChargingProfile', 'ClearChargingProfile', 'GetCompositeSchedule', 'DataTransfer']) {
    c.on[a] = () => ({ status: 'Accepted', from: a });
    const r = await p.call(a, { some: a });
    assert.equal(c.frames.at(-1), p.sent.at(-1)); assert.deepEqual(r.payload, { status: 'Accepted', from: a });
  }
  c.on.Reset = (_x, i) => `[4,"${i}","InternalError","busy",{}]`;
  assert.equal((await p.call('Reset')).code, 'InternalError');
  c.on.Reset = () => undefined;
  assert.equal((await p.call('Reset')).code, 'InternalError'); // no answer from the charger
  assert.equal((await p.call('ClearCache')).payload.status, 'Accepted'); // and the line is free again
});

test('the charger may be asked something while it waits for an answer', async () => {
  const { p, c } = await setup();
  p.on.Authorize = async () => { const r = await p.call('GetLocalListVersion'); return { idTagInfo: { status: r.payload.listVersion === 3 ? 'Accepted' : 'Invalid' } }; };
  c.on.GetLocalListVersion = () => ({ listVersion: 3 });
  assert.equal(await c.auth('ANY'), 'Accepted');
});

test('unknown tags are decided and billed by the provider, and still recorded here', async () => {
  const { u, p, c } = await setup();
  assert.equal((await c.call('Authorize', { idTag: 'GOOD' })).payload.idTagInfo.parentIdTag, 'GROUP');
  assert.equal(await c.auth('BAD'), 'Invalid');
  const tx = (await c.start('GOOD', 1000)).payload; assert.equal(tx.transactionId, 100);
  await c.meter(100, 1500); assert.equal(p.frames.at(-1), c.sent.at(-1));
  await c.stop(100, 2000, { idTag: 'GOOD' }); assert.equal(p.frames.at(-1), c.sent.at(-1));
  const [s] = await u.sessions();
  assert.deepEqual([s.route, s.energy_wh, s.provider_tx_id, s.cost_total, s.review.length], ['provider', 1000, 100, null, 0]);
  assert.deepEqual((await u.ok('GET', '/api/tags')).seen.map((x: any) => [x.uid, x.result]).sort(), [['BAD', 'Invalid'], ['GOOD', 'Accepted']]);
});

test('local sessions stay hidden from the provider, except for the charger status', async () => {
  const { u, p, c } = await setup();
  assert.equal(await c.auth('local'), 'Accepted');
  const tx = (await c.start('LOCAL')).payload.transactionId;
  await c.status(1, 'Charging'); await c.meter(tx, 1500); await c.meter(undefined, 1600); await c.stop(tx, 2000);
  await c.status(1, 'Available');
  assert.deepEqual([...new Set(p.calls.map((x) => x.action))], ['BootNotification', 'StatusNotification']);
  assert.ok(!p.frames.join().includes('LOCAL'));
  assert.equal((await u.sessions())[0].energy_wh, 1000);
});

const states = (p: Provider) => p.of('StatusNotification').filter((x) => x.payload.connectorId === 1).map((x) => x.payload.status);
test('a connector busy with a local session is unavailable to the provider, and free again afterwards', async () => {
  const { u, p, id, c } = await setup();
  await c.status(1, 'Preparing');
  const tx = (await c.start('LOCAL')).payload.transactionId;
  await until(() => states(p).at(-1) === 'Unavailable', 'the masked status');
  await c.status(1, 'Charging'); await c.status(1, 'SuspendedEV');
  assert.deepEqual([...new Set(states(p))], ['Preparing', 'Unavailable']);
  assert.equal((await linkOf(u)).connectors[0].status, 'SuspendedEV'); // the app itself shows the truth
  // A reconnecting provider is not told either.
  await p.down(); await c.status(1, 'Charging'); await p.listen();
  await until(() => p.connections === 2 && states(p).length >= 5, 'the repeated status');
  assert.equal(states(p).at(-1), 'Unavailable');
  await c.status(1, 'Faulted', 'GroundFailure'); assert.equal(states(p).at(-1), 'Faulted'); // faults are never hidden
  await c.status(1, 'Finishing'); assert.equal(states(p).at(-1), 'Unavailable');
  await c.stop(tx, 2000); await until(() => states(p).at(-1) === 'Finishing', 'the real status');
  await c.status(1, 'Available'); assert.equal(p.frames.at(-1), c.sent.at(-1)); // unchanged again
  // Switched off during a session, the provider hears the real state.
  await c.start('LOCAL', 3000); await c.status(1, 'Charging'); assert.equal(states(p).at(-1), 'Unavailable');
  await u.ok('PUT', `/api/chargers/${id}`, { name: 'Garage', identity: 'CP1', provider_enabled: true, provider_url: p.url, mask_local: false });
  await until(() => states(p).at(-1) === 'Charging', 'the real status');
});
test('provider sessions are never masked', async () => {
  const { p, c } = await setup();
  await c.start('GOOD'); await c.status(1, 'Charging');
  assert.deepEqual(states(p), ['Charging']);
});
test('closing a local session by hand also frees the connector at the provider', async () => {
  const { u, p, c } = await setup();
  await c.start('LOCAL'); await c.status(1, 'Charging'); assert.equal(states(p).at(-1), 'Unavailable');
  const [s] = await u.sessions(); await u.ok('POST', `/api/sessions/${s.id}/close`);
  await until(() => states(p).at(-1) === 'Charging', 'the real status', 9000);
});

test('emulated tap: accepted by the provider', async () => {
  const { u, p, id, c } = await setup();
  const t = await u.tag('GOOD', { route: 'provider' });
  await u.ok('POST', `/api/chargers/${id}/start`, { tag_id: t.id });
  assert.deepEqual(p.of('Authorize')[0]!.payload, { idTag: 'GOOD' });
  assert.equal(c.of('RemoteStartTransaction').length, 1);
  assert.equal(await c.auth('GOOD'), 'Accepted');
  const tx = (await c.start('GOOD')).payload.transactionId; assert.equal(tx, 100);
  const [s] = await u.sessions(); assert.deepEqual([s.source, s.route, s.tag_name], ['app', 'provider', 'Tag GOOD']);
  await u.ok('POST', `/api/sessions/${s.id}/stop`); assert.equal(c.of('RemoteStopTransaction')[0]!.payload.transactionId, 100);
  await c.stop(tx, 1100); assert.equal(p.of('StopTransaction').length, 1);
});

test('emulated tap: refused by the provider, the charger is never started', async () => {
  const { u, id, c } = await setup();
  const t = await u.tag('NOTGOOD', { route: 'provider' });
  const r = await u.req('POST', `/api/chargers/${id}/start`, { tag_id: t.id });
  assert.equal(r.status, 409); assert.match(r.body.error, /Invalid/); assert.equal(c.of('RemoteStartTransaction').length, 0);
});

test('one local tag sent to the provider for one session only', async () => {
  const { u, p, id, c, tag } = await setup();
  p.accepted.add('LOCAL');
  await u.ok('POST', `/api/chargers/${id}/start`, { tag_id: tag.id, route: 'provider' });
  const tx = (await c.start('LOCAL')).payload.transactionId; assert.equal(tx, 100);
  const before = p.of('Authorize').length;
  assert.equal(await c.auth('LOCAL'), 'Accepted'); assert.equal(p.of('Authorize').length, before + 1); // tap to stop
  await c.stop(tx, 1100);
  assert.equal(p.of('StopTransaction').length, 1);
  await c.auth('LOCAL'); assert.equal(p.of('Authorize').length, before + 1); // local again
});

test('a remote start by the provider keeps its session with the provider, even with a saved tag', async () => {
  const { u, p, c } = await setup(); p.accepted.add('LOCAL');
  assert.equal((await p.call('RemoteStartTransaction', { idTag: 'LOCAL', connectorId: 1 })).payload.status, 'Accepted');
  assert.equal((await c.start('LOCAL')).payload.transactionId, 100);
  const [s] = await u.sessions(); assert.deepEqual([s.route, s.source], ['provider', 'provider']);
  assert.equal((await p.call('RemoteStopTransaction', { transactionId: 100 })).payload.status, 'Accepted');
  assert.equal(c.of('RemoteStopTransaction')[0]!.payload.transactionId, 100);
});

test('the provider cannot stop a local session', async () => {
  const { p, c } = await setup();
  const tx = (await c.start('LOCAL')).payload.transactionId;
  assert.equal((await p.call('RemoteStopTransaction', { transactionId: tx })).payload.status, 'Rejected');
  assert.equal(c.of('RemoteStopTransaction').length, 0);
});

test('provider down: local tags work, unknown tags are refused, everything is caught up later', async () => {
  const { u, p, c, boot } = await setup({ listen: false });
  assert.equal(boot.payload.status, 'Accepted');
  assert.equal(await c.auth('LOCAL'), 'Accepted'); assert.equal(await c.auth('GOOD'), 'Invalid');
  assert.ok((await c.call('Heartbeat')).payload.currentTime); await c.status(1, 'Available'); await c.status(2, 'Faulted', 'GroundFailure');
  assert.equal((await linkOf(u)).link.provider, 'down');
  await p.listen();
  await until(() => p.of('StatusNotification').length === 2, 'the status replay');
  assert.deepEqual(p.of('BootNotification')[0]!.payload, BOOT); assert.equal(p.calls[0]!.action, 'BootNotification');
  assert.equal(p.of('StatusNotification')[1]!.payload.errorCode, 'GroundFailure');
  assert.equal(await c.auth('GOOD'), 'Accepted');
});

test('provider lost during its session: messages are queued and sent in order with its number', async () => {
  const { u, p, c } = await setup();
  const tx = (await c.start('GOOD', 0)).payload.transactionId;
  await p.down(); await until(async () => (await linkOf(u)).link.provider === 'down', 'down');
  await c.meter(tx, 100); await c.meter(tx, 200); await c.stop(tx, 300);
  assert.equal((await linkOf(u)).queued, 3);
  // The provider accepted this tag before, so a new session may start with a temporary number.
  const t2 = (await c.start('GOOD', 300)).payload; assert.equal(t2.idTagInfo.status, 'Accepted'); assert.ok(t2.transactionId >= 1_500_000_000);
  await c.meter(t2.transactionId, 400);
  p.calls = []; await p.listen();
  await until(async () => (await linkOf(u)).queued === 0, 'an empty queue');
  const seen = p.calls.filter((x) => /Transaction|Meter/.test(x.action)).map((x) => [x.action, x.payload.transactionId ?? null]);
  assert.deepEqual(seen, [['MeterValues', 100], ['MeterValues', 100], ['StopTransaction', 100], ['StartTransaction', null], ['MeterValues', 101]]);
  await c.meter(t2.transactionId, 500); assert.equal(p.calls.at(-1)!.payload.transactionId, 101);
  assert.equal((await p.call('RemoteStopTransaction', { transactionId: 101 })).payload.status, 'Accepted');
  assert.equal(c.of('RemoteStopTransaction')[0]!.payload.transactionId, t2.transactionId);
  await c.stop(t2.transactionId, 600); assert.equal(p.calls.at(-1)!.payload.transactionId, 101);
  assert.ok((await u.sessions()).every((s: any) => !s.active && s.energy_wh === 300));
});

test('a tag the provider never accepted cannot start while it is down', async () => {
  const { c } = await setup({ listen: false });
  assert.equal((await c.start('STRANGER')).payload.idTagInfo.status, 'Invalid');
});

test('a queued session that the provider refuses is stopped', async () => {
  const { u, p, c } = await setup(); await c.auth('GOOD');
  await p.down(); await until(async () => (await linkOf(u)).link.provider === 'down');
  const tx = (await c.start('GOOD')).payload.transactionId; let no = 1;
  c.on.RemoteStopTransaction = () => ({ status: no-- > 0 ? 'Rejected' : 'Accepted' });
  p.accepted.clear(); await p.listen();
  await until(() => c.of('RemoteStopTransaction').length === 2, 'the repeated stop'); await sleep(500); assert.equal(c.of('RemoteStopTransaction').length, 2);
  assert.deepEqual((await u.sessions())[0].review, ['not-authorized']);
  assert.equal(c.of('RemoteStopTransaction')[0]!.payload.transactionId, tx);
});

for (const code of ['FormationViolation', 'InternalError', null]) test(`a message that the provider ${code ? 'refuses with ' + code : 'never answers'} is tried again, holds up no other session, and is reported when given up`, async () => {
  const { u, p, c } = await setup();
  const tx = (await c.start('GOOD')).payload.transactionId;
  let n = 0;
  p.on.StopTransaction = (x, i) => { if (x.meterStop !== 1100) return {}; n++; return code ? `[4,"${i}","${code}","",{}]` : undefined; };
  assert.equal((await c.stop(tx, 1100)).type, 3);
  await until(() => n >= 2, 'the next try');
  const two = (await c.start('GOOD')).payload.transactionId; if (code !== 'FormationViolation') assert.equal((await linkOf(u)).queued, 1);
  assert.equal(two, 101); await c.stop(two, 3000);
  const beat = setInterval(() => void c.call('Heartbeat').catch(() => {}), 300);
  await until(async () => (await linkOf(u)).queued === 0, 'the queue to give up', 25_000); clearInterval(beat);
  assert.ok(n >= 4); const list = await u.sessions(); assert.deepEqual([list[1].review, list[0].review], [['provider-lost'], []]);
});

test('a provider number already in use on the charger is translated', async () => {
  const { u, p, c } = await setup();
  p.on.StartTransaction = () => ({ transactionId: 7, idTagInfo: { status: 'Accepted' } });
  const a = (await c.start('GOOD')).payload.transactionId, b = (await c.start('GOOD', 0, { connectorId: 2 })).payload.transactionId;
  assert.equal(a, 7); assert.notEqual(b, 7);
  await c.stop(b, 50); assert.equal(p.of('StopTransaction')[0]!.payload.transactionId, 7);
  assert.equal((await u.sessions('?status=active')).length, 1);
});

test('a refused provider start is passed on', async () => {
  const { u, p, c } = await setup();
  p.on.StartTransaction = () => ({ transactionId: 0, idTagInfo: { status: 'ConcurrentTx' } });
  assert.deepEqual((await c.start('GOOD')).payload, { transactionId: 0, idTagInfo: { status: 'ConcurrentTx' } });
  await c.stop(0, 1000); assert.equal(p.of('StopTransaction').length, 1);
  assert.equal((await u.sessions())[0].auth_status, 'ConcurrentTx');
});

test('a refused or pending boot does not stop local tags, and is retried', async () => {
  const p = new Provider(); let n = 0;
  p.on.BootNotification = () => (++n === 1 ? { status: 'Pending', currentTime: 'x', interval: 1 } : { status: 'Accepted', currentTime: 'x', interval: 60 });
  const { u, c, boot } = await setup({ provider: p });
  assert.equal(boot.payload.status, 'Accepted');
  assert.equal((await linkOf(u)).link.providerRefused, 'Pending');
  assert.equal(await c.auth('LOCAL'), 'Accepted'); assert.equal(await c.auth('GOOD'), 'Invalid');
  await c.status(1, 'Available'); assert.equal(p.of('StatusNotification').length, 0);
  assert.ok((await p.call('GetConfiguration')).type === 3); // a pending provider may still ask
  await until(() => p.of('StatusNotification').length === 1, 'acceptance', 9000);
  assert.equal(await c.auth('GOOD'), 'Accepted');
});

test('a provider that hangs does not hang the charger', async () => {
  const { u, p, c } = await setup();
  p.on.Authorize = () => undefined; assert.equal(await c.auth('GOOD'), 'Invalid');
  p.on.Heartbeat = () => undefined; assert.ok((await c.call('Heartbeat')).payload.currentTime);
  assert.equal(await c.auth('LOCAL'), 'Accepted');
  const tx = (await c.start('GOOD')).payload.transactionId;
  const ok = p.on.StopTransaction!; let n = 0;
  p.on.StopTransaction = (x, i) => (++n < 2 ? undefined : ok(x, i));
  await c.stop(tx, 1100);
  await until(async () => n >= 2 && (await linkOf(u)).queued === 0, 'the retry');
});

test('a charger starting before the app knew it: its stop still reaches the provider', async () => {
  const { u, p, c } = await setup();
  await c.stop(555, 9000); assert.equal(p.of('StopTransaction')[0]!.payload.transactionId, 555);
  assert.deepEqual((await u.sessions())[0].review, ['missing-start']);
});

test('provider identity and password, and changing settings while connected', async () => {
  const { u, p, id, c } = await setup({ password: 'charger pass', charger: { provider_identity: 'MA*EVC 1', provider_password: 'pä55' } });
  assert.equal(p.path, '/ocpp/MA*EVC%201');
  assert.equal(Buffer.from(p.auth!.slice(6), 'base64').toString(), 'MA*EVC 1:pä55');
  assert.ok(!JSON.stringify(await u.overview()).includes('pä55'));
  const q = await new Provider().listen();
  await u.ok('PUT', `/api/chargers/${id}`, { name: 'G', identity: 'CP1', provider_enabled: true, provider_url: q.url });
  await until(() => q.of('BootNotification').length === 1, 'the new provider'); assert.equal(c.closed, null); assert.equal(q.path, '/ocpp/CP1');
  await u.ok('PUT', `/api/chargers/${id}`, { name: 'G', identity: 'CP1', provider_enabled: false, provider_url: q.url });
  await until(() => q.closed, 'the provider to be left'); assert.equal(await c.auth('GOOD'), 'Invalid'); assert.equal(await c.auth('LOCAL'), 'Accepted');
});

test('the provider connection follows the charger', async () => {
  const { p, c } = await setup();
  c.close(); await until(() => p.closed, 'the provider side to close');
  await c.connect(); await until(() => p.connections === 2);
  await c.call('Heartbeat'); assert.equal(p.of('BootNotification').length, 1); // no invented boot
});

test('queued messages survive a server restart', async () => {
  const { u, p, c } = await setup();
  const tx = (await c.start('GOOD', 0)).payload.transactionId;
  await p.down(); await until(async () => (await linkOf(u)).link.provider === 'down');
  await c.stop(tx, 750);
  await app.halt('SIGKILL'); await app.boot(); await p.listen(); await c.connect();
  await until(() => p.of('StopTransaction').length === 1, 'the queued stop', 9000);
  assert.equal(p.of('StopTransaction')[0]!.payload.meterStop, 750);
  await sleep(100); assert.equal(p.of('StopTransaction').length, 1);
});

test('a new key from the provider changes the login there, not the one of the charger', async () => {
  const { u, p, id, c } = await setup({ password: 'charger pass', charger: { provider_password: 'old secret' } });
  assert.deepEqual((await p.call('ChangeConfiguration', { key: 'authorizationKey', value: 'new secret' })).payload, { status: 'Accepted' });
  assert.equal((await p.call('ChangeConfiguration', { key: 'AuthorizationKey', value: '' })).payload.status, 'Rejected');
  assert.equal(c.of('ChangeConfiguration').length, 0); assert.equal(p.connections, 1);
  await p.down(); await p.listen(); await until(() => p.connections === 2);
  assert.equal(Buffer.from(p.auth!.slice(6), 'base64').toString(), 'CP1:new secret');
  // Changed by the owner, it is the charger's own.
  c.on.ChangeConfiguration = () => ({ status: 'Accepted' });
  await u.ok('POST', `/api/chargers/${id}/config`, { key: 'AuthorizationKey', value: 'charger pass 2' });
  await assert.rejects(new Charger(app, `${u.name}/CP1`, { password: 'charger pass' }).connect(), /401/);
  await new Charger(app, `${u.name}/CP1`, { password: 'charger pass 2' }).connect();
  assert.ok(!JSON.stringify(await u.ok('GET', '/api/logs?limit=500')).includes('new secret'));
});

test('a refused boot is remembered across reconnects and restarts', async () => {
  const { u, p, c } = await setup(); p.on.BootNotification = () => ({ status: 'Pending', currentTime: 'x', interval: 3600 });
  await c.call('BootNotification', BOOT); assert.equal(await c.auth('GOOD'), 'Invalid');
  const boots = () => p.of('BootNotification').length, n = boots(), asked = p.of('Authorize').length;
  c.close(); await until(() => p.closed); await c.connect();
  assert.equal(await c.auth('GOOD'), 'Invalid'); await until(() => boots() === n + 1, 'the repeated boot');
  await app.halt(); await app.boot(); await c.connect(); await until(() => p.connections === 3);
  assert.equal(await c.auth('GOOD'), 'Invalid'); await until(() => boots() === n + 2, 'the boot after the restart');
  assert.equal((await linkOf(u)).link.providerRefused, 'Pending'); assert.equal(p.of('Authorize').length, asked);
  p.on.BootNotification = () => ({ status: 'Accepted', currentTime: 'x', interval: 60 });
  c.close(); await until(() => p.closed); await c.connect(); assert.equal(await c.auth('GOOD'), 'Accepted'); // waits for the boot
  c.close(); await until(() => p.closed); await c.connect(); await c.call('Heartbeat'); await sleep(2300); assert.equal(boots(), n + 3);
});

test('a provider that is connected but silent counts as down, and is caught up when it answers again', async () => {
  const { u, p, c } = await setup(), old = { ...p.on }; await c.status(1, 'Available');
  for (const a of ['Heartbeat', 'Authorize', 'StatusNotification', 'BootNotification', 'StartTransaction']) p.on[a] = () => undefined;
  const from = Date.now(), time = Date.parse((await c.call('Heartbeat')).payload.currentTime); assert.ok(time - from >= 900, 'the time after the wait');
  await c.auth('GOOD'); await c.status(1, 'Preparing');
  await until(async () => (await linkOf(u)).link.provider !== 'connected', 'down'); assert.match((await linkOf(u)).link.providerError, /does not answer/);
  // Reconnecting alone does not make it healthy: one more unanswered message is enough.
  await until(() => p.connections >= 2); await c.call('Heartbeat'); const n = p.connections; await until(() => p.connections > n, 'the next attempt', 9000);
  Object.assign(p.on, old); p.calls = [];
  await until(async () => (await c.auth('GOOD')) === 'Accepted', 'recovery', 9000);
  await until(() => states(p).at(-1) === 'Preparing', 'the missed status', 9000);
});

test('stops with the same placeholder number are different sessions, unless they are the same stop', async () => {
  const { u, p, c } = await setup(), at = new Date(Date.now() - 60_000).toISOString();
  await c.stop(0, 5000, { timestamp: at }); await c.stop(0, 9000); await c.stop(0, 5000, { timestamp: at });
  assert.deepEqual((await u.sessions()).map((s) => s.meter_stop).sort(), [5000, 9000]); assert.equal(p.of('StopTransaction').length, 2);
});

test('while the provider is down, a slow clock does not make an unknown card acceptable, being away does', async () => {
  const { c } = await setup({ listen: false }), start = (tag: string, min: number) => c.start(tag, 0, { timestamp: new Date(Date.now() - min * 60_000).toISOString() }).then((r) => r.payload.idTagInfo.status);
  const seen = async (min: number) => { await app.halt(); await app.sql`update chargers set last_seen_at = ${new Date(Date.now() - min * 60_000)}`; await app.boot(); await c.connect(); };
  await seen(0); assert.equal(await start('STRANGE1', 3), 'Invalid');
  await seen(60); assert.equal(await start('STRANGE2', 30), 'Accepted');
});
