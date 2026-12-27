import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { App, Charger } from './lib/harness.ts';

const app = new App();
before(() => app.start({ READING_SLACK_WH: '1500' }));
after(() => app.stop());

const MIN = 60_000;
/** A session that began some hours ago, with a price per kWh and per hour. Times are minutes after the start. */
async function begin(hours = 4) {
  const u = await app.user(), t = await u.ok('POST', '/api/tariffs', { name: 'T', data: { elements: [{ price_components: [{ type: 'ENERGY', price: 0.36, step_size: 1, vat: 0 }] }] } });
  const { id } = await u.charger({ tariff_id: t.id }); await u.tag('AABB');
  const c = new Charger(app, `${u.name}/CP1`); await c.boot();
  const from = Date.now() - hours * 60 * MIN, at = (m: number) => new Date(from + m * MIN).toISOString(), tx = (await c.start('AABB', 1000, { timestamp: at(0) })).payload.transactionId;
  const read = (m: number, wh: number, watts?: number) => c.call('MeterValues', { connectorId: 1, transactionId: tx, meterValue: [{ timestamp: at(m), sampledValue: [{ value: String(wh) }, ...(watts === undefined ? [] : [{ value: String(watts), measurand: 'Power.Active.Import' }])] }] });
  const one = async () => { const [s] = await u.sessions(); return u.ok('GET', `/api/sessions/${s.id}`); };
  const flags = async () => (await u.ok('GET', `/api/sessions/${(await one()).id}/readings`)).readings.map((r: any) => r[10]);
  return { u, id, c, at, tx, read, one, flags, stop: (m: number, wh: number) => c.stop(tx, wh, { timestamp: at(m) }), review: async (b: any) => u.req('POST', `/api/sessions/${(await one()).id}/review`, b) };
}

test('one wrong meter value does not become the bill, and a review settles it', async () => {
  const s = await begin(); await s.read(10, 2000); await s.read(20, 99_999_999); await s.read(30, 3000); await s.read(40, 3400);
  assert.equal((await s.one()).last_wh, 3400); assert.deepEqual((await s.one()).review, ['readings']); assert.deepEqual(await s.flags(), [0, 1, 0, 0]);
  assert.equal((await s.review({})).status, 400); // still running
  await s.stop(50, 3500); let x = await s.one();
  assert.deepEqual([x.energy_wh, x.cost_total, x.review, x.reported_stop], [2500, 0.9, ['readings'], 3500]);
  const look = (await s.review({ remove: [2, 4], meter_stop: 4500, preview: true })).body; assert.deepEqual([look.energy_wh, look.cost_total], [3500, 1.26]);
  x = await s.one(); assert.deepEqual([x.energy_wh, x.review], [2500, ['readings']]); // a preview changes nothing
  assert.equal((await s.review({})).status, 200); x = await s.one(); assert.deepEqual([x.energy_wh, x.cost_total, x.review], [2500, 0.9, []]); assert.ok(x.reviewed_at); assert.deepEqual(await s.flags(), [0, 2, 0, 0]);
  // Another look later: other readings out, one back in, another start.
  const rev = x.readings_rev; assert.equal((await s.review({ remove: [1], meter_start: 1500, meter_stop: 4500 })).status, 200); x = await s.one();
  assert.deepEqual([x.energy_wh, x.cost_total, x.reported_start, x.reported_stop], [3000, 1.08, 1000, 3500]); assert.deepEqual(await s.flags(), [2, 0, 0, 0]); assert.ok(x.readings_rev > rev);
  await s.review({ remove: [] }); assert.deepEqual(await s.flags(), [0, 0, 0, 0]);
  assert.equal((await s.u.sessions('?status=review')).length, 0);
  for (const b of [{ remove: 'x' }, { remove: [0] }, { remove: [1.5] }, { meter_stop: '5' }, { meter_stop: -1 }, { meter_stop: 1e11 }, { meter_start: 9000 }]) assert.equal((await s.review(b)).status, 400, JSON.stringify(b));
  assert.equal((await (await app.user()).req('POST', `/api/sessions/${x.id}/review`, {})).status, 404);
});

