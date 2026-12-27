import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { App, Charger, sleep, until, type Client } from './lib/harness.ts';

const app = new App();
before(() => app.start({ GRID_EVERY_MS: '50', GRID_RELEASE_MS: '100', GRID_FOLLOW_MS: '600', OCPP_CHARGER_TIMEOUT_MS: '400', OCPP_REPORT_MS: '50' }));
after(() => app.stop());

const FAST = { settle_s: 1, raise_s: 0, stop_s: 0, start_s: 0, margin_w: 0, turn_s: 3600 };
const GRID = { name: 'Home', timezone: 'Europe/Brussels', enabled: true };
const w = (amps: number) => amps * 230;
/** A charger that keeps profiles and offers the lowest of them, as the standard says, with a car that takes all of it. */
class Sim extends Charger {
  max: number | null = null; session: number | null = null; tx = 0; takes = 32; obeys = true; deaf = false;
  get offers() { return this.deaf ? this.takes : Math.min(this.takes, this.obeys ? this.max ?? 99 : 99, this.session ?? 99); }
  async plug(u: Client, o: { max?: boolean } = {}) {
    this.on.SetChargingProfile = (p) => {
      const x = p.csChargingProfiles, limit = x.chargingSchedule.chargingSchedulePeriod[0].limit;
      if (x.chargingProfilePurpose === 'ChargePointMaxProfile') { if (o.max === false) return { status: 'Rejected' }; assert.equal(p.connectorId, 0); this.max = limit; }
      if (x.chargingProfilePurpose === 'TxProfile') { assert.equal(x.transactionId, this.tx); this.session = limit; }
      return { status: 'Accepted' };
    };
    this.on.ClearChargingProfile = (p) => { if (p.id === 7_000_004) this.max = null; else if (p.id === 7_000_012) this.session = null; return { status: 'Accepted' }; };
    this.on.TriggerMessage = (p) => { if (p.requestedMessage === 'MeterValues' && this.tx) setTimeout(() => void this.report().catch(() => {}), 10); return { status: 'Accepted' }; };
    await this.boot(); await this.status(1, 'Charging');
    this.tx = (await this.start('AABB')).payload.transactionId; await this.report();
  }
  report(offers = this.offers) { return this.call('MeterValues', { connectorId: 1, transactionId: this.tx, meterValue: [{ timestamp: new Date().toISOString(), sampledValue: [{ value: String(w(offers)), measurand: 'Power.Active.Import', unit: 'W' }] }] }); }
}
async function home(chargers: { max?: boolean; share?: number; max_a?: number }[], rules: any, o: any = {}) {
  const u = await app.user(); await u.tag('AABB');
  const ids: number[] = [], sims: Sim[] = [];
  for (const [k, x] of chargers.entries()) { ids.push((await u.charger({ name: `C${k}`, identity: `C${k}` })).id); const s = new Sim(app, `${u.name}/C${k}`); sims.push(s); await s.plug(u, x); }
  const body = { ...GRID, ...o, rules: { ...FAST, ...rules }, chargers: chargers.map(({ max, ...x }, k) => ({ id: ids[k], max_a: 32, ...x })) };
  const { id } = await u.ok('POST', '/api/grids', body);
  const state = { house: 0, peak: undefined as number | undefined, orders: undefined as any, on: true };
  // The meter at home: every 100 ms, over the API.
  const meter = setInterval(() => { if (state.on) void u.req('POST', `/api/grids/${id}/meter`, { total_w: state.house + sims.reduce((n, s) => n + (s.ws?.readyState === 1 ? w(s.offers) : 0), 0), peak_w: state.peak, orders: state.orders }).catch(() => {}); }, 100);
  const is = (what: string, fn: () => boolean) => until(fn, `${what}: ${JSON.stringify(sims.map((s) => [s.max, s.session]))}`, 9000).catch((e) => { throw new Error(`${e.message}, now ${JSON.stringify(sims.map((s) => [s.max, s.session]))}\n${app.output.slice(-600)}`); });
  return { u, ids, sims, id, body, state, is, grid: async () => (await u.ok('GET', '/api/grids')).find((g: any) => g.id === id), end: () => { clearInterval(meter); for (const s of sims) s.close(); } };
}

