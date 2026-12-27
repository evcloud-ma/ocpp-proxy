import { sql } from '../db.ts';

// Usage: npm run reset-2fa -- <username>
// For someone who lost both the phone and the recovery codes. Make sure that it is really them who ask.
const name = process.argv[2]?.toLowerCase() ?? '';
const [u] = name ? await sql`update users set totp_enabled = false, totp_secret = null, recovery = '[]' where lower(username) = ${name} returning username` : [];
console.log(u ? `Two-factor authentication is off for ${u.username}. The password still works.` : 'No such user. Usage: npm run reset-2fa -- <username>');
await sql.end();
process.exit(u ? 0 : 1);
