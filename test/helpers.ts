import type { INestApplication, LogLevel } from '@nestjs/common';
import type { AddressInfo } from 'node:net';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { APP_CONFIG, loadConfig } from '../src/config';
import { DEMO_PASSWORD, seedReferenceData } from '../src/database/seed';
import { Employee } from '../src/employees/employee.entity';
import { LeavePolicy } from '../src/leave-policies/leave-policy.entity';
import { EVENT_PUBLISHER, type EventPublisher, MessagesRejectedError, type OutboundMessage } from '../src/outbox/outbox-relay';

/** The suite wipes this database, so refuse anything that isn't obviously a test database. */
export function testDatabaseUrl(): string {
  const url = process.env.DATABASE_URL ?? 'postgres://localhost:5432/leave_test';
  if (!new URL(url).pathname.includes('test')) {
    throw new Error(`Refusing to run integration tests against ${url}: database name must contain "test"`);
  }
  return url;
}

export class FakePublisher implements EventPublisher {
  sent: OutboundMessage[] = [];
  fail = false;
  /** Message keys (request ids) the broker refuses, as it would a message that is too large. */
  rejectKeys = new Set<string>();

  async publish(_topic: string, messages: OutboundMessage[]): Promise<void> {
    if (this.fail) throw new Error('broker unavailable');
    if (messages.some((m) => this.rejectKeys.has(m.key))) throw new MessagesRejectedError('message too large');
    this.sent.push(...messages);
  }

  async disconnect(): Promise<void> {}
}

export interface TestContext {
  app: INestApplication;
  db: DataSource;
  publisher: FakePublisher;
  http: () => ReturnType<typeof request>;
  tokens: Record<string, string>;
  ids: Record<string, string>;
  annualPolicyId: string;
}

/**
 * Boots the real AppModule against the test database. Kafka is swapped for a fake publisher unless
 * `env` sets KAFKA_BROKERS. The relay's poller is off: tests call relayOnce() themselves, so
 * nothing races them.
 */
export async function createTestApp(env: Record<string, string> = {}, logger: LogLevel[] | false = ['error']): Promise<TestContext> {
  const publisher = new FakePublisher();
  const config = loadConfig({
    ...process.env,
    DATABASE_URL: testDatabaseUrl(),
    JWT_SECRET: 'test-secret',
    KAFKA_BROKERS: '',
    OUTBOX_RELAY_ENABLED: 'false',
    ...env,
  });

  let builder = Test.createTestingModule({ imports: [AppModule] }).overrideProvider(APP_CONFIG).useValue(config);
  if (!config.kafka.brokers.length) builder = builder.overrideProvider(EVENT_PUBLISHER).useValue(publisher);
  const moduleRef = await builder.compile();
  const app = configureApp(moduleRef.createNestApplication({ logger }));
  // Listen once on an explicit IPv4 address. Letting supertest bind port 0 per request can
  // collide with another local process holding the same port number on the other IP family.
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  const db = app.get(DataSource);
  const ctx: TestContext = {
    app,
    db,
    publisher,
    http: () => request(baseUrl),
    tokens: {},
    ids: {},
    annualPolicyId: '',
  };
  await resetData(ctx);
  return ctx;
}

/** Fresh seeded reference data and fresh tokens. */
export async function resetData(ctx: TestContext): Promise<void> {
  const tables = ['dead_letter_events', 'notifications', 'processed_events', 'outbox_events', 'leave_requests', 'leave_balances', 'leave_policies', 'employees', 'teams'];
  await ctx.db.query(`TRUNCATE ${tables.join(', ')} CASCADE`);
  ctx.publisher.sent = [];
  ctx.publisher.fail = false;
  ctx.publisher.rejectKeys.clear();
  await seedReferenceData(ctx.db);

  for (const e of await ctx.db.getRepository(Employee).find()) {
    const res = await ctx.http().post('/auth/login').send({ email: e.email, password: DEMO_PASSWORD });
    if (res.status !== 200) throw new Error(`login failed for ${e.email}: ${res.status} ${JSON.stringify(res.body)}`);
    ctx.tokens[e.email] = res.body.accessToken;
    ctx.ids[e.email] = e.id;
  }
  ctx.annualPolicyId = (await ctx.db.getRepository(LeavePolicy).findOneByOrFail({ code: 'ANNUAL' })).id;
}

export function auth(ctx: TestContext, email: string): { Authorization: string } {
  return { Authorization: `Bearer ${ctx.tokens[email]}` };
}

/** Dates in next calendar year, so the tests never hit "cannot start in the past". */
export const YEAR = new Date().getUTCFullYear() + 1;

/** The n-th (0-based) Monday of `month` in YEAR, as YYYY-MM-DD, plus `offsetDays`. */
export function monday(month: number, n = 0, offsetDays = 0): string {
  const d = new Date(Date.UTC(YEAR, month - 1, 1));
  d.setUTCDate(1 + ((8 - d.getUTCDay()) % 7) + 7 * n + offsetDays);
  return d.toISOString().slice(0, 10);
}

export const EMPLOYEE = 'employee@example.com';
export const PEER = 'bao.le@example.com';
export const MANAGER = 'manager@example.com';
export const OTHER_MANAGER = 'support.lead@example.com';
export const HR = 'hr@example.com';
export const OTHER_HR = 'linh.tran@example.com';
