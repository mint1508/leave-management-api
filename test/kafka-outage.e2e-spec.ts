import { auth, createTestApp, EMPLOYEE, monday, type TestContext } from './helpers';

describe('Kafka outage (e2e)', () => {
  let ctx: TestContext;

  // Nothing listens on port 1, so every connection to this "broker" is refused. Before the
  // consumer connected in the background, the app failed to start at all.
  beforeAll(async () => {
    ctx = await createTestApp({ KAFKA_BROKERS: '127.0.0.1:1' }, false);
  });
  afterAll(() => ctx.app.close());

  it('starts, serves requests and keeps events in the outbox while the broker is unreachable', async () => {
    const before = await ctx.http().get('/health').expect(200);
    expect(before.body).toEqual({ status: 'ok', kafka: 'connecting', outbox: { waiting: 0, parked: 0 } });

    await ctx
      .http()
      .post('/leave-requests')
      .set(auth(ctx, EMPLOYEE))
      .send({ policyId: ctx.annualPolicyId, startDate: monday(3), endDate: monday(3) })
      .expect(201);

    const after = await ctx.http().get('/health').expect(200);
    expect(after.body).toMatchObject({ kafka: 'connecting', outbox: { waiting: 1, parked: 0 } });
  });
});
