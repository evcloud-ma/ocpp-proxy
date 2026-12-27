import { sql } from './db.ts';
import { config } from './config.ts';
import { sendMail, type Mail } from './mail.ts';

/** Email notifications and whether each is on for users who never changed it. */
export const NOTIFICATIONS = {
  offline_in_session: true, fault: true, session_start: false, session_stop: false, charger_offline: false, provider_down: false, charger_replaced: true, provider_lost: true,
} as const;
export type Notification = keyof typeof NOTIFICATIONS;

const recent = new Map<string, number>();
export function notify(userId: number, type: Notification, mail: Mail) {
  // The same message at most once every 10 minutes, so a flapping charger cannot flood a mailbox.
  const key = `${userId}|${type}|${mail.subject}`, now = Date.now();
  if (type !== 'session_start' && type !== 'session_stop') {
    if ((recent.get(key) ?? 0) > now - 600_000) return;
    if (recent.size > 1000) recent.clear();
    recent.set(key, now);
  }
  void (async () => {
    const [u] = await sql`select email, notify from users where id = ${userId}`;
    if (!u || !(u.notify[type] ?? NOTIFICATIONS[type])) return;
    await sendMail(u.email, { ...mail, link: { label: 'Open the dashboard', url: `${config.publicUrl}/app` } });
  })().catch((e) => console.error('Notification failed:', e.message));
}
