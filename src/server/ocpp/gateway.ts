import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { BlockList, isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns';
import { WebSocket, WebSocketServer } from 'ws';
import { config } from '../config.ts';
import { decrypt, encrypt, hashPassword, verifyPassword } from '../crypto.ts';
import { sql } from '../db.ts';
import { emit } from '../events.ts';
import { Failure, Limiter } from '../http.ts';
import { notify } from '../notify.ts';
import { logFrame } from './log.ts';
import { meterWh, parseTime, readMeterValues } from './meter.ts';
import { type Answer, CallError, NoAnswer, Peer } from './peer.ts';
import { addSample, push, addReadings, closeSession, startMail, type Session } from './sessions.ts';

const PROTOCOL = 'ocpp1.6';
const LOCAL_TX_MIN = 1_500_000_000;
/** Unanswered messages in a row after which the provider counts as down. */
const MAX_SILENT = 3;

export interface ChargerRow {
  id: number; user_id: number; identity: string; name: string; password: string | null;
  provider_enabled: boolean; provider_url: string | null; provider_identity: string | null; provider_password: string | null;
  tariff_id: number | null; last_boot: any; mask_local: boolean; config: ChargerConfig | null;
  /** 'unseen' when the provider has not heard the last boot, 'Pending' or 'Rejected' when it did not accept it. */
  provider_boot: string | null;
  last_seen_at: Date | null;
  /** How load balancing limits this charger now. */
  balanced: 'max' | 'session' | null;
}
/** What the charger told about itself: its settings, and which commands it turned out to support. */
export interface ChargerConfig { at: string; firmware: string | null; keys: { key: string; value: string | null; readonly: boolean }[]; supports: Record<string, boolean> }

/** This app's own profiles in the charger, by number: the lasting limit, the limit of the running session, and its pause. */
const PROFILES = { lasting: 7_000_001, session: 7_000_002, pause: 7_000_003, balance: 7_000_004 };
type Profile = keyof typeof PROFILES;
interface Tag { id: number; uid: string; name: string; route: 'local' | 'provider'; enabled: boolean; expires_at: Date | null; tariff_id: number | null }
interface PendingStart { idTag: string; connectorId: number | null; route: 'local' | 'provider'; source: 'app' | 'provider'; until: number }
interface Resolved { route: 'local' | 'provider'; status: string; tag: Tag | null; pending: PendingStart | null }

/** Answers that mean the provider will never take this message, however often it is sent. */
const FINAL = /^(FormationViolation|FormatViolation|PropertyConstraintViolation|Occurr?enceConstraintViolation|TypeConstraintViolation|ProtocolError|NotImplemented|NotSupported)$/;
const same = (a: string, b: string) => a.toUpperCase() === b.toUpperCase();
const int = (v: unknown, d = 0) => { const n = Number(v); return Number.isFinite(n) ? Math.trunc(n) : d; };
/** The setting that holds the password a charger signs in with. */
const isLoginKey = (key: unknown) => typeof key === 'string' && key.toLowerCase() === 'authorizationkey';
const SECRET = /authorizationkey|password|secret/i;
/** States that say a connector is in use. Free and faulty connectors are always reported as they are. */
const IN_USE = new Set(['Preparing', 'Charging', 'SuspendedEV', 'SuspendedEVSE', 'Finishing']);
const text = (v: unknown, max = 255) => (v == null ? null : String(v).replaceAll('\u0000', '').slice(0, max));

/** The longest wait before a queued message is tried again. */
const MAX_WAIT = 3600_000;
/** The messages of one session stay in order. Those of others do not wait for them. */
const FIRST = sql`not exists (select 1 from provider_queue b where b.session_id = provider_queue.session_id and b.id < provider_queue.id)`;

/** Whether an answer shows that the charger knows a command. Null when it says nothing about that. */
function verdict(action: string, outcome: any): boolean | null {
  if (outcome instanceof CallError) return /^Not(Implemented|Supported)$/.test(outcome.code) ? false : null;
  if (outcome instanceof Error) return null;
  return !(outcome?.status === 'NotSupported' && /^(SetChargingProfile|UnlockConnector|SendLocalList)$/.test(action));
}

/** A charger and its provider connection. Lives as long as the process, across reconnects. */
export class Link {
  row: ChargerRow;
  peer: Peer | null = null;
  provider: Peer | null = null;
  providerState: 'off' | 'connecting' | 'connected' | 'down' = 'off';
  /** Set while the provider answers the BootNotification with Pending or Rejected. */
  providerRefused: string | null = null;
  providerError: string | null = null;
  private firstAttempt: Promise<void> = Promise.resolve();
  private retryTimer: NodeJS.Timeout | undefined;
  private bootTimer: NodeJS.Timeout | undefined;
  private syncTimer: NodeJS.Timeout | undefined;
  private retries = 0;
  /** Messages in a row that the provider left without an answer, also across its connections. */
  private silent = 0;
  private answeredAt = 0;
  /** Set from the moment the provider is connected until it heard a boot that it missed. Other messages wait for it. */
  private booting: { over: Promise<void>; end: () => void } | null = null;
  private spoke = false;
  /** Whether a boot from the charger is on its way to the provider, which makes a repeat pointless. */
  private bootComing = false;
  private chain: Promise<void> = Promise.resolve();
  private syncing: Promise<void> | null = null;
  private pendingStarts: PendingStart[] = [];
  private masked = new Set<number>();
  private reading: { until: number } | null = null;
  private saving: Promise<unknown> = Promise.resolve();
  private setupTimer: NodeJS.Timeout | undefined;
  private supports: Record<string, boolean>;
  private limiting: Promise<unknown> = Promise.resolve();
  private seenAt = 0;
  private alive = 0;
  private from = '';
  private since = 0;
  /** When the charger was last known to be connected, before this connection. Null if it never was. */
  private lastSeen: Date | null | undefined;

  constructor(row: ChargerRow) { this.row = row; this.supports = { ...row.config?.supports }; }

  get online() { return this.peer?.open ?? false; }
  private get usable() { return this.provider?.open === true && this.providerState === 'connected' && !this.providerRefused && !this.booting; }
  status() {
    return { online: this.online, provider: this.row.provider_enabled ? this.providerState : 'off', providerRefused: this.providerRefused, providerError: this.providerError };
  }
  private changed() { emit(this.row.user_id, { type: 'charger', id: this.row.id }); }

  // ---- connections ----

  async attach(ws: WebSocket, secure: boolean, from: string, seen: Date | null) {
    const old = this.peer, before = this.from;
    this.closeProvider();
    this.from = from;
    // A connection that broke off soon does not count: the charger may still have to hand in what happened before it.
    if (this.lastSeen === undefined) this.lastSeen = seen; else if (Date.now() - this.since > 600_000) this.lastSeen = new Date(this.alive);
    this.since = Date.now();
    if (old?.open) {
      logFrame({ user_id: this.row.user_id, charger_id: this.row.id, peer: 'charger', dir: 'in', kind: 'invalid', action: null, msg_id: null, payload: `Connection replaced: a new one from ${from} took the place of the one from ${before}` });
      // A charger that lost its line comes back while its old connection only looks open. If the old side still answers, there are two.
      if (from !== before) old.ws.once('close', (code) => {
        if (code !== 1006) notify(this.row.user_id, 'charger_replaced', { subject: `${this.row.name} was replaced by another connection`, lines: [`A connection from ${from} took the place of ${this.row.name}, while the one from ${before} still worked.`, 'If this was not you, someone else may know the address of this charger. Set a charger password in its settings here and in the charger.'] });
      });
      old.ws.close(1000, 'Replaced by a new connection'); setTimeout(() => old.ws.terminate(), 3000).unref();
    }
    const peer: Peer = new Peer(ws, {
      log: (dir, kind, action, id, payload) => logFrame({ user_id: this.row.user_id, charger_id: this.row.id, peer: 'charger', dir, kind, action, msg_id: id, payload }),
      call: (id, action, payload, raw) => {
        this.spoke = true;
        this.chain = this.chain.then(() => this.fromCharger(peer, id, action, payload, raw)).catch((e) => {
          console.error(`Charger ${this.row.id} ${action}:`, e);
          peer.error(id, 'InternalError', 'The message could not be processed');
        });
      },
    });
    this.peer = peer; this.spoke = false;
    this.alive = Date.now();
    const touch = () => { this.alive = Date.now(); this.touch(); };
    ws.on('message', touch); ws.on('pong', touch); ws.on('ping', touch);
    ws.on('error', () => {});
    const ping = setInterval(() => {
      if (peer.paused) this.alive = Date.now();
      if (Date.now() - this.alive > config.ocpp.deadMs) ws.terminate(); else if (ws.readyState === 1) ws.ping();
    }, config.ocpp.pingMs);
    ws.on('close', () => {
      clearInterval(ping);
      if (this.peer !== peer) return;
      this.peer = null; this.reading = null;
      clearTimeout(this.setupTimer);
      this.closeProvider();
      sql`update chargers set connected_at = null, last_seen_at = ${new Date(this.alive)} where id = ${this.row.id}`.catch(() => {});
      this.changed();
    });
    this.connectProvider();
    this.planSetup();
    this.changed();
    await sql`update chargers set connected_at = now(), last_seen_at = now(), offline_alerted = false, secure = ${secure} where id = ${this.row.id}`;
  }

  private touch() {
    if (Date.now() - this.seenAt < 15_000) return;
    this.seenAt = Date.now();
    sql`update chargers set last_seen_at = now(), offline_alerted = false where id = ${this.row.id}`.catch(() => {});
  }

  disconnect(code = 1000, reason = '') { this.peer?.ws.close(code, reason); }

  /** Applies changed settings without dropping the charger, unless its credentials changed. */
  reload(row: ChargerRow) {
    const b = this.row, moved = (['provider_enabled', 'provider_url', 'provider_identity', 'provider_password'] as const).some((k) => b[k] !== row[k]);
    const drop = b.password !== row.password || b.identity !== row.identity;
    this.row = { ...row, config: b.config ?? row.config, provider_boot: b.provider_boot, balanced: b.balanced };
    if (moved) this.noteBoot(row.provider_enabled && row.last_boot ? 'unseen' : null);
    if (drop) this.disconnect(1000, 'Settings changed');
    else if (moved && this.online) { this.closeProvider(); this.connectProvider(); }
    if (!drop && b.mask_local !== row.mask_local) void this.remask().catch((e) => console.error('Provider status:', e));
  }

  /** Kept across reconnects and restarts, because the provider's answer counts until the next boot. */
  private noteBoot(state: string | null) {
    if (this.row.provider_boot === state) return;
    this.row.provider_boot = state;
    const write = () => sql`update chargers set provider_boot = ${this.row.provider_boot} where id = ${this.row.id}`;
    this.saving = this.saving.then(write, write).catch((e) => console.error('Boot state:', e));
  }
  private bootOver() { this.booting?.end(); this.booting = null; }

  private closeProvider() {
    clearTimeout(this.retryTimer); clearTimeout(this.bootTimer); clearTimeout(this.syncTimer); this.bootOver();
    const p = this.provider;
    this.provider = null; this.providerState = 'off'; this.providerRefused = null; this.providerError = null; this.retries = 0; this.silent = 0;
    if (p) { p.ws.close(); setTimeout(() => p.ws.terminate(), 3000).unref(); }
  }

  private connectProvider() {
    if (!this.row.provider_enabled || !this.row.provider_url || !this.online) { this.firstAttempt = Promise.resolve(); return; }
    this.providerState = 'connecting';
    this.firstAttempt = new Promise((done) => {
      const fail = (message: string) => {
        if (this.provider !== peer) return done();
        // A connection on which nothing gets answered is no better than none.
        const wasUp = this.providerState === 'connected' && !this.silent;
        if (this.silent >= MAX_SILENT) message = 'It accepts the connection but does not answer';
        this.provider = null; this.providerState = 'down'; this.providerRefused = null; this.providerError = message;
        clearTimeout(this.bootTimer); clearTimeout(this.syncTimer); this.bootOver();
        done(); this.changed();
        if (this.retries === 3) notify(this.row.user_id, 'provider_down', { subject: `Provider unreachable for ${this.row.name}`, lines: [`The provider backend of ${this.row.name} cannot be reached: ${message}.`, 'Saved local tags still work. Other tags are refused until it is back.'] });
        const delay = Math.min(300_000, config.ocpp.providerRetryMs * 2 ** Math.min(this.retries++, 6)) * (0.8 + Math.random() * 0.4);
        this.retryTimer = setTimeout(() => this.connectProvider(), wasUp ? Math.min(delay, config.ocpp.providerRetryMs) : delay);
      };
      let ws: WebSocket;
      let peer: Peer | null = null;
      try {
        const id = this.row.provider_identity || this.row.identity;
        const url = new URL(this.row.provider_url!.replace(/\/+$/, '') + '/' + encodeURIComponent(id));
        assertPublicHost(url);
        ws = new WebSocket(url, [PROTOCOL], {
          handshakeTimeout: config.ocpp.providerConnectMs, maxPayload: 1024 * 1024, perMessageDeflate: false,
          lookup: safeLookup,
          ...(this.row.provider_password ? { auth: `${id}:${decrypt(this.row.provider_password)}` } : {}),
        });
      } catch (e) { fail((e as Error).message); return; }
      peer = new Peer(ws, {
        log: (dir, kind, action, id, payload) => logFrame({ user_id: this.row.user_id, charger_id: this.row.id, peer: 'provider', dir, kind, action, msg_id: id, payload }),
        call: (id, action, payload, raw) => void this.fromProvider(peer!, id, action, payload, raw).catch((e) => { console.error(e); peer!.error(id, 'InternalError', 'The message could not be processed'); }),
      });
      this.provider = peer;
      let error = 'Connection closed', heard = Date.now();
      const hear = () => { heard = Date.now(); };
      ws.on('message', hear); ws.on('pong', hear); ws.on('ping', hear);
      const ping = setInterval(() => {
        if (peer!.paused) hear();
        if (Date.now() - heard > config.ocpp.deadMs) ws.terminate(); else if (ws.readyState === 1) ws.ping();
      }, config.ocpp.pingMs);
      ws.on('error', (e) => { error = e.message; });
      ws.on('close', (code, reason) => { clearInterval(ping); fail(error !== 'Connection closed' ? error : `Connection closed (${code}${reason.length ? ' ' + reason : ''})`); });
      ws.on('open', () => {
        if (this.provider !== peer) return ws.close();
        this.providerState = 'connected'; this.providerError = null;
        if (!this.silent) this.retries = 0;
        const missed = this.bootComing ? null : this.row.provider_boot;
        if (missed) {
          this.providerRefused = missed === 'unseen' ? null : missed;
          let end!: () => void; this.booting = { over: new Promise((r) => { end = r; }), end };
        }
        done(); this.changed();
        if (missed && this.spoke) void this.replayBoot();
        // Give a freshly connected charger a moment to send its own BootNotification first.
        else if (missed) this.syncTimer = setTimeout(() => void this.replayBoot(), 2000);
        else this.syncTimer = setTimeout(() => void this.sync(), 2000);
      });
    });
  }

  /**
   * Every message to the provider. After one without an answer the next ones wait less, and after a few the
   * connection counts as down, so that a provider that only looks alive does not hold up the charger.
   */
  private async askProvider(action: string, payload: unknown, o: { raw?: string; id?: string } = {}): Promise<Answer> {
    const p = this.provider;
    if (!p) throw new NoAnswer('Provider not available');
    const timeout = Math.min(config.ocpp.providerTimeoutMs, this.silent ? 3000 : action === 'Heartbeat' || action === 'StatusNotification' ? 5000 : Infinity);
    const answered = () => { this.answeredAt = Date.now(); if (this.provider === p) this.silent = this.retries = 0; };
    try { const a = await p.call(action, payload, { timeout, ...o }); answered(); return a; } catch (e) {
      if (e instanceof CallError) answered();
      else if (e instanceof NoAnswer && e.late && this.provider === p && ++this.silent >= MAX_SILENT) p.ws.terminate();
      throw e;
    }
  }

  /** Repeats the last BootNotification when the provider has not seen or not yet accepted it. */
  private async replayBoot() {
    const p = this.provider;
    if (!p?.open || !this.row.last_boot) return this.bootOver();
    try {
      const a = await this.askProvider('BootNotification', this.row.last_boot);
      if (this.provider === p) this.bootAnswered(a.payload);
    } catch { if (this.provider === p) { this.bootOver(); this.bootTimer = setTimeout(() => void this.replayBoot(), 60_000); } }
  }
  private bootAnswered(answer: any) {
    const status = answer?.status;
    this.providerRefused = status === 'Pending' || status === 'Rejected' ? status : null;
    this.noteBoot(this.providerRefused); this.bootOver();
    clearTimeout(this.bootTimer);
    if (this.providerRefused) {
      const wait = Math.min(3600, Math.max(5, int(answer.interval, 60) || 60));
      this.bootTimer = setTimeout(() => void this.replayBoot(), wait * 1000);
    } else void this.sync();
    this.changed();
  }

  /** Sends the provider what it missed: connector states, then queued transaction messages in order. */
  private sync(): Promise<void> {
    clearTimeout(this.syncTimer);
    this.syncing ??= this.runSync().catch((e) => { if (!(e instanceof NoAnswer)) console.error('Provider sync:', e); }).finally(() => { this.syncing = null; });
    return this.syncing;
  }
  private async runSync() {
    const send = (action: string, payload: unknown) => {
      if (!this.usable) throw new NoAnswer('Provider not available');
      return this.askProvider(action, payload);
    };
    if (!this.usable) return;
    for (const { connector_id: n } of await sql`select connector_id from connectors where charger_id = ${this.row.id} and provider_dirty order by connector_id`) {
      // Cleared first, so that a change made while the provider answers is sent as well.
      const [c] = await sql`update connectors set provider_dirty = false where charger_id = ${this.row.id} and connector_id = ${n} returning payload`;
      try { await send('StatusNotification', await this.forProvider(n, c!.payload)); } catch (e) {
        if (e instanceof CallError) continue;
        await sql`update connectors set provider_dirty = true where charger_id = ${this.row.id} and connector_id = ${n}`;
        throw e;
      }
    }
    for (;;) {
      const [q] = await sql`select * from provider_queue where charger_id = ${this.row.id} and next_at <= now() and ${FIRST} order by id limit 1`;
      if (!q) return;
      const [s] = q.session_id ? await sql<Session[]>`select * from sessions where id = ${q.session_id}` : [];
      const drop = () => sql`delete from provider_queue where id = ${q.id}`;
      // Its StartTransaction never got through, so there is no transaction to report on.
      if (q.action !== 'StartTransaction' && s && s.provider_tx_id == null) { await drop(); continue; }
      const payload = s && q.action !== 'StartTransaction' ? { ...q.payload, transactionId: s.provider_tx_id } : q.payload;
      try {
        const a = await send(q.action, payload);
        if (q.action === 'StartTransaction' && s) {
          const status = a.payload.idTagInfo?.status ?? 'Accepted';
          await sql`update sessions set provider_tx_id = ${int(a.payload.transactionId)}, auth_status = ${status} where id = ${s.id}`;
          if (status !== 'Accepted') {
            const [now] = await sql`select active from sessions where id = ${s.id}`;
            await this.flag(s, 'not-authorized');
            if (now?.active) void this.stopRefused(s).catch((e) => console.error('Stop of a refused session:', e));
          }
        }
        await drop();
      } catch (e) {
        if (!(e instanceof CallError || (e instanceof NoAnswer && e.late))) throw e;
        // Without an answer it only counts as refused if the provider does answer other messages.
        const old = q.tried_at && Date.now() - q.tried_at.getTime() > config.ocpp.queueGiveUpMs;
        const lost = e instanceof CallError ? old || (FINAL.test(e.code) && q.attempts >= 2) : old && this.answeredAt > Date.now() - 2 * MAX_WAIT;
        if (lost) { await drop(); await this.giveUp(q.action, (e as Error).message, s ?? null); continue; }
        const wait = Math.min(MAX_WAIT, config.ocpp.queueRetryMs * 2 ** Math.min(q.attempts, 12));
        await sql`update provider_queue set attempts = attempts + 1, tried_at = coalesce(tried_at, now()), next_at = now() + make_interval(secs => ${wait / 1000}) where id = ${q.id}`;
      }
    }
  }
  private async flag(s: Session, reason: string) {
    await sql`update sessions set review = array_append(review, ${reason}) where id = ${s.id} and not ${reason} = any(review)`;
    emit(this.row.user_id, { type: 'session', id: s.id });
  }
  /** The provider did not take a message for good: the owner has to settle it there. */
  private async giveUp(action: string, why: string, s: Session | null) {
    console.warn(`Provider did not take ${action} for charger ${this.row.id}: ${why}`);
    if (s) await this.flag(s, 'provider-lost');
    notify(this.row.user_id, 'provider_lost', { subject: `Your provider did not take a session on ${this.row.name}`, lines: [
      `The provider of ${this.row.name} did not take this message: ${action} (${why}).`, ...(s ? [`Session: connector ${s.connector_id}, started ${s.started_at.toISOString().slice(0, 16).replace('T', ' ')} UTC`] : []),
      'Its own record of this session may be missing or incomplete, and it may not bill it correctly.'] });
  }
  /** Ends a session that the provider refused afterwards. A charger that says no is asked again. */
  private async stopRefused(s: Session) {
    for (let i = 0; i < 6; i++) {
      const [now] = await sql`select active from sessions where id = ${s.id}`;
      if (!now?.active) return;
      try { if ((await this.command('RemoteStopTransaction', { transactionId: s.tx_id })).status === 'Accepted') return; } catch (e) { if (!(e instanceof CallError || e instanceof NoAnswer)) throw e; }
      await new Promise((r) => setTimeout(r, config.ocpp.queueRetryMs * 2 ** i));
    }
  }
  private async enqueue(action: string, payload: unknown, session: Session | null) {
    await sql`insert into provider_queue ${sql({ charger_id: this.row.id, session_id: session?.id ?? null, action, payload: sql.json(payload as any) } as any)}`;
    this.syncSoon();
  }
  private syncSoon() { if (this.usable) void (this.syncing ? this.syncing.then(() => this.sync()) : this.sync()); }

  /** The status to report to the provider: a connector busy with a local session is unavailable to its customers. */
  private async forProvider(connector: number, p: any) {
    const now = new Date().toISOString();
    if (this.row.mask_local && connector > 0 && IN_USE.has(p?.status) && (await this.activeOn(connector))?.route === 'local') {
      this.masked.add(connector);
      return { ...p, status: 'Unavailable', timestamp: now };
    }
    return this.masked.delete(connector) ? { ...p, timestamp: now } : p;
  }
  /** Repeats the connector states after something changed how they look to the provider. */
  private async remask(connector?: number) {
    if (!this.row.provider_enabled) return;
    await sql`update connectors set provider_dirty = true where charger_id = ${this.row.id} ${connector === undefined ? sql`and connector_id > 0` : sql`and connector_id = ${connector}`}`;
    this.syncSoon();
  }
  /** Called regularly: retries queued messages that got no answer earlier. */
  async tick() {
    // Not awaited: a charger that does not answer must not hold up the others.
    if (!this.usable || this.syncing) return;
    const [late] = await sql`select 1 from connectors where charger_id = ${this.row.id} and provider_dirty and updated_at < now() - interval '5 seconds' limit 1`;
    if (late || (await this.waiting())) await this.sync();
  }
  /** Whether messages have to go first: any that is due, or an earlier one of the same session. */
  private async waiting(s: Session | null = null) {
    const [r] = await sql`select 1 from provider_queue where charger_id = ${this.row.id} and (next_at <= now() and ${FIRST} ${s ? sql`or session_id = ${s.id}` : sql``}) limit 1`;
    return r !== undefined;
  }

  // ---- charger to provider ----

  /** Until the provider is connected, or could not be, and has heard about the last boot. */
  private async ready() { await this.firstAttempt; await this.booting?.over; }
  private async forward(id: unknown, action: string, payload: unknown, raw?: string): Promise<Answer> {
    await this.ready();
    if (!this.usable) throw new NoAnswer('Provider not available');
    return this.askProvider(action, payload, { raw, id: String(id) });
  }
  /** Forwards a message and relays the provider's answer unchanged; answers `fallback` if there is none. */
  private async relay(peer: Peer, id: unknown, action: string, payload: any, raw: string | undefined, fallback: unknown | null): Promise<Answer | null> {
    try {
      const a = await this.forward(id, action, payload, raw);
      peer.relay(id, 'result', a.raw);
      return a;
    } catch (e) {
      if (e instanceof CallError) peer.relay(id, 'error', e.raw);
      else if (!(e instanceof NoAnswer)) throw e;
      else if (fallback === null) peer.error(id, 'NotImplemented', `${action} is not supported`);
      else peer.result(id, fallback);
      return null;
    }
  }
  /** Transaction messages must reach the provider, in order, even if it is down now. */
  private async deliver(peer: Peer, id: unknown, action: string, payload: any, raw: string, session: Session | null, durable: boolean) {
    await this.ready();
    const mapped = session && session.provider_tx_id !== session.tx_id;
    if (this.usable && (await this.waiting(session))) await Promise.race([this.sync(), new Promise((r) => setTimeout(r, 5000))]);
    if (this.usable && !(await this.waiting(session)) && !(session && session.provider_tx_id == null)) {
      try {
        const a = await this.forward(id, action, mapped ? { ...payload, transactionId: session.provider_tx_id } : payload, mapped ? undefined : raw);
        return peer.relay(id, 'result', a.raw);
      } catch (e) {
        if (e instanceof CallError && !durable) return peer.relay(id, 'error', e.raw);
        if (!(e instanceof CallError || e instanceof NoAnswer)) throw e;
      }
    }
    await this.enqueue(action, payload, session);
    peer.result(id, {});
  }

  private async fromCharger(peer: Peer, id: unknown, action: string, p: any, raw: string) {
    const now = new Date();
    switch (action) {
      case 'Heartbeat': await this.relay(peer, id, action, p, raw, { get currentTime() { return new Date().toISOString(); } }); return; // the time when it is sent
      case 'BootNotification': return this.onBoot(peer, id, p, raw);
      case 'StatusNotification': return this.onStatus(peer, id, p, raw, now);
      case 'Authorize': return this.onAuthorize(peer, id, p, raw);
      case 'StartTransaction': return this.onStart(peer, id, p, raw, now);
      case 'MeterValues': return this.onMeterValues(peer, id, p, raw, now);
      case 'StopTransaction': return this.onStop(peer, id, p, raw, now);
      case 'DataTransfer': await this.relay(peer, id, action, p, raw, { status: 'UnknownVendorId' }); return;
      case 'DiagnosticsStatusNotification': case 'FirmwareStatusNotification': case 'SecurityEventNotification':
      case 'LogStatusNotification': case 'SignedFirmwareStatusNotification':
        await this.relay(peer, id, action, p, raw, {}); return;
      default: await this.relay(peer, id, action, p, raw, null);
    }
  }

  private async onBoot(peer: Peer, id: unknown, p: any, raw: string) {
    this.row.last_boot = p;
    this.planSetup();
    await sql`update chargers set ${sql({
      vendor: text(p.chargePointVendor), model: text(p.chargePointModel), serial: text(p.chargePointSerialNumber ?? p.chargeBoxSerialNumber),
      firmware: text(p.firmwareVersion), last_boot: sql.json(p),
    } as any)} where id = ${this.row.id}`;
    this.changed();
    // This one takes the place of any earlier boot.
    if (this.row.provider_enabled) this.noteBoot('unseen');
    this.bootComing = true;
    try { await this.firstAttempt; } finally { this.bootComing = false; }
    clearTimeout(this.syncTimer); clearTimeout(this.bootTimer); this.bootOver();
    const accept = (interval: number) => peer.result(id, { status: 'Accepted', currentTime: new Date().toISOString(), interval });
    this.providerRefused = null; // let this boot through even if an earlier one was refused
    try {
      const a = await this.forward(id, 'BootNotification', p, raw);
      this.bootAnswered(a.payload);
      // A refused charger may not talk at all, which would also stop the saved local tags.
      if (this.providerRefused) accept(config.ocpp.heartbeatSeconds); else peer.relay(id, 'result', a.raw);
    } catch (e) {
      if (!(e instanceof CallError || e instanceof NoAnswer)) throw e;
      if (this.provider?.open) this.bootTimer = setTimeout(() => void this.replayBoot(), 60_000);
      accept(config.ocpp.heartbeatSeconds);
    }
  }

  private async onStatus(peer: Peer, id: unknown, p: any, raw: string, now: Date) {
    const connector = int(p.connectorId), status = text(p.status, 50) ?? 'Unknown', error = text(p.errorCode, 50);
    const [before] = await sql`select status, error_code from connectors where charger_id = ${this.row.id} and connector_id = ${connector}`;
    const c = { charger_id: this.row.id, connector_id: connector, status, error_code: error, info: text([p.info, p.vendorErrorCode].filter(Boolean).join(' ')), updated_at: now, payload: sql.json(p), provider_dirty: this.row.provider_enabled };
    await sql`insert into connectors ${sql(c as any)} on conflict (charger_id, connector_id) do update set
      status = excluded.status, error_code = excluded.error_code, info = excluded.info, updated_at = excluded.updated_at, payload = excluded.payload, provider_dirty = excluded.provider_dirty`;
    const s = connector > 0 ? await this.activeOn(connector) : null;
    if (s) push(s, [await addSample(s.id, parseTime(p.timestamp) ?? now, { status })]);
    this.changed();
    if (status === 'Faulted' && before?.status !== 'Faulted') {
      notify(this.row.user_id, 'fault', { subject: `Fault on ${this.row.name}`, lines: [`Connector ${connector} of ${this.row.name} reports a fault: ${error ?? 'unknown error'}.`, ...(c.info ? [`Details: ${c.info}`] : [])] });
    }
    const shown = this.row.provider_enabled ? await this.forProvider(connector, p) : p;
    if (await this.relay(peer, id, 'StatusNotification', shown, shown === p ? raw : undefined, {})) {
      await sql`update connectors set provider_dirty = false where charger_id = ${this.row.id} and connector_id = ${connector}`;
    }
  }

  // ---- tags ----

  private pendingFor(idTag: string, connector?: number) {
    this.pendingStarts = this.pendingStarts.filter((x) => x.until > Date.now());
    return this.pendingStarts.findLast((x) => same(x.idTag, idTag) && (connector === undefined || x.connectorId === null || x.connectorId === connector)) ?? null;
  }
  private async resolve(idTag: string, connector?: number): Promise<Resolved> {
    const [tag] = await sql<Tag[]>`select * from tags where user_id = ${this.row.user_id} and upper(uid) = ${idTag.toUpperCase()}`;
    const pending = this.pendingFor(idTag, connector);
    const base = { tag: tag ?? null, pending };
    if (pending) return { ...base, route: pending.route, status: 'Accepted' };
    if (tag && !tag.enabled) return { ...base, route: 'local', status: 'Blocked' };
    if (tag?.expires_at && tag.expires_at.getTime() < Date.now()) return { ...base, route: 'local', status: 'Expired' };
    if (tag?.route === 'local') return { ...base, route: 'local', status: 'Accepted' };
    return this.row.provider_enabled ? { ...base, route: 'provider', status: 'Accepted' } : { ...base, route: 'local', status: 'Invalid' };
  }
  private async seen(idTag: string, result: string) {
    await sql`insert into seen_tags ${sql({ user_id: this.row.user_id, uid: idTag.toUpperCase().slice(0, 255), charger_id: this.row.id, result })}
      on conflict (user_id, uid) do update set charger_id = excluded.charger_id, last_at = now(), taps = seen_tags.taps + 1, result = excluded.result`;
    emit(this.row.user_id, { type: 'tag', uid: idTag });
  }

  private async onAuthorize(peer: Peer, id: unknown, p: any, raw: string) {
    const idTag = text(p.idTag) ?? '';
    if (!this.pendingFor(idTag) && this.readDone(idTag)) return peer.result(id, { idTagInfo: { status: 'Invalid' } });
    const r = await this.resolve(idTag);
    // Tapping a card to stop: whoever accepted the running session answers.
    const [running] = await sql`select route from sessions where charger_id = ${this.row.id} and active and auth_status = 'Accepted' and upper(id_tag) = ${idTag.toUpperCase()} order by id desc limit 1`;
    const route = running && !r.pending ? running.route : r.route;
    if (route === 'local') {
      const status = running ? 'Accepted' : r.status;
      if (!r.tag) await this.seen(idTag, status);
      return peer.result(id, { idTagInfo: { status, ...(status === 'Accepted' && r.tag?.expires_at ? { expiryDate: r.tag.expires_at.toISOString() } : {}) } });
    }
    const a = await this.relay(peer, id, 'Authorize', p, raw, { idTagInfo: { status: 'Invalid' } });
    await this.seen(idTag, a ? (a.payload.idTagInfo?.status ?? 'Unknown') : 'No answer');
  }

  // ---- transactions ----

  private async activeOn(connector: number) {
    const [s] = await sql<Session[]>`select * from sessions where charger_id = ${this.row.id} and connector_id = ${connector} and active order by id desc limit 1`;
    return s ?? null;
  }
  private async byTx(txId: unknown) {
    if (typeof txId !== 'number' && typeof txId !== 'string') return null;
    const n = Number(txId);
    if (!Number.isSafeInteger(n)) return null;
    const [s] = await sql<Session[]>`select * from sessions where charger_id = ${this.row.id} and tx_id = ${n} order by active desc, id desc limit 1`;
    return s ?? null;
  }
  private async newTxId() { return (await sql`select nextval('local_tx_id') n`)[0]!.n as number; }

  private async onStart(peer: Peer, id: unknown, p: any, raw: string, now: Date) {
    const idTag = text(p.idTag) ?? '', connector = int(p.connectorId, 1), meterStart = meterWh(p.meterStart) ?? 0;
    let at = parseTime(p.timestamp);
    const answer = (tx: number, status: string) => peer.result(id, { transactionId: tx, idTagInfo: { status } });

    // The charger repeats the message when our first answer got lost.
    const old = await this.activeOn(connector);
    if (old && same(old.id_tag, idTag) && old.meter_start === meterStart && (old.started_at.getTime() === at?.getTime() || old.review.includes('clock'))) return answer(old.tx_id, old.auth_status);
    // Without a clock of its own, a charger that starts before its first time sync tells the moment it was switched off, or built.
    if (at && now.getTime() - at.getTime() > 300_000 && at.getTime() < (this.lastSeen ? this.lastSeen.getTime() - 300_000 : now.getTime() - 7 * 86_400_000)) at = null;
    if (old) await closeSession(old, { meterStop: null, at: null, reason: null, review: ['missing-stop'] });

    // Some chargers start at once instead of asking about the card first.
    const read = !this.pendingFor(idTag, connector) && at !== null && now.getTime() - at.getTime() < 60_000 && this.readDone(idTag);
    const r: Resolved = read ? { route: 'local', status: 'Invalid', tag: null, pending: null } : await this.resolve(idTag, connector);
    if (r.pending) this.pendingStarts = this.pendingStarts.filter((x) => x !== r.pending);
    const review = [...(at ? [] : ['clock']), ...(meterWh(p.meterStart) == null ? ['meter'] : [])];
    const save = async (o: { route: 'local' | 'provider'; tx: number; providerTx: number | null; status: string; tariff?: unknown }) => {
      const [s] = await sql<Session[]>`insert into sessions ${sql({
        user_id: this.row.user_id, charger_id: this.row.id, charger_name: this.row.name, charger_identity: this.row.identity, connector_id: connector,
        tag_id: r.tag?.id ?? null, tag_name: r.tag?.name ?? null, id_tag: idTag, route: o.route, source: r.pending?.source ?? 'tap', tx_id: o.tx, provider_tx_id: o.providerTx,
        auth_status: o.status, started_at: at ?? now, meter_start: meterStart, last_wh: meterStart,
        review: o.route === 'local' && o.status !== 'Accepted' ? [...review, 'not-authorized'] : review, tariff: o.tariff ? sql.json(o.tariff as any) : null,
      } as any)} returning *`;
      const [c] = await sql`select status from connectors where charger_id = ${this.row.id} and connector_id = ${connector}`;
      if (c && String(c.status).startsWith('Suspended')) await addSample(s!.id, s!.started_at, { status: c.status });
      emit(this.row.user_id, { type: 'session', id: s!.id });
      if (o.status === 'Accepted') notify(this.row.user_id, 'session_start', startMail(s!));
      return s!;
    };

    if (r.route === 'local') {
      if (!r.tag && !read) await this.seen(idTag, r.status);
      const tariffId = r.tag?.tariff_id ?? this.row.tariff_id;
      const [t] = tariffId && r.status === 'Accepted' ? await sql`select data from tariffs where id = ${tariffId}` : [];
      const s = await save({ route: 'local', tx: await this.newTxId(), providerTx: null, status: r.status, tariff: t?.data });
      answer(s.tx_id, r.status);
      if (this.row.mask_local) await this.remask(connector);
      return;
    }

    await this.ready();
    if (this.usable && (await this.waiting())) await Promise.race([this.sync(), new Promise((x) => setTimeout(x, 5000))]);
    if (this.usable && !(await this.waiting())) {
      try {
        const a = await this.forward(id, 'StartTransaction', p, raw);
        const status = a.payload.idTagInfo?.status ?? 'Accepted', providerTx = Number(a.payload.transactionId);
        const valid = Number.isSafeInteger(providerTx);
        const [clash] = valid ? await sql`select 1 from sessions where charger_id = ${this.row.id} and tx_id = ${providerTx} and active limit 1` : [];
        // Give the charger our own number if the provider's is already in use here.
        const tx = clash || !valid || providerTx >= LOCAL_TX_MIN ? await this.newTxId() : providerTx;
        await save({ route: 'provider', tx, providerTx: valid ? providerTx : 0, status });
        await this.seen(idTag, status);
        if (tx === providerTx) return peer.relay(id, 'result', a.raw);
        return peer.result(id, { ...a.payload, transactionId: tx });
      } catch (e) {
        if (e instanceof CallError) return peer.relay(id, 'error', e.raw);
        if (!(e instanceof NoAnswer)) throw e;
      }
    }
    // Provider unreachable: record it, queue it, and only allow what it accepted before or what already happened offline.
    const [known] = await sql`select 1 from seen_tags where user_id = ${this.row.user_id} and uid = ${idTag.toUpperCase()} and result = 'Accepted'`;
    // It counts as offline only if the charger was away then: a slow clock alone is no proof of that.
    const offline = at !== null && now.getTime() - at.getTime() > 120_000 && at.getTime() < this.since && at.getTime() > (this.lastSeen?.getTime() ?? 0) - 60_000;
    const status = known || offline || r.pending ? 'Accepted' : 'Invalid';
    const s = await save({ route: 'provider', tx: await this.newTxId(), providerTx: null, status });
    await this.enqueue('StartTransaction', p, s);
    answer(s.tx_id, status);
  }

  private async onMeterValues(peer: Peer, id: unknown, p: any, raw: string, now: Date) {
    const connector = int(p.connectorId);
    const s = p.transactionId != null ? await this.byTx(p.transactionId) : connector > 0 ? await this.activeOn(connector) : null;
    if (s?.active) await addReadings(s, readMeterValues(p.meterValue), now);
    if (s?.route === 'local') return peer.result(id, {});
    if (s && p.transactionId != null) return this.deliver(peer, id, 'MeterValues', p, raw, s, false);
    await this.relay(peer, id, 'MeterValues', p, raw, {});
  }

  private async onStop(peer: Peer, id: unknown, p: any, raw: string, now: Date) {
    const done = () => peer.result(id, p.idTag ? { idTagInfo: { status: 'Accepted' } } : {});
    const at = parseTime(p.timestamp), meterStop = meterWh(p.meterStop), reason = text(p.reason, 50) ?? 'Local';
    let s = await this.byTx(p.transactionId);
    // Chargers use a placeholder such as 0 for every transaction whose start was never answered. Only the same stop is a repeat.
    if (s && !s.active && s.review.includes('missing-start')) {
      const [again] = await sql`select 1 from sessions where charger_id = ${this.row.id} and tx_id = ${s.tx_id} and meter_stop is not distinct from ${meterStop} ${at ? sql`and stopped_at = ${at}` : sql``} limit 1`;
      if (again) return done();
      s = null;
    }
    if (!s) {
      // Started before this app knew the charger, or its StartTransaction never got through.
      await sql`insert into sessions ${sql({
        user_id: this.row.user_id, charger_id: this.row.id, charger_name: this.row.name, charger_identity: this.row.identity, connector_id: 0, id_tag: text(p.idTag) ?? '',
        route: this.row.provider_enabled ? 'provider' : 'local', tx_id: Number.isSafeInteger(Number(p.transactionId)) ? Number(p.transactionId) : 0, provider_tx_id: null, active: false,
        started_at: at ?? now, stopped_at: at ?? now, meter_start: meterStop ?? 0, meter_stop: meterStop, energy_wh: 0, stop_reason: reason, review: ['missing-start'],
      } as any)}`;
      emit(this.row.user_id, { type: 'session', id: 0 });
      if (!this.row.provider_enabled) return done();
      return this.deliver(peer, id, 'StopTransaction', p, raw, null, true);
    }
    if (!s.active && !s.review.includes('missing-stop')) return done(); // a repeat
    const readings = readMeterValues(p.transactionData);
    if (readings.length) await addReadings(s, readings, at ?? now);
    await closeSession(s, { meterStop, at: at ?? now, reason, review: [...(at ? [] : ['clock']), ...(meterStop == null ? ['meter'] : [])] });
    if (s.route === 'local') { done(); this.syncSoon(); } else await this.deliver(peer, id, 'StopTransaction', p, raw, s, true);
  }

  // ---- provider to charger ----

  private async fromProvider(provider: Peer, id: unknown, action: string, p: any, raw: string) {
    const peer = this.peer;
    if (!peer?.open) return provider.error(id, 'InternalError', 'The charger is offline');
    // There are two logins: the charger's here, and ours at the provider. The provider can only mean its own.
    if (action === 'ChangeConfiguration' && isLoginKey(p.key)) {
      if (typeof p.value !== 'string' || !p.value || p.value.length > 200) return provider.result(id, { status: 'Rejected' });
      this.row.provider_password = encrypt(p.value);
      await sql`update chargers set provider_password = ${this.row.provider_password} where id = ${this.row.id}`;
      this.changed();
      return provider.result(id, { status: 'Accepted' });
    }
    let forwardRaw: string | undefined = raw, pending: PendingStart | null = null;
    if (action === 'RemoteStartTransaction' && p.idTag) {
      pending = { idTag: String(p.idTag), connectorId: p.connectorId ?? null, route: 'provider', source: 'provider', until: Date.now() + 180_000 };
      this.pendingStarts = [...this.pendingStarts.slice(-19), pending];
    }
    if (action === 'RemoteStopTransaction') {
      const [s] = await sql<Session[]>`select * from sessions where charger_id = ${this.row.id} and route = 'provider' and provider_tx_id = ${int(p.transactionId, -1)} order by active desc, id desc limit 1`;
      if (s && s.tx_id !== s.provider_tx_id) { p = { ...p, transactionId: s.tx_id }; forwardRaw = undefined; }
      // Not one of the provider's sessions but one of ours: the provider may not stop it.
      else if (!s && (await this.byTx(p.transactionId))?.route === 'local') return provider.result(id, { status: 'Rejected' });
    }
    try {
      const a = await peer.call(action, p, { timeout: config.ocpp.chargerTimeoutMs, id: String(id), raw: forwardRaw });
      if (pending && a.payload.status !== 'Accepted') this.pendingStarts = this.pendingStarts.filter((x) => x !== pending);
      provider.relay(id, 'result', a.raw);
      this.learn(action, p, a.payload);
    } catch (e) {
      this.learn(action, p, e);
      if (e instanceof CallError) provider.relay(id, 'error', e.raw);
      else if (e instanceof NoAnswer) provider.error(id, 'InternalError', 'The charger did not answer');
      else throw e;
    }
  }

  // ---- app to charger ----

  async command(action: string, payload: unknown): Promise<any> {
    if (!this.peer?.open) throw new NoAnswer('The charger is offline');
    try {
      const { payload: answer } = await this.peer.call(action, payload, { timeout: config.ocpp.chargerTimeoutMs });
      this.learn(action, payload, answer);
      if (action === 'ChangeConfiguration' && /^(Accepted|RebootRequired)$/.test(String(answer.status))) await this.newLogin(payload as any);
      return answer;
    } catch (e) { this.learn(action, payload, e); throw e; }
  }

  /** The owner gave the charger another password. It uses it from its next connection on, so it has to be known here too. */
  private async newLogin(p: { key?: unknown; value?: unknown }) {
    if (!isLoginKey(p.key) || typeof p.value !== 'string' || !p.value || !this.row.password) return;
    this.row.password = await hashPassword(p.value);
    await sql`update chargers set password = ${this.row.password} where id = ${this.row.id}`;
  }

  // ---- reading a card ----

  /** The next unknown or known card is only read: it is refused, and its number is shown in the app. */
  readTag(seconds: number) { this.reading = seconds ? { until: Date.now() + seconds * 1000 } : null; }
  private readDone(idTag: string) {
    const on = this.reading !== null && this.reading.until > Date.now();
    this.reading = null;
    if (on) emit(this.row.user_id, { type: 'tag-read', charger: this.row.id, uid: idTag });
    return on;
  }

  // ---- discovery and settings ----

  /** Shortly after a connection: learn what the charger can do. */
  private planSetup() {
    clearTimeout(this.setupTimer);
    this.setupTimer = setTimeout(async () => {
      try {
        // Checked when its turn comes: a boot during an exploration must not start a second one.
        await this.oneByOne(async () => { if (!this.row.config || this.row.config.firmware !== text(this.row.last_boot?.firmwareVersion)) await this.explore(); });
      } catch (e) { if (!(e instanceof CallError || e instanceof NoAnswer)) console.error('Charger setup:', e); }
    }, config.ocpp.discoverMs);
  }
  private readKeys(answer: any): ChargerConfig['keys'] {
    return (Array.isArray(answer?.configurationKey) ? answer.configurationKey : []).filter((k: any) => k && typeof k.key === 'string').slice(0, 500)
      .map((k: any) => ({ key: text(k.key, 100)!, value: SECRET.test(k.key) ? null : text(k.value, 1000), readonly: k.readonly === true }));
  }
  private async saveConfig(c: ChargerConfig) {
    this.row.config = c;
    // One after the other, always the latest: parallel writes could finish in the wrong order.
    const write = () => sql`update chargers set config = ${sql.json(this.row.config as any)} where id = ${this.row.id}`;
    await (this.saving = this.saving.then(write, write));
    this.changed();
  }
  /** Explores the charger with requests that change nothing. Nothing here depends on its brand or model. */
  discover() { return this.oneByOne(() => this.explore()); }
  private async explore() {
    // Collected apart, so that an exploration that fails halfway changes nothing of what is known.
    const peer = this.peer, old = this.row.config, found: Record<string, boolean> = {};
    const ask = async (action: string, payload: unknown) => {
      try { const a = await this.command(action, payload); found[action] = true; return a; }
      catch (e) { if (!(e instanceof CallError)) throw e; const yes = verdict(action, e); if (yes !== null) found[action] = yes; return null; }
    };
    const listed = await ask('GetConfiguration', {}), keys = listed ? this.readKeys(listed) : old?.keys ?? [];
    const [first] = await sql`select connector_id from connectors where charger_id = ${this.row.id} and connector_id > 0 order by connector_id limit 1`;
    for (const [action, payload] of [
      ['TriggerMessage', { requestedMessage: 'StatusNotification' }], ['GetLocalListVersion', {}],
      ['GetCompositeSchedule', { connectorId: first?.connector_id ?? 1, duration: 60 }],
      ['ChangeConfiguration', { key: 'ProxyProbe', value: '0' }], ['DataTransfer', { vendorId: 'proxy.probe' }], ['CancelReservation', { reservationId: 2_000_000_001 }],
    ] as const) {
      // A charger that ignores one unusual request may still answer the next.
      try { await ask(action, payload); } catch (e) { if (!this.online || !(e instanceof NoAnswer)) throw e; found[action] = false; }
    }
    // After a reconnect the first answers may be from before a firmware change.
    if (this.peer !== peer) throw new NoAnswer('The charger reconnected');
    // Refusals of other commands get another chance now, and after a new firmware everything does.
    const firmware = text(this.row.last_boot?.firmwareVersion); // now, because it may have booted meanwhile
    const kept = old && old.firmware === firmware ? Object.entries(this.supports).filter(([, yes]) => yes) : [];
    this.supports = { ...Object.fromEntries(kept), ...found };
    await this.saveConfig({ at: new Date().toISOString(), firmware, keys, supports: this.supports });
  }
  /** Remembers from any answer, also to the provider's requests, whether the charger knows a command. */
  private learn(action: string, payload: any, outcome: any) {
    const yes = verdict(action, outcome);
    if (yes === null || this.supports[action] === yes) return;
    // What worked once is supported: a refusal then is about that one request, not about the command.
    if (!yes && (this.supports[action] || (action === 'SetChargingProfile' && payload?.csChargingProfiles?.chargingProfilePurpose !== 'TxDefaultProfile'))) return;
    this.supports[action] = yes;
    const c = this.row.config;
    if (c) void this.saveConfig({ ...c, supports: this.supports }).catch((e) => console.error('Charger setup:', e));
  }
  /** Changes one setting, then reads it back, because chargers may round or ignore a value. */
  configure(key: string, value: string) { return this.oneByOne(() => this.change(key, value)); }
  private async change(key: string, value: string): Promise<{ status: string; value: string | null }> {
    const status = text((await this.command('ChangeConfiguration', { key, value })).status) ?? 'Rejected';
    if (status !== 'Accepted' && status !== 'RebootRequired') return { status, value: null };
    let now: ChargerConfig['keys'][number] | undefined;
    try { now = this.readKeys(await this.command('GetConfiguration', { key: [key] })).find((k) => k.key === key); } catch (e) { if (!(e instanceof CallError || e instanceof NoAnswer)) throw e; }
    const old = this.row.config;
    if (old && now) await this.saveConfig({ ...old, keys: old.keys.some((k) => k.key === key) ? old.keys.map((k) => (k.key === key ? now : k)) : [...old.keys, now] });
    return { status, value: now?.value ?? null };
  }
  private setting(key: string) { return this.row.config?.keys.find((k) => k.key === key)?.value ?? null; }

  // ---- limits ----

  /**
   * Changes the current limit or the phases, or pauses the running session. Returns why it failed, or null.
   * The charger keeps the result; this app only passes it on and shows what the charger reports.
   * A lasting limit is a TxDefaultProfile. The running session also gets a TxProfile, because some chargers
   * only look at the default when a session starts. A pause is another TxProfile, one level above, so that lifting it
   * brings the session's own limit back. Both end with the session.
   */
  setLimits(connector: number, change: { limit_a?: number | null; phases?: 1 | 3; paused?: true }): Promise<{ refused: string | null; warning?: string; limit_a?: number; phases?: number }> {
    return this.oneByOne(async () => {
      const [k] = await sql`select status from connectors where charger_id = ${this.row.id} and connector_id = ${connector}`;
      if (!k) return { refused: 'The charger has not reported this connector yet.' };
      const s = await this.activeOn(connector), results: string[] = [];
      if (change.paused) {
        if (!s) return { refused: 'No session is running on this connector.' };
        results.push(await this.setProfile(connector, 'pause', 0, s));
      } else if (change.limit_a === null) {
        this.chosen = null;
        const gone = [await this.clearProfile(connector, 'session'), await this.clearProfile(connector, 'lasting')];
        this.reportSoon(connector, s);
        return { refused: gone.includes(null) ? 'The charger did not confirm that its limits are gone. It may not support removing them.' : null };
      } else {
        // One profile carries both values, so the one that is not being changed is taken from what the charger reports.
        // When it does not say, only a person knows: a guess could give a cable more than it can take.
        const amps = change.limit_a ?? await this.ampsOffered(s), phases = change.phases ?? await this.phasesUsed(s);
        if (!amps) return { refused: 'Choose the charging current together with the phases. The charger does not report the current it offers now.' };
        if (!phases && (this.watts || !/^false$/i.test(this.setting('ConnectorSwitch3to1PhaseSupported') ?? ''))) return { refused: 'Choose the phases together with the charging current. The charger does not report which ones are in use now.' };
        results.push(await this.setProfile(connector, 'lasting', amps, s, phases));
        // A session that is on hold stays on hold: the limit counts from the moment it resumes. Without a second level the
        // limit would take the place of the pause.
        this.chosen = amps;
        if (s && this.row.balanced === 'session' && this.balancing) results.push(await this.setProfile(connector, 'session', Math.min(amps, this.balancing.amps), s, phases));
        else if (s && (k.status !== 'SuspendedEVSE' || this.topLevel)) results.push(await this.setProfile(connector, 'session', amps, s, phases));
        this.reportSoon(connector, s);
        const [lasting, session] = results.map((r) => r === 'Accepted'), refused = this.refusal(results);
        const warning = refused || session === undefined || lasting === session ? undefined : session ? 'The charger took this limit for the running session only, not for the ones after it.' : 'The charger took this limit for later sessions, but not for the running one.';
        return { refused, ...(warning ? { warning } : {}), limit_a: amps, ...(phases ? { phases } : {}) };
      }
      this.reportSoon(connector, s);
      return { refused: this.refusal(results) };
    });
  }
  /** Resumes a session on hold. `released` tells whether the charger really let go. */
  async resume(connector: number): Promise<{ refused: string | null; released: boolean; limit_a?: number }> {
    const s = await this.activeOn(connector);
    if (!s) return { refused: 'No session is running on this connector.', released: false };
    // Lifting the pause brings back the limits that the charger keeps.
    if (await this.oneByOne(() => this.clearProfile(connector, 'pause'))) { const released = await this.released(connector); this.reportSoon(connector, s); return { refused: null, released }; }
    if (this.balancing?.amps === 0) return { refused: 'Load balancing holds this session back until there is room for it.', released: false };
    // There was no pause of ours. If the charger holds the session back by itself, ask outright for the current it last offered
    // in this session. That becomes the limit of the session, so it is never made up, and the answer tells it.
    const [k] = await sql`select status from connectors where charger_id = ${this.row.id} and connector_id = ${connector}`;
    if (k?.status !== 'SuspendedEVSE' && s.offered_a !== 0) return { refused: 'The charger is not holding this session back.', released: false };
    const amps = await this.ampsOffered(s), phases = await this.phasesUsed(s);
    if (!amps || (this.watts && !phases)) return { refused: 'The charger holds this session back by itself, and never reported the current it offers. Choose a charging current to ask for it.', released: false };
    const refused = this.refusal([await this.oneByOne(() => this.setProfile(connector, 'session', amps, s, phases))]);
    const released = !refused && await this.released(connector);
    this.reportSoon(connector, s);
    return { refused, released, limit_a: amps };
  }
  /** The current that the charger offers now, or last offered in this session. Rounded down, never up. */
  private async ampsOffered(s: Session | null): Promise<number | undefined> {
    if (!s) return undefined;
    const [last] = s.offered_a && s.offered_a >= 6 ? [s] : await sql`select offered_a from samples where session_id = ${s.id} and offered_a >= 6 order by ts desc limit 1`;
    return last ? Math.floor(last.offered_a + 0.05) : undefined;
  }
  /** One phase or three, by where current flows now or last flowed in this session. A single value without a phase says nothing. */
  private async phasesUsed(s: Session | null): Promise<1 | 3 | undefined> {
    const count = (v: Session['currents']) => (v && v.filter((a) => a != null).length > 1 ? v.filter((a) => a != null && a > 0.5).length : 0);
    if (!s) return undefined;
    let n = count(s.currents);
    if (!n) for (const { currents } of await sql`select currents from samples where session_id = ${s.id} and currents is not null order by ts desc limit 500`) if ((n = count(currents))) break;
    return n ? (n === 1 ? 1 : 3) : undefined;
  }
  /** Whether this charger only takes limits in watts. */
  private get watts() { const units = this.setting('ChargingScheduleAllowedChargingRateUnit') ?? ''; return /power|\bw\b/i.test(units) && !/current|\ba\b/i.test(units); }
  /** Asks for readings now. The answer comes in like any other reading. */
  report(connectors: number[]) { if (this.online && this.row.config?.supports.TriggerMessage !== false) for (const connectorId of connectors) this.command('TriggerMessage', { requestedMessage: 'MeterValues', connectorId }).catch(() => {}); }
  /** Asks for fresh readings once a change has taken effect, so that the pages show the charger's own values. */
  private reportSoon(connector: number, s: Session | null) {
    if (s && this.row.config?.supports.TriggerMessage !== false) setTimeout(() => { if (this.online) this.command('TriggerMessage', { requestedMessage: 'MeterValues', connectorId: connector }).catch(() => {}); }, config.ocpp.reportMs);
  }
  /** Whether charging is no longer held back by the charger. Gives it some time to react. */
  async released(connector: number): Promise<boolean> {
    for (const end = Date.now() + config.ocpp.resumeMs; ;) {
      const [k] = await sql`select status from connectors where charger_id = ${this.row.id} and connector_id = ${connector}`;
      if (k?.status !== 'SuspendedEVSE') return true;
      if (Date.now() > end) return false;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  private oneByOne<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.limiting.then(fn, fn);
    this.limiting = run.catch(() => {});
    return run;
  }
  /** The highest stack level the charger allows, or null when it does not say. */
  private get topLevel() { const v = this.setting('ChargeProfileMaxStackLevel'); return v === null || !/^\s*\d+/.test(v) ? null : int(Number.parseInt(v)); }
  /** The levels to try. The pause is above the session's limit; a higher level wins. */
  private levels(which: Profile): number[] {
    const top = this.topLevel;
    if (top === null) return which === 'pause' ? [1, 0] : [0];
    return [which === 'session' ? Math.max(0, top - 1) : top];
  }
  private async setProfile(connector: number, which: Profile, amps: number, s: Session | null, phases?: number): Promise<string> {
    let status = 'NotSupported';
    for (const level of this.levels(which)) if ((status = await this.setProfileAt(level, connector, which, amps, s, phases)) !== 'Rejected') break;
    return status;
  }
  private async setProfileAt(level: number, connector: number, which: Profile, amps: number, s: Session | null, phases?: number): Promise<string> {
    const watts = this.watts;
    let status = 'NotSupported';
    for (const kind of ['Absolute', 'Relative']) {
      const profile = {
        chargingProfileId: PROFILES[which] + connector * 10, ...(which === 'lasting' ? {} : { transactionId: s!.tx_id }), stackLevel: level,
        chargingProfilePurpose: which === 'lasting' ? 'TxDefaultProfile' : 'TxProfile', chargingProfileKind: kind,
        chargingSchedule: {
          ...(kind === 'Absolute' ? { startSchedule: new Date(Date.now() - 60_000).toISOString() } : {}), chargingRateUnit: watts ? 'W' : 'A',
          chargingSchedulePeriod: [{ startPeriod: 0, limit: watts ? amps * 230 * (phases ?? 3) : amps, ...(phases ? { numberPhases: phases } : {}) }],
        },
      };
      try { status = text((await this.command('SetChargingProfile', { connectorId: connector, csChargingProfiles: profile })).status) ?? 'Rejected'; } catch (e) { if (!(e instanceof CallError)) throw e; status = 'NotSupported'; }
      if (status !== 'Rejected') break;
    }
    return status;
  }
  /** Removes one of this app's own profiles. False when the charger did not have it, null when it did not do it. */
  private async clearProfile(connector: number, which: Profile): Promise<boolean | null> {
    try { return (await this.command('ClearChargingProfile', { id: PROFILES[which] + connector * 10 })).status === 'Accepted'; } catch (e) { if (!(e instanceof CallError)) throw e; return null; }
  }
  /** What load balancing allows now. */
  private balancing: { amps: number; phases: number } | null = null;
  /** The limit the owner chose since this app started. Only needed when balancing has to use the session's own limit. */
  private chosen: number | null = null;
  /**
   * Keeps the whole charger below a current, or lifts that with null. A ChargePointMaxProfile does this best: the charger takes
   * the lowest of it and the other limits, so those of the owner and the provider still count. A charger that does not take one
   * gets the limit of its running session changed instead. Returns whether the charger accepted it.
   */
  balance(amps: number | null, phases = 1): Promise<boolean> {
    return this.oneByOne(async () => {
      if (amps === null) {
        const active = this.row.balanced === 'session' ? await this.activeAll() : [];
        if (this.row.balanced === 'max' && (await this.clearMax()) === null) return false;
        // Without the limit of the session, the owner's lasting one counts again.
        for (const s of active) if ((await this.clearProfile(s.connector_id, 'session')) === null) return false;
        this.balancing = null; await this.balancedBy(null);
        return true;
      }
      this.balancing = { amps, phases };
      if (this.row.balanced !== 'session') {
        await this.balancedBy('max'); // first, so that it is also cleaned up when the answer gets lost
        if ((await this.setMax(amps, phases)) === 'Accepted') return true;
        await this.balancedBy('session');
      }
      return this.balanceSessions();
    });
  }
  /** After a charger accepted a limit and ignored it. Returns false when there is nothing else to try. */
  otherWay(): Promise<boolean> {
    return this.oneByOne(async () => {
      if (this.row.balanced !== 'max') return false;
      await this.clearMax(); await this.balancedBy('session');
      return true;
    });
  }
  private async balancedBy(way: ChargerRow['balanced']) {
    if (this.row.balanced === way) return;
    this.row.balanced = way;
    await sql`update chargers set balanced = ${way} where id = ${this.row.id}`;
  }
  private activeAll() { return sql<Session[]>`select * from sessions where charger_id = ${this.row.id} and active order by id`; }
  private async balanceSessions() {
    const { amps, phases } = this.balancing!, all = await this.activeAll(), n = Math.min(all.length, Math.floor(amps / 6)), results: string[] = [];
    // Several connectors share what the charger gets. When that is too little for each, the first ones go on.
    for (const [i, s] of all.entries()) results.push(await this.setProfile(s.connector_id, 'session', i < n ? Math.min(Math.floor(amps / n), this.chosen ?? Infinity) : 0, s, phases));
    return results.every((r) => r === 'Accepted');
  }
  private async clearMax(): Promise<boolean | null> {
    try { return (await this.command('ClearChargingProfile', { id: PROFILES.balance })).status === 'Accepted'; } catch (e) { if (!(e instanceof CallError)) throw e; return null; }
  }
  private async setMax(amps: number, phases: number): Promise<string> {
    const watts = this.watts, profile = {
      chargingProfileId: PROFILES.balance, stackLevel: 0, chargingProfilePurpose: 'ChargePointMaxProfile', chargingProfileKind: 'Absolute',
      chargingSchedule: { startSchedule: new Date(Date.now() - 60_000).toISOString(), chargingRateUnit: watts ? 'W' : 'A', chargingSchedulePeriod: [{ startPeriod: 0, limit: watts ? amps * 230 * phases : amps }] },
    };
    try { return text((await this.command('SetChargingProfile', { connectorId: 0, csChargingProfiles: profile })).status) ?? 'Rejected'; } catch (e) { if (!(e instanceof CallError)) throw e; return 'NotSupported'; }
  }
  private refusal(results: string[]): string | null {
    if (!results.length || results.includes('Accepted')) return null;
    return results.includes('Rejected') ? 'The charger refused this change.' : 'This charger does not support changing the charging power over OCPP.';
  }

  /** Starts a session with a saved tag, as if its card had been tapped. */
  async startWithTag(tag: Tag, connectorId: number, route: 'local' | 'provider'): Promise<{ ok: boolean; message: string }> {
    if (!this.online) return { ok: false, message: 'The charger is offline.' };
    if (!tag.enabled) return { ok: false, message: 'This tag is blocked.' };
    if (tag.expires_at && tag.expires_at.getTime() < Date.now()) return { ok: false, message: 'This tag has expired.' };
    if (await this.activeOn(connectorId)) return { ok: false, message: 'A session is already running on this connector.' };
    if (route === 'provider') {
      if (!this.row.provider_enabled) return { ok: false, message: 'This charger has no provider.' };
      if (!this.usable) return { ok: false, message: 'The provider is not connected.' };
      try {
        const a = await this.askProvider('Authorize', { idTag: tag.uid });
        const status = a.payload.idTagInfo?.status ?? 'Unknown';
        await this.seen(tag.uid, status);
        if (status !== 'Accepted') return { ok: false, message: `The provider refused this tag (${status}).` };
      } catch (e) { return { ok: false, message: `The provider did not accept the request: ${(e as Error).message}.` }; }
    }
    const pending: PendingStart = { idTag: tag.uid, connectorId, route, source: 'app', until: Date.now() + 180_000 };
    this.pendingStarts.push(pending);
    const cancel = () => { this.pendingStarts = this.pendingStarts.filter((x) => x !== pending); };
    try {
      const a = await this.command('RemoteStartTransaction', { connectorId, idTag: tag.uid });
      if (a.status === 'Accepted') return { ok: true, message: 'The charger accepted. Plug in the cable if it is not connected yet.' };
      cancel();
      return { ok: false, message: 'The charger refused to start. Check that the cable is plugged in and the connector is free.' };
    } catch (e) { cancel(); return { ok: false, message: `The charger did not start: ${(e as Error).message}.` }; }
  }
}

// ---- provider address checks ----

const blocked = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]] as const) blocked.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96]] as const) blocked.addSubnet(net, bits, 'ipv6');
export const isPrivate = (ip: string) => blocked.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4');

