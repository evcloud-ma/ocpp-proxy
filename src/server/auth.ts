import type { FastifyInstance, FastifyRequest } from 'fastify';
import QRCode from 'qrcode';
import { randomBytes } from 'node:crypto';
import { config } from './config.ts';
import { checkTotp, decrypt, encrypt, hashPassword, newTotpSecret, sha256, token, verifyPassword } from './crypto.ts';
import { sql } from './db.ts';
import { endStreams } from './events.ts';
import { sendMail } from './mail.ts';
import { NOTIFICATIONS } from './notify.ts';
import { SLUG } from './ocpp/gateway.ts';
import { bad, Failure, id, Limiter, missing, str } from './http.ts';

export interface User { id: number; username: string; email: string; slug: string; password: string; totp_secret: string | null; totp_enabled: boolean; totp_last_step: number; recovery: string[]; timezone: string; notify: Record<string, boolean>; report_header: string; report_notes: string }
declare module 'fastify' { interface FastifyRequest { user: User; sessionHash: string } }

const secure = config.publicUrl.startsWith('https://');
const COOKIE = secure ? '__Host-session' : 'session';
const DAYS = 30;
const setCookie = (value: string, age: number) => `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? '; Secure' : ''}`;
const ip = (r: FastifyRequest) => String(r.headers['x-real-ip'] ?? r.ip);

const attempts = new Limiter();
const limit = (key: string, max: number, seconds: number) => attempts.take(key, max, seconds) ?? (() => { throw new Failure(429, 'Too many attempts. Try again in a few minutes.'); })();

export const checkPassword = (v: unknown) => { const p = str(v, 'Password', 1, 200, false); if (p.length < 10) bad('The password needs at least 10 characters.'); return p; };
const checkEmail = (v: unknown) => { const e = str(v, 'Email', 3, 200).toLowerCase(); return /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/.test(e) ? e : bad('This email address does not look right.'); };
export const checkTimezone = (v: unknown) => { const z = str(v, 'Time zone', 1, 60); try { new Intl.DateTimeFormat('en', { timeZone: z }); return z; } catch { return bad('Unknown time zone.'); } };
/** Checked when there is no such account, so that the answer takes as long. */
const dummy = `${randomBytes(16).toString('base64url')}.${randomBytes(32).toString('base64url')}`;

/** The API key of a request. Anything sent this way is judged by the key alone, never by a cookie next to it. */
export const bearer = (req: FastifyRequest) => (req.headers.authorization === undefined ? null : /^Bearer +(\S+)$/i.exec(req.headers.authorization.trim())?.[1] ?? '');

/** The user behind an API key. A key does everything the pages do, except managing the account itself. */
export async function findKeyUser(req: FastifyRequest, key: string) {
  const [u] = await sql<(User & { key_id: number; stale: boolean })[]>`select u.*, k.id key_id, coalesce(k.last_used_at < now() - interval '1 minute', true) stale from api_keys k join users u on u.id = k.user_id where k.token_hash = ${sha256(key)}`;
  if (!u) throw new Failure(401, 'This API key is not valid.');
  if (u.stale) await sql`update api_keys set last_used_at = now() where id = ${u.key_id}`;
  const route = req.routeOptions.url ?? '';
  if (route.startsWith('/api/auth/') || (route.startsWith('/api/me') && !(route === '/api/me' && req.method === 'GET'))) throw new Failure(403, 'An API key cannot change the account. Sign in to the app for this.');
  req.sessionHash = `key:${u.key_id}`;
  return u;
}

export async function findUser(req: FastifyRequest) {
  const key = bearer(req);
  if (key !== null) return findKeyUser(req, key);
  const cookie = (req.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1);
  if (!cookie) return null;
  const hash = sha256(cookie);
  const [u] = await sql<User[]>`select u.* from auth_sessions s join users u on u.id = s.user_id where s.token_hash = ${hash} and s.expires_at > now()`;
  if (u) req.sessionHash = hash;
  return u ?? null;
}
async function openSession(userId: number) {
  const t = token();
  await sql`insert into auth_sessions (token_hash, user_id, expires_at) values (${sha256(t)}, ${userId}, now() + make_interval(days => ${DAYS}))`;
  return setCookie(t, DAYS * 86400);
}
export const publicUser = (u: User) => ({ username: u.username, email: u.email, slug: u.slug, timezone: u.timezone, totp: u.totp_enabled, recoveryLeft: u.recovery.length, notify: { ...NOTIFICATIONS, ...u.notify }, report: { header: u.report_header, notes: u.report_notes }, wsUrl: config.publicUrl.replace(/^http/, 'ws') + `/ws/${u.slug}/` });

