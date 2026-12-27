import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { accountRoutes, bearer, findUser, publicAuthRoutes } from './auth.ts';
import { apiRoutes } from './api.ts';
import { config } from './config.ts';
import { migrate, sql } from './db.ts';
import { Failure } from './http.ts';
import { startGrids } from './grid.ts';
import { startJobs } from './jobs.ts';
import { mailEnabled } from './mail.ts';
import { closeAll, handleUpgrade } from './ocpp/gateway.ts';
import { flushLogs } from './ocpp/log.ts';

await migrate();
await sql`update chargers set connected_at = null where connected_at is not null`;

const app = Fastify({ logger: false, bodyLimit: 512 * 1024, forceCloseConnections: true });
const origin = new URL(config.publicUrl).origin;

app.addHook('onRequest', async (req, reply) => {
  reply.headers({
    'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin', 'x-frame-options': 'SAMEORIGIN',
    'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
    ...(origin.startsWith('https:') ? { 'strict-transport-security': 'max-age=31536000' } : {}),
  });
  // The matched route, not the address as it was typed: that can be written in more than one way.
  if (req.routeOptions.url?.startsWith('/api/')) reply.header('cache-control', 'no-store');
  // Another site can make a browser send its cookie, but never an API key.
  if (req.method !== 'GET' && req.method !== 'HEAD' && bearer(req) === null && req.headers.origin !== origin) throw new Failure(403, 'This request came from another site.');
});
app.setErrorHandler((e: any, req, reply) => {
  const status = e instanceof Failure ? e.status : (e.statusCode ?? 500);
  if (status >= 500 && !(e instanceof Failure)) console.error(`${req.method} ${req.url.split('?')[0]}`, e);
  reply.code(status).send({ error: e instanceof Failure ? e.message : status < 500 ? 'The request was not valid.' : 'Something went wrong on the server.' });
});

app.get('/healthz', async () => { await sql`select 1`; return { ok: true }; });
publicAuthRoutes(app);
app.register(async (priv) => {
  priv.addHook('preHandler', async (req) => { const u = await findUser(req); if (!u) throw new Failure(401, 'Please sign in.'); req.user = u; });
  accountRoutes(priv);
  apiRoutes(priv);
});

const root = resolve(import.meta.dirname, '../../dist');
if (existsSync(root)) {
  app.register(fastifyStatic, { root, setHeaders: (res, path) => { res.header('cache-control', /\/(assets|fonts)\//.test(path) ? 'public, max-age=31536000, immutable' : 'no-cache'); } });
}
app.setNotFoundHandler((req, reply) => {
  const path = req.url.split('?')[0]!;
  if (path.startsWith('/api/') || path.startsWith('/ws/') || req.method !== 'GET' || !existsSync(root)) return reply.code(404).send({ error: 'Not found.' });
  if (path === '/app' || path.startsWith('/app/')) return reply.sendFile('app/index.html');
  return reply.code(404).sendFile('404.html');
});

app.server.on('upgrade', (req, socket, head) => void handleUpgrade(req, socket, head));
const stopJobs = startJobs(), stopGrids = startGrids();
await app.listen({ port: config.port, host: '0.0.0.0' });
console.log(`Listening on port ${config.port}. Email is ${mailEnabled ? 'on' : 'off'}.`);

let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    stopJobs(); stopGrids();
    await closeAll();
    await app.close();
    await new Promise((r) => setTimeout(r, 300));
    await flushLogs();
    await sql.end({ timeout: 3 });
    process.exit(0);
  });
}
process.on('unhandledRejection', (e) => console.error('Unhandled rejection:', e));
