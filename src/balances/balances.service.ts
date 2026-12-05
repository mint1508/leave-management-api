import { BadRequestException, Injectable, UnprocessableEntityException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, type EntityManager, Repository } from 'typeorm';
import { available, carryOver, carryOverInUse, entitlement } from './entitlement';
import { LeaveBalance } from './leave-balance.entity';
import type { AuthUser } from '../auth/auth-user';
import { todayUtc, yearOf } from '../common/dates';
import { Employee } from '../employees/employee.entity';
import { EmployeesService } from '../employees/employees.service';
import { LeavePolicy } from '../leave-policies/leave-policy.entity';

export interface BalanceView {
  policyId: string;
  policyCode: string;
  year: number;
  entitled: number;
  carriedOver: number;
  used: number;
  pending: number;
  available: number;
}

interface BalanceKey {
  employeeId: string;
  policyId: string;
  year: number;
}

@Injectable()
export class BalancesService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly employees: EmployeesService,
    @InjectRepository(LeavePolicy) private readonly policies: Repository<LeavePolicy>,
    @InjectRepository(LeaveBalance) private readonly balances: Repository<LeaveBalance>,
  ) {}

  /**
   * Reserves `days` against the balance, or throws if there isn't enough.
   *
   * One conditional UPDATE: the availability check and the increment happen in the same
   * statement, under the row lock Postgres takes for the update. A concurrent reservation
   * blocks on that lock and re-evaluates the WHERE clause against the committed row, so two
   * requests can't both spend the last few days.
   */
  async reserve(manager: EntityManager, key: BalanceKey, days: number, entitled: number): Promise<void> {
    await manager
      .createQueryBuilder()
      .insert()
      .into(LeaveBalance)
      .values({ ...key, carriedOverDays: 0, pendingDays: 0, usedDays: 0 })
      .orIgnore()
      .execute();

    const result = await manager
      .createQueryBuilder()
      .update(LeaveBalance)
      .set({ pendingDays: () => 'pending_days + :days' })
      .where('employee_id = :employeeId AND policy_id = :policyId AND year = :year', key)
      .andWhere(':entitled + carried_over_days - used_days - pending_days >= :days')
      .setParameters({ days, entitled })
      .execute();

    if (result.affected !== 1) {
      throw new UnprocessableEntityException('Not enough leave balance for this request');
    }
  }

  /** Moves days between pending and used. CHECK constraints reject anything that would go negative. */
  async adjust(manager: EntityManager, key: BalanceKey, change: { pending: number; used: number }): Promise<void> {
    await manager
      .createQueryBuilder()
      .update(LeaveBalance)
      .set({
        pendingDays: () => 'pending_days + :pending',
        usedDays: () => 'used_days + :used',
      })
      .where('employee_id = :employeeId AND policy_id = :policyId AND year = :year', key)
      .setParameters(change)
      .execute();
  }

  async forEmployee(user: AuthUser, employeeId: string, year: number): Promise<BalanceView[]> {
    const employee = await this.employees.getVisibleTo(user, employeeId);
    const [policies, rows] = await Promise.all([
      this.policies.find({ order: { code: 'ASC' } }),
      this.balances.findBy({ employeeId, year }),
    ]);

    const asOf = todayUtc();
    return policies.map((policy) => {
      const row = rows.find((r) => r.policyId === policy.id) ?? { carriedOverDays: 0, usedDays: 0, pendingDays: 0 };
      const entitled = entitlement(policy, employee.hiredOn, year, asOf);
      return {
        policyId: policy.id,
        policyCode: policy.code,
        year,
        entitled,
        carriedOver: row.carriedOverDays,
        used: row.usedDays,
        pending: row.pendingDays,
        available: available(entitled, row),
      };
    });
  }

  /**
   * Opens `fromYear + 1` with each employee's capped carry-over. Only a year that has ended can be
   * closed. Re-running recomputes the figure (a request rejected since the last run raises it),
   * but never lowers it below what is already booked against it in the new year.
   */
  async closeYear(fromYear: number): Promise<{ year: number; balancesWritten: number }> {
    if (fromYear >= yearOf(todayUtc())) {
      throw new BadRequestException(`${fromYear} has not ended yet; only past years can be closed`);
    }
    const toYear = fromYear + 1;

    return this.dataSource.transaction(async (manager) => {
      // One connection per transaction, so these run one after another.
      const employees = await manager.find(Employee);
      const policies = await manager.find(LeavePolicy);
      // Decisions still landing on the closing year wait for this transaction (FOR SHARE), and no
      // booking in the new year slips in between reading it and writing carry-over (FOR UPDATE).
      const closing = await manager.find(LeaveBalance, { where: { year: fromYear }, lock: { mode: 'pessimistic_read' } });
      const opened = await manager.find(LeaveBalance, {
        where: { year: toYear },
        order: { employeeId: 'ASC', policyId: 'ASC' },
        lock: { mode: 'pessimistic_write' },
      });

      const next = employees.flatMap((employee) =>
        policies.map((policy) => {
          const find = (rows: LeaveBalance[]) => rows.find((r) => r.employeeId === employee.id && r.policyId === policy.id);
          const from = find(closing) ?? { carriedOverDays: 0, usedDays: 0, pendingDays: 0 };
          const to = find(opened) ?? { usedDays: 0, pendingDays: 0 };
          const carry = carryOver(policy, entitlement(policy, employee.hiredOn, fromYear, `${fromYear}-12-31`), from);
          const inUse = carryOverInUse(entitlement(policy, employee.hiredOn, toYear, `${toYear}-12-31`), to);
          return {
            employeeId: employee.id,
            policyId: policy.id,
            year: toYear,
            carriedOverDays: Math.max(carry, inUse),
            pendingDays: 0,
            usedDays: 0,
          };
        }),
      );

      if (next.length) {
        await manager
          .createQueryBuilder()
          .insert()
          .into(LeaveBalance)
          .values(next)
          .orUpdate(['carried_over_days'], ['employee_id', 'policy_id', 'year'])
          .execute();
      }
      return { year: toYear, balancesWritten: next.length };
    });
  }
}
