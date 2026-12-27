import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { App, BOOT, Charger, Provider, sleep, until } from './lib/harness.ts';

const app = new App();
before(() => app.start({ OCPP_DISCOVER_MS: '40', OCPP_CHARGER_TIMEOUT_MS: '400', OCPP_RESUME_MS: '600', OCPP_REPORT_MS: '50' }));
after(() => app.stop());

const NO = (code = 'NotImplemented') => (_p: any, i: any) => `[4,"${i}","${code}","",{}]`;
type Keys = Record<string, [string, boolean?]>;
const listing = (keys: Keys) => (p: any) => ({ configurationKey: Object.entries(keys).filter(([k]) => !p.key || p.key.includes(k)).map(([key, [value, readonly = false]]) => ({ key, value, readonly })), unknownKey: [] });
async function setup(prepare: (c: Charger) => void = () => {}, charger: any = {}) {
  const u = await app.user(), { id } = await u.charger(charger), c = new Charger(app, `${u.name}/CP1`);
  await u.tag('AABB');
  c.on.SetChargingProfile = () => ({ status: 'Accepted' }); c.on.ClearChargingProfile = () => ({ status: 'Accepted' });
  prepare(c); await c.boot(); await c.status(1, 'Available');
  const get = async () => (await u.overview()).chargers[0];
  const known = () => until(async () => (await get()).config, 'discovery');
  const limits = (b: any) => u.req('POST', `/api/chargers/${id}/connectors/1/limits`, b);
  const profiles = () => c.of('SetChargingProfile').map((x) => x.payload.csChargingProfiles);
  return { u, id, c, get, known, limits, profiles };
}

test('discovery learns settings and commands from the charger itself', async () => {
  const keys: Keys = { HeartbeatInterval: ['300'], SupportedFeatureProfiles: ['Core,SmartCharging', true], VendorThing: ['true'], AuthorizationKey: ['top secret'] };
  const { u, id, c, get, known } = await setup((c) => { c.on.GetConfiguration = listing(keys); c.on.GetCompositeSchedule = NO('NotSupported'); c.on.GetLocalListVersion = () => ({ listVersion: 0 }); c.on.CancelReservation = NO(); });
  const f = await known();
  assert.deepEqual(f.keys.find((k: any) => k.key === 'VendorThing'), { key: 'VendorThing', value: 'true', readonly: false });
  assert.ok(!JSON.stringify(f).includes('top secret'));
  assert.deepEqual([f.supports.GetConfiguration, f.supports.GetCompositeSchedule, f.supports.CancelReservation, f.supports.GetLocalListVersion], [true, false, false, true]);
  // Nothing that could disturb a charging car is ever tried on its own.
  const harmless = ['GetConfiguration', 'TriggerMessage', 'GetLocalListVersion', 'GetCompositeSchedule', 'ChangeConfiguration', 'DataTransfer', 'CancelReservation'];
  assert.deepEqual(c.calls.map((x) => x.action).filter((a) => !harmless.includes(a)), []);
  assert.deepEqual(c.of('ChangeConfiguration').map((x) => x.payload.key), ['ProxyProbe']);
  // Commands are also learned when they are used.
  c.on.UnlockConnector = () => ({ status: 'NotSupported' }); assert.equal(f.supports.UnlockConnector, undefined);
  await u.ok('POST', `/api/chargers/${id}/command`, { action: 'UnlockConnector', payload: { connectorId: 1 } });
  await until(async () => (await get()).config.supports.UnlockConnector === false, 'the lesson');
  // Not asked again on a reconnect, but asked after a firmware change and on request.
  const n = c.of('GetConfiguration').length; await c.boot(); await sleep(250); assert.equal(c.of('GetConfiguration').length, n);
  keys.NewKey = ['5']; await c.call('BootNotification', { ...BOOT, firmwareVersion: '2.0' });
  await until(async () => (await get()).config.keys.some((k: any) => k.key === 'NewKey'), 'the new setting');
  keys.Later = ['1']; await u.ok('POST', `/api/chargers/${id}/discover`); assert.ok((await get()).config.keys.some((k: any) => k.key === 'Later'));
});

test('a charger that boots while it is being explored is not explored twice', async () => {
  const u = await app.user(); await u.charger();
  const c = new Charger(app, `${u.name}/CP1`); c.on.TriggerMessage = () => undefined; // no answer, so exploring takes a while
  await c.connect(); await until(() => c.of('TriggerMessage').length, 'exploring'); await c.call('BootNotification', BOOT);
  const f = await until(async () => (await u.overview()).chargers[0].config, 'discovery'); await sleep(300);
  assert.equal(f.firmware, BOOT.firmwareVersion); assert.equal(c.of('GetConfiguration').length, 1);
});

