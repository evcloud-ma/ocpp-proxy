import { config } from './config.ts';
import { maintainLogPartitions, sql } from './db.ts';
import { sendMail } from './mail.ts';
import { notify } from './notify.ts';
import { linkOf, tickAll } from './ocpp/gateway.ts';
import { closeSession, type Session } from './ocpp/sessions.ts';

export async function runJobs() {
  const { offlineAlertSeconds, staleSessionSeconds } = config.jobs;
  // A charger went silent during a session.
  const silent = await sql`
    update chargers c set offline_alerted = true
    where not offline_alerted and last_seen_at < now() - make_interval(secs => ${offlineAlertSeconds})
      and exists (select 1 from sessions s where s.charger_id = c.id and s.active)
    returning id, user_id, name, last_seen_at, (select string_agg(coalesce(tag_name, 'Unknown tag'), ', ') from sessions s where s.charger_id = c.id and s.active) tags`;
  for (const c of silent) {
    const minutes = Math.round((Date.now() - c.last_seen_at.getTime()) / 60_000);
    notify(c.user_id, 'offline_in_session', { subject: `${c.name} went silent during a session`, lines: [`${c.name} has not answered for ${minutes} minutes while a session was running.`, `Tag: ${c.tags}`, 'The charger may still be charging. Its records will be completed when it reconnects.'] });
  }
  const idle = await sql`
    update chargers set offline_alerted = true
    where not offline_alerted and last_seen_at < now() - make_interval(secs => ${offlineAlertSeconds}) returning id, user_id, name`;
  for (const c of idle) notify(c.user_id, 'charger_offline', { subject: `${c.name} is offline`, lines: [`${c.name} has lost its connection.`] });

  // The connector is free again but the end of the session never arrived.
  const stale = await sql<Session[]>`
    select s.* from sessions s join connectors k on k.charger_id = s.charger_id and k.connector_id = s.connector_id
    where s.active and k.status = 'Available' and k.updated_at < now() - make_interval(secs => ${staleSessionSeconds}) and k.updated_at > s.started_at`;
  for (const s of stale) {
    if (linkOf(s.charger_id!)?.online) await closeSession(s, { meterStop: null, at: null, reason: null, review: ['missing-stop'] });
  }
  await tickAll();
}

/** Tells whoever runs the server, once a day, that there is no recent backup. */
async function checkBackups() {
  const [late] = await sql`select at from server_state where key = 'backup_at' and at < now() - interval '36 hours' and not exists (select 1 from server_state where key = 'backup_alert_at' and at > now() - interval '24 hours')`;
  if (!late) return;
  await sql`insert into server_state (key) values ('backup_alert_at') on conflict (key) do update set at = now()`;
  const to = config.adminEmail || (await sql`select email from users order by id limit 1`)[0]?.email;
  console.error(`No good backup since ${late.at.toISOString()}`);
  if (to) await sendMail(to, { subject: 'The backup of OCPP Proxy does not work', lines: [`The last good backup of the database is from ${late.at.toISOString().slice(0, 16).replace('T', ' ')} UTC. A new one should be made every day.`, 'Look at the messages of the backup container on the server (docker compose logs backup), and check that the disk is not full.'] });
}

export function startJobs() {
  let busy = false;
  const every = setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await runJobs(); } catch (e) { console.error('Jobs:', e); } finally { busy = false; }
  }, config.jobs.everyMs);
  const hourly = setInterval(async () => {
    try {
      await maintainLogPartitions();
      await sql`delete from auth_sessions where expires_at < now()`;
      await sql`delete from password_resets where expires_at < now()`;
      await sql`delete from pending_chargers where last_at < now() - interval '7 days'`;
      await checkBackups();
    } catch (e) { console.error('Hourly jobs:', e); }
  }, config.jobs.hourlyMs);
  return () => { clearInterval(every); clearInterval(hourly); };
}