test('ordinary sessions are never flagged: pauses, other power, gaps, rounding, zeros and late readings', async () => {
  const s = await begin(8); await s.read(10, 2800, 11_000); await s.read(20, 2800, 0); await s.read(80, 2800, 0); await s.read(85, 2790); await s.read(86, 0);
  await s.read(90, 4600, 11_000); await s.read(300, 40_000, 7000); await s.read(200, 20_000, 7000); await s.stop(310, 41_200);
  assert.deepEqual([(await s.one()).review, (await s.one()).energy_wh], [[], 40_200]);
  // Without any reported power only the impossible is doubted.
  const dc = await begin(1); await dc.read(10, 50_000); await dc.read(20, 90_000); await dc.stop(21, 92_000); assert.deepEqual((await dc.one()).review, []);
});

test('a meter that runs backwards, or faster than the reported power, is flagged', async () => {
  const a = await begin(); await a.read(10, 5000); await a.read(20, 1200); await a.read(30, 6000); await a.stop(40, 6100);
  assert.deepEqual([(await a.one()).review, (await a.one()).energy_wh], [['readings'], 5100]); assert.deepEqual(await a.flags(), [0, 1, 0]);
  const b = await begin(); await b.read(10, 2000, 7000); await b.read(20, 30_000, 7000); await b.read(30, 4300, 7000); await b.stop(40, 5500);
  assert.deepEqual([(await b.one()).review, (await b.one()).energy_wh], [['readings'], 4500]); assert.deepEqual(await b.flags(), [0, 1, 0]);
});

test('a jump that later readings confirm is taken as right after all', async () => {
  const s = await begin(); await s.read(10, 1500, 2000); await s.read(20, 30_000, 2000); assert.deepEqual((await s.one()).review, ['readings']); assert.equal((await s.one()).last_wh, 1500);
  await s.read(30, 30_500, 2000); assert.deepEqual([(await s.one()).review, (await s.one()).last_wh], [[], 30_500]); assert.deepEqual(await s.flags(), [0, 0, 0]);
});

test('the last word of the charger counts, unless it cannot be', async () => {
  const one = await begin(); await one.read(10, 2000); await one.read(20, 4000); await one.stop(30, 2600); // a single reading above it
  assert.deepEqual([(await one.one()).energy_wh, (await one.one()).review], [1600, ['readings']]);
  const many = await begin(); for (const [m, wh] of [[10, 5000], [20, 6000], [30, 7000]]) await many.read(m!, wh!); await many.stop(40, 1001);
  assert.deepEqual([(await many.one()).energy_wh, (await many.one()).review], [6000, ['meter']]);
  const high = await begin(); await high.read(10, 5000); await high.stop(20, 99_999_999); assert.deepEqual([(await high.one()).energy_wh, (await high.one()).review, (await high.one()).reported_stop], [4000, ['meter'], 99_999_999]);
});

test('a start without a meter value takes the first reading', async () => {
  const s = await begin(); await s.stop(1, 1000); const tx = (await s.c.start('AABB', undefined as any, { meterStart: 'none', timestamp: s.at(10) })).payload.transactionId;
  await s.c.meter(tx, 5_000_000, {}, {}); await s.c.stop(tx, 5_000_900); assert.deepEqual([(await s.one()).energy_wh, (await s.one()).review], [900, ['meter']]);
});

test('a session without an end stops at the last moment that is known, not when it is closed', async () => {
  const ended = async (s: any) => { await s.u.ok('POST', `/api/sessions/${(await s.one()).id}/close`); return Math.round((Date.parse((await s.one()).stopped_at) - Date.parse(s.at(0))) / MIN); };
  const status = (s: any, m: number, status: string) => s.c.call('StatusNotification', { connectorId: 1, status, errorCode: 'NoError', timestamp: s.at(m) });
  assert.equal(await ended(await begin(22)), 0);
  const a = await begin(22); await status(a, 5, 'Charging'); assert.equal(await ended(a), 5);
  const b = await begin(22); await status(b, 5, 'Charging'); await b.read(60, 3000); await status(b, 300, 'Available'); assert.equal(await ended(b), 60); // it may have been away in between
  await app.sql`update chargers set connected_at = now() - interval '30 hours'`;
  const d = await begin(22); await app.sql`update chargers set connected_at = now() - interval '30 hours' where id = ${d.id}`; await d.read(60, 3000); await status(d, 300, 'Available'); assert.equal(await ended(d), 300);
});
