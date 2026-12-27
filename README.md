# OCPP Proxy

Sits between OCPP 1.6J chargers and the OCPP backend they already use. Saved tags are handled here,
with their own prices and records. Everything else is forwarded unchanged.

- Chargers connect to `wss://ocpp.aymane.xyz/ws/<address name>/<charger id>` (or `ws://` for old ones).
- The public page is `/`, the dashboard is `/app`. It can be installed as an app, which always opens the dashboard.
- [Screenshots](SCREENSHOTS.md)

## How a tag is handled

| Tag | Decided by | Provider sees |
| --- | --- | --- |
| Saved, "This app" | this app, on every charger of the account | the connector as unavailable while it is in use |
| Saved, "Your provider" | the provider | a normal tap, also when started from the dashboard |
| Unknown | the provider | the original messages, byte for byte |

If the provider is down, local tags keep working and unknown tags are refused. Start, meter and stop
messages of provider sessions are stored and sent in order when it returns.

Showing a connector as unavailable during local sessions can be turned off per charger. Faults and free
connectors are always reported as they are.

## What a charger can do

Nothing is specific to a brand or model. A few seconds after a charger first connects, and again after a
firmware change, the app asks for its settings and tries commands that change nothing. It also learns from
every later answer. The dashboard shows only the controls that this charger supports, and an editor for each setting that
it lists. "Explore again" repeats this.

- Current limits and phases are charging profiles kept by the charger itself: a `TxDefaultProfile` that stays, plus a
  `TxProfile` for the running session. The app stores none of it and shows what the charger reports. A pause is a second
  `TxProfile` one level higher, so resuming brings the session's limit back. A session that the charger paused by itself can be resumed too, but the charger's own rules may
  still hold it back.
- Your limit comes before the provider's. It is written at the highest stack level the charger allows, so it outranks the
  provider's lasting limits, and at the same level it takes their place; removing it does not bring theirs back. It is not
  a guarantee: a profile that the provider sets for one transaction outranks your lasting limit in that session, and it can
  replace the limit of the running session.
- "Read from charger" refuses the next card and shows its number. Neither the provider nor the tag list sees it.

## Load balancing

A grid is one connection to the network: a home with its own limits, hours, meter and chargers. It is off until you turn it
on, on the Grids page.

- Limits: the peak of the month, an average per 15, 30 or 60 minutes, power that may never be exceeded, power for the
  chargers alone, and the main fuse per phase. Each can count at some hours only. The tightest one wins. No country is built in.
- The share of a charger is a percentage of the available power, also when it is alone: 70% always leaves 30%. More than 100%,
  for one charger or together, goes past a monthly peak or an average on purpose, never past a fuse or fixed power. The extra
  peak that this makes is not used to go even higher. Chargers without a share divide what is left. No car can charge below
  6 A, so a small share may get more than its percentage. When there is not even room for that for all, cars take turns.
- The app sends a `ChargePointMaxProfile`, so the owner's and the provider's limits still count. A charger that refuses or
  ignores it gets the limit of its running session changed instead. When balancing is turned off, the profile is removed.
- The meter's readings come in over the API and are not stored: `POST /api/grids/<id>/meter` with
  `{"total_w": 1840, "peak_w": 2992, "volts": [231, 229, 233], "amps": [6.1, 0.4, 1.5], "orders": [{"w": 4200, "minutes": 0, "of": "car"}]}`.
  Only `total_w` is required, and it is negative when the home feeds in. `volts` can also be one number for all phases, and a phase that is not measured is `null`. Orders are extra limits that last as long as they are sent.
  Without readings for a minute, charging falls back to a safe current.
- `meter/` is a small container for at home that sends these readings from Home Assistant.
- When a charger loses its connection during a session, it keeps the last limit it got. Its owner gets an email after 2 minutes
  (other chargers: 5), to act before a peak is made. If this server itself goes down, the limit stays too, but nobody is told.

`node tools/replay.ts` runs the same code against recorded readings, to try settings on a past month.

## API keys

Each account can create keys on its Account page, which also explains how to use them. `Authorization: Bearer <key>`
gives the same API as the pages, except `/api/me/*` and `/api/auth/*` (only `GET /api/me` works). Only a hash is stored.

## Invite someone

On the server, one code per account, valid for 7 days:

    cd /home/ubuntu/ocpp
    docker compose exec app npm run invite

Someone who lost both the phone and the recovery codes needs two-factor authentication turned off by hand:

    docker compose exec app npm run reset-2fa -- <username>

## Deploy

Every push to `master` is type checked, tested, built and deployed by `.github/workflows/deploy.yml` on the server's own
runner (`deploy/runner`). When the new version does not start, the previous one is put back. A deploy disconnects the
chargers for a few seconds. By hand, without GitHub:

    ./deploy/deploy.sh            # build here, copy the image to the server, restart

The first run creates `/home/ubuntu/ocpp/.env` with random secrets. Add the SMTP settings there, then run
`docker compose up -d`. `deploy/npm-setup.sh`, run on the server, creates the certificate and the proxy
host in Nginx Proxy Manager (`/home/ubuntu/npm`). Its admin page is only open to the server itself:

    ssh -L 8181:127.0.0.1:81 citrineos     # then open http://localhost:8181

## Email

The server cannot send on port 25, so mail goes through an SMTPS provider. The sending domain needs the
provider's SPF and DKIM records, or messages will be rejected: `aymane.xyz` has a strict DMARC policy that
also covers `ocpp.aymane.xyz`.

## Backups

`backups/` holds a dump per day for 14 days, on the same disk as the database. **`.env` belongs to the backup**: its
`APP_SECRET` encrypts the two-factor secrets and the provider passwords, and without it they are lost. Copy both to
another place, for example from your own computer:

    rsync -a citrineos:/home/ubuntu/ocpp/backups citrineos:/home/ubuntu/ocpp/.env ./ocpp-backup/

To restore, put the `.env` that belongs to the dump in place first. Then replace the whole database. The
restore is one transaction: if it fails, the database stays empty, and you can repeat the last three steps with this or
another dump.

    docker compose stop app backup
    docker compose exec -T db pg_dump -Fc -U ocpp ocpp > backups/before-restore.dump
    docker compose exec -T db dropdb -U ocpp --force ocpp
    docker compose exec -T db createdb -U ocpp ocpp
    docker compose exec -T db pg_restore -U ocpp -d ocpp --single-transaction --exit-on-error < backups/ocpp-2027-01-01.dump
    docker compose up -d

If `APP_SECRET` is lost for good, users sign in with a recovery code and set up two-factor authentication again (or run
`reset-2fa` for them), and the provider passwords have to be entered again.

## Develop

Needs Node 24 and a disposable Postgres for the tests:

    docker run -d --name ocppproxy-test-pg -e POSTGRES_PASSWORD=test -p 127.0.0.1:55433:5432 postgres:17-alpine
    npm ci && npm run typecheck && npm test && npm run build

The tests start the real server against a simulated charger, provider and mail server (`test/lib/harness.ts`).

Server code: `src/server/ocpp/gateway.ts` decides who handles each message, `sessions.ts` does the
accounting, `../tariff.ts` prices sessions with the OCPI 2.2.1 tariff structure. The interface is in `src/web`.

Readings are numbered per session. An open page loads them once (`GET /api/sessions/:id/readings?after=N`), then gets
each new one pushed over `/api/events`; a missing number makes it fetch the gap (`src/web/app/store.ts`).
