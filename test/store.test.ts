import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
// The store only needs these two from the page.
registerHooks({ resolve: (s, c, next) => (s === './lib' ? { url: 'data:text/javascript,export const api = 0, useEvents = 0;', shortCircuit: true } : next(s, c)) });
const { Store } = await import('../src/web/app/store.ts');
type Row = import('../src/web/app/store.ts').Sample;
const row = (n: number, t = n * 10): Row => [n, t, n, null, null, null, null, null, null, null], nums = (s: InstanceType<typeof Store>) => s.rows.map((x) => x[0]);
/** A server with `count` readings that hands out at most five at a time. */
const server = (count: number) => { const o = { count, asked: [] as number[], fail: false }; return Object.assign(o, { store: new Store(async (after) => { o.asked.push(after); await new Promise((r) => setTimeout(r, 5)); if (o.fail) throw new Error('offline'); return { count: o.count, readings: Array.from({ length: Math.min(5, o.count - after) }, (_, i) => row(after + i + 1)) }; }) }); };
const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms));

test('loads everything once, then takes what is pushed without asking again', async () => {
  const s = server(12); await s.store.upTo(12); assert.equal(s.store.have, 12); assert.deepEqual(s.asked, [0, 5, 10]);
  s.store.push([row(13)]); s.store.push([row(13)]); s.store.push([row(12), row(13), row(14)]); await s.store.upTo(14); await wait();
  assert.deepEqual(nums(s.store), Array.from({ length: 14 }, (_, i) => i + 1)); assert.equal(s.asked.length, 3);
});
test('notices a missed push and fetches only the gap', async () => {
  const s = server(4); await s.store.upTo(4); s.count = 9; s.store.push([row(9)]); await wait();
  assert.deepEqual(nums(s.store), [1, 2, 3, 4, 5, 6, 7, 8, 9]); assert.deepEqual(s.asked, [0, 4]);
});
test('readings pushed during the first load are not lost', async () => {
  const s = server(3), first = s.store.upTo(3); s.count = 4; s.store.push([row(4)]); await first; await wait(); assert.deepEqual(nums(s.store), [1, 2, 3, 4]);
  const again = s.store.upTo(5); s.store.push([row(6)]); s.count = 6; await again; await wait(); assert.deepEqual(nums(s.store), [1, 2, 3, 4, 5, 6]);
});
test('late readings are put in their place in time', async () => {
  const s = server(3); await s.store.upTo(3); s.store.push([row(4, 15)]); assert.deepEqual(nums(s.store), [1, 4, 2, 3]); s.store.push([row(5)]); assert.deepEqual(nums(s.store), [1, 4, 2, 3, 5]);
});
test('a failed load keeps what is there and works the next time', async () => {
  const s = server(3); s.fail = true; await s.store.upTo(3); assert.equal(s.store.error, 'offline'); assert.equal(s.store.loaded, false);
  s.fail = false; s.store.push([row(3)]); await wait(); assert.deepEqual(nums(s.store), [1, 2, 3]); assert.equal(s.store.error, null);
});
test('marks that changed on the server load the readings again', async () => {
  const s = server(3); s.store.version(0); await s.store.upTo(3); s.store.version(0); assert.equal(s.asked.length, 1);
  s.store.version(1); await wait(); assert.deepEqual(nums(s.store), [1, 2, 3]); assert.deepEqual(s.asked, [0, 0]);
});
