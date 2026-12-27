import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:net';
import { once } from 'node:events';
import { resolve } from 'node:path';
import postgres from 'postgres';
import { WebSocket, WebSocketServer } from 'ws';

const ADMIN = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:test@127.0.0.1:55433/postgres';
const root = resolve(import.meta.dirname, '../..');
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function until<T>(fn: () => T | Promise<T>, what = 'condition', ms = 6000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(25);
  }
}
export async function freePort() {
  const s = createServer(); s.listen(0, '127.0.0.1'); await once(s, 'listening');
  const { port } = s.address() as any; s.close(); await once(s, 'close'); return port as number;
}

export class App {
  port = 0; url = ''; env: Record<string, string> = {}; proc!: ChildProcess; output = ''; sql!: postgres.Sql; private admin!: postgres.Sql; private db = '';
  async start(extra: Record<string, string> = {}) {
    this.db = `t_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
    this.admin = postgres(ADMIN, { max: 1 });
    await this.admin.unsafe(`create database ${this.db}`);
    const dbUrl = ADMIN.replace(/\/[^/]*$/, `/${this.db}`);
    this.port = await freePort(); this.url = `http://127.0.0.1:${this.port}`;
    this.env = { PATH: process.env.PATH!, TZ: 'UTC', DATABASE_URL: dbUrl, APP_SECRET: 'x'.repeat(40), PORT: String(this.port), PUBLIC_URL: this.url, ALLOW_PRIVATE_PROVIDERS: 'true',
      OCPP_PROVIDER_TIMEOUT_MS: '1000', OCPP_PROVIDER_RETRY_MS: '150', OCPP_PROVIDER_CONNECT_MS: '1000', OCPP_CHARGER_TIMEOUT_MS: '1000', JOBS_EVERY_MS: '200', OCPP_DISCOVER_MS: '60000', OCPP_QUEUE_RETRY_MS: '100', READING_SLACK_WH: '100000', OCPP_QUEUE_GIVE_UP_MS: '3000', ...extra };
    this.sql = postgres(dbUrl, { max: 2, types: { num: { to: 1700, from: [20, 1700], parse: (x: string) => Number(x), serialize: String } } });
    await this.boot();
    return this;
  }
  async boot() {
    this.proc = spawn(process.execPath, ['src/server/index.ts'], { cwd: root, env: this.env });
    for (const s of [this.proc.stdout!, this.proc.stderr!]) s.on('data', (d) => { this.output += d; });
    await until(async () => { if (this.proc.exitCode !== null) throw new Error(this.output); return (await fetch(this.url + '/healthz').catch(() => null))?.ok; }, 'the server', 20_000);
  }
  async halt(signal: NodeJS.Signals = 'SIGTERM') { if (this.proc.exitCode === null) { this.proc.kill(signal); await once(this.proc, 'exit'); } }
  async stop() { await this.halt(); await this.sql.end(); await this.admin.unsafe(`drop database ${this.db} with (force)`); await this.admin.end(); }
  invite() {
    const out = execFileSync(process.execPath, ['src/server/cli/invite.ts'], { cwd: root, env: this.env, encoding: 'utf8' });
    return out.match(/^ {2}([\w-]{20,})$/m)![1]!;
  }
  async user(name = 'user' + Math.random().toString(36).slice(2, 7)) {
    const c = new Client(this);
    const r = await c.req('POST', '/api/auth/register', { invite: this.invite(), username: name, email: `${name}@example.com`, slug: name, password: 'correct horse', timezone: 'Europe/Paris' }, { 'x-real-ip': `test-${name}` });
    if (r.status !== 200) throw new Error(`register: ${JSON.stringify(r.body)}`);
    return Object.assign(c, { name });
  }
}

