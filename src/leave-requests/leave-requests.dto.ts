import { IsIn, IsISO8601, IsOptional, IsString, IsUUID, Length, MaxLength } from 'class-validator';
import { LEAVE_STATUSES, type LeaveStatus } from './state-machine';
import { PageQuery } from '../common/pagination';

export class CreateLeaveRequestDto {
  @IsUUID()
  policyId: string;

  /** Inclusive. @example 2031-03-03 */
  @IsISO8601({ strict: true })
  @Length(10, 10)
  startDate: string;

  /** Inclusive. @example 2031-03-05 */
  @IsISO8601({ strict: true })
  @Length(10, 10)
  endDate: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class DecisionDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export const SCOPES = ['mine', 'reports', 'all'] as const;

export class ListLeaveRequestsQuery extends PageQuery {
  /** `mine` (default), `reports` (your direct reports, managers and HR) or `all` (HR). */
  @IsOptional()
  @IsIn(SCOPES)
  scope: (typeof SCOPES)[number] = 'mine';

  @IsOptional()
  @IsIn(LEAVE_STATUSES)
  status?: LeaveStatus;
}