/** Wrong codes per account. Whoever gets here knows the password, so the wait is long and grows, and the owner is told. */
const wrongCodes = new Map<number, { n: number; strikes: number; until: number }>();
const WAITS = [15, 60, 240, 1440].map((m) => m * 60_000);
/** Accepts a TOTP code or an unused recovery code, and burns it. */
async function secondFactor(u: User, code: string) {
  const w = wrongCodes.get(u.id) ?? { n: 0, strikes: 0, until: 0 };
  wrongCodes.set(u.id, w);
  // Recovery codes are too long to guess, so they still work during the wait.
  if (/^\s*[\d\s]*$/.test(code) && w.until > Date.now()) throw new Failure(429, 'Too many wrong codes. Wait before you try again, or use a recovery code.');
  w.n++; // counted before the check, so that a burst cannot slip through
  if (await checkSecondFactor(u, code)) { wrongCodes.delete(u.id); return true; }
  if (w.n >= 5) {
    w.until = Date.now() + WAITS[Math.min(w.strikes++, WAITS.length - 1)]!; w.n = 0;
    void sendMail(u.email, { subject: 'Wrong two-factor codes for your account', lines: [`Hello ${u.username},`, 'Someone entered the right password for your account and then several wrong two-factor codes.', 'If this was not you, choose a new password now. Codes from your app are refused for a while; your recovery codes still work.'], link: { label: 'Open the app', url: `${config.publicUrl}/app/account` } });
  }
  return false;
}
async function checkSecondFactor(u: User, code: string) {
  let secret: string | null = null;
  // After a restore with another APP_SECRET it cannot be read any more. Recovery codes must work all the more then.
  try { secret = decrypt(u.totp_secret!); } catch { console.error(`The two-factor secret of account ${u.id} cannot be read: APP_SECRET is not the one it was saved with`); }
  const step = secret === null ? null : checkTotp(secret, code, u.totp_last_step);
  if (step !== null) {
    const r = await sql`update users set totp_last_step = ${step} where id = ${u.id} and totp_last_step < ${step}`;
    return r.count === 1;
  }
  const hash = sha256(code.toLowerCase().replace(/[^a-z0-9]/g, ''));
  const r = await sql`update users set recovery = recovery - ${hash}::text where id = ${u.id} and recovery ? ${hash}`;
  return r.count === 1;
}

