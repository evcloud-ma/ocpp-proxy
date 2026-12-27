import postgres from 'postgres';
import { config } from './config.ts';

export const sql = postgres(config.databaseUrl, {
  max: 8,
  onnotice: () => {},
  // int8 and numeric columns here always fit a JS number.
  types: { num: { to: 1700, from: [20, 1700], parse: (x: string) => Number(x), serialize: (x: number) => String(x) } },
});

const migrations: string[] = [`
create table users (
  id bigserial primary key,
  username text not null, email text not null, slug text not null,
  password text not null, totp_secret text, totp_enabled boolean not null default false,
  totp_last_step bigint not null default 0, recovery jsonb not null default '[]',
  timezone text not null default 'Europe/Paris', notify jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create unique index on users (lower(username));
create unique index on users (lower(email));
create unique index on users (slug);

create table invites (
  token_hash text primary key, note text, created_at timestamptz not null default now(),
  expires_at timestamptz not null, used_at timestamptz, used_by bigint references users on delete set null
);
create table auth_sessions (
  token_hash text primary key, user_id bigint not null references users on delete cascade,
  created_at timestamptz not null default now(), expires_at timestamptz not null
);
create index on auth_sessions (user_id);
create table password_resets (
  token_hash text primary key, user_id bigint not null references users on delete cascade, expires_at timestamptz not null
);

create table tariffs (
  id bigserial primary key, user_id bigint not null references users on delete cascade,
  name text not null, data jsonb not null, created_at timestamptz not null default now()
);

create table chargers (
  id bigserial primary key, user_id bigint not null references users on delete cascade,
  identity text not null, name text not null, password text,
  provider_enabled boolean not null default false, provider_url text, provider_identity text, provider_password text,
  tariff_id bigint references tariffs on delete set null,
  vendor text, model text, serial text, firmware text, last_boot jsonb,
  connected_at timestamptz, last_seen_at timestamptz, secure boolean, offline_alerted boolean not null default false,
  created_at timestamptz not null default now(),
  unique (user_id, identity)
);
create table connectors (
  charger_id bigint not null references chargers on delete cascade, connector_id int not null,
  status text not null, error_code text, info text, updated_at timestamptz not null default now(),
  payload jsonb, provider_dirty boolean not null default false,
  primary key (charger_id, connector_id)
);
create table pending_chargers (
  user_id bigint not null references users on delete cascade, identity text not null,
  attempts int not null default 1, last_at timestamptz not null default now(), primary key (user_id, identity)
);

create table tags (
  id bigserial primary key, user_id bigint not null references users on delete cascade,
  uid text not null, name text not null, route text not null default 'local' check (route in ('local','provider')),
  enabled boolean not null default true, expires_at timestamptz,
  tariff_id bigint references tariffs on delete set null, created_at timestamptz not null default now()
);
create unique index on tags (user_id, upper(uid));
create table seen_tags (
  user_id bigint not null references users on delete cascade, uid text not null,
  charger_id bigint references chargers on delete set null, last_at timestamptz not null default now(),
  taps int not null default 1, result text, primary key (user_id, uid)
);

create sequence local_tx_id start 1500000000 maxvalue 2147483000 cycle minvalue 1500000000;
create table sessions (
  id bigserial primary key, user_id bigint not null references users on delete cascade,
  charger_id bigint references chargers on delete set null, charger_name text not null, charger_identity text not null,
  connector_id int not null, tag_id bigint references tags on delete set null, tag_name text, id_tag text not null,
  route text not null check (route in ('local','provider')), source text not null default 'tap',
  tx_id bigint not null, provider_tx_id bigint, auth_status text not null default 'Accepted',
  active boolean not null default true,
  started_at timestamptz not null, stopped_at timestamptz,
  meter_start numeric not null, meter_stop numeric, last_wh numeric, last_sample_at timestamptz,
  power_w numeric, soc numeric, energy_wh numeric, stop_reason text,
  review text[] not null default '{}', tariff jsonb, cost jsonb, cost_total numeric,
  created_at timestamptz not null default now()
);
create index on sessions (user_id, started_at desc);
create index on sessions (charger_id, tx_id);
create index on sessions (charger_id) where active;
create table samples (
  session_id bigint not null references sessions on delete cascade, ts timestamptz not null,
  wh numeric, power_w numeric, soc numeric, status text
);
create index on samples (session_id, ts);

create table provider_queue (
  id bigserial primary key, charger_id bigint not null references chargers on delete cascade,
  session_id bigint references sessions on delete cascade, action text not null, payload jsonb not null,
  attempts int not null default 0, created_at timestamptz not null default now()
);
create index on provider_queue (charger_id, id);

create table ocpp_log (
  id bigserial, ts timestamptz not null, user_id bigint not null, charger_id bigint not null,
  peer text not null, dir text not null, kind text not null, action text, msg_id text, payload text not null
) partition by range (ts);
create index on ocpp_log (charger_id, ts desc);
create index on ocpp_log (user_id, ts desc);
create table heartbeat_log (like ocpp_log including defaults) partition by range (ts);
create index on heartbeat_log (charger_id, ts desc);
create index on heartbeat_log (user_id, ts desc);
`, `
alter table tags add column form text not null default 'card' check (form in ('card','fob','sticker','wristband','phone','other'));
create table tag_images (
  tag_id bigint primary key references tags on delete cascade, type text not null, data bytea not null, version text not null
);
`, `
alter table chargers add column config jsonb, add column mask_local boolean not null default true;
alter table connectors add column limits jsonb;
alter table sessions add column offered_a numeric, add column currents jsonb;
update connectors k set provider_dirty = true from chargers c where c.id = k.charger_id and c.provider_enabled
  and exists (select 1 from sessions s where s.charger_id = k.charger_id and s.connector_id = k.connector_id and s.active and s.route = 'local');
`, `
-- Readings are numbered per session in the order they arrive, so that a browser can ask for the ones it misses.
alter table samples add column n int;
update samples x set n = y.n from (select ctid, row_number() over (partition by session_id order by ts, ctid) n from samples) y where x.ctid = y.ctid;
alter table samples alter column n set not null, add primary key (session_id, n);
alter table sessions add column sample_count int not null default 0;
update sessions s set sample_count = c.n from (select session_id, count(*) n from samples group by session_id) c where c.session_id = s.id;
`, `
-- Limits live in the charger, not here. The per-phase values of a reading are lists for L1, L2 and L3.
alter table connectors drop column limits;
alter table samples add column offered_a numeric, add column currents jsonb, add column powers jsonb, add column volts jsonb;
`, `
create table api_keys (
  id bigserial primary key, user_id bigint not null references users on delete cascade, name text not null,
  token_hash text not null unique, hint text not null, created_at timestamptz not null default now(), last_used_at timestamptz
);
create index on api_keys (user_id);
`, `
-- The user's own texts in the PDF report.
alter table users add column report_header text not null default '', add column report_notes text not null default '';
`, `
-- What the provider still has to hear or said about the last boot: 'unseen', 'Pending' or 'Rejected'. Null when it accepted it.
alter table chargers add column provider_boot text;
`, `
-- When a waiting message may be sent again, and when the provider first failed to take it.
alter table provider_queue add column next_at timestamptz not null default now(), add column tried_at timestamptz;
`, `
-- 0: counts, 1: looks wrong and does not count until someone looked at it, 2: taken out by hand.
alter table samples add column flag smallint not null default 0;
-- The meter values as the charger reported them, kept when others are used. readings_rev grows whenever a flag changes.
alter table sessions add column reported_start numeric, add column reported_stop numeric, add column reviewed_at timestamptz, add column readings_rev int not null default 0;
`, `
-- Facts about this server. backup_at is written by the backup container after each good dump.
create table server_state (key text primary key, at timestamptz not null default now());
insert into server_state (key) values ('backup_at');
`, `
-- A connection to the network, with the limits that its chargers have to stay within together.
create table grids (
  id bigserial primary key, user_id bigint not null references users on delete cascade, name text not null, timezone text not null, enabled boolean not null default false,
  rules jsonb not null, peak_w numeric not null default 0, peak_month text, base_w numeric, created_at timestamptz not null default now()
);
create index on grids (user_id);
-- grid_share is a percentage. balanced: how this app limits the charger now, 'max' or 'session'. Null when it does not.
alter table chargers add column grid_id bigint references grids on delete set null, add column grid_share numeric, add column grid_max_a int not null default 16,
  add column grid_phases smallint not null default 1, add column grid_phase smallint not null default 1, add column balanced text;
create index on chargers (grid_id);
`];

