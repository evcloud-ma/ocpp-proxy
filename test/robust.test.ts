import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { App, BOOT, Charger, Provider, sleep, until } from './lib/harness.ts';
import { parseTime } from '../src/server/ocpp/meter.ts';

const app = new App();
before(() => app.start({ OCPP_DISCOVER_MS: '60000' }));
after(() => app.stop());
const healthy = async () => { await sleep(150); assert.equal(app.proc.exitCode, null, app.output.slice(-600)); assert.ok((await fetch(app.url + '/healthz')).ok); };
async function setup(charger: any = {}) {
  const u = await app.user(), { id } = await u.charger(charger); await u.tag('AABB');
  const c = new Charger(app, `${u.name}/CP1`); await c.boot(); return { u, id, c };
}
/** An upgrade request written by hand, to send what a proper client never would. */
const upgrade = (path: string, headers = '') => new Promise<{ head: string; socket: ReturnType<typeof connect> }>((res, rej) => {
  const socket = connect(app.port, '127.0.0.1'); let head = ''; socket.on('error', rej);
  socket.on('data', (d) => { head += d.toString('latin1'); if (head.includes('\r\n\r\n')) res({ head, socket }); });
  socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${Buffer.from('0123456789abcdef').toString('base64')}\r\n${headers}\r\n`);
});

test('an invalid frame after a refused subprotocol harms nobody', async () => {
  const { u } = await setup(), { head, socket } = await upgrade(`/ws/${u.name}/CP1`, 'Sec-WebSocket-Protocol: ocpp2.0.1\r\n');
  assert.match(head, /101/); socket.on('error', () => {}); socket.write(Buffer.from([0x81, 0x01, 0x41])); await healthy(); socket.destroy();
});

test('an error answer whose code is not text is just an error', async () => {
  const { u, id, c } = await setup(); c.on.GetConfiguration = (_p, i) => `[4,"${i}",{"toString":null},{"toString":null},{}]`;
  assert.equal((await u.req('POST', `/api/chargers/${id}/command`, { action: 'GetConfiguration' })).status, 502); await healthy();
  const p = await new Provider().listen(), b = await setup({ provider_enabled: true, provider_url: p.url }); p.on.Heartbeat = (_p, i) => `[4,"${i}",{"toString":null},"",{}]`;
  assert.equal((await b.c.call('Heartbeat')).type, 4); await healthy();
});

test('an oversized timestamp costs no time', async () => {
  const from = Date.now(); assert.equal(parseTime('T'.repeat(900_000)), null); assert.ok(Date.now() - from < 50);
  assert.equal(parseTime('2026-01-02T03:04:05.123456789+01:00')?.toISOString(), '2026-01-02T02:04:05.123Z'); assert.equal(parseTime('2026-01-02T03:04:05')?.toISOString(), '2026-01-02T03:04:05.000Z');
  const { c } = await setup(); assert.equal((await c.start('AABB', 0, { timestamp: 'T'.repeat(500_000) })).payload.idTagInfo.status, 'Accepted'); assert.ok(Date.now() - from < 3000);
});

test('a charger that never waits for an answer is slowed down, and nothing is lost', async () => {
  const { u, c } = await setup(), other = await setup(), n = 12_000; let answers = 0;
  c.ws.on('message', () => { answers++; }); const from = answers;
  for (let i = 0; i < n; i++) c.ws.send(JSON.stringify([2, 'x' + i, 'StatusNotification', { connectorId: 1, status: 'Available', errorCode: 'NoError', info: 'y'.repeat(3000) }]));
  assert.equal(await other.c.auth('AABB'), 'Accepted'); await sleep(1500);
  const { readFileSync } = await import('node:fs'), mb = Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${app.proc.pid}/status`, 'utf8'))![1]) / 1024;
  assert.ok(mb < 260, `${mb} MB`); assert.ok(answers > from); assert.ok(c.ws.bufferedAmount > 0 || answers - from >= n, 'nothing held back');
  assert.equal(await other.c.auth('AABB'), 'Accepted'); await healthy(); c.close(); assert.ok(u);
});
test('commands do not pile up for a charger that does not answer', async () => {
  const { u, id, c } = await setup(); c.on.Reset = () => undefined;
  const all = await Promise.all(Array.from({ length: 130 }, () => u.req('POST', `/api/chargers/${id}/command`, { action: 'Reset', payload: { type: 'Soft' } }).then((r) => { if (/waiting already/.test(r.body.error)) c.close(); return r; })));
  assert.ok(all.some((r) => /waiting already/.test(r.body.error))); await healthy();
});

test('fields padded with NUL characters are stored without them', async () => {
  const { u, c } = await setup(), NUL = '\u0000';
  assert.equal((await c.call('BootNotification', { ...BOOT, chargePointSerialNumber: 'SN9' + NUL + NUL })).payload.status, 'Accepted');
  assert.deepEqual((await c.call('StatusNotification', { connectorId: 1, status: 'Faulted', errorCode: 'OtherError', info: 'x' + NUL + '\ud800' })).payload, {});
  const o = (await u.overview()).chargers[0]; assert.equal(o.serial, 'SN9'); assert.equal(o.connectors[0].info, 'x\ufffd');
});

