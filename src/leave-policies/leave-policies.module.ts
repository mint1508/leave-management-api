import { Body, Controller, Get, Injectable, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags, PartialType, PickType } from '@nestjs/swagger';
import { InjectRepository, TypeOrmModule } from '@nestjs/typeorm';
import { IsIn, IsNumber, IsString, Length, Matches, Max, Min } from 'class-validator';
import { Repository } from 'typeorm';
import { ACCRUAL_METHODS, type AccrualMethod, LeavePolicy } from './leave-policy.entity';
import { Roles } from '../auth/auth-user';

export class CreatePolicyDto {
  /** @example ANNUAL */
  @Matches(/^[A-Z][A-Z0-9_]{1,31}$/, { message: 'code must be UPPER_SNAKE_CASE' })
  code: string;

  @IsString()
  @Length(1, 100)
  name: string;

  @IsNumber({ maxDecimalPlaces: 1 })
  @Min(0)
  @Max(365)
  annualAllowanceDays: number;

  @IsIn(ACCRUAL_METHODS)
  accrual: AccrualMethod;

  @IsNumber({ maxDecimalPlaces: 1 })
  @Min(0)
  @Max(365)
  carryOverCapDays: number;
}

/** The code is referenced by events and reports, so it can't be renamed. */
export class UpdatePolicyDto extends PartialType(
  PickType(CreatePolicyDto, ['name', 'annualAllowanceDays', 'accrual', 'carryOverCapDays'] as const),
) {}

@Injectable()
export class LeavePoliciesService {
  constructor(@InjectRepository(LeavePolicy) private readonly policies: Repository<LeavePolicy>) {}

  list(): Promise<LeavePolicy[]> {
    return this.policies.find({ order: { code: 'ASC' } });
  }

  async get(id: string): Promise<LeavePolicy> {
    const policy = await this.policies.findOneBy({ id });
    if (!policy) throw new NotFoundException('Leave policy not found');
    return policy;
  }

  create(dto: CreatePolicyDto): Promise<LeavePolicy> {
    return this.policies.save(this.policies.create(dto));
  }

  async update(id: string, dto: UpdatePolicyDto): Promise<LeavePolicy> {
    const policy = await this.get(id);
    return this.policies.save(this.policies.merge(policy, dto));
  }
}

@ApiTags('leave-policies')
@ApiBearerAuth()
@Controller('leave-policies')
export class LeavePoliciesController {
  constructor(private readonly policies: LeavePoliciesService) {}

  @Get()
  list() {
    return this.policies.list();
  }

  @Roles('hr')
  @Post()
  create(@Body() dto: CreatePolicyDto) {
    return this.policies.create(dto);
  }

  /** Changes apply to balances immediately, because entitlement is derived, not stored. */
  @Roles('hr')
  @Patch(':id')
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdatePolicyDto) {
    return this.policies.update(id, dto);
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([LeavePolicy])],
  controllers: [LeavePoliciesController],
  providers: [LeavePoliciesService],
  exports: [LeavePoliciesService],
})
export class LeavePoliciesModule {}
