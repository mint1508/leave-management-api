import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Employee } from './employee.entity';
import type { CreateEmployeeDto, ListEmployeesQuery } from './employees.dto';
import { Team } from './team.entity';
import type { AuthUser } from '../auth/auth-user';
import { hashPassword } from '../auth/password';
import { type Page, toPage } from '../common/pagination';

@Injectable()
export class EmployeesService {
  constructor(
    @InjectRepository(Employee) private readonly employees: Repository<Employee>,
    @InjectRepository(Team) private readonly teams: Repository<Team>,
  ) {}

  async get(id: string): Promise<Employee> {
    const employee = await this.employees.findOne({ where: { id }, relations: { team: true } });
    if (!employee) throw new NotFoundException('Employee not found');
    return employee;
  }

  /** Visible to themselves, their manager and HR. */
  async getVisibleTo(user: AuthUser, id: string): Promise<Employee> {
    const employee = await this.get(id);
    if (user.role !== 'hr' && user.id !== id && employee.managerId !== user.id) {
      throw new ForbiddenException('You can only view yourself and your direct reports');
    }
    return employee;
  }

  /** HR sees everyone; managers see their direct reports. */
  async list(user: AuthUser, query: ListEmployeesQuery): Promise<Page<Employee>> {
    const result = await this.employees.findAndCount({
      where: {
        ...(user.role === 'hr' ? {} : { managerId: user.id }),
        ...(query.teamId ? { teamId: query.teamId } : {}),
      },
      relations: { team: true },
      order: { fullName: 'ASC' },
      skip: query.skip,
      take: query.pageSize,
    });
    return toPage(result, query);
  }

  async create(dto: CreateEmployeeDto): Promise<Employee> {
    if (!(await this.teams.existsBy({ id: dto.teamId }))) throw new BadRequestException('Unknown teamId');
    if (dto.managerId) {
      const manager = await this.employees.findOneBy({ id: dto.managerId });
      if (!manager || manager.role === 'employee') {
        throw new BadRequestException('managerId must refer to a manager or HR employee');
      }
    }

    const { id } = await this.employees.save(
      this.employees.create({
        email: dto.email.toLowerCase(),
        fullName: dto.fullName,
        role: dto.role,
        teamId: dto.teamId,
        managerId: dto.managerId ?? null,
        hiredOn: dto.hiredOn,
        passwordHash: await hashPassword(dto.password),
      }),
    );
    return this.get(id);
  }

  listTeams(): Promise<Team[]> {
    return this.teams.find({ order: { name: 'ASC' } });
  }
}
