import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { freePort, sleep, until } from './lib/harness.ts';

test('the container at home passes on what Home Assistant tells, and nothing when the meter is silent', async () => {
  const got: any[] = [], [a, b] = [await freePort(), await freePort()]; let ws!: WebSocket, asked: any, joined = 0;
  const server = createServer(async (req, res) => { let s = ''; for await (const x of req) s += x; got.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(s) }); res.end('{"ok":true,"used":true}'); }).listen(a, '127.0.0.1'); await once(server, 'listening');
  const ha = new WebSocketServer({ port: b, host: '127.0.0.1' });
  ha.on('connection', (c) => {
    ws = c; joined++; c.send('{"type":"auth_required"}');
    c.on('message', (d) => {
      const m = JSON.parse(String(d));
      if (m.type === 'auth') c.send(JSON.stringify({ type: m.access_token === 'T' ? 'auth_ok' : 'auth_invalid' }));
      if (m.type === 'subscribe_entities') { asked = m.entity_ids; c.send(JSON.stringify({ id: m.id, type: 'result', success: true })); c.send(JSON.stringify({ id: m.id, type: 'event', event: { a: { 's.total': { s: '1.5', a: { unit_of_measurement: 'kW' } }, 's.back': { s: '200', a: { unit_of_measurement: 'W' } }, 's.peak': { s: '2.992', a: { unit_of_measurement: 'kW' } }, 's.l1': { s: '6', a: { unit_of_measurement: 'A' } }, 's.v': { s: 'unknown', a: { unit_of_measurement: 'V' } } } } })); }
    });
  });
  const p = spawn(process.execPath, ['meter/meter.ts'], { cwd: resolve(import.meta.dirname, '..'), env: { PROXY_URL: `http://127.0.0.1:${a}/`, HA_URL: `http://127.0.0.1:${b}`, API_KEY: 'K', GRID_ID: '7', HA_TOKEN: 'T', TOTAL: 's.total', RETURNED: 's.back', PEAK: 's.peak', AMPS: 's.l1', VOLTS: 's.v, s.v2,s.v3', EVERY_S: '0.2' } });
  const change = (id: string, s: string) => ws.send(JSON.stringify({ id: 2, type: 'event', event: { c: { [id]: { '+': { s, lu: 1 } } } } }));
  try {
    await until(() => got.length, 'the first reading');
    assert.deepEqual(got[0], { url: '/api/grids/7/meter', auth: 'Bearer K', body: { total_w: 1300, amps: [6], peak_w: 2992 } }); assert.deepEqual(asked, ['s.total', 's.back', 's.peak', 's.v', 's.v2', 's.v3', 's.l1']);
    change('s.back', '0'); await sleep(400); assert.equal(got.length, 1); // the total itself said nothing new
    for (let i = 0; i < 10; i++) change('s.total', String(2 + i / 10)); await until(() => got.at(-1).body.total_w === 2900, 'the last value'); assert.ok(got.length <= 3);
    change('s.v', '230'); change('s.v2', '0'); change('s.v3', '236'); change('s.total', '3'); await until(() => got.at(-1).body.total_w === 3000, 'the voltages'); assert.deepEqual(got.at(-1).body.volts, [230, null, 236]); // the second is not measured
    const n = got.length; change('s.total', 'unavailable'); await sleep(400); assert.equal(got.length, n);
    ws.terminate(); await until(() => joined === 2, 'a new connection', 9000);
  } finally { p.kill(); server.close(); ha.close(); for (const c of ha.clients) c.terminate(); }
});
