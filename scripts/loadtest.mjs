#!/usr/bin/env node
// Concurrency and load check against a running stack (docker compose up). Needs only Node 22+.
//
//   1. Overlap: OVERLAP simultaneous requests for overlapping dates -> exactly one 201, the rest 409.
//   2. Balance: more one-day requests than a BALANCE_DAYS balance holds, all at once, then competing
//      approve/approve/reject calls on every request while new requests keep coming. Balance is
//      sampled throughout and must never go negative, and must match the stored requests at the end.
//   3. Throughput: THROUGHPUT non-conflicting submits, approvals and cancellations, CONCURRENCY at a
//      time; reports p50/p95/p99 latency and requests per second.
//   4. The outbox drains, and each decision from (2) reaches the employee as exactly one notification.
//
// Exits 1 if any invariant breaks. Each run creates its own LOAD_* policies and cancels whatever it
// booked, so it can be re-run against the same database.
import { appendFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

const API = process.env.API ?? 'http://127.0.0.1:3000';
const OVERLAP = Number(process.env.OVERLAP ?? 100);
const BALANCE_DAYS = Number(process.env.BALANCE_DAYS ?? 10);
const BALANCE_REQUESTS = Number(process.env.BALANCE_REQUESTS ?? 40);
const THROUGHPUT = Number(process.env.THROUGHPUT ?? 500);
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 20);

// Two years out, so nothing booked by the seed or scripts/demo.sh gets in the way.
const YEAR = new Date().getUTCFullYear() + 2;
const RUN = Date.now().toString(36).toUpperCase();

const failures = [];
const summary = [];

function check(ok, message) {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${message}`);
  if (!ok) failures.push(message);
}

function report(line) {
  console.log(`  ${line}`);
  summary.push(line);
}

async function call(method, path, token, body) {
  const started = performance.now();
  const res = await fetch(API + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, ms: performance.now() - started };
}

/** Runs `fn` over `items`, at most `limit` at a time. */
async function pool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

const countBy = (results) =>
  results.reduce((acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + 1 }), {});

function percentile(sorted, p) {
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

function latency(label, results, wallMs) {
  const ms = results.map((r) => r.ms).sort((a, b) => a - b);
  const f = (n) => n.toFixed(0);
  report(
    `${label}: ${results.length} requests in ${(wallMs / 1000).toFixed(1)} s = ${f(results.length / (wallMs / 1000))} req/s, ` +
      `p50 ${f(percentile(ms, 50))} ms, p95 ${f(percentile(ms, 95))} ms, p99 ${f(percentile(ms, 99))} ms, max ${f(ms.at(-1))} ms`,
  );
}

/** Every Monday-to-Friday date of `year`, as YYYY-MM-DD. */
function weekdays(year) {
  const days = [];
  for (let d = new Date(Date.UTC(year, 0, 1)); d.getUTCFullYear() === year; d.setUTCDate(d.getUTCDate() + 1)) {
    if (d.getUTCDay() % 6 !== 0) days.push(d.toISOString().slice(0, 10));
  }
  return days;
}

async function login(email) {
  const res = await call('POST', '/auth/login', null, { email, password: 'demo1234' });
  if (res.status !== 200) throw new Error(`login failed for ${email}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.accessToken;
}