test('a charger that knows next to nothing is still explored', async () => {
  const { known } = await setup((c) => { c.on['*'] = NO(); c.on.GetLocalListVersion = () => undefined; });
  const f = await known(); // one request is not even answered
  assert.deepEqual(f.keys, []); assert.ok(Object.values(f.supports).every((x) => x === false));
});

test('changing a setting: accepted, rounded, needs a restart, refused, unknown', async () => {
  const keys: Keys = { A: ['1'], B: ['x'] };
  const { u, id, c, get, known } = await setup((c) => {
    c.on.GetConfiguration = listing(keys);
    c.on.ChangeConfiguration = (p) => { if (!keys[p.key]) return { status: 'NotSupported' }; if (p.value === 'bad') return { status: 'Rejected' }; keys[p.key] = [p.value === '7' ? '6' : p.value]; return { status: p.key === 'B' ? 'RebootRequired' : 'Accepted' }; };
  });
  await known();
  const set = (key: string, value: any) => u.req('POST', `/api/chargers/${id}/config`, { key, value });
  assert.deepEqual((await set('A', '7')).body, { status: 'Accepted', value: '6' });
  assert.equal((await get()).config.keys.find((k: any) => k.key === 'A').value, '6');
  // Exploring at the same moment must not bring the old value back.
  await Promise.all([u.ok('POST', `/api/chargers/${id}/discover`), set('A', '9'), u.ok('POST', `/api/chargers/${id}/discover`)]);
  assert.equal((await get()).config.keys.find((k: any) => k.key === 'A').value, '9');
  assert.equal((await set('B', 'y')).body.status, 'RebootRequired');
  assert.equal((await set('A', 'bad')).status, 409); assert.equal((await set('Zed', '1')).status, 409); assert.equal((await set('A', 5)).status, 400);
  c.close(); await until(async () => !(await get()).link.online); assert.ok([400, 504].includes((await set('A', '1')).status));
});

const period = (p: any) => p.chargingSchedule.chargingSchedulePeriod[0];
const offer = (c: Charger, tx: number, offered: number, amps: number[] = [0, 0, 0]) => c.call('MeterValues', { connectorId: 1, transactionId: tx, meterValue: [{ timestamp: new Date().toISOString(), sampledValue: [{ value: String(offered), measurand: 'Current.Offered', unit: 'A' }, ...amps.map((a, i) => ({ value: String(a), measurand: 'Current.Import', unit: 'A', phase: `L${i + 1}` }))] }] });

test('limits and phases live in the charger: the app passes them on and shows what is reported', async () => {
  const { u, c, get, known, limits, profiles } = await setup((c) => { c.on.GetConfiguration = listing({ ChargeProfileMaxStackLevel: ['4', true] }); });
  await known();
  assert.match((await limits({ limit_a: 10 })).body.error, /Choose the phases/); assert.match((await limits({ phases: 1 })).body.error, /Choose the charging current/); assert.equal(profiles().length, 0); // never a guess
  assert.deepEqual((await limits({ limit_a: 10, phases: 1 })).body, { ok: true, limit_a: 10, phases: 1 });
  const [d] = profiles(); assert.equal(profiles().length, 1);
  assert.deepEqual([d.chargingProfilePurpose, d.stackLevel, d.transactionId, d.chargingSchedule.chargingRateUnit, d.chargingSchedule.chargingSchedulePeriod], ['TxDefaultProfile', 4, undefined, 'A', [{ startPeriod: 0, limit: 10, numberPhases: 1 }]]);
  assert.ok(!('limits' in (await get()).connectors[0]));
  const tx = (await c.start('AABB')).payload.transactionId, now = async () => (await u.overview()).active[0];
  await offer(c, tx, 11, [10.5, 0, 0]); assert.deepEqual([(await now()).offered_a, (await now()).currents], [11, [10.5, 0, 0]]);
  // A new limit keeps the phases in use. New readings are asked for right away.
  const asked = () => c.of('TriggerMessage').filter((x) => x.payload.requestedMessage === 'MeterValues').length, before = asked();
  await limits({ limit_a: 8 }); assert.deepEqual(profiles().slice(-2).map((p) => [p.chargingProfilePurpose, p.transactionId, period(p)]), [['TxDefaultProfile', undefined, { startPeriod: 0, limit: 8, numberPhases: 1 }], ['TxProfile', tx, { startPeriod: 0, limit: 8, numberPhases: 1 }]]);
  assert.equal((await now()).offered_a, 11); await until(() => asked() > before, 'the request for readings'); // still what the charger said last
  // New phases keep the current that the charger offers.
  await limits({ phases: 3 }); assert.deepEqual(period(profiles().at(-1)), { startPeriod: 0, limit: 11, numberPhases: 3 });
  // Nothing is repeated behind the charger's back.
  const n = profiles().length; await c.boot(); await sleep(200); assert.equal(profiles().length, n);
  assert.equal((await limits({ limit_a: null })).status, 200); assert.equal(c.of('ClearChargingProfile').slice(-2).every((x) => Number.isInteger(x.payload.id)), true); assert.equal(profiles().length, n); // only its own profiles
  for (const bad of [{ limit_a: 5 }, { limit_a: 7.5 }, { limit_a: 'x' }, { phases: 2 }, { phases: null }, {}]) assert.equal((await limits(bad)).status, 400);
});

