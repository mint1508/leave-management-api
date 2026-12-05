import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import type { CreateLeaveRequestDto, ListLeaveRequestsQuery } from './leave-requests.dto';
import { LeaveRequest } from './leave-request.entity';
import { balanceChange, denyReason, type LeaveAction, nextStatus } from './state-machine';
import { countWorkingDays } from './working-days';
import type { AuthUser } from '../auth/auth-user';
import { BalancesService } from '../balances/balances.service';
import { entitlement } from '../balances/entitlement';
import { todayUtc, yearOf } from '../common/dates';
import { type Page, toPage } from '../common/pagination';
import type { Employee } from '../employees/employee.entity';
import { EmployeesService } from '../employees/employees.service';
import { LeavePoliciesService } from '../leave-policies/leave-policies.module';
import { type LeaveEventType, type LeaveRequestPayload, recordEvent } from '../outbox/events';

const EVENT_FOR: Record<LeaveAction, LeaveEventType> = {
  approve: 'leave_request.approved',
  reject: 'leave_request.rejected',
  cancel: 'leave_request.cancelled',
};

@Injectable()
export class LeaveRequestsService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(LeaveRequest) private readonly requests: Repository<LeaveRequest>,
    private readonly employees: EmployeesService,
    private readonly policies: LeavePoliciesService,
    private readonly balances: BalancesService,
  ) {}

  async submit(user: AuthUser, dto: CreateLeaveRequestDto): Promise<LeaveRequest> {
    if (dto.endDate < dto.startDate) throw new BadRequestException('endDate must not be before startDate');
    if (dto.startDate < todayUtc()) throw new BadRequestException('Leave cannot start in the past');
    const year = yearOf(dto.startDate);
    if (yearOf(dto.endDate) !== year) {
      throw new BadRequestException('A request must not cross a year boundary; split it into two');
    }
    const days = countWorkingDays(dto.startDate, dto.endDate);
    if (days === 0) throw new BadRequestException('The requested dates contain no working days');

    const [employee, policy] = await Promise.all([this.employees.get(user.id), this.policies.get(dto.policyId)]);
    // Monthly accrual: you can book leave you will have earned by the time you take it.
    const entitled = entitlement(policy, employee.hiredOn, year, dto.endDate);

    const id = await this.dataSource.transaction(async (manager) => {
      // Overlap is enforced by the leave_requests_no_overlap exclusion constraint. Two concurrent
      // inserts for overlapping dates can't both pass, which an application-level check can't promise.
      const request = await manager.save(
        manager.create(LeaveRequest, {
          employeeId: employee.id,
          policyId: policy.id,
          startDate: dto.startDate,
          endDate: dto.endDate,
          days,
          reason: dto.reason ?? null,
          status: 'pending',
        }),
      );
      await this.balances.reserve(manager, { employeeId: employee.id, policyId: policy.id, year }, days, entitled);
      await recordEvent(manager, 'leave_request.submitted', this.payload(request, employee, policy.code, user.id, null));
      return request.id;
    });
    return this.findById(id);
  }

  async transition(user: AuthUser, id: string, action: LeaveAction, note: string | null = null): Promise<LeaveRequest> {
    const request = await this.findById(id);
    const requester = request.employee!;

    const denied = denyReason(action, user, requester);
    if (denied) throw new ForbiddenException(denied);

    const to = nextStatus(request.status, action);
    if (!to) throw new ConflictException(`Cannot ${action} a request that is ${request.status}`);
    if (action === 'cancel' && request.status === 'approved' && request.startDate <= todayUtc()) {
      throw new ConflictException('Approved leave that has already started cannot be cancelled');
    }

    await this.dataSource.transaction(async (manager) => {
      // Compare-and-set on the status we validated against. If another approver got there
      // first, zero rows match and nothing else in this transaction runs.
      const result = await manager
        .createQueryBuilder()
        .update(LeaveRequest)
        .set({
          status: to,
          ...(action === 'cancel' ? {} : { decidedBy: user.id, decidedAt: () => 'now()', decisionNote: note }),
        })
        .where('id = :id AND status = :from', { id, from: request.status })
        .execute();
      if (result.affected !== 1) {
        throw new ConflictException('The request was changed by someone else; reload and try again');
      }

      await this.balances.adjust(
        manager,
        { employeeId: request.employeeId, policyId: request.policyId, year: yearOf(request.startDate) },
        balanceChange(request.status, to, request.days),
      );
      await recordEvent(
        manager,
        EVENT_FOR[action],
        this.payload({ ...request, status: to }, requester, request.policy!.code, user.id, note),
      );
    });
    return this.findById(id);
  }

  async getVisibleTo(user: AuthUser, id: string): Promise<LeaveRequest> {
    const request = await this.findById(id);
    const owner = request.employee!;
    if (user.role !== 'hr' && owner.id !== user.id && owner.managerId !== user.id) {
      throw new ForbiddenException('You cannot view this leave request');
    }
    return request;
  }

  async list(user: AuthUser, query: ListLeaveRequestsQuery): Promise<Page<LeaveRequest>> {
    if (query.scope === 'all' && user.role !== 'hr') throw new ForbiddenException('scope=all requires role hr');

    const qb = this.requests
      .createQueryBuilder('r')
      .innerJoinAndSelect('r.employee', 'e')
      .innerJoinAndSelect('r.policy', 'p')
      .orderBy('r.startDate', 'DESC')
      .addOrderBy('r.id')
      .skip(query.skip)
      .take(query.pageSize);

    if (query.scope === 'mine') qb.andWhere('r.employee_id = :me', { me: user.id });
    if (query.scope === 'reports') qb.andWhere('e.manager_id = :me', { me: user.id });
    if (query.status) qb.andWhere('r.status = :status', { status: query.status });

    return toPage(await qb.getManyAndCount(), query);
  }

  private async findById(id: string): Promise<LeaveRequest> {
    const request = await this.requests.findOne({ where: { id }, relations: { employee: true, policy: true } });
    if (!request) throw new NotFoundException('Leave request not found');
    return request;
  }

  private payload(
    request: LeaveRequest,
    employee: Employee,
    policyCode: string,
    actorId: string,
    note: string | null,
  ): LeaveRequestPayload {
    return {
      requestId: request.id,
      employeeId: employee.id,
      employeeName: employee.fullName,
      managerId: employee.managerId,
      policyCode,
      startDate: request.startDate,
      endDate: request.endDate,
      days: request.days,
      status: request.status,
      actorId,
      note,
    };
  }
}