/** Keeps users from pointing a provider at the server's own network, or back at this app. */
export function assertPublicHost(url: URL) {
  if (config.allowPrivateProviders) return;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host === new URL(config.publicUrl).hostname) throw new Error('The provider cannot be this app itself');
  if (isIP(host) && isPrivate(host)) throw new Error('The provider address is not public');
}
const safeLookup: any = (host: string, options: any, cb: (...a: any[]) => void) => {
  dnsLookup(host, { ...options, all: true }, (err, list: any) => {
    if (err) return cb(err);
    if (!config.allowPrivateProviders && list.some((a: any) => isPrivate(a.address))) return cb(new Error('The provider address is not public'));
    if (options.all) cb(null, list); else cb(null, list[0].address, list[0].family);
  });
};

// ---- server ----

const links = new Map<number, Link>();
const wss = new WebSocketServer({
  noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false, clientTracking: false,
  handleProtocols: (offered) => [...offered].find((p) => p.toLowerCase() === PROTOCOL) ?? false,
});

export const linkOf = (chargerId: number) => links.get(chargerId) ?? null;
export function linkFor(row: ChargerRow) {
  let l = links.get(row.id);
  if (!l) links.set(row.id, l = new Link(row));
  return l;
}
export async function reloadCharger(id: number) {
  const [row] = await sql<ChargerRow[]>`select * from chargers where id = ${id}`;
  if (row) links.get(id)?.reload(row);
  else { links.get(id)?.disconnect(1000, 'Charger removed'); links.delete(id); }
}
export const tickAll = () => Promise.all([...links.values()].map((l) => l.tick()));
export async function closeAll() { for (const l of links.values()) l.disconnect(1001, 'Server restarting'); }