export function publicAuthRoutes(app: FastifyInstance) {
  app.post<{ Body: Record<string, any> }>('/api/auth/register', async (req, reply) => {
    limit(`reg|${ip(req)}`, 20, 600);
    const b = req.body ?? {};
    const username = str(b.username, 'Username', 3, 40);
    if (!/^[\w.-]+$/.test(username)) bad('Usernames can use letters, digits, dots, dashes and underscores.');
    const email = checkEmail(b.email), slug = str(b.slug, 'Charger address name', 3, 32).toLowerCase(), password = checkPassword(b.password), timezone = checkTimezone(b.timezone ?? 'Europe/Paris');
    if (!SLUG.test(slug)) bad('The charger address name can use lowercase letters, digits and dashes.');
    const invite = sha256(str(b.invite, 'Invite code', 1, 200));
    const hash = await hashPassword(password);
    try {
      const id = await sql.begin(async (tx) => {
        const used = await tx`update invites set used_at = now() where token_hash = ${invite} and used_at is null and expires_at > now()`;
        if (used.count !== 1) bad('This invite code is not valid. It may have been used or have expired.');
        const [u] = await tx`insert into users ${tx({ username, email, slug, password: hash, timezone })} returning id`;
        await tx`update invites set used_by = ${u!.id} where token_hash = ${invite}`;
        return u!.id as number;
      });
      reply.header('set-cookie', await openSession(id));
      return { ok: true };
    } catch (e: any) {
      if (e.code !== '23505') throw e;
      return bad(e.constraint_name?.includes('slug') ? 'This charger address name is taken.' : 'This username or email is already registered.');
    }
  });

  app.post<{ Body: Record<string, any> }>('/api/auth/login', async (req, reply) => {
    const b = req.body ?? {}, name = str(b.username, 'Username', 1, 200).toLowerCase(), password = str(b.password, 'Password', 1, 200, false);
    const undo = [limit(`login|${ip(req)}`, 30, 900), limit(`login|${name}`, 15, 900)], notWrong = () => { for (const f of undo) f(); };
    const failed = (m: string): never => { throw new Failure(401, m); };
    const [u] = await sql<User[]>`select * from users where lower(username) = ${name} or lower(email) = ${name}`;
    const good = await verifyPassword(password, u?.password ?? dummy).catch((e) => { notWrong(); throw e; });
    if (!u || !good) return failed('Wrong username or password.');
    if (u.totp_enabled) {
      if (!b.code) { notWrong(); return { totp: true }; }
      if (!(await secondFactor(u, str(b.code, 'Code', 1, 40)))) return failed('This code is not valid.');
    }
    notWrong();
    reply.header('set-cookie', await openSession(u.id));
    return { ok: true };
  });

  app.post<{ Body: Record<string, any> }>('/api/auth/forgot', async (req) => {
    limit(`forgot|${ip(req)}`, 10, 900);
    const email = str(req.body?.email, 'Email', 1, 200).toLowerCase();
    limit(`forgot|${email}`, 3, 900);
    const [u] = await sql<User[]>`select * from users where lower(email) = ${email}`;
    if (u) {
      const t = token();
      await sql`delete from password_resets where user_id = ${u.id}`;
      await sql`insert into password_resets values (${sha256(t)}, ${u.id}, now() + interval '1 hour')`;
      void sendMail(u.email, { subject: 'Reset your password', lines: [`Hello ${u.username},`, 'Use the button below to choose a new password. The link works once, for one hour.', 'If you did not ask for this, you can ignore this email.'], link: { label: 'Choose a new password', url: `${config.publicUrl}/app/reset?token=${t}` } });
    }
    return { ok: true };
  });

  app.post<{ Body: Record<string, any> }>('/api/auth/reset', async (req) => {
    limit(`reset|${ip(req)}`, 20, 900);
    const hash = await hashPassword(checkPassword(req.body?.password));
    const [r] = await sql`delete from password_resets where token_hash = ${sha256(str(req.body?.token, 'Token', 1, 200))} and expires_at > now() returning user_id`;
    if (!r) bad('This link is not valid any more. Ask for a new one.');
    await sql`update users set password = ${hash} where id = ${r!.user_id}`;
    await sql`delete from auth_sessions where user_id = ${r!.user_id}`;
    if (req.body?.revoke_keys === true) await sql`delete from api_keys where user_id = ${r!.user_id}`;
    endStreams(r!.user_id, (who) => !who.startsWith('key:') || req.body?.revoke_keys === true);
    return { ok: true };
  });
}

