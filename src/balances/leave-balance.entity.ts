import { Column, Entity, PrimaryColumn } from 'typeorm';
import { numeric } from '../common/numeric';

/**
 * Per employee, policy and year. Entitlement is not stored: it is derived from the policy and
 * hire date (see entitlement.ts), so a policy change applies without a backfill.
 */
@Entity('leave_balances')
export class LeaveBalance {
  @PrimaryColumn({ name: 'employee_id', type: 'uuid' })
  employeeId: string;

  @PrimaryColumn({ name: 'policy_id', type: 'uuid' })
  policyId: string;

  @PrimaryColumn({ type: 'int' })
  year: number;

  @Column({ name: 'carried_over_days', type: 'numeric', transformer: numeric })
  carriedOverDays: number;

  /** Reserved by requests that are still pending. */
  @Column({ name: 'pending_days', type: 'numeric', transformer: numeric })
  pendingDays: number;

  @Column({ name: 'used_days', type: 'numeric', transformer: numeric })
  usedDays: number;
}