export const SLUG = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
export const IDENTITY = /^[\x21-\x7e]{1,64}$/;

const attempts = new Limiter(), unknown = new Limiter();
const MAX_UNKNOWN = 30;
/** Counts each unknown address of ours once per caller, so that a charger that is not added yet may keep trying. False when it tried too many. */
function mayGuess(from: string, path: string) {
  const first = unknown.take(`${from}|${path}`, 1, 600);
  if (!first || unknown.take(from, MAX_UNKNOWN, 600)) return true;
  first();
  return false;
}
/** The address each charger last signed in from. It is never blocked by what others try. */
const trusted = new Map<number, string>();

export async function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
  socket.on('error', () => {});
  const refuse = (status: string, headers = '') => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n${headers}\r\n`);
  try {
    if ((req.url ?? '').length > 500) return refuse('414 URI Too Long');
    let parts: string[];
    try {
      let path = new URL(req.url ?? '/', 'http://x').pathname;
      while (path.endsWith('/')) path = path.slice(0, -1);
      parts = path.split('/').slice(1).map(decodeURIComponent);
    } catch { return refuse('400 Bad Request'); }
    const [root, slug, identity] = parts, from = String(req.headers['x-real-ip'] ?? req.socket.remoteAddress);
    if (root !== 'ws' || parts.length !== 3 || !SLUG.test(slug!.toLowerCase()) || !IDENTITY.test(identity!)) return refuse('404 Not Found');
    const [user] = await sql`select id from users where slug = ${slug!.toLowerCase()}`;
    const strange = () => refuse(mayGuess(from, `${slug!.toLowerCase()}/${identity}`) ? '404 Not Found' : '429 Too Many Requests');
    if (!user) return strange();
    const [row] = await sql<ChargerRow[]>`select * from chargers where user_id = ${user.id} and identity = ${identity!}`;
    if (!row) {
      if (unknown.full(from, MAX_UNKNOWN)) return strange();
      const [{ n }] = await sql`select count(*)::int n from pending_chargers where user_id = ${user.id} and identity <> ${identity!}` as any;
      if (n < 20) await sql`insert into pending_chargers ${sql({ user_id: user.id, identity: identity! })} on conflict (user_id, identity) do update set attempts = pending_chargers.attempts + 1, last_at = now()`;
      emit(user.id, { type: 'pending' });
      return strange();
    }
    // Only its address protects a charger without a password, so guessing must not find it either.
    if (!row.password && trusted.get(row.id) !== from && unknown.full(from, MAX_UNKNOWN)) return refuse('429 Too Many Requests');
    if (row.password) {
      const undo = [attempts.take(`${from}|${row.id}`, 10, 300), trusted.get(row.id) === from ? () => {} : attempts.take(`all|${row.id}`, 100, 300)];
      if (undo.includes(null)) return refuse('429 Too Many Requests');
      const auth = Buffer.from((req.headers.authorization ?? '').replace(/^Basic /i, ''), 'base64').toString('utf8');
      const colon = auth.indexOf(':');
      const right = colon >= 0 && await verifyPassword(auth.slice(colon + 1), row.password, 'charger').catch((e) => { if (e instanceof Failure) return null; throw e; });
      if (right === null) { for (const f of undo) f!(); return refuse('503 Service Unavailable'); }
      if (!right) {
        logFrame({ user_id: row.user_id, charger_id: row.id, peer: 'charger', dir: 'in', kind: 'invalid', action: null, msg_id: null, payload: 'Connection refused: wrong or missing password' });
        return refuse('401 Unauthorized', 'WWW-Authenticate: Basic realm="ocpp"\r\n');
      }
      for (const f of undo) f!();
    }
    trusted.set(row.id, from);
    if (socket.destroyed) return;
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('error', () => {}); // without a listener, one invalid frame would end the whole process
      const offered = (req.headers['sec-websocket-protocol'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      if (offered.length && !ws.protocol) {
        logFrame({ user_id: row.user_id, charger_id: row.id, peer: 'charger', dir: 'in', kind: 'invalid', action: null, msg_id: null, payload: `Connection refused: the charger only offers ${offered.join(', ').slice(0, 200)}; OCPP 1.6J is required` });
        setTimeout(() => ws.terminate(), 3000).unref();
        return ws.close(1002, 'OCPP 1.6J is required');
      }
      linkFor(row).attach(ws, req.headers['x-forwarded-proto'] === 'https', from, row.last_seen_at).catch((e) => { console.error(e); ws.terminate(); });
    });
  } catch (e) { console.error('Upgrade failed:', e); refuse('500 Internal Server Error'); }
}
