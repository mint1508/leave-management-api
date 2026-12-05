import { auth, createTestApp, EMPLOYEE, HR, MANAGER, monday, OTHER_MANAGER, PEER, resetData, type TestContext, testDatabaseUrl, YEAR } from './helpers';
import { parseLeaveEvent } from '../src/notifications/notification-rules';
import { NotificationsConsumer } from '../src/notifications/notifications.consumer';
import { NotificationsService } from '../src/notifications/notifications.service';
import { MAX_ATTEMPTS, OUTBOX_STORE, OutboxRelay, type OutboxStore } from '../src/outbox/outbox-relay';
import { countWorkingDays } from '../src/leave-requests/working-days';

describe('Outbox, notifications and reports (e2e)', () => {
  let ctx: TestContext;
  let relay: OutboxRelay;
  let notifications: NotificationsService;

  beforeAll(async () => {
    ctx = await createTestApp();
    relay = ctx.app.get(OutboxRelay);
    notifications = ctx.app.get(NotificationsService);
  });
  beforeEach(() => resetData(ctx));
  afterAll(() => ctx.app.close());

  const submitAndApprove = async (email: string, startDate: string, endDate: string) => {
    const created = await ctx
      .http()
      .post('/leave-requests')
      .set(auth(ctx, email))
      .send({ policyId: ctx.annualPolicyId, startDate, endDate })
      .expect(201);
    await ctx.http().post(`/leave-requests/${created.body.id}/approve`).set(auth(ctx, HR)).send({}).expect(200);
    return created.body.id as string;
  };

  describe('outbox relay', () => {
    it('publishes pending events once and marks them', async () => {
      const id = await submitAndApprove(EMPLOYEE, monday(3), monday(3));

      expect(await relay.relayOnce()).toBe(2);
      expect(ctx.publisher.sent.map((m) => [m.key, m.headers['event-type']])).toEqual([
        [id, 'leave_request.submitted'],
        [id, 'leave_request.approved'],
      ]);
      expect(await relay.relayOnce()).toBe(0);

      const [{ unpublished }] = await ctx.db.query(`SELECT count(*)::int AS unpublished FROM outbox_events WHERE published_at IS NULL`);
      expect(unpublished).toBe(0);
    });

    it('gives the batch back when the broker is down, and sends it on the next run', async () => {
      await submitAndApprove(EMPLOYEE, monday(3), monday(3));
      ctx.publisher.fail = true;

      await expect(relay.relayOnce()).rejects.toThrow('broker unavailable');
      const rows = await ctx.db.query(`SELECT published_at, locked_until, attempts, last_error FROM outbox_events`);
      expect(rows).toEqual([
        { published_at: null, locked_until: null, attempts: 0, last_error: 'broker unavailable' },
        { published_at: null, locked_until: null, attempts: 0, last_error: 'broker unavailable' },
      ]);

      ctx.publisher.fail = false;
      expect(await relay.relayOnce()).toBe(2);
    });

    it('parks events Kafka keeps rejecting and carries on with the rest', async () => {
      const bad = await submitAndApprove(EMPLOYEE, monday(3), monday(3));
      const good = await submitAndApprove(PEER, monday(3), monday(3));
      ctx.publisher.rejectKeys.add(bad);

      for (let tick = 0; tick < 30; tick++) {
        if ((await relay.relayOnce().catch(() => -1)) === 0) break;
      }

      expect(ctx.publisher.sent.map((m) => m.key)).toEqual([good, good]);
      const rows = await ctx.db.query(
        `SELECT aggregate_id AS "requestId", published_at IS NOT NULL AS published, parked_at IS NOT NULL AS parked, attempts
           FROM outbox_events ORDER BY created_at`,
      );
      expect(rows).toEqual([
        { requestId: bad, published: false, parked: true, attempts: MAX_ATTEMPTS },
        { requestId: bad, published: false, parked: true, attempts: MAX_ATTEMPTS },
        { requestId: good, published: true, parked: false, attempts: 0 },
        { requestId: good, published: true, parked: false, attempts: 0 },
      ]);
    });

    it('lets concurrent relays claim different rows, and keeps claimed rows leased', async () => {
      await submitAndApprove(EMPLOYEE, monday(3), monday(3));
      await submitAndApprove(PEER, monday(3), monday(3));
      const store = ctx.app.get<OutboxStore>(OUTBOX_STORE);

      const [a, b] = await Promise.all([store.claim(2), store.claim(2)]);
      const ids = [...a, ...b].map((e) => e.id);
      expect(new Set(ids).size).toBe(4);
      expect(await store.claim(10)).toEqual([]);

      await store.release(ids, 'shutting down', false);
      expect(await store.claim(10)).toHaveLength(4);
    });

    it('does not record events for a change that rolled back', async () => {
      await ctx.http().post('/leave-requests').set(auth(ctx, EMPLOYEE)).send({ policyId: ctx.annualPolicyId, startDate: monday(3), endDate: monday(3) }).expect(201);
      await ctx.http().post('/leave-requests').set(auth(ctx, EMPLOYEE)).send({ policyId: ctx.annualPolicyId, startDate: monday(3), endDate: monday(3) }).expect(409);

      const [{ count }] = await ctx.db.query(`SELECT count(*)::int AS count FROM outbox_events`);
      expect(count).toBe(1);
    });
  });

  describe('notifications consumer', () => {
    it('turns published events into notifications, idempotently', async () => {
      await submitAndApprove(EMPLOYEE, monday(3), monday(3, 0, 1));
      await relay.relayOnce();
      const events = ctx.publisher.sent.map((m) => parseLeaveEvent(m.value)!);

      // Deliver every event twice, as Kafka may after a relay retry or a consumer rebalance.
      const results = [];
      for (const event of [...events, ...events]) results.push(await notifications.handle(event));
      expect(results).toEqual([true, true, false, false]);

      const forManager = await ctx.http().get('/notifications').set(auth(ctx, MANAGER)).expect(200);
      expect(forManager.body.items.map((n: { message: string }) => n.message)).toEqual([
        `An Vo requested 2 day(s) of ANNUAL leave (${monday(3)} to ${monday(3, 0, 1)})`,
      ]);
      const forEmployee = await ctx.http().get('/notifications').set(auth(ctx, EMPLOYEE)).expect(200);
      expect(forEmployee.body.total).toBe(1);
      expect(forEmployee.body.items[0].type).toBe('leave_request.approved');
    });

    it('dead-letters an event the database refuses instead of retrying it forever', async () => {
      await submitAndApprove(EMPLOYEE, monday(3), monday(3));
      await relay.relayOnce();
      const approved = ctx.publisher.sent[1];
      // Well-formed, but about an employee this database doesn't know: the foreign key refuses it.
      const event = JSON.parse(approved.value);
      event.payload.employeeId = '00000000-0000-4000-8000-000000000000';
      const message = { offset: '7', key: Buffer.from(approved.key), value: Buffer.from(JSON.stringify(event)) };

      const consumer = ctx.app.get(NotificationsConsumer);
      for (let delivery = 0; delivery < 2; delivery++) {
        await consumer.process({ topic: 'leave-requests.v1', partition: 0, message: message as never });
      }

      const rows = await ctx.db.query(`SELECT message_offset, convert_from(value, 'UTF8')::jsonb ->> 'id' AS "eventId", error FROM dead_letter_events`);
      expect(rows).toEqual([{ message_offset: '7', eventId: event.id, error: expect.stringMatching(/foreign key/) }]);
      // The failed attempt rolled back its dedupe row, so nothing claims the event was processed.
      expect(await ctx.db.query(`SELECT * FROM processed_events`)).toEqual([]);
    });
  });

  describe('reports', () => {
    it('splits approved working days by team and month', async () => {
      // A week that starts in March and ends in April.
      const start = `${YEAR}-03-30`;
      const end = `${YEAR}-04-03`;
      await submitAndApprove(EMPLOYEE, start, end);
      await submitAndApprove(PEER, monday(5), monday(5, 0, 1));
      await submitAndApprove('tom.reyes@example.com', monday(5), monday(5));

      const res = await ctx.http().get(`/reports/leave-taken?year=${YEAR}`).set(auth(ctx, HR)).expect(200);
      expect(res.body).toEqual([
        { teamId: expect.any(String), teamName: 'Customer Support', month: `${YEAR}-05`, policyCode: 'ANNUAL', days: 1 },
        { teamId: expect.any(String), teamName: 'Engineering', month: `${YEAR}-03`, policyCode: 'ANNUAL', days: countWorkingDays(start, `${YEAR}-03-31`) },
        { teamId: expect.any(String), teamName: 'Engineering', month: `${YEAR}-04`, policyCode: 'ANNUAL', days: countWorkingDays(`${YEAR}-04-01`, end) },
        { teamId: expect.any(String), teamName: 'Engineering', month: `${YEAR}-05`, policyCode: 'ANNUAL', days: 2 },
      ]);

      const managerView = await ctx.http().get(`/reports/leave-taken?year=${YEAR}`).set(auth(ctx, OTHER_MANAGER)).expect(200);
      expect(managerView.body.map((r: { teamName: string }) => r.teamName)).toEqual(['Customer Support']);

      await ctx.http().get(`/reports/leave-taken?year=${YEAR}`).set(auth(ctx, EMPLOYEE)).expect(403);
    });

    it('counts every day whatever the session time zone, even across a DST change at midnight', async () => {
      // Chile moves its clocks forward at midnight on Sunday 2031-09-07, so that midnight doesn't exist.
      const url = new URL(testDatabaseUrl());
      url.searchParams.set('options', '-c TimeZone=America/Santiago');
      const santiago = await createTestApp({ DATABASE_URL: url.toString() });
      try {
        const [{ zone }] = await santiago.db.query(`SELECT current_setting('TimeZone') AS zone`);
        expect(zone).toBe('America/Santiago');

        const created = await santiago
          .http()
          .post('/leave-requests')
          .set(auth(santiago, EMPLOYEE))
          .send({ policyId: santiago.annualPolicyId, startDate: '2031-09-05', endDate: '2031-09-09' })
          .expect(201);
        await santiago.http().post(`/leave-requests/${created.body.id}/approve`).set(auth(santiago, HR)).send({}).expect(200);

        // Friday to Tuesday: five calendar days, three working days, the last one after the change.
        const res = await santiago.http().get('/reports/leave-taken?year=2031').set(auth(santiago, HR)).expect(200);
        expect(res.body).toEqual([expect.objectContaining({ month: '2031-09', policyCode: 'ANNUAL', days: 3 })]);
      } finally {
        await santiago.app.close();
      }
    });
  });

  describe('year end', () => {
    // Closing needs a year that has ended, and leave can't be booked in the past, so the closing
    // year's balances are written directly.
    const THIS_YEAR = YEAR - 1;
    const LAST_YEAR = YEAR - 2;

    const setBalance = (email: string, year: number, used: number, pending = 0) =>
      ctx.db.query(
        `INSERT INTO leave_balances (employee_id, policy_id, year, used_days, pending_days) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (employee_id, policy_id, year) DO UPDATE SET used_days = $4, pending_days = $5`,
        [ctx.ids[email], ctx.annualPolicyId, year, used, pending],
      );
    const closeYear = (year: number) => ctx.http().post('/balances/close-year').set(auth(ctx, HR)).send({ year });
    const annual = async (email: string, year: number) => {
      const res = await ctx.http().get(`/balances?year=${year}&employeeId=${ctx.ids[email]}`).set(auth(ctx, HR)).expect(200);
      return res.body.find((b: { policyCode: string }) => b.policyCode === 'ANNUAL');
    };

    it('carries unused days up to the cap, counting pending days as spent', async () => {
      // 15 days taken and 3 still waiting for a decision when the year is closed.
      await setBalance(EMPLOYEE, LAST_YEAR, 15, 3);
      const [{ id }] = await ctx.db.query(
        `INSERT INTO leave_requests (employee_id, policy_id, start_date, end_date, days, status)
         VALUES ($1, $2, $3, $4, 3, 'pending') RETURNING id`,
        [ctx.ids[EMPLOYEE], ctx.annualPolicyId, `${LAST_YEAR}-12-22`, `${LAST_YEAR}-12-24`],
      );

      await closeYear(LAST_YEAR).expect(201);
      expect(await annual(EMPLOYEE, THIS_YEAR)).toMatchObject({ carriedOver: 0 });
      expect(await annual(PEER, THIS_YEAR)).toMatchObject({ carriedOver: 5 });

      // Approving them afterwards doesn't pay the same days out twice, and a re-run agrees.
      await ctx.http().post(`/leave-requests/${id}/approve`).set(auth(ctx, MANAGER)).send({}).expect(200);
      await closeYear(LAST_YEAR).expect(201);
      expect(await annual(EMPLOYEE, LAST_YEAR)).toMatchObject({ used: 18, pending: 0, available: 0 });
      expect(await annual(EMPLOYEE, THIS_YEAR)).toMatchObject({ carriedOver: 0 });
    });

    it('never lowers carry-over below what the new year has already booked against it', async () => {
      await setBalance(EMPLOYEE, LAST_YEAR, 10);
      await closeYear(LAST_YEAR).expect(201);
      expect(await annual(EMPLOYEE, THIS_YEAR)).toMatchObject({ carriedOver: 5 });

      // 21 days booked this year, 3 of them on carry-over. Then HR drops the cap to zero and re-runs.
      await setBalance(EMPLOYEE, THIS_YEAR, 21);
      await ctx.http().patch(`/leave-policies/${ctx.annualPolicyId}`).set(auth(ctx, HR)).send({ carryOverCapDays: 0 }).expect(200);
      await closeYear(LAST_YEAR).expect(201);

      expect(await annual(EMPLOYEE, THIS_YEAR)).toMatchObject({ carriedOver: 3, available: 0 });
      expect(await annual(PEER, THIS_YEAR)).toMatchObject({ carriedOver: 0 });
    });

    it('only closes a year that has ended', async () => {
      const res = await closeYear(THIS_YEAR).expect(400);
      expect(res.body.message).toMatch(/has not ended/);
      await closeYear(YEAR).expect(400);
    });
  });
});