export function accountRoutes(app: FastifyInstance) {
  const confirm = async (req: FastifyRequest, password: unknown) => {
    limit(`confirm|${req.user.id}`, 10, 900);
    if (!(await verifyPassword(str(password, 'Current password', 1, 200, false), req.user.password))) bad('The current password is wrong.');
  };
  app.get('/api/me', async (req) => publicUser(req.user));
  app.post('/api/auth/logout', async (req, reply) => {
    await sql`delete from auth_sessions where token_hash = ${req.sessionHash}`;
    endStreams(req.user.id, (who) => who === req.sessionHash);
    reply.header('set-cookie', setCookie('', 0));
    return { ok: true };
  });
  app.patch<{ Body: Record<string, any> }>('/api/me', async (req) => {
    const b = req.body ?? {}, set: any = {};
    if (b.timezone !== undefined) set.timezone = checkTimezone(b.timezone);
    if (b.notify !== undefined) set.notify = sql.json(Object.fromEntries(Object.keys(NOTIFICATIONS).filter((k) => typeof b.notify?.[k] === 'boolean').map((k) => [k, b.notify[k]])));
    if (b.report?.header !== undefined) set.report_header = str(b.report.header, 'The text at the top of the report', 0, 2000, false);
    if (b.report?.notes !== undefined) set.report_notes = str(b.report.notes, 'The text above the sessions', 0, 10_000, false);
    if (b.email !== undefined && checkEmail(b.email) !== req.user.email) { await confirm(req, b.password); set.email = checkEmail(b.email); }
    if (Object.keys(set).length) {
      try { await sql`update users set ${sql(set)} where id = ${req.user.id}`; } catch (e: any) { if (e.code === '23505') bad('This email is already registered.'); throw e; }
    }
    return publicUser((await sql<User[]>`select * from users where id = ${req.user.id}`)[0]!);
  });
  app.post<{ Body: Record<string, any> }>('/api/me/password', async (req) => {
    const keys = (Array.isArray(req.body?.revoke_keys) ? req.body.revoke_keys : []).slice(0, 50).map((k: unknown) => id(k, 'Key'));
    await confirm(req, req.body?.current);
    await sql`update users set password = ${await hashPassword(checkPassword(req.body?.password))} where id = ${req.user.id}`;
    await sql`delete from auth_sessions where user_id = ${req.user.id} and token_hash <> ${req.sessionHash}`;
    if (keys.length) await sql`delete from api_keys where user_id = ${req.user.id} and id in ${sql(keys)}`;
    endStreams(req.user.id, (who) => who !== req.sessionHash && (!who.startsWith('key:') || keys.includes(Number(who.slice(4)))));
    return { ok: true };
  });
  app.get('/api/me/keys', async (req) => sql`select id, name, hint, created_at, last_used_at from api_keys where user_id = ${req.user.id} order by id`);
  app.post<{ Body: Record<string, any> }>('/api/me/keys', async (req) => {
    const name = str(req.body?.name, 'Name', 1, 60), key = `ocpp_${token()}`;
    const [{ n }] = await sql`select count(*)::int n from api_keys where user_id = ${req.user.id}` as any;
    if (n >= 50) bad('You have 50 keys already. Delete one first.');
    await sql`insert into api_keys ${sql({ user_id: req.user.id, name, token_hash: sha256(key), hint: key.slice(-4) })}`;
    return { key }; // only its hash is kept
  });
  app.delete<{ Params: { id: string } }>('/api/me/keys/:id', async (req) => {
    const k = id(req.params.id, 'Key');
    if (!(await sql`delete from api_keys where id = ${k} and user_id = ${req.user.id}`).count) missing('Key');
    endStreams(req.user.id, (who) => who === `key:${k}`);
    return { ok: true };
  });
  app.post('/api/me/totp/setup', async (req) => {
    if (req.user.totp_enabled) bad('Two-factor authentication is already on.');
    const secret = newTotpSecret(), host = new URL(config.publicUrl).hostname;
    await sql`update users set totp_secret = ${encrypt(secret)}, totp_last_step = 0 where id = ${req.user.id}`;
    const uri = `otpauth://totp/${encodeURIComponent(`${host}:${req.user.username}`)}?secret=${secret}&issuer=${encodeURIComponent(host)}`;
    return { secret, qr: await QRCode.toDataURL(uri, { margin: 1, width: 220 }) };
  });
  app.post<{ Body: Record<string, any> }>('/api/me/totp/enable', async (req) => {
    limit(`totp|${req.user.id}`, 10, 900);
    if (req.user.totp_enabled || !req.user.totp_secret) bad('Start the setup again.');
    await confirm(req, req.body?.password); // or anyone at an open screen could lock the owner out
    const step = checkTotp(decrypt(req.user.totp_secret!), str(req.body?.code, 'Code', 1, 20), 0);
    if (step === null) bad('This code is not valid. Check the clock of your phone.');
    const codes = Array.from({ length: 10 }, () => randomBytes(5).toString('hex'));
    await sql`update users set totp_enabled = true, totp_last_step = ${step!}, recovery = ${sql.json(codes.map(sha256))} where id = ${req.user.id}`;
    return { recovery: codes.map((c) => `${c.slice(0, 5)}-${c.slice(5)}`) };
  });
  app.post<{ Body: Record<string, any> }>('/api/me/totp/disable', async (req) => {
    await confirm(req, req.body?.password);
    if (req.user.totp_enabled && !(await secondFactor(req.user, str(req.body?.code, 'Code', 1, 40)))) bad('This code is not valid.');
    await sql`update users set totp_enabled = false, totp_secret = null, recovery = '[]' where id = ${req.user.id}`;
    return { ok: true };
  });
}