test('pausing and resuming', async () => {
  const { c, known, limits, profiles } = await setup(); await known();
  assert.equal((await limits({ paused: true })).status, 409); assert.equal((await limits({ paused: false })).status, 409); // no session
  await offer(c, (await c.start('AABB')).payload.transactionId, 16, [15, 15, 15]); await limits({ limit_a: 16 }); await limits({ paused: true }); await c.status(1, 'SuspendedEVSE');
  assert.deepEqual([profiles().at(-1).chargingProfilePurpose, period(profiles().at(-1)).limit], ['TxProfile', 0]);
  // This charger did not name a second level, so a new limit during a pause has to wait, or it would end the pause.
  await limits({ limit_a: 12 }); assert.deepEqual([profiles().at(-1).chargingProfilePurpose, period(profiles().at(-1)).limit], ['TxDefaultProfile', 12]);
  const n = profiles().length; c.on.ClearChargingProfile = () => { setTimeout(() => void c.status(1, 'Charging'), 100); return { status: 'Accepted' }; };
  assert.deepEqual((await limits({ paused: false })).body, { ok: true, released: true }); assert.equal(profiles().length, n); // the lasting limit in the charger counts again
});

test('a pause has a profile of its own, so the limit of the session outlives it', async () => {
  const installed = new Map<number, any>(), { c, known, limits } = await setup((c) => {
    c.on.GetConfiguration = listing({ ChargeProfileMaxStackLevel: ['5', true] });
    c.on.SetChargingProfile = (p) => { const x = p.csChargingProfiles; for (const [id, y] of installed) if (y.stackLevel === x.stackLevel && y.chargingProfilePurpose === x.chargingProfilePurpose) installed.delete(id); installed.set(x.chargingProfileId, x); return { status: 'Accepted' }; };
    c.on.ClearChargingProfile = (p) => ({ status: installed.delete(p.id) ? 'Accepted' : 'Unknown' });
  }); await known();
  const own = () => [...installed.values()].filter((x) => x.chargingProfilePurpose === 'TxProfile').sort((a, b) => b.stackLevel - a.stackLevel).map((x) => [x.stackLevel, period(x).limit, period(x).numberPhases]);
  await offer(c, (await c.start('AABB')).payload.transactionId, 16, [15, 0, 0]); await limits({ limit_a: 10, phases: 1 }); await limits({ paused: true }); assert.deepEqual(own(), [[5, 0, undefined], [4, 10, 1]]);
  await c.status(1, 'SuspendedEVSE'); await limits({ limit_a: 8 }); assert.deepEqual(own(), [[5, 0, undefined], [4, 8, 1]]); // still on hold, at another limit
  setTimeout(() => void c.status(1, 'Charging'), 100); assert.equal((await limits({ paused: false })).body.released, true); assert.deepEqual(own(), [[4, 8, 1]]); assert.equal(installed.size, 2);
});

test('resuming a session that the charger paused by itself', async () => {
  const { c, known, limits, profiles } = await setup((c) => { c.on.ClearChargingProfile = () => ({ status: 'Unknown' }); }); await known(); const tx = (await c.start('AABB')).payload.transactionId;
  await offer(c, tx, 11, [10.8, 0, 0]); await offer(c, tx, 0); await c.status(1, 'SuspendedEVSE');
  // This charger keeps to its own rules: accepted, but nothing happens, and the app says so.
  c.on.SetChargingProfile = () => ({ status: 'Accepted' });
  assert.deepEqual((await limits({ paused: false })).body, { ok: true, released: false, limit_a: 11 });
  assert.deepEqual([profiles().at(-1).chargingProfilePurpose, period(profiles().at(-1)).limit], ['TxProfile', 11]); // what it offered last, never more
  c.on.SetChargingProfile = () => { setTimeout(() => void c.status(1, 'Charging'), 100); return { status: 'Accepted' }; };
  assert.deepEqual((await limits({ paused: false })).body, { ok: true, released: true, limit_a: 11 });
  await c.status(1, 'SuspendedEVSE'); c.on.SetChargingProfile = () => ({ status: 'Rejected' }); assert.equal((await limits({ paused: false })).status, 409);
});

