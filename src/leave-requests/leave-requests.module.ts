import { Body, Controller, Get, HttpCode, Module, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CreateLeaveRequestDto, DecisionDto, ListLeaveRequestsQuery } from './leave-requests.dto';
import { LeaveRequest } from './leave-request.entity';
import { LeaveRequestsService } from './leave-requests.service';
import { type AuthUser, CurrentUser, Roles } from '../auth/auth-user';
import { BalancesModule } from '../balances/balances.module';
import { EmployeesModule } from '../employees/employees.module';
import { LeavePoliciesModule } from '../leave-policies/leave-policies.module';

@ApiTags('leave-requests')
@ApiBearerAuth()
@Controller('leave-requests')
export class LeaveRequestsController {
  constructor(private readonly requests: LeaveRequestsService) {}

  /** Request leave for yourself. Reserves the days against your balance until it is decided. */
  @Post()
  submit(@CurrentUser() user: AuthUser, @Body() dto: CreateLeaveRequestDto) {
    return this.requests.submit(user, dto);
  }

  @Get()
  list(@CurrentUser() user: AuthUser, @Query() query: ListLeaveRequestsQuery) {
    return this.requests.list(user, query);
  }

  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.requests.getVisibleTo(user, id);
  }

  /** The requester's manager, or HR for anyone. */
  @Roles('manager', 'hr')
  @Post(':id/approve')
  @HttpCode(200)
  approve(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecisionDto) {
    return this.requests.transition(user, id, 'approve', dto.note ?? null);
  }

  @Roles('manager', 'hr')
  @Post(':id/reject')
  @HttpCode(200)
  reject(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecisionDto) {
    return this.requests.transition(user, id, 'reject', dto.note ?? null);
  }

  /** The requester only: pending requests, or approved ones that haven't started. */
  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.requests.transition(user, id, 'cancel');
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([LeaveRequest]), EmployeesModule, LeavePoliciesModule, BalancesModule],
  controllers: [LeaveRequestsController],
  providers: [LeaveRequestsService],
  exports: [LeaveRequestsService],
})
export class LeaveRequestsModule {}
