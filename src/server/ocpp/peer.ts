import type { WebSocket } from 'ws';

/** The other side answered with an OCPP CALLERROR. */
export class CallError extends Error {
  code: string; details: unknown; raw: string;
  constructor(code: string, description: string, details: unknown = {}, raw = '') {
    super(description || code); this.code = code; this.details = details; this.raw = raw;
  }
}
/** The other side did not answer: it was too slow or the connection closed. */
export class NoAnswer extends Error {}

export type Kind = 'call' | 'result' | 'error' | 'invalid';
export interface Answer { payload: any; raw: string }
export interface PeerHooks {
  log(dir: 'in' | 'out', kind: Kind, action: string | null, id: string | null, text: string): void;
  call(id: unknown, action: string, payload: any, raw: string): void;
}
interface Pending { id: string; action: string; text: string; timeout: number; resolve(a: Answer): void; reject(e: Error): void }

const isObject = (v: unknown) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** One OCPP-J connection. Keeps at most one unanswered CALL in flight per direction, as OCPP 1.6J requires. */
export class Peer {
  ws: WebSocket;
  private hooks: PeerHooks;
  private queue: Pending[] = [];
  private current: { p: Pending; timer: NodeJS.Timeout } | null = null;
  private inbound = new Map<string, string>();

  constructor(ws: WebSocket, hooks: PeerHooks) {
    this.ws = ws; this.hooks = hooks;
    ws.on('message', (data) => {
      const text = data.toString();
      // Whatever the other side sends, it must never take the server down.
      try { this.receive(text); } catch (e) { console.error('Unreadable frame:', (e as Error).message); this.hooks.log('in', 'invalid', null, null, text); }
    });
    ws.on('close', () => this.abort());
  }

  get open() { return this.ws.readyState === 1; }

  /** Sends a CALL. `raw` forwards an original frame byte for byte. */
  call(action: string, payload: unknown, o: { timeout: number; raw?: string; id?: string }): Promise<Answer> {
    if (!this.open) return Promise.reject(new NoAnswer('Not connected'));
    const id = o.id ?? crypto.randomUUID();
    return new Promise((resolve, reject) => {
      this.queue.push({ id, action, text: o.raw ?? JSON.stringify([2, id, action, payload]), timeout: o.timeout, resolve, reject });
      this.next();
    });
  }
  result(id: unknown, payload: unknown) { this.reply(id, 'result', JSON.stringify([3, id, payload])); }
  error(id: unknown, code: string, description: string) { this.reply(id, 'error', JSON.stringify([4, id, code, description, {}])); }
  /** Relays the answer of the other side unchanged. */
  relay(id: unknown, kind: 'result' | 'error', raw: string) { this.reply(id, kind, raw); }

  private reply(id: unknown, kind: Kind, text: string) {
    const action = this.inbound.get(String(id)) ?? null;
    this.inbound.delete(String(id));
    this.send(kind, action, String(id), text);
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
    const timer = setTimeout(() => this.settle((x) => x.reject(new NoAnswer(`No answer to ${p.action} within ${Math.round(p.timeout / 1000)} s`))), p.timeout);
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
    this.settle((p) => p.reject(new NoAnswer('Connection closed')));
    for (const p of waiting) p.reject(new NoAnswer('Connection closed'));
  }

  private receive(text: string) {
    let m: any;
    try { m = JSON.parse(text); } catch { this.hooks.log('in', 'invalid', null, null, text); return; }
    const id = Array.isArray(m) && (typeof m[1] === 'string' || typeof m[1] === 'number') ? m[1] : null;
    if (id === null) { this.hooks.log('in', 'invalid', null, null, text); return; }
    const key = String(id);
    if (m[0] === 2) {
      if (typeof m[2] !== 'string' || !isObject(m[3] ?? {})) {
        this.hooks.log('in', 'invalid', null, key, text);
        return this.error(id, 'FormationViolation', 'Expected [2, id, action, payload]');
      }
      this.hooks.log('in', 'call', m[2], key, text);
      if (this.inbound.size > 100) this.inbound.clear();
      this.inbound.set(key, m[2]);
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
