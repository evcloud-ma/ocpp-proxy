import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clamp, extent, nearest, thin, ticks, timeTicks, zoom, MIN_SPAN, type View } from '../src/web/app/graph.ts';
const H = 3_600_000, full: View = [0, 10 * H];

test('axis values are round and cover the readings', () => {
  assert.deepEqual(ticks(0, 7.2), [0, 2, 4, 6, 8]);
  assert.deepEqual(ticks(3763.395, 3763.6), [3763.3, 3763.4, 3763.5, 3763.6]);
  assert.ok(ticks(0, 0).length > 1); // a flat line still gets an axis
  for (const [a, b] of [[0, 0.003], [12, 99_999], [5, 5]] as const) { const t = ticks(a, b); assert.ok(t[0]! <= a && t.at(-1)! >= b && t.length <= 8, String(t)); }
});
test('time marks fall on whole hours of the account time zone', () => {
  const t = timeTicks([Date.UTC(2026, 11, 26, 23, 35), Date.UTC(2026, 11, 27, 8)], 9, H);
  assert.equal(new Date(t[0]!).toISOString(), '2026-12-27T00:00:00.000Z'); assert.ok(t.length <= 10);
  assert.equal((timeTicks([0, 2 * H], 4, 5.5 * H)[0]! + 5.5 * H) % (H / 2), 0);
});
test('zooming keeps the moment under the pointer and stays inside the session', () => {
  assert.deepEqual(zoom(full, full, 0.5, 4 * H), [2 * H, 7 * H]);
  assert.equal(zoom([2 * H, 7 * H], full, 4, 4 * H), null); // everything again
  assert.deepEqual(clamp([-H, 2 * H], full), [0, 3 * H]); assert.deepEqual(clamp([9 * H, 12 * H], full), [7 * H, 10 * H]);
  let v: View = full; for (let i = 0; i < 40; i++) v = zoom(v, full, 0.5, 9.99 * H)!;
  assert.ok(Math.abs(v[1] - v[0] - MIN_SPAN) < 1 && v[1] <= full[1]);
});
test('the closest reading and the visible range', () => {
  const d = [{ t: 0, v: 0 }, { t: 10, v: 10 }, { t: 30, v: 50 }];
  assert.deepEqual([-5, 4, 6, 19, 21, 99].map((t) => nearest(d, t)), [0, 0, 1, 1, 2, 2]);
  assert.deepEqual(extent(d, [15, 20]), [20, 30]); // no reading on screen, only the line between two
  assert.equal(extent([{ t: 0, v: 1 }], [5, 6]), null);
});
test('thinning keeps short peaks and dips, the order, and one dot beyond each edge', () => {
  const d = Array.from({ length: 20_000 }, (_, i) => ({ t: i * 10_000, v: i === 7777 ? 22 : i === 12_345 ? 0 : 7 })), all: View = [0, 199_990_000], out = thin(d, all, 300);
  assert.ok(out.length <= 1202, String(out.length)); assert.deepEqual(extent(out, all), [0, 22]); assert.equal(out[0], d[0]); assert.equal(out.at(-1), d.at(-1));
  assert.ok(out.every((x, i) => !i || x.t > out[i - 1]!.t));
  assert.deepEqual(thin(d, [100_000, 150_000], 300).map((x) => x.t / 10_000), [9, 10, 11, 12, 13, 14, 15, 16]);
  assert.deepEqual(thin(d, [101_000, 102_000], 300).map((x) => x.t / 10_000), [10, 11]); // between two readings
  assert.deepEqual(thin([], all, 300), []); assert.equal(thin([d[0]!], [5, 6], 300).length, 1);
});
