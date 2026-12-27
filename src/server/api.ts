import type { FastifyInstance } from 'fastify';
import { config } from './config.ts';
import { encrypt, hashPassword, sha256 } from './crypto.ts';
import { sql } from './db.ts';
import { openStream, subscribe } from './events.ts';
import { gridInput, gridMeter, gridStatus, loadGrids, readingInput } from './grid.ts';
import { bad, date, Failure, id, missing, opt, str } from './http.ts';
import { assertPublicHost, IDENTITY, linkOf, reloadCharger } from './ocpp/gateway.ts';
import { flushLogs } from './ocpp/log.ts';
import { CallError, NoAnswer } from './ocpp/peer.ts';
import { closeSession, type Correction, correct, priceSession, review, type Session } from './ocpp/sessions.ts';
import { validateTariff } from './tariff.ts';

type Dict = Record<string, any>;
type Req = { Body: Dict; Params: Dict; Querystring: Dict };

/** Everything the app may send to a charger by hand. */
const COMMANDS = new Set(['CancelReservation', 'ChangeAvailability', 'ChangeConfiguration', 'ClearCache', 'ClearChargingProfile', 'DataTransfer', 'GetCompositeSchedule', 'GetConfiguration', 'GetDiagnostics', 'GetLocalListVersion', 'RemoteStartTransaction', 'RemoteStopTransaction', 'ReserveNow', 'Reset', 'SendLocalList', 'SetChargingProfile', 'TriggerMessage', 'UnlockConnector', 'UpdateFirmware']);

/** Characters of a message in the log list. Enough for all but the longest. */
const LOG_CUT = 3000;
const FORMS = new Set(['card', 'fob', 'sticker', 'wristband', 'phone', 'other']);
const imageVersion = sql`(select i.version from tag_images i where i.tag_id = t.id)`;

/** Whether a provider address leads to another server than before, or gives up encryption. */
function movedHost(before: string | null, after: string) {
  const [a, b] = [before, after].map((x) => { try { return new URL(x ?? ''); } catch { return null; } });
  return !a || !b || a.host !== b.host || (a.protocol === 'wss:' && b.protocol !== 'wss:');
}
/** Checks a base64 picture by its content, never by what the browser claims it is. */
function picture(v: unknown) {
  if (typeof v !== 'string' || v.length > 420_000) return bad('This picture is too large.');
  const data = Buffer.from(v, 'base64');
  const type = data.subarray(0, 3).toString('hex') === 'ffd8ff' ? 'image/jpeg' : data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' ? 'image/png'
    : data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP' ? 'image/webp' : bad('Use a JPEG, PNG or WebP picture.');
  return { type, data, version: sha256(v).slice(0, 12) };
}

