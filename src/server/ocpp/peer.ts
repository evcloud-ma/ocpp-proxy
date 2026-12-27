import type { WebSocket } from 'ws';

/** The other side answered with an OCPP CALLERROR. */
export class CallError extends Error {
  code: string; details: unknown; raw: string;
  constructor(code: string, description: string, details: unknown = {}, raw = '') {
    super(description || code); this.code = code; this.details = details; this.raw = raw;
  }
}
/** The other side did not answer: it was too slow or the connection closed. */
export class NoAnswer extends Error {
  /** True when the message was sent and the time ran out while the connection stayed open. */
  late: boolean;
  constructor(message: string, late = false) { super(message); this.late = late; }
}

export type Kind = 'call' | 'result' | 'error' | 'invalid';
export interface Answer { payload: any; raw: string }
export interface PeerHooks {
  log(dir: 'in' | 'out', kind: Kind, action: string | null, id: string | null, text: string): void;
  call(id: unknown, action: string, payload: any, raw: string): void;
}
interface Pending { id: string; action: string; text: string; timeout: number; resolve(a: Answer): void; reject(e: Error): void }

// How much one side may have open at a time. OCPP allows one call, so this only stops senders that never wait.
const MAX_OPEN = 50, MAX_OPEN_SIZE = 2_000_000, MAX_QUEUE = 100, MAX_QUEUE_SIZE = 4_000_000;
/** The same value without what Postgres cannot store: NUL characters, which some firmware pads its fields with, and broken Unicode. */
export const storable = (v: any): any => typeof v === 'string' ? v.replaceAll('\u0000', '').toWellFormed()
  : Array.isArray(v) ? v.map(storable) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [storable(k), storable(x)])) : v;
const UNSTORABLE = /\u0000|\\u(0000|d[89a-f])/i;
const isObject = (v: unknown) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** One OCPP-J connection. Keeps at most one unanswered CALL in flight per direction, as OCPP 1.6J requires. */
export class Peer {
  ws: WebSocket;
  private hooks: PeerHooks;
  private queue: Pending[] = [];
  private current: { p: Pending; timer: NodeJS.Timeout } | null = null;
  private queued = 0;
  private inbound = new Map<string, { action: string; size: number }[]>();
  private open_ = { calls: 0, size: 0 };

  constructor(ws: WebSocket, hooks: PeerHooks) {
    this.ws = ws; this.hooks = hooks;
    ws.on('message', (data) => {
      const text = data.toString();
      // Whatever the other side sends, it must never take the server down.
      try { this.receive(text); } catch (e) { console.error('Unreadable frame:', (e as Error).message); this.hooks.log('in', 'invalid', null, null, text); }
    });
    ws.on('close', () => this.abort());
  }

  /** Whether reading is on hold because too many calls wait for an answer. Nothing can be heard meanwhile, not even a pong. */
  get paused() { return this.ws.isPaused; }
  get open() { return this.ws.readyState === 1; }

  /** Sends a CALL. `raw` forwards an original frame byte for byte. */
  call(action: string, payload: unknown, o: { timeout: number; raw?: string; id?: string }): Promise<Answer> {
    if (!this.open) return Promise.reject(new NoAnswer('Not connected'));
    const id = o.id ?? crypto.randomUUID(), body = o.raw ?? JSON.stringify([2, id, action, payload]);
    if (this.queue.length >= MAX_QUEUE || this.queued + body.length > MAX_QUEUE_SIZE) return Promise.reject(new NoAnswer('Too many messages are waiting already'));
    this.queued += body.length;
    return new Promise((resolve, reject) => {
      this.queue.push({ id, action, text: body, timeout: o.timeout, resolve, reject });
      this.next();
    });
  }
  result(id: unknown, payload: unknown) { this.reply(id, 'result', JSON.stringify([3, id, payload])); }
  error(id: unknown, code: string, description: string) { this.reply(id, 'error', JSON.stringify([4, id, code, description, {}])); }
  /** Relays the answer of the other side unchanged. */
  relay(id: unknown, kind: 'result' | 'error', raw: string) { this.reply(id, kind, raw); }