export class Client {
  cookie = ''; app: App;
  constructor(app: App) { this.app = app; }
  async req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const r = await fetch(this.app.url + path, { method, headers: { origin: this.app.url, cookie: this.cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = r.headers.get('set-cookie');
    if (set) this.cookie = set.split(';')[0]!;
    return { status: r.status, body: (await r.json().catch(() => null)) as any };
  }
  async ok(method: string, path: string, body?: unknown) {
    const r = await this.req(method, path, body);
    if (r.status !== 200) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  }
  charger(o: Record<string, unknown> = {}): Promise<{ id: number }> { return this.ok('POST', '/api/chargers', { name: 'Garage', identity: 'CP1', ...o }); }
  tag(uid: string, o: Record<string, unknown> = {}): Promise<{ id: number }> { return this.ok('POST', '/api/tags', { uid, name: 'Tag ' + uid, route: 'local', ...o }); }
  async sessions(q = '') { return (await this.ok('GET', '/api/sessions' + q)).sessions as any[]; }
  async overview() { return this.ok('GET', '/api/overview'); }
}

export type Reply = { type: 3 | 4; payload: any; code?: string; raw: string };
/** Shared by the simulated charger and the simulated provider. */
export class Endpoint {
  ws!: WebSocket; frames: string[] = []; sent: string[] = []; calls: { action: string; payload: any; id: any; raw: string }[] = [];
  on: Record<string, (p: any, id: any) => any> = {};
  closed: { code: number; reason: string } | null = null;
  private waiting = new Map<string, (r: Reply) => void>(); private n = 0;
  bind(ws: WebSocket) {
    this.ws = ws; this.closed = null;
    ws.on('close', (code, reason) => { this.closed = { code, reason: String(reason) }; });
    ws.on('error', () => {});
    ws.on('message', async (d) => {
      const raw = d.toString(); this.frames.push(raw);
      const m = JSON.parse(raw);
      if (m[0] !== 2) { this.waiting.get(String(m[1]))?.({ type: m[0], payload: m[0] === 3 ? m[2] : m[4], code: m[0] === 4 ? m[2] : undefined, raw }); this.waiting.delete(String(m[1])); return; }
      this.calls.push({ action: m[2], payload: m[3], id: m[1], raw });
      const h = this.on[m[2]] ?? this.on['*'];
      const r = h ? await h(m[3], m[1]) : {};
      if (r === undefined) return; // stays silent
      this.raw(typeof r === 'string' ? r : JSON.stringify([3, m[1], r]));
    });
  }
  raw(text: string) { this.sent.push(text); this.ws.send(text); }
  call(action: string, payload: any = {}, o: { id?: any; raw?: string; timeout?: number } = {}): Promise<Reply> {
    const id = o.id ?? `m${++this.n}-${Math.random().toString(36).slice(2, 8)}`;
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error(`No answer to ${action}`)), o.timeout ?? 8000);
      this.waiting.set(String(id), (r) => { clearTimeout(t); res(r); });
      this.raw(o.raw ?? JSON.stringify([2, id, action, payload]));
    });
  }
  of(action: string) { return this.calls.filter((c) => c.action === action); }
  close() { this.ws.terminate(); }
}

export const BOOT = { chargePointVendor: 'Sim', chargePointModel: 'S1', chargePointSerialNumber: 'SN1', firmwareVersion: '1.0' };
export class Charger extends Endpoint {
  app: App; path: string; opts: any;
  constructor(app: App, path: string, opts: { password?: string; user?: string; protocols?: string[]; from?: string } = {}) { super(); this.app = app; this.path = path; this.opts = opts; this.on.RemoteStartTransaction = () => ({ status: 'Accepted' }); this.on.RemoteStopTransaction = () => ({ status: 'Accepted' }); }
  async connect() {
    const ws = new WebSocket(`ws://127.0.0.1:${this.app.port}/ws/${this.path}`, this.opts.protocols ?? ['ocpp1.6'], { ...(this.opts.from ? { headers: { 'x-real-ip': this.opts.from } } : {}), ...(this.opts.password !== undefined ? { auth: `${this.opts.user ?? 'CP1'}:${this.opts.password}` } : {}) });
    this.bind(ws);
    await new Promise<void>((res, rej) => { ws.once('open', () => res()); ws.once('error', rej); });
    return this;
  }
  async boot() { await this.connect(); return this.call('BootNotification', BOOT); }
  status(connectorId: number, status: string, errorCode = 'NoError') { return this.call('StatusNotification', { connectorId, status, errorCode, timestamp: new Date().toISOString() }); }
  auth(idTag: string) { return this.call('Authorize', { idTag }).then((r) => r.payload.idTagInfo.status as string); }
  start(idTag: string, meterStart = 1000, o: any = {}) { return this.call('StartTransaction', { connectorId: 1, idTag, meterStart, timestamp: new Date().toISOString(), ...o }); }
  meter(transactionId: number | undefined, wh: number | string, o: any = {}, sample: any = {}) { return this.call('MeterValues', { connectorId: 1, transactionId, meterValue: [{ timestamp: new Date().toISOString(), sampledValue: [{ value: String(wh), ...sample }] }], ...o }); }
  stop(transactionId: number, meterStop: number, o: any = {}) { return this.call('StopTransaction', { transactionId, meterStop, timestamp: new Date().toISOString(), ...o }); }
}

