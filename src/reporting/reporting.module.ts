import { Controller, Get, Injectable, Module, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';
import { DataSource } from 'typeorm';
import { type AuthUser, CurrentUser, Roles } from '../auth/auth-user';
import { EmployeesModule } from '../employees/employees.module';
import { EmployeesService } from '../employees/employees.service';

class LeaveTakenQuery {
  @Type(() => Number)
  @IsInt()
  @Min(2000)
  @Max(2100)
  year: number;

  /** HR only; managers always see their own team. */
  @IsOptional()
  @IsUUID()
  teamId?: string;
}

export interface LeaveTakenRow {
  teamId: string;
  teamName: string;
  month: string;
  policyCode: string;
  days: number;
}

@Injectable()
export class ReportingService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly employees: EmployeesService,
  ) {}

  /**
   * Approved working days per team, month and policy. Requests spanning two months are split
   * day by day, so March-April leave counts in both months correctly. Days are generated as date
   * + integer offsets: a date series stepped by an interval is timestamptz, and on a server whose
   * time zone skips midnight for DST it loses a day.
   */
  async leaveTaken(user: AuthUser, query: LeaveTakenQuery): Promise<LeaveTakenRow[]> {
    const teamId = user.role === 'hr' ? (query.teamId ?? null) : (await this.employees.get(user.id)).teamId;
    const from = `${query.year}-01-01`;
    const to = `${query.year}-12-31`;

    const rows: (Omit<LeaveTakenRow, 'days'> & { days: string })[] = await this.dataSource.query(
      `SELECT t.id AS "teamId",
              t.name AS "teamName",
              to_char(d.day, 'YYYY-MM') AS month,
              p.code AS "policyCode",
              count(*) AS days
         FROM leave_requests r
         JOIN employees e ON e.id = r.employee_id
         JOIN teams t ON t.id = e.team_id
         JOIN leave_policies p ON p.id = r.policy_id
         CROSS JOIN LATERAL (SELECT r.start_date + i AS day FROM generate_series(0, r.end_date - r.start_date) AS i) d
        WHERE r.status = 'approved'
          AND r.start_date <= $2::date AND r.end_date >= $1::date
          AND d.day BETWEEN $1::date AND $2::date
          AND extract(isodow FROM d.day) < 6
          AND ($3::uuid IS NULL OR t.id = $3::uuid)
        GROUP BY t.id, t.name, month, p.code
        ORDER BY t.name, month, p.code`,
      [from, to, teamId],
    );
    return rows.map((r) => ({ ...r, days: Number(r.days) }));
  }
}

@ApiTags('reports')
@ApiBearerAuth()
@Controller('reports')
export class ReportingController {
  constructor(private readonly reporting: ReportingService) {}

  @Roles('manager', 'hr')
  @Get('leave-taken')
  leaveTaken(@CurrentUser() user: AuthUser, @Query() query: LeaveTakenQuery) {
    return this.reporting.leaveTaken(user, query);
  }
}

@Module({
  imports: [EmployeesModule],
  controllers: [ReportingController],
  providers: [ReportingService],
})
export class ReportingModule {}