  private reply(id: unknown, kind: Kind, text: string) {
    const key = String(id), calls = this.inbound.get(key), call = calls?.shift();
    if (!call) return; // answered before
    if (!calls!.length) this.inbound.delete(key);
    this.open_.calls--; this.open_.size -= call.size;
    if (this.paused && this.open_.calls < MAX_OPEN / 2 && this.open_.size < MAX_OPEN_SIZE / 2) this.ws.resume();
    this.send(kind, call.action, key, text);
  }
  private send(kind: Kind, action: string | null, id: string, text: string) {
    if (!this.open) return;
    this.ws.send(text);
    this.hooks.log('out', kind, action, id, text);
  }
  private next() {
    if (this.current || !this.open) return;
    const p = this.queue.shift();
    if (!p) return;
    this.queued -= p.text.length;
    const timer = setTimeout(() => this.settle((x) => x.reject(new NoAnswer(`No answer to ${p.action} within ${Math.round(p.timeout / 1000)} s`, true))), p.timeout);
    this.current = { p, timer };
    this.send('call', p.action, p.id, p.text);
  }
  private settle(fn: (p: Pending) => void) {
    const c = this.current;
    if (!c) return;
    clearTimeout(c.timer);
    this.current = null;
    fn(c.p);
    this.next();
  }
  private abort() {
    const waiting = this.queue.splice(0);
    this.queued = 0;
    this.settle((p) => p.reject(new NoAnswer('Connection closed')));
    for (const p of waiting) p.reject(new NoAnswer('Connection closed'));
  }

  private opened(key: string, action: string, text: string) {
    this.inbound.set(key, [...(this.inbound.get(key) ?? []), { action, size: text.length }]);
    this.open_.calls++; this.open_.size += text.length;
    if (this.open_.calls >= MAX_OPEN || this.open_.size >= MAX_OPEN_SIZE) this.ws.pause();
  }
  private receive(text: string) {
    let m: any;
    try { m = JSON.parse(text); } catch { this.hooks.log('in', 'invalid', null, null, text); return; }
    const id = Array.isArray(m) && (typeof m[1] === 'string' || typeof m[1] === 'number') ? m[1] : null;
    if (id === null) { this.hooks.log('in', 'invalid', null, null, text); return; }
    const key = String(id);
    // The id stays as it is, because the answer has to repeat it.
    if (UNSTORABLE.test(text)) for (let i = 2; i < m.length; i++) m[i] = storable(m[i]);
    if (m[0] === 2) {
      if (typeof m[2] !== 'string' || !isObject(m[3] ?? {})) {
        this.hooks.log('in', 'invalid', null, key, text);
        this.opened(key, String(m[2]).slice(0, 100), text);
        return this.error(id, 'FormationViolation', 'Expected [2, id, action, payload]');
      }
      this.hooks.log('in', 'call', m[2], key, text);
      this.opened(key, m[2], text);
      return this.hooks.call(id, m[2], m[3] ?? {}, text);
    }
    if (m[0] === 3 || m[0] === 4) {
      const known = this.current?.p.id === key;
      this.hooks.log('in', m[0] === 3 ? 'result' : 'error', known ? this.current!.p.action : null, key, text);
      if (!known) return; // late or unknown answer: logged, otherwise ignored
      if (m[0] === 3) this.settle((p) => p.resolve({ payload: isObject(m[2]) ? m[2] : {}, raw: text }));
      else this.settle((p) => p.reject(new CallError(typeof m[2] === 'string' ? m[2] : 'GenericError', typeof m[3] === 'string' ? m[3] : '', m[4], text)));
      return;
    }
    this.hooks.log('in', 'invalid', null, key, text);
  }
}