export async function migrate() {
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(724001)`;
    await tx`create table if not exists migrations (version int primary key, at timestamptz not null default now())`;
    const [{ v }] = await tx`select coalesce(max(version), 0)::int v from migrations`;
    for (let i = v; i < migrations.length; i++) {
      await tx.unsafe(migrations[i]!);
      await tx`insert into migrations (version) values (${i + 1})`;
    }
  });
  await maintainLogPartitions();
}

/** Creates today's and the next days' log partitions and drops the expired ones. */
export async function maintainLogPartitions(now = new Date()) {
  const day = (offset: number) => new Date(now.getTime() + offset * 86400_000).toISOString().slice(0, 10);
  for (const [table, keep] of [['ocpp_log', config.logRetentionDays], ['heartbeat_log', config.heartbeatRetentionDays]] as const) {
    for (let i = -1; i <= 3; i++) {
      await sql.unsafe(`create table if not exists ${table}_${day(i).replaceAll('-', '')} partition of ${table} for values from ('${day(i)}') to ('${day(i + 1)}')`);
    }
    const oldest = `${table}_${day(-keep).replaceAll('-', '')}`;
    const rows = await sql`select c.relname from pg_inherits i join pg_class c on c.oid = i.inhrelid where i.inhparent = ${table}::regclass`;
    for (const { relname } of rows) {
      if (relname < oldest) await sql.unsafe(`drop table if exists ${relname}`);
    }
  }
}
