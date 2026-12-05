# Leave Management API

[![CI](https://github.com/mint1508/leave-management-api/actions/workflows/ci.yml/badge.svg)](https://github.com/mint1508/leave-management-api/actions/workflows/ci.yml)
[![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/mint1508/leave-management-api)

Backend for a workforce-management product: employees, leave policies, leave requests with
approvals, balances, notifications and reporting. NestJS, TypeORM, PostgreSQL and Kafka.

> My production work on systems like this is under NDA, so this is a from-scratch reference
> implementation of the same ideas. No client code or data. The demo data describes a fictional
> company. Built with AI-assisted development; the design decisions are mine.

## Try it in 1 minute

**In the browser:** click *Open in GitHub Codespaces* above. The container starts Postgres,
Kafka and the API by itself (first build takes a few minutes), then opens port 3000, which
lands on Swagger UI. Or run the scripted walkthrough in the terminal:

```bash
./scripts/demo.sh
```

**On your machine** (Docker with Compose v2, nothing else):

```bash
docker compose up --build   # migrates, seeds demo data, starts the API on 127.0.0.1:3000
./scripts/demo.sh           # in a second terminal; uses curl and Node
```

Swagger UI is at http://localhost:3000 (it redirects to `/docs`). Only the API is published, and
only on 127.0.0.1; Postgres and Kafka stay inside the compose network, so local installs of
either don't clash with it.

The walkthrough logs in as an employee, books three days and shows them reserved on the balance.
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

In Swagger: `POST /auth/login`, copy `accessToken`, click **Authorize**.

## What it does

- **Employees and teams**, each employee with a role (`employee`, `manager`, `hr`) and a manager.
- **Leave policies** with an annual allowance, accrual method (`upfront` or `monthly`) and a
  carry-over cap.
- **Leave requests** move through `pending → approved | rejected | cancelled` (and
  `approved → cancelled` before the leave starts). Managers decide for direct reports, HR can
  decide for anyone, and nobody decides their own, so an HR person's request goes to another HR
  person.
- **Balances** per employee, policy and year: entitled, carried over, pending, used, available.
  HR closes a finished year, carrying unused days forward up to the policy cap (pending days count
  as spent, so approving them later can't pay them out twice).
- **Notifications**: each state change is published to Kafka through a transactional outbox; a
  consumer turns events into in-app notifications.
- **Reporting**: approved leave per team, month and policy, computed in SQL.

```
                   ┌───────────────────────── one DB transaction ─────────────────────────┐
 client ──HTTP──▶  │ LeaveRequestsService                                                  │
  (JWT)            │   UPDATE leave_requests … WHERE status = 'pending'   (compare-and-set) │
                   │   UPDATE leave_balances … WHERE available >= days    (conditional)     │
                   │   INSERT INTO outbox_events …                                          │
                   └───────────────────────────────────────────────────────────────────────┘
                                         │
                 OutboxRelay (claim: SKIP LOCKED + lease; publish outside any transaction)
                                         │  key = request id
                                         ▼
                              Kafka  leave-requests.v1
                                         │
                 NotificationsConsumer (group "notifications")
                                         │  INSERT processed_events ON CONFLICT DO NOTHING
                                         ▼  + INSERT notifications, same transaction
                                    PostgreSQL
```

## Running it without Docker

Needs Node 22.9+ and PostgreSQL 13+ (the `btree_gist` extension ships with Postgres).

```bash
npm ci
cp .env.example .env            # set DATABASE_URL, and JWT_SECRET to e.g. `openssl rand -hex 32`
npm run build
npm run migrate && npm run seed
npm start
```

Without Kafka the API works normally; events wait in `outbox_events` and the relay logs that
it is not configured. `GET /health` shows the Kafka consumer's state and how many events are
waiting.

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
  service container, and finally `docker compose up` plus `scripts/demo.sh`, which is the only
  place the real Kafka path is exercised.

## API

All endpoints except login and health need `Authorization: Bearer <token>`. Lists take
`page` and `pageSize` (max 100) and return `{ items, page, pageSize, total }`.

| Method | Path | Who | |
|---|---|---|---|
| POST | `/auth/login` | anyone | `{ email, password }` → `{ accessToken }` |
| GET | `/employees/me` | any | your profile |
| GET | `/employees` | manager, hr | direct reports (manager) or everyone (hr) |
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

Errors always look like `{ statusCode, error, message, path }`. Validation failures are `400`
with a list of messages, a business rule broken by the current state is `409` (overlap, wrong
status, lost race), and not enough balance is `422`.

## Design notes

**Conditional updates instead of `SELECT … FOR UPDATE`.** The balance invariant fits in one
statement: `UPDATE leave_balances SET pending_days = pending_days + :days WHERE … AND
:entitled + carried_over_days - used_days - pending_days >= :days`. Postgres locks the row for
the update, and a concurrent transaction waiting on that lock re-checks the `WHERE` against the
committed row, so two requests can't both spend the last days. Zero rows updated means not
enough balance. Status changes work the same way: `UPDATE … SET status = 'approved' WHERE id = :id
AND status = 'pending'`. The authorization and state-machine checks run in TypeScript before
that, and the `status = :from` condition guarantees nobody changed the row in between. No
explicit locks, no lock ordering to get wrong, one round trip each. The `CHECK (… >= 0)`
constraints on the balance columns only stop a column going negative: the full invariant (used +
pending ≤ entitled + carried over) can't be a `CHECK`, because entitlement isn't stored (see below).

**Overlap is a database constraint.** `EXCLUDE USING gist (employee_id WITH =, daterange(start_date,
end_date, '[]') WITH &&) WHERE (status IN ('pending', 'approved'))`. An application-level "is
there an overlapping request?" query has a race between the check and the insert; the
constraint doesn't. The error filter maps the constraint name to a 409 with a readable message.

**Days are reserved at submission.** Pending requests hold days in `pending_days`, so an employee
can't queue up more requests than their balance covers and leave a manager to discover it on
approval. Approval moves days from pending to used; rejection or cancellation releases them.

**Entitlement is derived, not stored.** It is computed from the policy, hire date and year
(pro-rated, with monthly accrual up to the month the leave ends). The balance row only stores
what actually happened: carried over, pending and used. A policy change applies without a
backfill; the flip side is that cutting an allowance mid-year can leave a balance negative, which
is shown rather than prevented. Monthly accrual lets you book leave you will have earned by the
time you take it.

**Year-end close.** `POST /balances/close-year` only accepts a year that has ended, so nothing new
can be booked into it. Carry-over is entitled + carried − used − pending, capped by the policy:
a request still pending at the close may be approved later, and counting it as spent means those
days can't also be carried. In one transaction, the closing year's rows are read `FOR SHARE` (a
late decision waits) and the new year's `FOR UPDATE` (no booking slips in). Re-running is allowed
and recomputes the figure, but never sets it below what the new year has already booked beyond
its own entitlement, so a lowered cap can't leave anyone with a negative balance.

**Transactional outbox, not a direct publish.** Publishing to Kafka inside the request has two
failure modes: the DB commits and the publish fails (an approval nobody hears about), or the
publish succeeds and the DB rolls back (a notification for something that didn't happen). The
event row commits with the state change or not at all. The relay claims a batch in one short
statement (`FOR UPDATE SKIP LOCKED`, setting a 60-second lease in `locked_until`), publishes
with no transaction or row lock held, then marks the rows published. That gives
**at-least-once** delivery: a crash after Kafka acks but before the rows are marked sends them
again once the lease runs out.

**Poison events are parked; outages are waited out.** If Kafka refuses a batch (too large,
invalid), the relay sends one event at a time until one is accepted, so only the event at fault
is charged an attempt. After 5 it gets `parked_at` and `last_error`, and the relay moves on. A
broker that is down or unreachable is not the event's fault: those failures never count, and
the events simply wait.

**Idempotent consumer.** The consumer inserts `(consumer, event_id)` into `processed_events` with
`ON CONFLICT DO NOTHING` in the same transaction as the notifications it writes. A duplicate
inserts nothing and is skipped; a failure rolls both back, the offset isn't committed and Kafka
redelivers. The effect is exactly-once even though delivery isn't.

**Poison messages are dead-lettered, not retried forever.** kafkajs retries a message whose
handler throws, and doesn't move past it. So the consumer validates every field of an event
first, and anything malformed, or refused by the database for its data (SQLSTATE class 22 or 23,
e.g. an unknown employee), goes to `dead_letter_events` with the error, and the offset moves on.
Only errors worth retrying, such as the database being down, are thrown.

**Ordering is per request, not global.** The partition key is the request id, so `submitted →
approved → cancelled` for one request land on one partition, and a single relay publishes them in
the order they were written. Two exceptions: a parked event doesn't hold back later events of
the same request, and with several relays two batches can reach Kafka in either order
(`OUTBOX_RELAY_ENABLED=false` on all instances but one avoids that). Across requests there is no
order and nothing needs one; keying by employee id would order a person's requests, but nothing
needs that either.

**Two layers of access control.** `@Roles()` plus a global guard handles the coarse rule
("only managers and HR can approve"). Whether *this* manager may approve *this* request depends on
data (is the requester a direct report?), so that check sits in the service, as a pure function
(`denyReason`) with its own unit tests. JWTs carry `sub` and `role` and expire after an hour.
The API refuses to start with a JWT secret that appears in this repository unless
`ALLOW_DEMO_JWT_SECRET=true`, which only the compose demo sets. Login runs scrypt against a dummy
hash when the email is unknown, so response time doesn't reveal which accounts exist.

**Hand-written SQL migrations.** `synchronize` is off. The schema relies on things TypeORM's
diffing doesn't model well (an exclusion constraint, partial indexes, check constraints), so
migrations are plain SQL, and a schema change is a new migration rather than an edit to an old
one. The integration tests build their schema from them, so a broken migration fails CI.

**Reporting in SQL.** `generate_series` expands each approved request into days, drops weekends
and groups by team, month and policy, so leave spanning two months lands in both. The days are
`start_date + 0..n` integer offsets: a date series stepped by `interval '1 day'` is `timestamptz`,
and in a server time zone where DST skips midnight it silently loses a day. Fine for
thousands of requests a year. Past that I'd maintain a daily or monthly rollup table, written by
another consumer of the same Kafka topic, and query that instead.

**Kafka is optional at runtime, and an outage doesn't take the API down.** Without
`KAFKA_BROKERS` the relay stays idle and the outbox fills up, which is what the tests and a
quick local run want. With it set but the broker unreachable, the API still starts and serves
requests: the consumer connects in the background, retrying with backoff up to 30 seconds, the
relay keeps retrying, and `/health` reports `"kafka": "connecting"` and the backlog. The
notifications consumer runs in the API process for simplicity; it only needs Kafka and the
database, so it can move to its own deployment unchanged. Compose uses Kafka 3.9 in KRaft mode
because kafkajs 2.2 uses protocol versions that Kafka 4.0 removed.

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