// Each has its own account and chargers, so they can run at the same time.
describe('grids', { concurrency: true }, () => {
test('one charger follows what the home leaves, and gets its freedom back', async () => {
  const h = await home([{}], { limits: [{ w: w(20), minutes: 0 }] }), [c] = h.sims;
  await h.is('all of it', () => c!.max === 20);
  h.state.house = w(8); await h.is('less', () => c!.max === 12);
  h.state.house = w(16); await h.is('a pause', () => c!.max === 0);
  const k = (await h.u.overview()).chargers[0].balance; assert.deepEqual([k.limit, k.reason], [0, 'pause']);
  h.state.house = 0; await h.is('a new start', () => c!.max === 20);
  assert.equal(c!.session, null); // the session's own limit is left alone
  await h.u.ok('PUT', `/api/grids/${h.id}`, { ...h.body, enabled: false }); await h.is('freedom', () => c!.max === null);
  assert.equal((await h.grid()).chargers[0].balanced, null);
  h.end();
});
test('two chargers share by percentage, and an order limits them together', async () => {
  const h = await home([{ share: 80 }, { share: 50 }], { limits: [{ w: w(20), minutes: 0, peak: true }] }), [a, b] = h.sims;
  await h.is('130% together', () => a!.max === 16 && b!.max === 10);
  await h.u.ok('PUT', `/api/grids/${h.id}`, { ...h.body, chargers: h.body.chargers.map((c: any) => ({ ...c, share: null })) }); await h.is('evenly', () => a!.max === 10 && b!.max === 10);
  h.state.orders = [{ w: w(14), minutes: 0, of: 'car' }]; await h.is('the order', () => a!.max === 7 && b!.max === 7);
  h.end();
});
test('a charger that refuses the limit for the whole charger gets it through its session, below the limit of the owner', async () => {
  const h = await home([{ max: false }], { limits: [{ w: w(20), minutes: 0 }] }), [c] = h.sims;
  await h.is('the session limit', () => c!.session === 20 && c!.max === null);
  await h.u.ok('POST', `/api/chargers/${h.ids[0]}/connectors/1/limits`, { limit_a: 9, phases: 1 }); assert.equal(c!.session, 9);
  h.state.house = w(5); await sleep(1500); assert.equal(c!.session, 9); // 15 would be allowed
  h.state.house = w(13); await h.is('below it', () => c!.session === 7);
  await h.u.ok('DELETE', `/api/grids/${h.id}`); await h.is('freedom', () => c!.session === null);
  h.end();
});
test('a charger that accepts the limit and ignores it gets it another way, or is shown', async () => {
  const h = await home([{}], { limits: [{ w: w(12), minutes: 0 }] }), [c] = h.sims; c!.obeys = false; c!.session = null;
  await h.is('the first way', () => c!.max !== null); const talk = setInterval(() => void c!.report().catch(() => {}), 200);
  await h.is('the other way', () => c!.session !== null && c!.max === null);
  c!.deaf = true; await until(async () => (await h.grid()).chargers[0].now?.ignored, 'the notice', 9000); c!.deaf = false; await until(async () => !(await h.grid()).chargers[0].now?.ignored, 'its end', 9000);
  clearInterval(talk);
  h.end();
});
test('without readings the current goes to the safe one, and a reconnect keeps the session going', async () => {
  const h = await home([{}], { limits: [{ w: w(20), minutes: 0 }], stale_s: 10 }), [c] = h.sims;
  await h.is('all of it', () => c!.max === 20);
  c!.close(); await sleep(200); await c!.boot(); await c!.status(1, 'Charging'); await sleep(500); assert.equal(c!.max, 20);
  h.state.on = false; await until(() => c!.max === 6, 'the safe current', 15_000);
  h.state.on = true; await h.is('recovery', () => c!.max === 20);
  h.end();
});
test('a charger that did not answer once still gets the next, lower limit at once', async () => {
  const h = await home([{}], { limits: [{ w: w(20), minutes: 0 }] }), [c] = h.sims, answer = c!.on.SetChargingProfile!;
  await h.is('all of it', () => c!.max === 20);
  let lost = 0; c!.on.SetChargingProfile = () => { lost++; return undefined; };
  h.state.house = w(5); await until(() => lost, 'a lost message'); await sleep(600); c!.on.SetChargingProfile = answer;
  h.state.house = w(13); await h.is('the next limit', () => c!.max === 7);
  h.end();
});
test('cheap hours alone work without a meter', async () => {
  const minute = (d: number) => new Date(Date.now() + d * 60_000).toISOString().slice(11, 16);
  const h = await home([{}], { limits: [], hours: [{ from: minute(120), to: minute(240) }] }, { timezone: 'UTC' }); h.state.on = false;
  await h.is('a pause', () => h.sims[0]!.max === 0);
  await h.u.ok('PUT', `/api/grids/${h.id}`, { ...h.body, rules: { ...h.body.rules, hours: [{ from: minute(-60), to: minute(60) }] } }); await h.is('charging', () => h.sims[0]!.max === 32);
  h.end();
});
test('grids of others and wrong values are refused', async () => {
  const a = await app.user(), b = await app.user(), mine = await a.charger(), { id } = await a.ok('POST', '/api/grids', { ...GRID, rules: { limits: [{ w: 2500, minutes: 15, peak: true }] }, chargers: [{ id: mine.id, share: 130 }] });
  const g = (await a.ok('GET', '/api/grids'))[0]; assert.deepEqual([g.chargers[0].share, g.rules.start_s, g.rules.limits], [130, 600, [{ w: 2500, minutes: 15, peak: true }]]);
  assert.deepEqual(await b.ok('GET', '/api/grids'), []);
  for (const [m, p, body] of [['PUT', '', GRID], ['DELETE', '', undefined], ['POST', '/meter', { total_w: 1 }]] as const) assert.equal((await b.req(m, `/api/grids/${id}${p}`, body)).status, 404);
  assert.equal((await b.req('POST', '/api/grids', { ...GRID, chargers: [{ id: mine.id }] })).status, 404); assert.deepEqual(await b.ok('GET', '/api/grids'), []);
  for (const rules of [{ limits: [{ w: -1, minutes: 15 }] }, { limits: [{ w: 1, minutes: 20 }] }, { hours: [{ from: '25:00', to: '01:00' }] }, { settle_s: 0 }, { fuse_a: 1 }]) assert.equal((await a.req('POST', '/api/grids', { ...GRID, rules })).status, 400, JSON.stringify(rules));
  assert.equal((await a.req('POST', '/api/grids', { ...GRID, timezone: 'Mars/Base' })).status, 400);
  for (const r of [{}, { total_w: 'x' }, { total_w: 1, amps: [] }, { total_w: 1, volts: 5 }, { total_w: 1, volts: [] }, { total_w: 1, volts: [null, null, null] }, { total_w: 1, volts: [230, 0, 230] }]) assert.equal((await a.req('POST', `/api/grids/${id}/meter`, r)).status, 400);
  await a.ok('DELETE', `/api/chargers/${mine.id}`); assert.deepEqual((await a.ok('GET', '/api/grids'))[0].chargers, []);
});
});
