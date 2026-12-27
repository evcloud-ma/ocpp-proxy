import { migrate, sql } from '../db.ts';
import { config } from '../config.ts';
import { sha256, token } from '../crypto.ts';

// Usage: npm run invite -- ["note about who it is for"]
await migrate();
const code = token(24), note = process.argv.slice(2).join(' ') || null;
await sql`insert into invites (token_hash, note, expires_at) values (${sha256(code)}, ${note}, now() + interval '7 days')`;
console.log(`\nInvite code (one use, valid for 7 days):\n\n  ${code}\n\n  ${config.publicUrl}/app/register?invite=${code}\n`);
await sql.end();
