import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { config } from './config.ts';
import { Failure } from './http.ts';

const scryptAsync = promisify(scrypt) as (p: string, s: Buffer, n: number, o: object) => Promise<Buffer>;
// About 16 MB per hash: the server is small.
const COST = { N: 16384, r: 8, p: 5, maxmem: 64 * 1024 * 1024 };

/**
 * A hash takes a core for a moment and runs on the few threads that also read files and look up names. So only one runs at a
 * time for the pages and one for chargers, and when too many wait, the next is refused at once.
 */
function lane(max: number) {
  let last: Promise<unknown> = Promise.resolve(), waiting = 0;
  return (password: string, salt: Buffer): Promise<Buffer> => {
    if (waiting >= max) return Promise.reject(new Failure(429, 'The server is busy. Try again in a moment.'));
    waiting++;
    const run = last.then(() => scryptAsync(password.normalize('NFKC'), salt, 32, COST)).finally(() => { waiting--; });
    last = run.catch(() => {});
    return run;
  };
}
const pages = lane(30), chargers = lane(60);

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  return `${salt.toString('base64url')}.${(await pages(password, salt)).toString('base64url')}`;
}
export async function verifyPassword(password: string, stored: string, by: 'page' | 'charger' = 'page') {
  const [salt, hash] = stored.split('.');
  const got = await (by === 'charger' ? chargers : pages)(password, Buffer.from(salt!, 'base64url'));
  return timingSafeEqual(got, Buffer.from(hash!, 'base64url'));
}

export const token = (bytes = 32) => randomBytes(bytes).toString('base64url');
export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

const key = createHash('sha256').update('ocpp-proxy:' + config.appSecret).digest();
export function encrypt(text: string) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}
export function decrypt(data: string) {
  const b = Buffer.from(data, 'base64');
  const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function newTotpSecret() {
  return Array.from(randomBytes(32), (b) => B32[b & 31]).join('');
}
export function totpAt(secret: string, step: number) {
  let bits = 0, value = 0;
  const bytes: number[] = [];
  for (const ch of secret) {
    value = (value << 5) | B32.indexOf(ch); bits += 5;
    if (bits >= 8) { bits -= 8; bytes.push((value >>> bits) & 255); value &= (1 << bits) - 1; }
  }
  const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', Buffer.from(bytes)).update(counter).digest();
  const o = h[19]! & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
/** Returns the matched time step, or null. A step may only be used once. */
export function checkTotp(secret: string, code: string, lastStep: number, now = Date.now()): number | null {
  const clean = code.replace(/\s/g, '');
  if (!/^\d{6}$/.test(clean)) return null;
  const step = Math.floor(now / 30_000);
  for (const s of [step, step - 1, step + 1]) {
    if (s > lastStep && timingSafeEqual(Buffer.from(totpAt(secret, s)), Buffer.from(clean))) return s;
  }
  return null;
}
