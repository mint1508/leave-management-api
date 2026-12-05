import type { AccrualMethod } from '../leave-policies/leave-policy.entity';

export interface PolicyTerms {
  annualAllowanceDays: number;
  accrual: AccrualMethod;
  carryOverCapDays: number;
}

const floorToHalf = (n: number) => Math.floor(n * 2) / 2;

function monthIndex(date: string): number {
  return Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1;
}

/**
 * Days earned in `year` as of `asOf`.
 *
 * Both methods are pro-rated by the months employed in the year; someone hired on or before the
 * 15th earns the hire month. `upfront` grants the whole (pro-rated) year on day one, `monthly`
 * earns 1/12 per month up to and including the month of `asOf`. Rounded down to half days.
 */
export function entitlement(policy: PolicyTerms, hiredOn: string, year: number, asOf: string): number {
  const hireDay = Number(hiredOn.slice(8, 10));
  const firstEarningMonth = monthIndex(hiredOn) + (hireDay > 15 ? 1 : 0);
  const from = Math.max(year * 12, firstEarningMonth);
  const to = policy.accrual === 'upfront' ? year * 12 + 11 : Math.min(year * 12 + 11, monthIndex(asOf));

  const months = Math.max(0, to - from + 1);
  return floorToHalf((policy.annualAllowanceDays * months) / 12);
}

export function available(entitled: number, balance: { carriedOverDays: number; usedDays: number; pendingDays: number }): number {
  return entitled + balance.carriedOverDays - balance.usedDays - balance.pendingDays;
}

/**
 * Unused days moved into the next year, capped by the policy. Pending days count as spent: they
 * may still be approved after the close, and must not be paid out twice.
 */
export function carryOver(
  policy: PolicyTerms,
  entitled: number,
  balance: { carriedOverDays: number; usedDays: number; pendingDays: number },
): number {
  return Math.min(policy.carryOverCapDays, Math.max(0, available(entitled, balance)));
}

/** Carry-over that a year's bookings already rely on: whatever is booked beyond its own entitlement. */
export function carryOverInUse(entitled: number, balance: { usedDays: number; pendingDays: number }): number {
  return Math.max(0, balance.usedDays + balance.pendingDays - entitled);
}