test('one odd frame does not cost anyone their log', async () => {
  const a = await setup(), b = await setup();
  a.c.raw(JSON.stringify([2, 'id\u0000', 'Odd\u0000Thing\ud800', {}])); await Promise.all(Array.from({ length: 10 }, () => b.c.call('Authorize', { idTag: 'AABB' }))); await sleep(100);
  assert.equal((await b.u.ok('GET', '/api/logs?action=Authorize')).length, 20);
  assert.ok((await a.u.ok('GET', '/api/logs')).some((l: any) => l.msg_id === 'id' && l.action === 'OddThing\ufffd')); assert.doesNotMatch(app.output, /Lost|together/);
});

test('overlong connection addresses are refused at once, trailing slashes still work', async () => {
  const { u } = await setup(), long = await upgrade('/' + '/'.repeat(8000) + 'x'); assert.match(long.head, /414/); long.socket.destroy();
  const fine = await upgrade(`/ws/${u.name}/CP1///`, 'Sec-WebSocket-Protocol: ocpp1.6\r\n'); assert.match(fine.head, /101/); fine.socket.on('error', () => {}); fine.socket.destroy();
});

test('the check for other sites cannot be avoided by writing the address differently', async () => {
  const { u, c } = await setup(); await c.start('AABB'); const [s] = await u.sessions();
  for (const path of ['/api', '/%61pi', '/a%70i']) assert.equal((await u.req('POST', `${path}/sessions/${s.id}/close`, undefined, { origin: 'https://evil.example' })).status, 403, path);
  const r = await fetch(app.url + '/%61pi/me', { headers: { cookie: u.cookie } }); assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal((await u.sessions())[0].active, true);
});

test('event streams: a slow reader and readers that leave at once', async () => {
  const x = await new App().start({ STREAM_MS: '700' });
  try {
    const u = await x.user(); await u.charger(); const c = new Charger(x, `${u.name}/CP1`); await c.boot();
    const slow = connect(x.port, '127.0.0.1'); slow.on('error', () => {}); slow.write(`GET /api/events HTTP/1.1\r\nHost: x\r\nCookie: ${u.cookie}\r\n\r\n`); await sleep(100); slow.pause();
    for (let i = 0; i < 40; i++) await c.call('DataTransfer', { vendorId: 'v', data: 'z'.repeat(60_000) });
    await sleep(900); for (let i = 0; i < 10; i++) await c.call('DataTransfer', { vendorId: 'v' });
    assert.equal(x.proc.exitCode, null, x.output.slice(-500)); slow.destroy();
    for (let i = 0; i < 40; i++) { const s = connect(x.port, '127.0.0.1'); s.on('error', () => {}); s.write(`GET /api/events HTTP/1.1\r\nHost: x\r\nCookie: ${u.cookie}\r\n\r\n`, () => s.destroy()); }
    await sleep(500); const all = await Promise.all(Array.from({ length: 20 }, () => fetch(x.url + '/api/events', { headers: { cookie: u.cookie } })));
    assert.deepEqual([...new Set(all.map((r) => r.status))], [200]); for (const r of all) await r.body!.cancel();
  } finally { await x.stop(); }
});

test('the log list cuts long messages, and gives them in full one by one', async () => {
  const { u, c } = await setup(), other = await app.user(), data = 'z'.repeat(20_000) + 'end'; await c.call('DataTransfer', { vendorId: 'v', data });
  const l = (await u.ok('GET', '/api/logs?action=DataTransfer')).find((x: any) => x.dir === 'in' && x.kind === 'call'); assert.equal(l.payload.length, 3000); assert.equal(l.cut, true);
  const path = `/api/logs/${l.id}?ts=${encodeURIComponent(l.ts)}`; assert.ok((await u.ok('GET', path)).payload.includes(data)); assert.equal((await other.req('GET', path)).status, 404); assert.equal((await u.req('GET', `/api/logs/${l.id}`)).status, 400);
  assert.equal((await u.ok('GET', '/api/logs?action=BootNotification'))[0].cut, false);
});

test('values that no meter can have are ignored', async () => {
  const { u, c } = await setup(), tx = (await c.start('AABB', 1000)).payload.transactionId;
  await c.meter(tx, 1500); for (const v of ['1e306', '-5', 'Infinity', 'NaN', '1e9']) await c.meter(tx, v, {}, { unit: 'kWh' });
  await c.meter(tx, '1e300', {}, { measurand: 'Power.Active.Import', unit: 'kW' }); assert.equal((await c.stop(tx, 1e200 as any)).type, 3);
  const r = await u.ok('GET', '/api/sessions'); assert.equal(r.totals.energy_wh, 500); assert.deepEqual(r.sessions[0].review, ['meter']);
});
