import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';
import { numeric } from '../common/numeric';

export const ACCRUAL_METHODS = ['upfront', 'monthly'] as const;
export type AccrualMethod = (typeof ACCRUAL_METHODS)[number];

@Entity('leave_policies')
export class LeavePolicy {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** Stable identifier used in events and reports, e.g. ANNUAL. */
  @Column()
  code: string;

  @Column()
  name: string;

  @Column({ name: 'annual_allowance_days', type: 'numeric', transformer: numeric })
  annualAllowanceDays: number;

  @Column({ type: 'enum', enum: ACCRUAL_METHODS, enumName: 'accrual_method' })
  accrual: AccrualMethod;

  @Column({ name: 'carry_over_cap_days', type: 'numeric', transformer: numeric })
  carryOverCapDays: number;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
