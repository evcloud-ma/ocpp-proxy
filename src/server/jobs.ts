import { config } from './config.ts';
import { maintainLogPartitions, sql } from './db.ts';
import { gridStatus } from './grid.ts';
import { sendMail } from './mail.ts';
import { notify } from './notify.ts';
import { linkOf, tickAll } from './ocpp/gateway.ts';
import { closeSession, type Session } from './ocpp/sessions.ts';

export async function runJobs() {
  const { offlineAlertSeconds, balancedAlertSeconds, staleSessionSeconds } = config.jobs;
  // A charger went silent during a session. After a restart of this server, chargers first get the time to come back.
  const soon = process.uptime() > balancedAlertSeconds ? balancedAlertSeconds : offlineAlertSeconds;
  const silent = await sql`
    update chargers c set offline_alerted = true
    from chargers x left join grids g on g.id = x.grid_id and g.enabled
    where x.id = c.id and not c.offline_alerted and c.last_seen_at < now() - make_interval(secs => case when g.id is null then ${offlineAlertSeconds}::float8 else ${soon}::float8 end)
      and exists (select 1 from sessions s where s.charger_id = c.id and s.active)
    returning c.id, c.user_id, c.name, c.last_seen_at, c.grid_phases, g.id grid_id, g.name grid_name, (select string_agg(coalesce(tag_name, 'Unknown tag'), ', ') from sessions s where s.charger_id = c.id and s.active) tags`;
  for (const c of silent) {
    const minutes = Math.round((Date.now() - c.last_seen_at.getTime()) / 60_000);
    if (c.grid_id) {
      const told = gridStatus(c.grid_id)?.chargers[c.id], kw = told ? (told.limit * 230 * c.grid_phases / 1000).toFixed(1) : '';
      const last = !told ? 'It probably keeps charging at the last limit it got.' : told.limit ? `It probably keeps charging at the last limit it got: up to ${told.limit} A, about ${kw} kW.` : 'It was on hold, so it should not be charging now.';
      notify(c.user_id, 'offline_in_session', { subject: `${c.name} lost its connection: load balancing cannot slow it down`, lines: [
        `${c.name} has not answered for ${minutes} minutes while a session was running. Until it is back, the app cannot lower its power when ${c.grid_name} uses more.`, `${last}${told && !told.confirmed ? ' The charger did not confirm that limit, so it may be another one.' : ''}`,
        'To stay below your limits, stop or slow down charging at the charger or in the car, or keep other large appliances off.', `Tag: ${c.tags}`, 'Load balancing goes on by itself when the charger reconnects.'] });
      continue;
    }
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