async function createPolicy(hr, suffix, days) {
  const res = await call('POST', '/leave-policies', hr, {
    code: `LOAD_${RUN}_${suffix}`,
    name: `Load test ${RUN} ${suffix}`,
    annualAllowanceDays: days,
    accrual: 'upfront',
    carryOverCapDays: 0,
  });
  if (res.status !== 201) throw new Error(`could not create a policy: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

async function balance(token, policyId, year = YEAR) {
  const res = await call('GET', `/balances?year=${year}`, token);
  return res.body.find((b) => b.policyId === policyId);
}

/** The caller's pending and approved requests on a policy. */
async function liveRequests(token, policyId) {
  const live = [];
  for (let page = 1; ; page++) {
    const res = await call('GET', `/leave-requests?scope=mine&pageSize=100&page=${page}`, token);
    live.push(...res.body.items.filter((r) => r.policyId === policyId && ['pending', 'approved'].includes(r.status)));
    if (page * 100 >= res.body.total) return live;
  }
}

/** Reads the balance in a loop until `stop()` is called; returns every sample taken. */
function sampleBalance(token, policyId) {
  const samples = [];
  let running = true;
  const loop = (async () => {
    while (running) samples.push(await balance(token, policyId));
  })();
  return async () => {
    running = false;
    await loop;
    return samples;
  };
}

async function waitFor(what, timeoutMs, fn) {
  const started = performance.now();
  while (performance.now() - started < timeoutMs) {
    if (await fn()) return performance.now() - started;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`timed out after ${timeoutMs / 1000} s waiting for ${what}`);
}

// Requests to cancel at the end: [id, requester token].
const booked = [];
let stateChanges = 0;

async function overlapScenario(t) {
  console.log(`\n== 1. ${OVERLAP} simultaneous overlapping requests (employee@)`);
  const policy = await createPolicy(t.hr, 'OVERLAP', 20);
  // Three-day windows starting on k, k+1 or k+2: every pair shares at least day k+2.
  const days = weekdays(YEAR);
  const results = await Promise.all(
    Array.from({ length: OVERLAP }, (_, i) =>
      call('POST', '/leave-requests', t.employee, {
        policyId: policy.id,
        startDate: days[40 + (i % 3)],
        endDate: days[42 + (i % 3)],
      }),
    ),
  );
  const counts = countBy(results);
  report(`overlap: ${OVERLAP} sent at once -> ${JSON.stringify(counts)}`);
  check(counts[201] === 1, 'exactly one request created');
  check(counts[409] === OVERLAP - 1, `the other ${OVERLAP - 1} rejected with 409`);

  const winner = results.find((r) => r.status === 201)?.body;
  if (winner) booked.push([winner.id, t.employee]);
  stateChanges += counts[201] ?? 0;

  const live = await liveRequests(t.employee, policy.id);
  check(live.length === 1, `one pending request stored (found ${live.length})`);
  const after = await balance(t.employee, policy.id);
  check(after.pending === (winner?.days ?? 0), `balance reserves only the winner's days (pending ${after.pending})`);
}

async function balanceScenario(t) {
  console.log(`\n== 2. ${BALANCE_REQUESTS} one-day requests against a ${BALANCE_DAYS}-day balance, then racing decisions (bao.le@)`);
  const policy = await createPolicy(t.hr, 'BALANCE', BALANCE_DAYS);
  const days = weekdays(YEAR).slice(100);
  const submit = (date) => call('POST', '/leave-requests', t.peer, { policyId: policy.id, startDate: date, endDate: date });

  const stop = sampleBalance(t.peer, policy.id);
  const submits = await Promise.all(days.slice(0, BALANCE_REQUESTS).map(submit));
  const submitted = countBy(submits);
  report(`balance: ${BALANCE_REQUESTS} sent at once -> ${JSON.stringify(submitted)}`);
  check(submitted[201] === BALANCE_DAYS, `exactly ${BALANCE_DAYS} created, as many as the balance holds`);
  check(submitted[422] === BALANCE_REQUESTS - BALANCE_DAYS, `the other ${BALANCE_REQUESTS - BALANCE_DAYS} rejected with 422`);
  const created = submits.filter((r) => r.status === 201).map((r) => r.body);
  stateChanges += created.length;

  // Manager approves, HR approves and the manager rejects every request at the same moment, while
  // the employee keeps asking for more days that only a committed rejection can free up.
  const decide = (id, token, action) => call('POST', `/leave-requests/${id}/${action}`, token, {});
  const [decisions, extra] = await Promise.all([
    Promise.all(
      created.flatMap((r) => [decide(r.id, t.manager, 'approve'), decide(r.id, t.hr, 'approve'), decide(r.id, t.manager, 'reject')]),
    ),
    Promise.all(days.slice(BALANCE_REQUESTS, BALANCE_REQUESTS + 20).map(submit)),
  ]);
  const samples = await stop();

  const decided = countBy(decisions);
  report(`decisions: ${decisions.length} sent at once on ${created.length} requests -> ${JSON.stringify(decided)}`);
  check(decided[200] === created.length, 'exactly one decision applied per request');
  check(decided[409] === decisions.length - created.length, 'every competing decision rejected with 409');
  const approved = decisions.filter((r) => r.status === 200 && r.body.status === 'approved').length;
  const rejected = created.length - approved;
  const extraCreated = extra.filter((r) => r.status === 201).map((r) => r.body);
  report(`decisions: ${approved} approved, ${rejected} rejected; ${extraCreated.length} of 20 new requests fit in the freed days`);
  check(extra.every((r) => r.status === 201 || r.status === 422), 'new requests got 201 or 422, nothing else');
  check(extraCreated.length <= rejected, 'new requests used no more days than rejections freed');
  stateChanges += created.length + extraCreated.length;

  const negative = samples.filter((b) => b.available < 0 || b.pending < 0 || b.used < 0);
  report(`balance sampled ${samples.length} times during the bursts, lowest available ${Math.min(...samples.map((b) => b.available))}`);
  check(negative.length === 0, 'balance never negative');

  const after = await balance(t.peer, policy.id);
  const live = await liveRequests(t.peer, policy.id);
  const sum = (status) => live.filter((r) => r.status === status).reduce((n, r) => n + r.days, 0);
  check(after.used === approved && after.used === sum('approved'), `used ${after.used} = approved requests (${sum('approved')})`);
  check(after.pending === sum('pending'), `pending ${after.pending} = pending requests (${sum('pending')})`);
  check(after.available >= 0 && after.used + after.pending <= BALANCE_DAYS, `used + pending within ${BALANCE_DAYS} days`);

  for (const r of live) booked.push([r.id, t.peer]);
  return { policy, decisions: created.length };
}

async function throughputScenario(t, users) {
  console.log(`\n== 3. Throughput: ${THROUGHPUT} non-conflicting requests, ${CONCURRENCY} at a time (${users.length} users)`);
  const policy = await createPolicy(t.hr, 'TPUT', 365);
  const days = weekdays(YEAR + 1);
  const jobs = Array.from({ length: THROUGHPUT }, (_, i) => ({
    user: users[i % users.length],
    date: days[Math.floor(i / users.length)],
  }));

  const timed = async (label, items, fn) => {
    const started = performance.now();
    const results = await pool(items, CONCURRENCY, fn);
    latency(label, results, performance.now() - started);
    return results;
  };

  const submits = await timed('submit ', jobs, ({ user, date }) =>
    call('POST', '/leave-requests', user.token, { policyId: policy.id, startDate: date, endDate: date }),
  );
  check(submits.every((r) => r.status === 201), `all ${THROUGHPUT} submits created (${JSON.stringify(countBy(submits))})`);

  const created = submits.map((r, i) => ({ id: r.body?.id, user: jobs[i].user })).filter((r) => r.id);
  const approvals = await timed('approve', created, ({ id, user }) => call('POST', `/leave-requests/${id}/approve`, user.approver, {}));
  check(approvals.every((r) => r.status === 200), `all approvals applied (${JSON.stringify(countBy(approvals))})`);

  const cancels = await timed('cancel ', created, ({ id, user }) => call('POST', `/leave-requests/${id}/cancel`, user.token));
  check(cancels.every((r) => r.status === 200), `all cancellations applied (${JSON.stringify(countBy(cancels))})`);
  stateChanges += [...submits, ...approvals, ...cancels].filter((r) => r.status < 300).length;

  for (const user of users) {
    const b = await balance(user.token, policy.id, YEAR + 1);
    if (b.used !== 0 || b.pending !== 0) check(false, `${user.email} balance back to zero after cancelling (used ${b.used}, pending ${b.pending})`);
  }
}

async function eventsScenario(t, balancePolicy, decisions) {
  console.log('\n== 4. Outbox and Kafka');
  const health = await call('GET', '/health');
  if (health.body.kafka === 'disabled') {
    report('Kafka is not configured (KAFKA_BROKERS empty), skipping the outbox check');
    return;
  }
  const drainedIn = await waitFor('the outbox to drain', 60_000, async () => {
    const { body } = await call('GET', '/health');
    return body.outbox.waiting === 0;
  });
  const { body } = await call('GET', '/health');
  report(`outbox: ${stateChanges} events written by this run, drained ${(drainedIn / 1000).toFixed(1)} s after the last request`);
  check(body.outbox.parked === 0, `no parked events (${body.outbox.parked})`);

  // Each decision in scenario 2 is one event and must become exactly one notification.
  const mine = async () => {
    const res = await call('GET', '/notifications?pageSize=100', t.peer);
    return res.body.items.filter((n) => n.message.includes(balancePolicy.code) && n.type !== 'leave_request.submitted');
  };
  await waitFor('decision notifications', 30_000, async () => (await mine()).length >= decisions).catch(() => {});
  const got = (await mine()).length;
  check(got === decisions, `${decisions} decisions -> ${got} notifications via Kafka (no loss, no duplicates)`);
}

async function main() {
  console.log(`Load test against ${API}, run ${RUN}, dates in ${YEAR} and ${YEAR + 1}`);
  const t = {
    employee: await login('employee@example.com'),
    peer: await login('bao.le@example.com'),
    manager: await login('manager@example.com'),
    hr: await login('hr@example.com'),
  };
  const linh = await login('linh.tran@example.com');
  // HR decides for everyone except themselves; the second HR person decides for HR.
  const users = await Promise.all(
    ['employee@example.com', 'bao.le@example.com', 'tom.reyes@example.com', 'manager@example.com', 'support.lead@example.com', 'linh.tran@example.com', 'hr@example.com'].map(
      async (email) => ({ email, token: await login(email), approver: email === 'hr@example.com' ? linh : t.hr }),
    ),
  );

  try {
    await overlapScenario(t);
    const { policy, decisions } = await balanceScenario(t);
    await throughputScenario(t, users);
    console.log('\n== Cleanup: cancelling what scenarios 1 and 2 booked');
    const cancels = await pool(booked, CONCURRENCY, ([id, token]) => call('POST', `/leave-requests/${id}/cancel`, token));
    check(cancels.every((r) => r.status === 200), `${cancels.length} requests cancelled`);
    stateChanges += cancels.filter((r) => r.status === 200).length;
    await eventsScenario(t, policy, decisions);
  } catch (err) {
    failures.push(err.message);
    console.error(err);
  }

  console.log(failures.length ? `\n${failures.length} check(s) failed` : '\nAll invariants held');
  if (process.env.GITHUB_STEP_SUMMARY) {
    const status = failures.length ? `**${failures.length} check(s) failed:** ${failures.join('; ')}` : 'All invariants held.';
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### Load test\n\n${status}\n\n${summary.map((s) => `- ${s}`).join('\n')}\n\n` +
        `GitHub Actions runner, client and whole stack on one machine: indicative numbers only.\n`,
    );
  }
  process.exitCode = failures.length ? 1 : 0;
}

main();
