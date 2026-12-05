import { IsEmail, IsIn, IsISO8601, IsOptional, IsString, IsUUID, Length, MinLength } from 'class-validator';
import { ROLES, type Role } from './employee.entity';
import { PageQuery } from '../common/pagination';

export class CreateEmployeeDto {
  @IsEmail()
  email: string;

  @IsString()
  @Length(1, 200)
  fullName: string;

  @IsIn(ROLES)
  role: Role;

  @IsUUID()
  teamId: string;

  @IsOptional()
  @IsUUID()
  managerId?: string;

  /** @example 2024-03-01 */
  @IsISO8601({ strict: true })
  @Length(10, 10)
  hiredOn: string;

  @IsString()
  @MinLength(8)
  password: string;
}

export class ListEmployeesQuery extends PageQuery {
  @IsOptional()
  @IsUUID()
  teamId?: string;
}