test('resuming never makes up a current', async () => {
  const { c, known, limits, profiles } = await setup((c) => { c.on.ClearChargingProfile = () => ({ status: 'Unknown' }); }); await known(); await c.start('AABB'); await c.status(1, 'Charging');
  assert.match((await limits({ paused: false })).body.error, /not holding/); await c.status(1, 'SuspendedEVSE'); assert.match((await limits({ paused: false })).body.error, /Choose a charging current/); assert.equal(profiles().length, 0);
  c.on.ClearChargingProfile = () => ({ status: 'Accepted' }); assert.deepEqual((await limits({ paused: false })).body, { ok: true, released: false }); assert.equal(profiles().length, 0); // the pause is gone, the rest is up to the charger
});

test('limits adapt to the charger: watts, relative profiles, refusal and no support', async () => {
  const w = await setup((c) => { c.on.GetConfiguration = listing({ ChargingScheduleAllowedChargingRateUnit: ['Power', true] }); c.on.SetChargingProfile = (p) => ({ status: p.csChargingProfiles.chargingProfileKind === 'Relative' ? 'Accepted' : 'Rejected' }); });
  await w.known(); assert.equal((await w.limits({ limit_a: 10, phases: 1 })).status, 200);
  const last = w.profiles().at(-1); assert.deepEqual([last.chargingProfileKind, last.chargingSchedule.chargingRateUnit, last.chargingSchedule.chargingSchedulePeriod[0].limit, last.chargingSchedule.startSchedule], ['Relative', 'W', 2300, undefined]);
  w.c.on.SetChargingProfile = () => ({ status: 'Rejected' }); const no = await w.limits({ limit_a: 6, phases: 3 });
  assert.equal(no.status, 409);
  const x = await setup((c) => { c.on.SetChargingProfile = NO(); }); await x.known();
  assert.match((await x.limits({ limit_a: 6 })).body.error, /Choose the phases/); assert.match((await x.limits({ limit_a: 6, phases: 1 })).body.error, /does not support/); await until(async () => (await x.get()).config.supports.SetChargingProfile === false, 'the lesson'); // stored just after the answer
});

test('reading a card: refused once, shown in the app, and unknown to the provider', async () => {
  const p = await new Provider().listen(), { u, id, c, known } = await setup(undefined, { provider_enabled: true, provider_url: p.url }); await known();
  const r = await fetch(app.url + '/api/events', { headers: { cookie: u.cookie } }), reader = r.body!.getReader(); let events = '';
  void (async () => { for (;;) { const { value, done } = await reader.read(); if (done) return; events += Buffer.from(value).toString(); } })().catch(() => {});
  const read = (b: any = {}) => u.ok('POST', `/api/chargers/${id}/read-tag`, b), tapped = (uid: string) => events.includes(`"type":"tag-read","charger":${id},"uid":"${uid}"`);
  await read(); assert.equal(await c.auth('GOOD'), 'Invalid'); await until(() => tapped('GOOD'), 'the card number');
  assert.equal(p.of('Authorize').length, 0); assert.equal((await u.ok('GET', '/api/tags')).seen.length, 0);
  assert.equal(await c.auth('GOOD'), 'Accepted'); // only one tap is held back
  await read(); assert.equal(await c.auth('AABB'), 'Invalid'); await until(() => tapped('AABB')); // saved cards too
  await read(); await read({ cancel: true }); assert.equal(await c.auth('AABB'), 'Accepted');
  // A charger that starts without asking first.
  await read(); const s = (await c.start('F00D')).payload; assert.equal(s.idTagInfo.status, 'Invalid'); await until(() => tapped('F00D'));
  assert.equal(p.of('StartTransaction').length, 0);
  await reader.cancel();
});

test('another account cannot use any of these controls', async () => {
  const { id, known } = await setup(); await known(); const other = await app.user();
  for (const [path, b] of [['discover', {}], ['config', { key: 'A', value: '1' }], ['connectors/1/limits', { limit_a: 6 }], ['read-tag', {}]] as const) assert.equal((await other.req('POST', `/api/chargers/${id}/${path}`, b)).status, 404, path);
});