export function apiRoutes(app: FastifyInstance) {
  const charger = async (userId: number, v: unknown) => (await sql`select * from chargers where id = ${id(v, 'Charger')} and user_id = ${userId}`)[0] ?? missing('Charger');
  const ownTariff = async (userId: number, v: unknown) => {
    if (v == null || v === '') return null;
    return (await sql`select id from tariffs where id = ${id(v, 'Tariff')} and user_id = ${userId}`)[0]?.id ?? missing('Tariff');
  };
  const unique = (message: string) => (e: any): never => { if (e.code === '23505') return bad(message); throw e; };

  // ---- chargers ----

  app.get('/api/overview', async (req) => {
    const u = req.user.id;
    const [chargers, connectors, sessions, pending] = await Promise.all([
      sql`select id, identity, name, password is not null has_password, provider_enabled, provider_url, provider_identity, provider_password is not null has_provider_password, tariff_id, grid_id, mask_local, config, vendor, model, serial, firmware, connected_at, last_seen_at, secure,
        (select count(*)::int from provider_queue q where q.charger_id = c.id) queued from chargers c where user_id = ${u} order by name, id`,
      sql`select k.charger_id, k.connector_id, k.status, k.error_code, k.info, k.updated_at from connectors k join chargers c on c.id = k.charger_id where c.user_id = ${u} order by k.connector_id`,
      sql<Session[]>`select s.*, t.form tag_form, ${imageVersion} tag_image from sessions s left join tags t on t.id = s.tag_id where s.user_id = ${u} and s.active order by s.started_at`,
      sql`select identity, attempts, last_at from pending_chargers where user_id = ${u} order by last_at desc`,
    ]);
    const active = await Promise.all(sessions.map(async (s) => ({ ...s, cost: await priceSession(s, new Date(), s.last_wh ?? s.meter_start) })));
    return {
      chargers: chargers.map((c) => ({ ...c, link: linkOf(c.id)?.status() ?? { online: false, provider: 'off' }, balance: c.grid_id ? gridStatus(c.grid_id)?.chargers[c.id] ?? null : null, connectors: connectors.filter((k) => k.charger_id === c.id) })),
      active, pending,
    };
  });

  const chargerInput = async (userId: number, b: any, old: any) => {
    const set: any = {
      name: str(b.name, 'Name', 1, 80), identity: str(b.identity, 'Charger ID', 1, 64), tariff_id: await ownTariff(userId, b.tariff_id),
      provider_enabled: b.provider_enabled === true, mask_local: b.mask_local !== false, provider_url: opt(b.provider_url, 'Provider address', 500), provider_identity: opt(b.provider_identity, 'Provider charger ID', 64),
    };
    if (!IDENTITY.test(set.identity) || set.identity.includes('/')) bad('The charger ID cannot contain spaces, slashes or accents.');
    if (typeof b.password === 'string') set.password = b.password ? await hashPassword(str(b.password, 'Charger password', 8, 100, false)) : null;
    if (typeof b.provider_password === 'string') set.provider_password = b.provider_password ? encrypt(str(b.provider_password, 'Provider password', 1, 200, false)) : null;
    // A saved password belongs to the server it was entered for, and to the encryption it was sent with.
    if (old?.provider_password && set.provider_password === undefined && set.provider_url && movedHost(old.provider_url, set.provider_url)) set.provider_password = null;
    // The provider password is lent to whoever connects as the charger.
    const open = set.password === undefined ? !old?.password : !set.password;
    if (open && set.provider_password) bad('Set a charger password first. Without one, anyone who knows the address of this charger could use your provider account.');
    if (set.password === null && old?.password && set.provider_password === undefined && old.provider_password) bad('Remove the provider password first. Without a charger password, anyone who knows the address of this charger could use your provider account.');
    if (set.provider_url) {
      let url: URL;
      try { url = new URL(set.provider_url); } catch { return bad('The provider address must start with ws:// or wss://.'); }
      if (!/^wss?:$/.test(url.protocol)) bad('The provider address must start with ws:// or wss://.');
      if (url.username || url.password) bad('Enter the provider password in its own field, not in the address.');
      try { assertPublicHost(url); } catch (e) { bad((e as Error).message + '.'); }
    } else if (set.provider_enabled) bad('Enter the provider address, or turn forwarding off.');
    if (old && !set.provider_enabled) await sql`delete from provider_queue where charger_id = ${old.id}`;
    return set;
  };
  app.post<Req>('/api/chargers', async (req) => {
    const [{ n }] = await sql`select count(*)::int n from chargers where user_id = ${req.user.id}` as any;
    if (n >= 50) bad('An account can have up to 50 chargers.');
    const set = await chargerInput(req.user.id, req.body ?? {}, null);
    const [c] = await sql`insert into chargers ${sql({ ...set, user_id: req.user.id })} returning id`.catch(unique('You already have a charger with this ID.'));
    await sql`delete from pending_chargers where user_id = ${req.user.id} and identity = ${set.identity}`;
    return { id: c!.id };
  });
  app.put<Req>('/api/chargers/:id', async (req) => {
    const c = await charger(req.user.id, req.params.id);
    await sql`update chargers set ${sql(await chargerInput(req.user.id, req.body ?? {}, c))} where id = ${c.id}`.catch(unique('You already have a charger with this ID.'));
    await reloadCharger(c.id);
    return { ok: true };
  });
  app.delete<Req>('/api/chargers/:id', async (req) => {
    const c = await charger(req.user.id, req.params.id);
    if ((await sql`select 1 from sessions where charger_id = ${c.id} and active limit 1`).length) bad('Stop or close the running session first.');
    await sql`delete from chargers where id = ${c.id}`;
    await reloadCharger(c.id);
    if (c.grid_id) await loadGrids();
    return { ok: true };
  });

  const live = (chargerId: number) => linkOf(chargerId) ?? bad('The charger is offline.');
  const ask = (chargerId: number, action: string, payload: unknown) => answered(live(chargerId).command(action, payload));
  const answered = async <T>(work: Promise<T>): Promise<T> => {
    try { return await work; } catch (e) {
      if (e instanceof CallError) throw new Failure(502, `The charger answered with an error: ${e.code}${e.message && e.message !== e.code ? ` (${e.message})` : ''}.`);
      if (e instanceof NoAnswer) throw new Failure(504, `${e.message}.`);
      throw e;
    }
  };
  app.post<Req>('/api/chargers/:id/start', async (req) => {
    const c = await charger(req.user.id, req.params.id), b = req.body ?? {};
    const [tag] = await sql`select * from tags where id = ${id(b.tag_id, 'Tag')} and user_id = ${req.user.id}`;
    if (!tag) missing('Tag');
    if (b.route !== undefined && b.route !== 'local' && b.route !== 'provider') bad('Unknown route.');
    const r = await live(c.id).startWithTag(tag as any, id(b.connector_id ?? 1, 'Connector'), b.route ?? tag!.route);
    if (!r.ok) throw new Failure(409, r.message);
    return r;
  });
  app.post<Req>('/api/chargers/:id/command', async (req) => {
    const c = await charger(req.user.id, req.params.id), action = str(req.body?.action, 'Action', 1, 50), payload = req.body?.payload ?? {};
    if (!COMMANDS.has(action)) bad('This is not an OCPP 1.6 command.');
    if (typeof payload !== 'object' || Array.isArray(payload)) bad('The payload must be a JSON object.');
    if (JSON.stringify(payload).length > 100_000) bad('The payload is too large.');
    return { response: await ask(c.id, action, payload) };
  });

  app.post<Req>('/api/chargers/:id/discover', async (req) => {
    await answered(live((await charger(req.user.id, req.params.id)).id).discover());
    return { ok: true };
  });
  app.post<Req>('/api/chargers/:id/config', async (req) => {
    const c = await charger(req.user.id, req.params.id), b = req.body ?? {};
    if (typeof b.value !== 'string' || b.value.length > 500) bad('Enter a value.');
    const r = await answered(live(c.id).configure(str(b.key, 'Setting', 1, 50), b.value));
    if (r.status === 'NotSupported') throw new Failure(409, 'The charger does not know this setting.');
    if (r.status !== 'Accepted' && r.status !== 'RebootRequired') throw new Failure(409, 'The charger refused this value.');
    return r;
  });
  app.post<Req>('/api/chargers/:id/connectors/:n/limits', async (req) => {
    const c = await charger(req.user.id, req.params.id), b = req.body ?? {}, change: any = {};
    if (b.limit_a !== undefined) change.limit_a = b.limit_a === null ? null : Number.isInteger(b.limit_a) && b.limit_a >= 6 && b.limit_a <= 80 ? b.limit_a : bad('The limit must be between 6 and 80 A.');
    if (b.phases !== undefined) change.phases = b.phases === 1 || b.phases === 3 ? b.phases : bad('Choose one or three phases.');
    if (b.paused === true) change.paused = true;
    if (b.paused !== undefined && typeof b.paused !== 'boolean') bad('Pause with true and resume with false.');
    if (b.paused !== undefined && Object.keys(change).some((k) => k !== 'paused')) bad('Send a pause or a resume on its own, without a limit or phases.');
    if (change.limit_a === null && change.phases) bad('Remove the limits, or choose phases, not both at once.');
    const l = live(c.id), n = id(req.params.n, 'Connector');
    if (b.paused === false) {
      const { refused, ...done } = await answered(l.resume(n));
      if (refused) throw new Failure(409, refused);
      return { ok: true, ...done };
    }
    if (!Object.keys(change).length) bad('Nothing to change.');
    const { refused, ...done } = await answered(l.setLimits(n, change));
    if (refused) throw new Failure(409, refused);
    return { ok: true, ...done };
  });
  app.post<Req>('/api/chargers/:id/read-tag', async (req) => {
    const c = await charger(req.user.id, req.params.id), l = live(c.id), seconds = req.body?.cancel === true ? 0 : 60;
    if (!l.online) bad('The charger is offline.');
    l.readTag(seconds);
    return { seconds };
  });

  // ---- tags ----

  app.get('/api/tags', async (req) => ({
    tags: await sql`select t.*, ${imageVersion} image, (select count(*)::int from sessions s where s.tag_id = t.id) sessions, (select coalesce(sum(energy_wh), 0) from sessions s where s.tag_id = t.id) energy_wh from tags t where user_id = ${req.user.id} order by name, id`,
    seen: await sql`select s.uid, s.last_at, s.taps, s.result, c.name charger from seen_tags s left join chargers c on c.id = s.charger_id
      where s.user_id = ${req.user.id} and not exists (select 1 from tags t where t.user_id = s.user_id and upper(t.uid) = s.uid) order by s.last_at desc limit 30`,
  }));
  const tagInput = async (userId: number, b: any) => {
    const uid = str(b.uid, 'Tag UID', 1, 20);
    if (!/^[\x21-\x7e]+$/.test(uid)) bad('The tag UID cannot contain spaces or accents.');
    if (b.route !== 'local' && b.route !== 'provider') bad('Choose who handles this tag.');
    if (b.form !== undefined && !FORMS.has(b.form)) bad('Unknown kind of tag.');
    return { uid, name: str(b.name, 'Name', 1, 80), form: b.form ?? 'card', route: b.route, enabled: b.enabled !== false, expires_at: date(b.expires_at, 'Expiry date'), tariff_id: await ownTariff(userId, b.tariff_id) };
  };
  // `picture`: a base64 image to save, null to remove it, absent to leave it as it is.
  const savePicture = async (tx: typeof sql, tagId: number, v: unknown) => {
    if (v === undefined) return;
    await tx`delete from tag_images where tag_id = ${tagId}`;
    if (v !== null) await tx`insert into tag_images ${tx({ tag_id: tagId, ...picture(v) })}`;
  };
  app.post<Req>('/api/tags', async (req) => {
    const b = req.body ?? {}, set = await tagInput(req.user.id, b);
    return sql.begin(async (tx) => {
      const [t] = await tx`insert into tags ${tx({ ...set, user_id: req.user.id })} returning id`;
      await savePicture(tx as any, t!.id, b.picture);
      return { id: t!.id };
    }).catch(unique('You already saved a tag with this UID.'));
  });
  app.get<Req>('/api/tags/:id/picture', async (req, reply) => {
    const [i] = await sql`select i.type, i.data from tag_images i join tags t on t.id = i.tag_id where t.id = ${id(req.params.id, 'Tag')} and t.user_id = ${req.user.id}`;
    if (!i) missing('Picture');
    return reply.header('cache-control', 'private, max-age=31536000, immutable').type(i!.type).send(i!.data);
  });
  app.put<Req>('/api/tags/:id', async (req) => {
    const b = req.body ?? {}, set = await tagInput(req.user.id, b), tagId = id(req.params.id, 'Tag');
    return sql.begin(async (tx) => {
      const r = await tx`update tags set ${tx(set)} where id = ${tagId} and user_id = ${req.user.id}`;
      if (!r.count) missing('Tag');
      await savePicture(tx as any, tagId, b.picture);
      return { ok: true };
    }).catch(unique('You already saved a tag with this UID.'));
  });
  app.delete<Req>('/api/tags/:id', async (req) => ((await sql`delete from tags where id = ${id(req.params.id, 'Tag')} and user_id = ${req.user.id}`).count ? { ok: true } : missing('Tag')));

  // ---- tariffs ----

  const tariffInput = (b: any) => {
    let data;
    try { data = validateTariff(b.data); } catch (e) { return bad((e as Error).message + '.'); }
    return { name: str(b.name, 'Name', 1, 80), data: sql.json(data as any) };
  };
  app.get('/api/tariffs', async (req) => sql`select id, name, data from tariffs where user_id = ${req.user.id} order by name, id`);
  app.post<Req>('/api/tariffs', async (req) => ({ id: (await sql`insert into tariffs ${sql({ ...tariffInput(req.body ?? {}), user_id: req.user.id } as any)} returning id`)[0]!.id }));
  app.put<Req>('/api/tariffs/:id', async (req) => ((await sql`update tariffs set ${sql(tariffInput(req.body ?? {}) as any)} where id = ${id(req.params.id, 'Tariff')} and user_id = ${req.user.id}`).count ? { ok: true } : missing('Tariff')));
  app.delete<Req>('/api/tariffs/:id', async (req) => ((await sql`delete from tariffs where id = ${id(req.params.id, 'Tariff')} and user_id = ${req.user.id}`).count ? { ok: true } : missing('Tariff')));

  // ---- grids ----

  app.get('/api/grids', async (req) => {
    const [grids, chargers] = await Promise.all([sql`select id, name, timezone, enabled, rules, peak_w, peak_month from grids where user_id = ${req.user.id} order by name, id`,
      sql`select id, name, grid_id, grid_share share, grid_max_a max_a, grid_phases phases, grid_phase phase, balanced from chargers where user_id = ${req.user.id} order by name, id`]);
    return grids.map((g) => { const now = gridStatus(g.id); return { ...g, reading: now?.reading ?? null, chargers: chargers.filter((c) => c.grid_id === g.id).map(({ grid_id, ...c }) => ({ ...c, online: linkOf(c.id)?.online ?? false, now: now?.chargers[c.id] ?? null })) }; });
  });
  const saveGrid = async (userId: number, gridId: number | null, b: any) => {
    const { set, chargers } = gridInput(b);
    const saved = await sql.begin(async (tx) => {
      const row = { ...set, rules: tx.json(set.rules) }, [g] = gridId ? await tx`update grids set ${tx(row as any)} where id = ${gridId} and user_id = ${userId} returning id` : await tx`insert into grids ${tx({ ...row, user_id: userId } as any)} returning id`;
      if (!g) return missing('Grid');
      await tx`update chargers set grid_id = null where grid_id = ${g.id} and id <> all(${chargers.map((c: any) => c.id)}::bigint[])`;
      for (const { id: chargerId, ...c } of chargers) if (!(await tx`update chargers set ${tx({ ...c, grid_id: g.id })} where id = ${chargerId} and user_id = ${userId}`).count) missing('Charger');
      return g.id as number;
    });
    await loadGrids();
    return saved;
  };
  app.post<Req>('/api/grids', async (req) => {
    const [{ n }] = await sql`select count(*)::int n from grids where user_id = ${req.user.id}` as any;
    if (n >= 20) bad('An account can have up to 20 grids.');
    return { id: await saveGrid(req.user.id, null, req.body ?? {}) };
  });
  app.put<Req>('/api/grids/:id', async (req) => { await saveGrid(req.user.id, id(req.params.id, 'Grid'), req.body ?? {}); return { ok: true }; });
  app.delete<Req>('/api/grids/:id', async (req) => {
    if (!(await sql`delete from grids where id = ${id(req.params.id, 'Grid')} and user_id = ${req.user.id}`).count) missing('Grid');
    await loadGrids();
    return { ok: true };
  });
  /** What the meter of a home reads now. Send it every few seconds. */
  app.post<Req>('/api/grids/:id/meter', async (req) => {
    const [g] = await sql`select id from grids where id = ${id(req.params.id, 'Grid')} and user_id = ${req.user.id}`;
    if (!g) missing('Grid');
    return { ok: true, used: gridMeter(g!.id, readingInput(req.body ?? {})) };
  });

  // ---- sessions ----

  app.get<Req>('/api/sessions', async (req) => {
    const q = req.query, from = date(q.from, 'Start date'), to = date(q.to, 'End date');
    const where = sql`user_id = ${req.user.id}
      ${from ? sql`and started_at >= ${from}` : sql``} ${to ? sql`and started_at < ${to}` : sql``}
      ${q.charger ? sql`and charger_id = ${id(q.charger, 'Charger')}` : sql``} ${q.tag ? sql`and tag_id = ${id(q.tag, 'Tag')}` : sql``}
      ${q.uid ? sql`and upper(id_tag) = ${String(q.uid).toUpperCase()}` : sql``}
      ${q.route === 'local' || q.route === 'provider' ? sql`and route = ${q.route}` : sql``}
      ${q.status === 'active' ? sql`and active` : q.status === 'done' ? sql`and not active` : q.status === 'review' ? sql`and review <> '{}'` : sql``}`;
    const limit = Math.min(10_000, Math.max(1, Number(q.limit) || 50)), offset = Math.max(0, Math.trunc(Number(q.offset) || 0));
    const [rows, totals] = await Promise.all([
      sql`select id, charger_id, charger_name, charger_identity, connector_id, tag_id, tag_name, id_tag, route, source, tx_id, provider_tx_id, auth_status, active, started_at, stopped_at, meter_start, meter_stop, sample_count,
        coalesce(energy_wh, last_wh - meter_start) energy_wh, stop_reason, review, cost, cost_total from sessions where ${where} order by started_at desc, id desc limit ${limit} offset ${offset}`,
      sql`select count(*)::int count, coalesce(sum(coalesce(energy_wh, last_wh - meter_start)), 0) energy_wh, sum(cost_total) cost_total from sessions where ${where}`,
    ]);
    return { sessions: rows, totals: totals[0] };
  });
  const session = async (userId: number, v: unknown) => (await sql<Session[]>`select * from sessions where id = ${id(v, 'Session')} and user_id = ${userId}`)[0] ?? missing('Session');
  app.get<Req>('/api/sessions/:id', async (req) => {
    const s = await session(req.user.id, req.params.id);
    if (s.active) s.cost = await priceSession(s, new Date(), s.last_wh ?? s.meter_start);
    return { ...s, charger_online: Boolean(s.charger_id && linkOf(s.charger_id)?.online) };
  });
  /** The readings after number `after`, as compact rows. The browser keeps what it has and asks only for what it misses. */
  app.get<Req>('/api/sessions/:id/readings', async (req) => {
    const s = await session(req.user.id, req.params.id), after = Math.min(2e9, Math.max(0, Math.trunc(Number(req.query.after)) || 0));
    const rows = await sql`select n, round(extract(epoch from ts) * 1000)::float8 t, wh, power_w, soc, status, offered_a, currents, powers, volts, flag from samples where session_id = ${s.id} and n > ${after} order by n limit 5000`;
    return { count: s.sample_count, readings: rows.map((x) => [x.n, x.t, x.wh, x.power_w, x.soc, x.status, x.offered_a, x.currents, x.powers, x.volts, x.flag]) };
  });
  app.post<Req>('/api/sessions/:id/stop', async (req) => {
    const s = await session(req.user.id, req.params.id);
    if (!s.active || !s.charger_id) bad('This session has already ended.');
    const r = await ask(s.charger_id!, 'RemoteStopTransaction', { transactionId: s.tx_id });
    if (r.status !== 'Accepted') throw new Failure(409, 'The charger refused to stop this session.');
    return { ok: true };
  });
  app.post<Req>('/api/sessions/:id/close', async (req) => {
    const s = await session(req.user.id, req.params.id);
    if (!s.active) bad('This session has already ended.');
    await closeSession(s, { meterStop: null, at: null, reason: null, review: ['missing-stop', 'closed-by-hand'] });
    return { ok: true };
  });

  /** Corrects an ended session, or confirms it as it is. With `preview` it only tells what would come out. */
  app.post<Req>('/api/sessions/:id/review', async (req) => {
    const s = await session(req.user.id, req.params.id), b = req.body ?? {}, c: Correction = {};
    if (s.active) bad('This session is still running. Review it when it has ended.');
    if (b.remove !== undefined) {
      if (!Array.isArray(b.remove) || b.remove.length > 100_000 || !b.remove.every((n: unknown) => Number.isInteger(n) && (n as number) > 0 && (n as number) < 2 ** 31)) bad('The readings to leave out must be a list of their numbers.');
      c.remove = b.remove;
    }
    for (const [k, what] of [['meter_start', 'The meter value at the start'], ['meter_stop', 'The meter value at the end']] as const) {
      if (b[k] === undefined) continue;
      if (typeof b[k] !== 'number' || !(b[k] >= 0 && b[k] <= 1e10)) bad(`${what} must be a number of Wh.`);
      c[k] = b[k];
    }
    if ((c.meter_stop ?? s.meter_stop ?? 0) < (c.meter_start ?? s.meter_start)) bad('The meter value at the end cannot be below the one at the start.');
    if (b.preview === true) return correct(s, c);
    await review(s, c);
    return { ok: true };
  });

  // ---- logs ----

  app.get<Req>('/api/logs', async (req) => {
    const q = req.query, before = date(q.before, 'Date'), limit = Math.min(500, Math.max(1, Number(q.limit) || 100));
    await flushLogs();
    const where = sql`user_id = ${req.user.id} ${q.charger ? sql`and charger_id = ${id(q.charger, 'Charger')}` : sql``}
      ${before ? sql`and ts < ${before}` : sql``} ${q.action ? sql`and action = ${String(q.action)}` : sql``}
      ${q.peer === 'charger' || q.peer === 'provider' ? sql`and peer = ${q.peer}` : sql``}
      ${q.text ? sql`and strpos(lower(payload), ${String(q.text).toLowerCase()}) > 0` : sql``}`;
    const from = (t: string) => sql`(select ts, charger_id, peer, dir, kind, action, msg_id, left(payload, ${LOG_CUT}) payload, length(payload) > ${LOG_CUT} cut, id from ${sql(t)} where ${where} order by ts desc, id desc limit ${limit})`;
    return q.heartbeats === '1' ? sql`select * from (${from('ocpp_log')} union all ${from('heartbeat_log')}) x order by ts desc, id desc limit ${limit}` : from('ocpp_log');
  });

  /** One message in full, because the list cuts long ones. */
  app.get<Req>('/api/logs/:id', async (req) => {
    const n = id(req.params.id, 'Message'), ts = date(req.query.ts, 'Date') ?? bad('The time of the message is missing.');
    const from = (t: string) => sql`select payload from ${sql(t)} where user_id = ${req.user.id} and ts = ${ts} and id = ${n}`;
    return (await sql`${from('ocpp_log')} union all ${from('heartbeat_log')}`)[0] ?? missing('Message');
  });

  app.get('/api/events', (req, reply) => {
    const u = req.user.id, raw = reply.raw;
    if (raw.destroyed) return reply.hijack(); // gone before we got here
    const release = openStream(u, req.sessionHash, () => finish()) ?? (() => { throw new Failure(429, 'Too many open windows.'); })();
    reply.hijack();
    raw.on('error', () => {});
    raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
    raw.write(': connected\n\n');
    const stop = subscribe(u, (e) => { if (raw.writableLength < 1_000_000) raw.write(`data: ${JSON.stringify(e)}\n\n`); });
    const beat = setInterval(() => raw.write(': \n\n'), 25_000);
    let open = true;
    const done = () => { if (!open) return; open = false; stop(); clearInterval(beat); clearTimeout(end); release(); };
    // Ends now and then so that a signed-out or removed user does not keep listening.
    // Nothing may be written after the end, and a slow reader may take a while to close.
    const finish = () => { done(); raw.end(); setTimeout(() => raw.destroy(), 10_000).unref(); };
    const end = setTimeout(finish, config.streamMs);
    raw.on('close', done);
  });
}