/** A minimal OCPP 1.6 backend standing in for the third-party provider. */
export class Provider extends Endpoint {
  server!: WebSocketServer; port = 0; path = ''; auth: string | undefined; connections = 0; nextTx = 100; accepted = new Set(['GOOD']);
  constructor() {
    super();
    this.on.BootNotification = () => ({ status: 'Accepted', currentTime: '2026-01-01T00:00:00Z', interval: 77 });
    this.on.Heartbeat = () => ({ currentTime: '2026-01-01T00:00:01Z' });
    this.on.Authorize = (p) => ({ idTagInfo: { status: this.accepted.has(p.idTag) ? 'Accepted' : 'Invalid', parentIdTag: 'GROUP' } });
    this.on.StartTransaction = (p) => ({ transactionId: this.nextTx++, idTagInfo: { status: this.accepted.has(p.idTag) ? 'Accepted' : 'Invalid' } });
    this.on.StopTransaction = () => ({ idTagInfo: { status: 'Accepted' } });
  }
  async listen() {
    this.port ||= await freePort();
    this.server = new WebSocketServer({ port: this.port, host: '127.0.0.1', handleProtocols: () => 'ocpp1.6' });
    this.server.on('connection', (ws, req) => { this.path = req.url!; this.auth = req.headers.authorization; this.connections++; this.bind(ws); });
    await once(this.server, 'listening');
    return this;
  }
  get url() { return `ws://127.0.0.1:${this.port}/ocpp`; }
  async down() { for (const c of this.server.clients) c.terminate(); await new Promise((r) => this.server.close(r)); }
}

export class Mailbox {
  server!: Server; port = 0; mails: { to: string; body: string }[] = [];
  async listen() {
    this.server = createServer((s) => {
      let data = false, to = '', body = '', buf = '';
      s.write('220 test\r\n'); s.on('error', () => {});
      s.on('data', (d) => {
        buf += d;
        for (let i; (i = buf.indexOf('\r\n')) >= 0;) {
          const l = buf.slice(0, i); buf = buf.slice(i + 2);
          if (data) { if (l === '.') { data = false; this.mails.push({ to, body }); s.write('250 ok\r\n'); } else body += l + '\n'; continue; }
          if (/^EHLO/i.test(l)) s.write('250 test\r\n');
          else if (/^RCPT/i.test(l)) { to = l.match(/<(.*)>/)![1]!; s.write('250 ok\r\n'); }
          else if (/^DATA/i.test(l)) { data = true; body = ''; s.write('354 go\r\n'); }
          else if (/^QUIT/i.test(l)) s.end('221 bye\r\n');
          else s.write('250 ok\r\n');
        }
      });
    });
    this.server.listen(0, '127.0.0.1'); await once(this.server, 'listening'); this.port = (this.server.address() as any).port; return this;
  }
  /** Decodes quoted-printable well enough for assertions. */
  text(i = this.mails.length - 1) { return this.mails[i]!.body.replace(/=\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))); }
}
