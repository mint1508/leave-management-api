import { Body, Controller, Get, Module, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';
import { BalancesService } from './balances.service';
import { LeaveBalance } from './leave-balance.entity';
import { type AuthUser, CurrentUser, Roles } from '../auth/auth-user';
import { todayUtc, yearOf } from '../common/dates';
import { EmployeesModule } from '../employees/employees.module';
import { LeavePolicy } from '../leave-policies/leave-policy.entity';

class BalanceQuery {
  /** Defaults to yourself. Managers can view direct reports; HR anyone. */
  @IsOptional()
  @IsUUID()
  employeeId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(2000)
  @Max(2100)
  year?: number;
}

class CloseYearDto {
  @IsInt()
  @Min(2000)
  @Max(2100)
  year: number;
}

@ApiTags('balances')
@ApiBearerAuth()
@Controller('balances')
export class BalancesController {
  constructor(private readonly balances: BalancesService) {}

  @Get()
  get(@CurrentUser() user: AuthUser, @Query() query: BalanceQuery) {
    return this.balances.forEmployee(user, query.employeeId ?? user.id, query.year ?? yearOf(todayUtc()));
  }

  /** Year-end job for a year that has ended: carries unused days (up to each policy's cap) into the next. */
  @Roles('hr')
  @Post('close-year')
  closeYear(@Body() dto: CloseYearDto) {
    return this.balances.closeYear(dto.year);
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([LeaveBalance, LeavePolicy]), EmployeesModule],
  controllers: [BalancesController],
  providers: [BalancesService],
  exports: [BalancesService],
})
export class BalancesModule {}
