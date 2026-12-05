import { auth, createTestApp, EMPLOYEE, HR, MANAGER, monday, OTHER_MANAGER, PEER, resetData, type TestContext, YEAR } from './helpers';
import { parseLeaveEvent } from '../src/notifications/notification-rules';
import { NotificationsService } from '../src/notifications/notifications.service';
import { OutboxRelay } from '../src/outbox/outbox-relay';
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

    it('rolls back the batch when the broker fails', async () => {
      await submitAndApprove(EMPLOYEE, monday(3), monday(3));
      ctx.publisher.fail = true;

      await expect(relay.relayOnce()).rejects.toThrow('broker unavailable');
      const [{ unpublished }] = await ctx.db.query(`SELECT count(*)::int AS unpublished FROM outbox_events WHERE published_at IS NULL`);
      expect(unpublished).toBe(2);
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
  });

  describe('year end', () => {
    it('carries unused days into next year up to the policy cap, and is safe to re-run', async () => {
      await submitAndApprove(EMPLOYEE, monday(3), monday(3, 2, 4)); // three full weeks: 15 of 18 days
      for (let i = 0; i < 2; i++) {
        await ctx.http().post('/balances/close-year').set(auth(ctx, HR)).send({ year: YEAR }).expect(201);
      }

      const next = await ctx.http().get(`/balances?year=${YEAR + 1}`).set(auth(ctx, EMPLOYEE)).expect(200);
      const annual = next.body.find((b: { policyCode: string }) => b.policyCode === 'ANNUAL');
      expect(annual.carriedOver).toBe(3);

      const peer = await ctx.http().get(`/balances?year=${YEAR + 1}&employeeId=${ctx.ids[PEER]}`).set(auth(ctx, HR)).expect(200);
      expect(peer.body.find((b: { policyCode: string }) => b.policyCode === 'ANNUAL').carriedOver).toBe(5);
    });
  });
});
