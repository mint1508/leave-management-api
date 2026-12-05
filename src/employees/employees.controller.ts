import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CreateEmployeeDto, ListEmployeesQuery } from './employees.dto';
import { EmployeesService } from './employees.service';
import { type AuthUser, CurrentUser, Roles } from '../auth/auth-user';

@ApiTags('employees')
@ApiBearerAuth()
@Controller()
export class EmployeesController {
  constructor(private readonly employees: EmployeesService) {}

  @Get('employees/me')
  me(@CurrentUser() user: AuthUser) {
    return this.employees.get(user.id);
  }

  /** HR: everyone. Managers: their direct reports. */
  @Roles('manager', 'hr')
  @Get('employees')
  list(@CurrentUser() user: AuthUser, @Query() query: ListEmployeesQuery) {
    return this.employees.list(user, query);
  }

  @Get('employees/:id')
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.employees.getVisibleTo(user, id);
  }

  @Roles('hr')
  @Post('employees')
  create(@Body() dto: CreateEmployeeDto) {
    return this.employees.create(dto);
  }

  @Get('teams')
  teams() {
    return this.employees.listTeams();
  }
}
