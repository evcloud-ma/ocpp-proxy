import { sql } from '../db.ts';
import { emit } from '../events.ts';

interface Row { ts: Date; user_id: number; charger_id: number; peer: string; dir: string; kind: string; action: string | null; msg_id: string | null; payload: string }
let rows: Row[] = [], size = 0;
const MAX_ROWS = 20_000, MAX_SIZE = 16_000_000;
let flushing: Promise<void> = Promise.resolve();

export function logFrame(row: Omit<Row, 'ts'>) {
  let payload = row.payload.length > 65536 ? row.payload.slice(0, 65536) + '…' : row.payload;
  payload = payload.replaceAll('\u0000', '');
  if (row.action === 'ChangeConfiguration' && row.kind === 'call' && /AuthorizationKey/i.test(payload)) {
    payload = payload.replace(/("value"\s*:\s*)"[^"]*"/, '$1"***"');
  }
  const full = { ...row, ts: new Date(), payload, msg_id: row.msg_id?.slice(0, 100) ?? null, action: row.action?.slice(0, 100) ?? null };
  if (rows.length < MAX_ROWS && size < MAX_SIZE) { rows.push(full); size += payload.length; }
  emit(row.user_id, { type: 'log', entry: full });
}

export function flushLogs() {
  flushing = flushing.then(async () => {
    while (rows.length) {
      const batch = rows.splice(0, 500);
      for (const r of batch) size -= r.payload.length;
      const beats = batch.filter((r) => r.action === 'Heartbeat'), others = batch.filter((r) => r.action !== 'Heartbeat');
      try {
        if (others.length) await sql`insert into ocpp_log ${sql(others)}`;
        if (beats.length) await sql`insert into heartbeat_log ${sql(beats)}`;
      } catch (e) { console.error('Could not write OCPP logs', (e as Error).message); return; }
    }
  });
  return flushing;
}
setInterval(flushLogs, 500).unref();