test('what the charger does not say about current and phases is asked, never assumed', async () => {
  const { u, c, known, limits, profiles } = await setup((c) => { c.on.GetConfiguration = listing({ ChargingScheduleAllowedChargingRateUnit: ['Power', true] }); }); await known();
  const tx = (await c.start('AABB')).payload.transactionId;
  await c.call('MeterValues', { connectorId: 1, transactionId: tx, meterValue: [{ timestamp: new Date().toISOString(), sampledValue: [{ value: '9', measurand: 'Current.Import', unit: 'A' }] }] }); // which phase?
  assert.equal((await limits({ limit_a: 10 })).status, 409); assert.equal((await limits({ phases: 1 })).status, 409); assert.equal(profiles().length, 0);
  await offer(c, tx, 16, [15, 0, 0]); await offer(c, tx, 0); // later on hold: the last known values still tell
  await limits({ limit_a: 10 }); assert.deepEqual(profiles().map(period), [{ startPeriod: 0, limit: 2300, numberPhases: 1 }, { startPeriod: 0, limit: 2300, numberPhases: 1 }]);
  assert.deepEqual((await limits({ phases: 3 })).body, { ok: true, limit_a: 16, phases: 3 }); assert.equal(period(profiles().at(-1)).limit, 11_040); assert.ok(u);
  const fixed = await setup((c) => { c.on.GetConfiguration = listing({ ConnectorSwitch3to1PhaseSupported: ['false', true] }); }); await fixed.known();
  assert.deepEqual((await fixed.limits({ limit_a: 10 })).body, { ok: true, limit_a: 10 }); assert.deepEqual(period(fixed.profiles()[0]), { startPeriod: 0, limit: 10 });
});

test('a change that the charger took only in part, or not at all, is told', async () => {
  const { c, known, limits, profiles } = await setup(); await known(); await c.start('AABB'); const both = { limit_a: 10, phases: 1 };
  const only = (purpose: string) => { c.on.SetChargingProfile = (p) => ({ status: p.csChargingProfiles.chargingProfilePurpose === purpose ? 'Accepted' : 'Rejected' }); };
  only('TxDefaultProfile'); assert.match((await limits(both)).body.warning, /not for the running one/); only('TxProfile'); assert.match((await limits(both)).body.warning, /running session only/);
  c.on.SetChargingProfile = () => ({ status: 'Accepted' }); assert.equal((await limits(both)).body.warning, undefined);
  c.on.ClearChargingProfile = () => ({ status: 'Unknown' }); assert.equal((await limits({ limit_a: null })).status, 200); // there was nothing to remove
  c.on.ClearChargingProfile = NO(); assert.match((await limits({ limit_a: null })).body.error, /did not confirm/);
  const n = profiles().length; for (const b of [{ paused: false, limit_a: 10 }, { paused: true, phases: 1 }, { paused: 'yes' }, { limit_a: null, phases: 1 }]) assert.equal((await limits(b)).status, 400); assert.equal(profiles().length, n);
});

test('an exploration that fails keeps what is known, and one refusal does not hide a command', async () => {
  const keys: Keys = { ChargingScheduleAllowedChargingRateUnit: ['Power', true], ChargeProfileMaxStackLevel: ['3', true] };
  const { u, id, c, get, known, limits } = await setup((c) => { c.on.GetConfiguration = listing(keys); }), again = () => u.req('POST', `/api/chargers/${id}/discover`); await known();
  c.on.GetConfiguration = NO('InternalError'); assert.equal((await again()).status, 200); assert.equal((await get()).config.keys.length, 2);
  c.on.GetConfiguration = () => undefined; const before = (await get()).config; assert.equal((await again()).status, 504); assert.deepEqual((await get()).config, before);
  c.on.GetConfiguration = listing(keys); await c.start('AABB');
  c.on.SetChargingProfile = (p) => ({ status: p.csChargingProfiles.chargingProfilePurpose === 'TxDefaultProfile' ? 'Accepted' : 'NotSupported' });
  assert.equal((await limits({ limit_a: 10, phases: 3 })).status, 200); await until(async () => (await get()).config.supports.SetChargingProfile === true, 'the lesson');
  c.on.SetChargingProfile = () => ({ status: 'NotSupported' }); await limits({ limit_a: 10, phases: 3 }); await again(); assert.equal((await get()).config.supports.SetChargingProfile, true);
});
