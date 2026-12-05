import { auth, createTestApp, EMPLOYEE, HR, MANAGER, monday, OTHER_HR, OTHER_MANAGER, PEER, resetData, type TestContext, YEAR } from './helpers';

describe('Leave requests (e2e)', () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await createTestApp();
  });
  beforeEach(() => resetData(ctx));
  afterAll(() => ctx.app.close());

  const submit = (email: string, startDate: string, endDate: string, policyId = ctx.annualPolicyId) =>
    ctx.http().post('/leave-requests').set(auth(ctx, email)).send({ policyId, startDate, endDate });

  const annualBalance = async (email: string) => {
    const res = await ctx.http().get(`/balances?year=${YEAR}`).set(auth(ctx, email)).expect(200);
    return res.body.find((b: { policyCode: string }) => b.policyCode === 'ANNUAL');
  };

  describe('auth', () => {
    it('rejects a wrong password and a missing token', async () => {
      await ctx.http().post('/auth/login').send({ email: EMPLOYEE, password: 'nope' }).expect(401);
      const res = await ctx.http().get('/leave-requests').expect(401);
      expect(res.body).toEqual({ statusCode: 401, error: 'UNAUTHORIZED', message: 'Missing bearer token', path: '/leave-requests' });
    });
  });

  describe('happy path', () => {
    it('reserves on submit and moves days to used on approval', async () => {
      const created = await submit(EMPLOYEE, monday(3), monday(3, 0, 2)).expect(201);
      expect(created.body).toMatchObject({ status: 'pending', days: 3 });
      expect(await annualBalance(EMPLOYEE)).toMatchObject({ entitled: 18, pending: 3, used: 0, available: 15 });

      const approved = await ctx
        .http()
        .post(`/leave-requests/${created.body.id}/approve`)
        .set(auth(ctx, MANAGER))
        .send({ note: 'Have fun' })
        .expect(200);
      expect(approved.body).toMatchObject({ status: 'approved', decidedBy: ctx.ids[MANAGER], decisionNote: 'Have fun' });
      expect(await annualBalance(EMPLOYEE)).toMatchObject({ pending: 0, used: 3, available: 15 });
    });

    it('releases the reservation on rejection and refunds cancelled approved leave', async () => {
      const a = await submit(EMPLOYEE, monday(3), monday(3, 0, 1)).expect(201);
      await ctx.http().post(`/leave-requests/${a.body.id}/reject`).set(auth(ctx, MANAGER)).send({}).expect(200);

      const b = await submit(EMPLOYEE, monday(4), monday(4, 0, 4)).expect(201);
      await ctx.http().post(`/leave-requests/${b.body.id}/approve`).set(auth(ctx, MANAGER)).send({}).expect(200);
      await ctx.http().post(`/leave-requests/${b.body.id}/cancel`).set(auth(ctx, EMPLOYEE)).expect(200);

      expect(await annualBalance(EMPLOYEE)).toMatchObject({ pending: 0, used: 0, available: 18 });
    });

    it('writes an outbox event in the same transaction as each state change', async () => {
      const created = await submit(EMPLOYEE, monday(3), monday(3)).expect(201);
      await ctx.http().post(`/leave-requests/${created.body.id}/approve`).set(auth(ctx, MANAGER)).send({}).expect(200);

      const events = await ctx.db.query(`SELECT event_type, aggregate_id FROM outbox_events ORDER BY created_at`);
      expect(events).toEqual([
        { event_type: 'leave_request.submitted', aggregate_id: created.body.id },
        { event_type: 'leave_request.approved', aggregate_id: created.body.id },
      ]);
    });
  });

  describe('rules', () => {
    it.each([
      ['end before start', monday(3, 0, 2), monday(3), /endDate/],
      ['weekend only', monday(3, 0, 5), monday(3, 0, 6), /no working days/],
      ['in the past', '2020-03-02', '2020-03-03', /past/],
      ['across a year boundary', `${YEAR}-12-30`, `${YEAR + 1}-01-02`, /year boundary/],
    ])('rejects %s with 400', async (_label, start, end, message) => {
      const res = await submit(EMPLOYEE, start, end).expect(400);
      expect(res.body.message).toMatch(message);
    });

    it('rejects overlapping dates with 409', async () => {
      await submit(EMPLOYEE, monday(3), monday(3, 0, 2)).expect(201);
      const res = await submit(EMPLOYEE, monday(3, 0, 2), monday(3, 0, 4)).expect(409);
      expect(res.body.message).toMatch(/overlap/);
    });

    it('allows the same dates again once the earlier request was rejected', async () => {
      const first = await submit(EMPLOYEE, monday(3), monday(3)).expect(201);
      await ctx.http().post(`/leave-requests/${first.body.id}/reject`).set(auth(ctx, MANAGER)).send({}).expect(200);
      await submit(EMPLOYEE, monday(3), monday(3)).expect(201);
    });

    it('refuses more days than are available', async () => {
      const res = await submit(EMPLOYEE, monday(3), monday(6, 0, 4)).expect(422);
      expect(res.body.message).toMatch(/balance/);
    });

    it('returns 409 for a transition the state machine does not allow', async () => {
      const created = await submit(EMPLOYEE, monday(3), monday(3)).expect(201);
      await ctx.http().post(`/leave-requests/${created.body.id}/reject`).set(auth(ctx, MANAGER)).send({}).expect(200);
      const res = await ctx.http().post(`/leave-requests/${created.body.id}/approve`).set(auth(ctx, MANAGER)).send({}).expect(409);
      expect(res.body.message).toBe('Cannot approve a request that is rejected');
    });
  });

  describe('access control', () => {
    it('stops employees approving (role guard) and other teams’ managers (ownership rule)', async () => {
      const created = await submit(EMPLOYEE, monday(3), monday(3)).expect(201);
      await ctx.http().post(`/leave-requests/${created.body.id}/approve`).set(auth(ctx, PEER)).send({}).expect(403);
      await ctx.http().post(`/leave-requests/${created.body.id}/approve`).set(auth(ctx, OTHER_MANAGER)).send({}).expect(403);
      await ctx.http().get(`/leave-requests/${created.body.id}`).set(auth(ctx, OTHER_MANAGER)).expect(403);
      await ctx.http().get(`/leave-requests/${created.body.id}`).set(auth(ctx, MANAGER)).expect(200);
    });

    it('lets HR override for anyone, but an HR request needs another HR person', async () => {
      const created = await submit(EMPLOYEE, monday(3), monday(3)).expect(201);
      await ctx.http().post(`/leave-requests/${created.body.id}/approve`).set(auth(ctx, HR)).send({}).expect(200);

      const own = await submit(HR, monday(3), monday(3)).expect(201);
      const res = await ctx.http().post(`/leave-requests/${own.body.id}/approve`).set(auth(ctx, HR)).send({}).expect(403);
      expect(res.body.message).toBe('You cannot approve or reject your own leave request');
      await ctx.http().post(`/leave-requests/${own.body.id}/approve`).set(auth(ctx, OTHER_HR)).send({}).expect(200);
    });

    it('stops a manager deciding their own request', async () => {
      const own = await submit(MANAGER, monday(3), monday(3)).expect(201);
      await ctx.http().post(`/leave-requests/${own.body.id}/approve`).set(auth(ctx, MANAGER)).send({}).expect(403);
    });

    it('scopes lists: mine, reports, and all for HR only', async () => {
      await submit(EMPLOYEE, monday(3), monday(3)).expect(201);
      await submit(PEER, monday(3), monday(3)).expect(201);
      await submit(MANAGER, monday(4), monday(4)).expect(201);

      const mine = await ctx.http().get('/leave-requests').set(auth(ctx, EMPLOYEE)).expect(200);
      expect(mine.body.total).toBe(1);

      const reports = await ctx.http().get('/leave-requests?scope=reports&pageSize=1').set(auth(ctx, MANAGER)).expect(200);
      expect(reports.body).toMatchObject({ total: 2, page: 1, pageSize: 1 });
      expect(reports.body.items).toHaveLength(1);

      await ctx.http().get('/leave-requests?scope=all').set(auth(ctx, MANAGER)).expect(403);
      const all = await ctx.http().get('/leave-requests?scope=all').set(auth(ctx, HR)).expect(200);
      expect(all.body.total).toBe(3);
    });

    it('limits employee lists to HR and managers', async () => {
      await ctx.http().get('/employees').set(auth(ctx, EMPLOYEE)).expect(403);
      const reports = await ctx.http().get('/employees').set(auth(ctx, MANAGER)).expect(200);
      expect(reports.body.items.map((e: { email: string }) => e.email).sort()).toEqual([PEER, EMPLOYEE].sort());
      expect(reports.body.items[0]).not.toHaveProperty('passwordHash');
    });
  });

  describe('concurrency', () => {
    it('accepts exactly one of several simultaneous overlapping requests', async () => {
      const results = await Promise.all(Array.from({ length: 5 }, () => submit(EMPLOYEE, monday(3), monday(3, 0, 1))));
      expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409]);
    });

    it('never overdraws the balance under simultaneous requests', async () => {
      const policy = await ctx
        .http()
        .post('/leave-policies')
        .set(auth(ctx, HR))
        .send({ code: 'TINY', name: 'Five days', annualAllowanceDays: 5, accrual: 'upfront', carryOverCapDays: 0 })
        .expect(201);

      // Four 2-day requests against 5 days: only two fit.
      const results = await Promise.all(
        [3, 4, 5, 6].map((month) => submit(EMPLOYEE, monday(month), monday(month, 0, 1), policy.body.id)),
      );
      expect(results.map((r) => r.status).sort()).toEqual([201, 201, 422, 422]);

      const [row] = await ctx.db.query(`SELECT pending_days FROM leave_balances WHERE policy_id = $1`, [policy.body.id]);
      expect(Number(row.pending_days)).toBe(4);
    });

    it('applies only one of two simultaneous decisions', async () => {
      const created = await submit(EMPLOYEE, monday(3), monday(3, 0, 2)).expect(201);
      const results = await Promise.all([
        ctx.http().post(`/leave-requests/${created.body.id}/approve`).set(auth(ctx, MANAGER)).send({}),
        ctx.http().post(`/leave-requests/${created.body.id}/approve`).set(auth(ctx, HR)).send({}),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await annualBalance(EMPLOYEE)).toMatchObject({ pending: 0, used: 3 });
    });
  });
});
