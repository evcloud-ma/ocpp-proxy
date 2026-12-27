const env = process.env;

function required(name: string): string {
  const v = env[name];
  if (!v) { console.error(`Missing environment variable ${name}`); process.exit(1); }
  return v;
}

export const config = {
  port: Number(env.PORT ?? 3000),
  databaseUrl: required('DATABASE_URL'),
  /** 32+ random characters. Encrypts provider passwords and TOTP secrets. */
  appSecret: required('APP_SECRET'),
  publicUrl: (env.PUBLIC_URL ?? 'http://localhost:3000').replace(/\/$/, ''),
  smtp: {
    host: env.SMTP_HOST ?? '',
    port: Number(env.SMTP_PORT ?? 465),
    user: env.SMTP_USER ?? '',
    pass: env.SMTP_PASS ?? '',
    from: env.SMTP_FROM ?? 'OCPP Proxy <noreply@ocpp.aymane.xyz>',
  },
  /** Who hears about problems of the server itself. Empty: the oldest account. */
  adminEmail: env.ADMIN_EMAIL ?? '',
  /** Only for tests and local development: lets a provider URL point to a private address. */
  allowPrivateProviders: env.ALLOW_PRIVATE_PROVIDERS === 'true',
  logRetentionDays: Number(env.LOG_RETENTION_DAYS ?? 90),
  heartbeatRetentionDays: Number(env.HEARTBEAT_RETENTION_DAYS ?? 7),
  /** How long one stream of live events lasts. The browser opens the next one by itself. */
  streamMs: Number(env.STREAM_MS ?? 15 * 60_000),
  ocpp: {
    pingMs: Number(env.OCPP_PING_MS ?? 30_000),
    deadMs: Number(env.OCPP_DEAD_MS ?? 90_000),
    /** How long the provider may take to answer a charger's message. */
    providerTimeoutMs: Number(env.OCPP_PROVIDER_TIMEOUT_MS ?? 20_000),
    providerConnectMs: Number(env.OCPP_PROVIDER_CONNECT_MS ?? 10_000),
    providerRetryMs: Number(env.OCPP_PROVIDER_RETRY_MS ?? 5_000),
    /** The first wait before a message that the provider did not take is sent again. It doubles each time. */
    queueRetryMs: Number(env.OCPP_QUEUE_RETRY_MS ?? 10_000),
    queueGiveUpMs: Number(env.OCPP_QUEUE_GIVE_UP_MS ?? 24 * 3600_000),
    chargerTimeoutMs: Number(env.OCPP_CHARGER_TIMEOUT_MS ?? 45_000),
    /** How long after a connection the charger is asked what it supports. */
    discoverMs: Number(env.OCPP_DISCOVER_MS ?? 5_000),
    resumeMs: Number(env.OCPP_RESUME_MS ?? 15_000),
    reportMs: Number(env.OCPP_REPORT_MS ?? 2_000),
    heartbeatSeconds: 300,
  },
  /** How much more energy than the time allows is still taken as normal, because clocks and meters are not exact. */
  readingSlackWh: Number(env.READING_SLACK_WH ?? 1500),
  grid: {
    everyMs: Number(env.GRID_EVERY_MS ?? 1000),
    releaseMs: Number(env.GRID_RELEASE_MS ?? 5000),
    /** How long after a change a charger that still draws more is taken to ignore it. */
    followMs: Number(env.GRID_FOLLOW_MS ?? 60_000),
  },
  jobs: {
    everyMs: Number(env.JOBS_EVERY_MS ?? 30_000),
    hourlyMs: Number(env.JOBS_HOURLY_MS ?? 3600_000),
    offlineAlertSeconds: Number(env.OFFLINE_ALERT_SECONDS ?? 300),
    /** Sooner for a charger with load balancing: a peak is made within a quarter of an hour. A good connection can look silent for 45 seconds. */
    balancedAlertSeconds: Number(env.BALANCED_ALERT_SECONDS ?? 120),
    staleSessionSeconds: Number(env.STALE_SESSION_SECONDS ?? 600),
  },
};

if (config.appSecret.length < 32) { console.error('APP_SECRET must have at least 32 characters'); process.exit(1); }
