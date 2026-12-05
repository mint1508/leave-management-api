import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { AppModule } from '../app.module';
import { hashPassword } from '../auth/password';
import { parseDate, todayUtc } from '../common/dates';
import { Employee, type Role } from '../employees/employee.entity';
import { Team } from '../employees/team.entity';
import { LeavePolicy } from '../leave-policies/leave-policy.entity';
import { LeaveRequest } from '../leave-requests/leave-request.entity';
import { LeaveRequestsService } from '../leave-requests/leave-requests.service';

/**
 * Fictional demo data. Safe to run on every start: reference data is upserted by natural key and
 * sample requests are only created into an empty table.
 */
export const DEMO_PASSWORD = 'demo1234';

const TEAMS = ['People Ops', 'Engineering', 'Customer Support'];

const PEOPLE: { email: string; name: string; role: Role; team: string; manager?: string; hiredOn: string }[] = [
  { email: 'hr@example.com', name: 'Mai Nguyen', role: 'hr', team: 'People Ops', hiredOn: '2019-04-01' },
  // Nobody decides their own request, so HR's own requests need a second HR person.
  { email: 'linh.tran@example.com', name: 'Linh Tran', role: 'hr', team: 'People Ops', manager: 'hr@example.com', hiredOn: '2021-10-04' },
  { email: 'manager@example.com', name: 'Duc Pham', role: 'manager', team: 'Engineering', manager: 'hr@example.com', hiredOn: '2020-02-03' },
  { email: 'employee@example.com', name: 'An Vo', role: 'employee', team: 'Engineering', manager: 'manager@example.com', hiredOn: '2022-09-12' },
  { email: 'bao.le@example.com', name: 'Bao Le', role: 'employee', team: 'Engineering', manager: 'manager@example.com', hiredOn: '2023-01-09' },
  { email: 'support.lead@example.com', name: 'Sara Kim', role: 'manager', team: 'Customer Support', manager: 'hr@example.com', hiredOn: '2021-06-14' },
  { email: 'tom.reyes@example.com', name: 'Tom Reyes', role: 'employee', team: 'Customer Support', manager: 'support.lead@example.com', hiredOn: '2024-03-04' },
];

const POLICIES = [
  { code: 'ANNUAL', name: 'Annual leave', annualAllowanceDays: 18, accrual: 'upfront' as const, carryOverCapDays: 5 },
  { code: 'PERSONAL', name: 'Personal days', annualAllowanceDays: 6, accrual: 'monthly' as const, carryOverCapDays: 0 },
];

/** Monday-to-Monday+length weekday range `weeksAhead` weeks out, kept inside one calendar year. */
function weekdays(weeksAhead: number, length: number): { startDate: string; endDate: string } {
  const d = parseDate(todayUtc());
  d.setUTCDate(d.getUTCDate() + ((8 - d.getUTCDay()) % 7 || 7) + 7 * weeksAhead);
  const end = new Date(d);
  end.setUTCDate(d.getUTCDate() + length - 1);
  if (end.getUTCFullYear() !== d.getUTCFullYear()) return weekdays(weeksAhead + 1, length);
  return { startDate: d.toISOString().slice(0, 10), endDate: end.toISOString().slice(0, 10) };
}

export async function seedReferenceData(db: DataSource): Promise<void> {
  await db.createQueryBuilder().insert().into(Team).values(TEAMS.map((name) => ({ name }))).orIgnore().execute();
  await db.createQueryBuilder().insert().into(LeavePolicy).values(POLICIES).orIgnore().execute();

  const teams = new Map((await db.getRepository(Team).find()).map((t) => [t.name, t.id]));
  const passwordHash = await hashPassword(DEMO_PASSWORD);
  // In order, so each manager exists before their reports.
  for (const p of PEOPLE) {
    const managerId = p.manager ? (await db.getRepository(Employee).findOneByOrFail({ email: p.manager })).id : null;
    await db
      .createQueryBuilder()
      .insert()
      .into(Employee)
      .values({ email: p.email, fullName: p.name, role: p.role, teamId: teams.get(p.team)!, managerId, hiredOn: p.hiredOn, passwordHash })
      .orIgnore()
      .execute();
  }
}

/** Goes through the service, so balances, outbox events and notifications are all consistent. */
async function seedSampleRequests(db: DataSource, requests: LeaveRequestsService): Promise<void> {
  if (await db.getRepository(LeaveRequest).exist()) return;

  const byEmail = new Map((await db.getRepository(Employee).find()).map((e) => [e.email, e]));
  const annual = await db.getRepository(LeavePolicy).findOneByOrFail({ code: 'ANNUAL' });
  const actor = (email: string) => ({ id: byEmail.get(email)!.id, role: byEmail.get(email)!.role });

  const approved = await requests.submit(actor('bao.le@example.com'), { policyId: annual.id, ...weekdays(3, 3), reason: 'Family trip' });
  await requests.transition(actor('manager@example.com'), approved.id, 'approve', 'Enjoy!');

  const rejected = await requests.submit(actor('bao.le@example.com'), { policyId: annual.id, ...weekdays(1, 1) });
  await requests.transition(actor('manager@example.com'), rejected.id, 'reject', 'Release day, can we move it?');

  await requests.submit(actor('tom.reyes@example.com'), { policyId: annual.id, ...weekdays(2, 2), reason: 'Moving house' });
}

async function main(): Promise<void> {
  // Events stay in the outbox; the API's relay publishes them once it is running.
  process.env.KAFKA_BROKERS = '';
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
  try {
    const db = app.get(DataSource);
    await seedReferenceData(db);
    await seedSampleRequests(db, app.get(LeaveRequestsService));
    console.log(`Seed complete. Demo logins: ${PEOPLE.map((p) => p.email).join(', ')} (password: ${DEMO_PASSWORD})`);
  } finally {
    await app.close();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
