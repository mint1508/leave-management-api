# Leave Management API

Backend for a workforce-management product (leave requests with approvals, balances,
notifications, reporting) in NestJS, PostgreSQL and Kafka, built to show balances that stay
correct under concurrent requests and events published reliably through a transactional outbox.

[![CI](https://github.com/mint1508/leave-management-api/actions/workflows/ci.yml/badge.svg)](https://github.com/mint1508/leave-management-api/actions/workflows/ci.yml)
[![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/mint1508/leave-management-api)

> My production work on systems like this is under NDA, so this is a from-scratch reference
> implementation of the same ideas. No client code or data. The demo data describes a fictional
> company. Built with AI-assisted development; the design decisions are mine.

## Try it

Needs only Docker with Compose v2.

```bash
docker compose up --build   # Postgres, Kafka and the API; migrates and seeds demo data
./scripts/demo.sh           # in a second terminal: scripted walkthrough (uses curl and Node)
```

Swagger UI is at http://127.0.0.1:3000 (`/` redirects to `/docs`): `POST /auth/login`, copy
`accessToken`, click **Authorize**. Password `demo1234` for `employee@example.com`,
`manager@example.com` (their manager), `hr@example.com` and `linh.tran@example.com` (a second HR
user, so HR's own requests can be decided); [more demo users](#demo). Or click **Open in GitHub
Codespaces**: it starts the same stack, opens Swagger UI on port 3000, and `./scripts/demo.sh`
runs in its terminal.

## How it fits together

```
  client ─HTTP + JWT─▶ one DB transaction per command
                       ├─ leave_requests   INSERT (an EXCLUDE constraint rejects overlapping dates)
                       │                   or UPDATE … WHERE status = :from (compare-and-set)
                       ├─ leave_balances   UPDATE … WHERE available >= :days (on submit)
                       └─ outbox_events    INSERT the event
                                 │
  OutboxRelay ── claim with FOR UPDATE SKIP LOCKED + 60 s lease; publish with no transaction open
                                 ▼  key = request id
                       Kafka  leave-requests.v1
                                 ▼
  NotificationsConsumer ── dedupe in processed_events + write notifications, one transaction;
                           malformed or DB-refused messages → dead_letter_events
```

## Key decisions

- **[Conditional updates and an exclusion constraint, no explicit locks](#conditional-updates-not-row-locks).** Integration tests fire real concurrent requests at both, and a [load test](#load-test) in CI sends 100 overlapping requests at once: 1 created, 99 rejected.
- **[Transactional outbox with leases](#transactional-outbox).** The relay claims with `SKIP LOCKED` and a lease, publishes outside a transaction, and parks events Kafka keeps rejecting.
- **[Idempotent consumer with a dead-letter table](#idempotent-consumer-and-dead-letters).** Duplicates are skipped; messages that can never be processed don't block the partition.
- **[Authorization in two layers](#two-layers-of-access-control).** A role guard for coarse rules, a pure, unit-tested function for "may *this* manager decide *this* request".

## What it does

- **Employees and teams**, each employee with a role (`employee`, `manager`, `hr`) and a manager.
- **Leave policies** with an annual allowance, accrual method (`upfront` or `monthly`) and a
  carry-over cap.
- **Leave requests** move through `pending → approved | rejected | cancelled` (and
  `approved → cancelled` before the leave starts). Managers decide for direct reports, HR can
  decide for anyone, and nobody decides their own, so an HR person's request goes to another HR
  person.
- **Balances** per employee, policy and year: entitled, carried over, pending, used, available.
  HR closes a finished year, carrying unused days forward up to the policy cap.
- **Notifications**: each state change is published to Kafka through a transactional outbox; a
  consumer turns events into in-app notifications.
- **Reporting**: approved leave per team, month and policy, computed in SQL.

## Demo

`scripts/demo.sh` logs in as an employee, books three days and shows them reserved on the balance.
The employee gets a 403 trying to approve (only managers and HR may), and so does the manager
trying to approve a day they booked for themselves (nobody decides their own request). The
manager then approves the employee's request, the days move to *used*, and the script waits for
the notification that went outbox → Kafka → consumer → database.

Demo logins, all with password `demo1234`:

| Email | Role | Notes |
|---|---|---|
| `employee@example.com` | employee | Engineering, reports to the manager below |
| `manager@example.com` | manager | Engineering; approves `employee@` and `bao.le@` |
| `hr@example.com` | hr | Can approve anyone else's request, run reports and year-end |
| `linh.tran@example.com` | hr | Reports to `hr@`; the second HR person, so HR requests can be decided |
| `bao.le@example.com`, `tom.reyes@example.com` | employee | Have seeded requests |
| `support.lead@example.com` | manager | Customer Support; cannot touch Engineering requests |

Compose publishes only the API, on `127.0.0.1:3000`. Postgres and Kafka stay inside the compose
network, so local installs of either don't clash with it.

## Running without Docker

Needs Node 22.9+ and PostgreSQL 13+ (the `btree_gist` extension ships with Postgres).

```bash
npm ci
cp .env.example .env            # set DATABASE_URL, and JWT_SECRET to e.g. `openssl rand -hex 32`
npm run build
npm run migrate && npm run seed
npm start
```

With `KAFKA_BROKERS` empty the API works normally and events wait in `outbox_events`; see
[Kafka outages](#kafka-outages-dont-take-the-api-down).

## API

All endpoints except login and health need `Authorization: Bearer <token>`. The `/employees`,
`/leave-requests` and `/notifications` lists take `page` and `pageSize` (max 100) and return
`{ items, page, pageSize, total }`.

| Method | Path | Who | |
|---|---|---|---|
| POST | `/auth/login` | anyone | `{ email, password }` → `{ accessToken }` |
| GET | `/employees/me` | any | your profile |
| GET | `/employees?teamId=` | manager, hr | direct reports (manager) or everyone (hr) |
| GET | `/employees/:id` | self, their manager, hr | |
| POST | `/employees` | hr | create an employee |
| GET | `/teams` | any | |
| GET | `/leave-policies` | any | |
| POST, PATCH | `/leave-policies[/:id]` | hr | create or change a policy |
| POST | `/leave-requests` | any | request leave for yourself |
| GET | `/leave-requests?scope=mine\|reports\|all&status=` | any (`all`: hr) | |
| GET | `/leave-requests/:id` | requester, their manager, hr | |
| POST | `/leave-requests/:id/approve` | their manager, hr | `{ note? }` |
| POST | `/leave-requests/:id/reject` | their manager, hr | `{ note? }` |
| POST | `/leave-requests/:id/cancel` | requester | pending, or approved and not started |
| GET | `/balances?employeeId=&year=` | self, their manager, hr | per policy |
| POST | `/balances/close-year` | hr | `{ year }` (must have ended): carry over into `year + 1` |
| GET | `/notifications` | any | yours, newest first |
| GET | `/reports/leave-taken?year=&teamId=` | manager (own team), hr | days per team, month, policy |
| GET | `/health` | anyone | database check, Kafka consumer state, outbox backlog |

## Error handling

Errors always look like `{ statusCode, error, message, path }`. Validation failures are `400`
with a list of messages; a missing or invalid token is `401`; the role guard or the ownership
rule says `403`; a business rule broken by the current state is `409` (overlap, wrong status,
lost race); not enough balance is `422`. Database constraints that encode business rules are
mapped by constraint name to a `409` with a readable message.

## Design notes

### Conditional updates, not row locks

No `SELECT … FOR UPDATE` and check in code: the balance invariant fits in one statement, `UPDATE
leave_balances SET pending_days = pending_days + :days WHERE … AND :entitled + carried_over_days -
used_days - pending_days >= :days`. Postgres locks the row for the update, and a concurrent
transaction waiting on that lock re-checks the `WHERE` against the committed row, so two requests
can't both spend the last days. Zero rows updated means not enough balance. Status changes work
the same way: `UPDATE … SET status = 'approved' WHERE id = :id AND status = 'pending'`. The
authorization and state-machine checks run in TypeScript first, and the `status` condition
guarantees nobody changed the row in between. No explicit locks, no lock ordering to get wrong,
one round trip each. The `CHECK (… >= 0)` constraints on the balance columns only stop a column
going negative: the full invariant (used + pending ≤ entitled + carried over) can't be a `CHECK`,
because entitlement isn't stored (see below).

### Overlap is a database constraint

`EXCLUDE USING gist (employee_id WITH =, daterange(start_date, end_date, '[]') WITH &&) WHERE
(status IN ('pending', 'approved'))`. An application-level "is there an overlapping request?"
query has a race between the check and the insert; the constraint doesn't. A violation becomes a
409 with a readable message.

### Days are reserved at submission

Pending requests hold days in `pending_days`, so an employee can't queue up more requests than
their balance covers and leave a manager to discover it on approval. Approval moves days from
pending to used; rejection or cancellation releases them.

### Entitlement is derived, not stored

It is computed from the policy, hire date and year (pro-rated, with monthly accrual up to the
month the leave ends, so you can book leave you will have earned by the time you take it). The
balance row only stores what actually happened: carried over, pending and used. A policy change
applies without a backfill; the flip side is that cutting an allowance mid-year can leave a
balance negative, which is shown rather than prevented.

### Year-end close

`POST /balances/close-year` only accepts a year that has ended, so nothing new can be booked into
it. Carry-over is entitled + carried − used − pending, capped by the policy: a request still
pending at the close may be approved later, and counting it as spent means those days can't also
be carried. In one transaction, the closing year's rows are read `FOR SHARE` (a late decision
waits) and the new year's `FOR UPDATE` (no booking slips in). Re-running is allowed and
recomputes the figure, but never sets it below what the new year has already booked beyond its
own entitlement, so a lowered cap can't leave anyone with a negative balance.

### Transactional outbox

Publishing to Kafka inside the request has two failure modes: the DB commits and the publish
fails (an approval nobody hears about), or the publish succeeds and the DB rolls back (a
notification for something that didn't happen). With an outbox, the event row commits with the
state change or not at all. The relay claims a batch in one short statement (`FOR UPDATE SKIP
LOCKED`, setting a 60-second lease in `locked_until`), publishes with no transaction or row lock
held, then marks the rows published. That gives **at-least-once** delivery: a crash after Kafka
acks but before the rows are marked sends them again once the lease runs out.

**Poison events are parked; outages are waited out.** If Kafka refuses a batch (too large, invalid),
the relay sends one event at a time until one is accepted, so only the event at fault is charged
an attempt. After 5 it gets `parked_at` and `last_error`, and the relay moves on. A broker that
is down or unreachable is not the event's fault: those failures never count, and the events
wait.

### Idempotent consumer and dead letters

The consumer (group `notifications`) inserts `(consumer, event_id)` into `processed_events` with
`ON CONFLICT DO NOTHING` in the same transaction as the notifications it writes. A duplicate
inserts nothing and is skipped; a failure rolls both back, the offset isn't committed and Kafka
redelivers. The effect is exactly-once even though delivery isn't.

kafkajs retries a message whose handler throws, and doesn't move past it. So the consumer
validates every field of an event first, and anything malformed, or refused by the database for
its data (SQLSTATE class 22 or 23, e.g. an unknown employee), goes to `dead_letter_events` with
the error, and the offset moves on. Only errors worth retrying, such as the database being down,
are thrown.

### Ordering is per request, not global

The partition key is the request id, so `submitted → approved → cancelled` for one request land
on one partition, and a single relay publishes them in the order they were written. Two
exceptions: a parked event doesn't hold back later events of the same request, and with several
relays two batches can reach Kafka in either order (`OUTBOX_RELAY_ENABLED=false` on all instances
but one avoids that). Across requests there is no order and nothing needs one; keying by employee
id would order a person's requests, but nothing needs that either.

### Two layers of access control

`@Roles()` plus a global guard handles the coarse rule ("only managers and HR can approve").
Whether *this* manager may approve *this* request depends on data (is the requester a direct
report?), so that check sits in the service, as a pure function (`denyReason`) with its own unit
tests. JWTs carry `sub` and `role` and expire after an hour. The API refuses to start with a JWT
secret that appears in this repository unless `ALLOW_DEMO_JWT_SECRET=true`, which only the
compose demo sets. Login runs scrypt against a dummy hash when the email is unknown, so response
time doesn't reveal which accounts exist.

### Hand-written SQL migrations

`synchronize` is off. The schema relies on things TypeORM's diffing doesn't model well (an
exclusion constraint, partial indexes, check constraints), so migrations are plain SQL, and a
schema change is a new migration rather than an edit to an old one. The integration tests build
their schema from them, so a broken migration fails CI.

### Reporting in SQL

`generate_series` expands each approved request into days, drops weekends and groups by team,
month and policy, so leave spanning two months lands in both. The days are `start_date + 0..n`
integer offsets: a date series stepped by `interval '1 day'` is `timestamptz`, and in a server
time zone where DST skips midnight it silently loses a day. Fine for thousands of requests a
year. Past that I'd maintain a daily or monthly rollup table, written by another consumer of the
same Kafka topic, and query that instead.

### Kafka outages don't take the API down

Without `KAFKA_BROKERS` the relay stays idle and the outbox fills up, which is what the tests and
a quick local run want. With it set but the broker unreachable, the API still starts and serves
requests: the consumer connects in the background, retrying with backoff up to 30 seconds, the
relay keeps retrying, and `/health` reports `"kafka": "connecting"` and the waiting and parked
event counts. The
notifications consumer runs in the API process for simplicity; it only needs Kafka and the
database, so it can move to its own deployment unchanged. Compose uses Kafka 3.9 in KRaft mode
because kafkajs 2.2 uses protocol versions that Kafka 4.0 removed.

## Tests

```bash
npm run lint && npm run typecheck
npm test                                                   # unit, no database or Kafka
DATABASE_URL=postgres://localhost/leave_test npm run test:e2e   # integration, real Postgres
```

- **Unit:** state machine and who-can-act rules, balance moves per transition, entitlement and
  carry-over, working-day counting, the role guard, config and login checks, the outbox relay
  against a fake store and publisher (outage vs. rejected event, parking), event validation and
  the event → notification rules, and which consumer errors are retried or dead-lettered.
- **Integration** (`test/`): the real `AppModule` over HTTP against Postgres, schema built from
  the migrations. Covers the full request lifecycle, RBAC, validation and error shape, and the
  races: five simultaneous overlapping requests (exactly one wins), four simultaneous requests
  against a five-day balance (exactly two fit), manager and HR approving at the same moment
  (exactly one applies). Also the relay against real rows (leases, concurrent claims, parking),
  consumer idempotency under redelivery and dead-lettering, booting with an unreachable broker,
  the month-split report (also in a time zone with DST at midnight) and the year-end close.
  Kafka is replaced by an in-memory publisher and the relay's poller is off, so tests drive it
  explicitly. The global setup **drops and recreates the `public` schema** of that database, and
  refuses to run unless its name contains `test`.
- **CI** runs lint, typecheck, unit tests, build, the integration suite against a Postgres
  service container, and finally `docker compose up` plus `scripts/demo.sh` and the load test
  below, which are the only place the real Kafka path is exercised.

### Load test

`npm run loadtest` (or `node scripts/loadtest.mjs`, Node 22+, no dependencies) runs against a
running stack and exits non-zero if any invariant breaks; CI runs it after the demo. It books dates
two years out and cancels what it booked, so it can be re-run. From the CI run of 2026-12-05:

| scenario | result |
|---|---|
| 100 overlapping requests for one employee, all at once | 1 created, 99 rejected with 409 |
| 40 one-day requests against a 10-day balance, all at once | 10 created, 30 rejected with 422 |
| manager approves, HR approves and manager rejects each of those 10 at the same moment, while 20 more requests arrive | exactly 1 decision applied per request (20 got 409); 8 approved, 2 rejected, 2 new requests fit in the freed days; `used` and `pending` match the stored requests |
| 500 submits, then 500 approvals, then 500 cancellations, 20 in flight, 7 users | ~260–310 req/s, p95 86–108 ms, all succeeded |
| outbox | 1,534 events written, drained 0.8 s after the last request, none parked; 10 decisions became exactly 10 notifications through Kafka |

Client, API, Postgres and Kafka share one GitHub Actions runner, so the throughput numbers only
show the order of magnitude. The balance is polled during the bursts but the bursts are short (5
samples), so "never negative" rests mostly on the final consistency checks and the constraints.

## Not done (yet)

- Public holidays, half days and per-office time zones. Dates are calendar dates in UTC and
  working days are Monday to Friday.
- A request can't span two calendar years; the API asks you to split it.
- Published outbox rows are never purged.
- Parked outbox events show up in `/health`, dead-lettered messages only in their table. Nothing
  alerts on either, and replaying them is a manual job.
- Notifications are stored for the app to show; no email or push delivery.
- Role changes take effect when the token expires. No refresh tokens, password reset or
  employee updates/deactivation.
- Year-end close is an HR endpoint, not a scheduled job.
- No metrics, tracing or rate limiting.
- No UI; Swagger is the client.
