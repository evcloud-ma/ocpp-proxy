import { sql } from '../db.ts';
import { emit } from '../events.ts';
import { storable } from './peer.ts';

interface Row { ts: Date; user_id: number; charger_id: number; peer: string; dir: string; kind: string; action: string | null; msg_id: string | null; payload: string }
let rows: Row[] = [], size = 0;
const MAX_ROWS = 20_000, MAX_SIZE = 16_000_000;
let flushing: Promise<void> = Promise.resolve();

export function logFrame(row: Omit<Row, 'ts'>) {
  let payload = row.payload.length > 65536 ? row.payload.slice(0, 65536) + '…' : row.payload;
  payload = storable(payload);
  if (row.action === 'ChangeConfiguration' && row.kind === 'call' && /AuthorizationKey/i.test(payload)) {
    payload = payload.replace(/("value"\s*:\s*)"[^"]*"/, '$1"***"');
  }
  const full = { ...row, ts: new Date(), payload, msg_id: storable(row.msg_id?.slice(0, 100) ?? null), action: storable(row.action?.slice(0, 100) ?? null) };
  if (rows.length < MAX_ROWS && size < MAX_SIZE) { rows.push(full); size += payload.length; }
  emit(row.user_id, { type: 'log', entry: full });
}

/** Stores the rows together, or one by one when something is wrong with one of them. */
async function store(table: string, batch: Row[]) {
  if (!batch.length) return;
  try { await sql`insert into ${sql(table)} ${sql(batch)}`; return; } catch (e) { console.error('Could not write OCPP logs together:', (e as Error).message); }
  let lost = 0, last = '';
  for (const [i, r] of batch.entries()) {
    try { await sql`insert into ${sql(table)} ${sql(r)}`; } catch (e) {
      last = (e as Error).message; lost++;
      if (lost === 5 && i === 4) { lost = batch.length; break; } // the database itself is in trouble
    }
  }
  if (lost) console.error(`Lost ${lost} OCPP log rows: ${last}`);
}

export function flushLogs() {
  flushing = flushing.then(async () => {
    while (rows.length) {
      const batch = rows.splice(0, 500);
      for (const r of batch) size -= r.payload.length;
      await store('ocpp_log', batch.filter((r) => r.action !== 'Heartbeat'));
      await store('heartbeat_log', batch.filter((r) => r.action === 'Heartbeat'));
    }
  });
  return flushing;
}
setInterval(flushLogs, 500).unref();
