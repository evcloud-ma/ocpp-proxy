/**
 * Sends the readings of a home's electricity meter from Home Assistant to a grid in OCPP Proxy.
 * One file without dependencies, for Node 24: see compose.yml next to it.
 */
const env = process.env, need = (k: string) => env[k] || (console.error(`${k} is missing.`), process.exit(1));
const url = need('PROXY_URL').replace(/\/+$/, ''), key = need('API_KEY'), grid = need('GRID_ID'), ha = need('HA_URL').replace(/\/+$/, '').replace(/^http/, 'ws') + '/api/websocket', token = need('HA_TOKEN');
const total = need('TOTAL'), returned = env.RETURNED, peak = env.PEAK, list = (x = '') => x.split(',').map((y) => y.trim()).filter(Boolean), volts = list(env.VOLTS), amps = list(env.AMPS);
const every = Number(env.EVERY_S ?? 5) * 1000, ids = [...new Set([total, returned, peak, ...volts, ...amps].filter((x): x is string => !!x))];

const values = new Map<string, number>(), scale = new Map<string, number>();
let fresh = false, sentAt = 0, sending = false, state = '', timer: NodeJS.Timeout | undefined;
const say = (s: string) => { if (s !== state) console.log(`${new Date().toISOString()} ${(state = s)}`); };

/** Only sends when the meter itself said something new. Repeating an old value would hide that the meter went silent. */
async function send() {
  clearTimeout(timer); timer = undefined;
  if (!fresh || sending) return;
  const wait = sentAt + every - Date.now();
  if (wait > 0) { timer = setTimeout(send, wait); return; }
  const v = (id?: string) => (id ? values.get(id) : 0), t = v(total), r = v(returned), a = amps.map(v), p = v(peak);
  if (t === undefined || r === undefined || a.includes(undefined)) return say('Waiting for other values from Home Assistant');
  // A phase without a value gets the average of the others: some meters give 0 for a phase that is not measured.
  const seen = volts.map(v).map((x) => (x && x >= 90 ? x : 0)), known = seen.filter(Boolean), mean = known.reduce((n, x) => n + x, 0) / known.length;
  fresh = false; sending = true; sentAt = Date.now();
  try {
    const x = await fetch(`${url}/api/grids/${grid}/meter`, { method: 'POST', signal: AbortSignal.timeout(10_000), headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ total_w: Math.round(t - r), ...(amps.length ? { amps: a } : {}), ...(known.length ? { volts: seen.map((x) => x || mean) } : {}), ...(peak && p !== undefined ? { peak_w: Math.round(p) } : {}) }) });
    const body: any = await x.json().catch(() => null);
    say(x.ok ? (body?.used ? 'Sending readings' : 'Sending readings, but balancing is off for this grid') : `The server refused the readings: ${body?.error ?? x.status}`);
  } catch (e) { say(`The server cannot be reached: ${(e as Error).message}`); }
  sending = false;
  if (fresh) void send();
}

function read(id: string, x: any) {
  // Home Assistant's short form: s is the state, a the attributes. Only what changed is sent.
  const unit = x?.a?.unit_of_measurement; if (unit) scale.set(id, unit === 'kW' ? 1000 : unit === 'mA' ? 0.001 : 1);
  if (x?.s === undefined && x?.lu === undefined && x?.lc === undefined) return;
  if (x.s !== undefined) { const n = x.s === '' ? NaN : Number(x.s); if (Number.isFinite(n)) values.set(id, n * (scale.get(id) ?? 1)); else values.delete(id); }
  if (id === total && values.has(total)) fresh = true;
}

function connect() {
  const ws = new WebSocket(ha); let alive = Date.now(), n = 1, over = false;
  const end = (why: string) => { if (over) return; over = true; clearInterval(beat); values.clear(); fresh = false; say(why); try { ws.close(); } catch { /* it never opened */ } setTimeout(connect, 5000); };
  const beat = setInterval(() => { if (Date.now() - alive > 60_000) end('Home Assistant does not answer'); else if (ws.readyState === 1 && n > 1) ws.send(JSON.stringify({ id: ++n, type: 'ping' })); }, 20_000);
  ws.onerror = () => end('Home Assistant cannot be reached'); ws.onclose = () => end('The connection to Home Assistant ended');
  ws.onmessage = (m) => {
    alive = Date.now();
    const x = JSON.parse(String(m.data));
    if (x.type === 'auth_required') ws.send(JSON.stringify({ type: 'auth', access_token: token }));
    if (x.type === 'auth_invalid') end('Home Assistant refused the token');
    if (x.type === 'auth_ok') ws.send(JSON.stringify({ id: ++n, type: 'subscribe_entities', entity_ids: ids }));
    if (x.type === 'result' && x.success === false) end(`Home Assistant refused the request: ${x.error?.message}`);
    if (x.type !== 'event') return;
    for (const [id, v] of Object.entries<any>(x.event.a ?? {})) read(id, v);
    for (const [id, v] of Object.entries<any>(x.event.c ?? {})) read(id, v['+']);
    for (const id of x.event.r ?? []) values.delete(id);
    if (!timer) void send();
    const gone = ids.filter((id) => !scale.has(id) && !values.has(id)); if (x.event.a && gone.length) say(`Home Assistant has no value for ${gone.join(', ')}`);
  };
}
connect();
