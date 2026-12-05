import { available, carryOver, carryOverInUse, entitlement, type PolicyTerms } from './entitlement';

const upfront: PolicyTerms = { annualAllowanceDays: 18, accrual: 'upfront', carryOverCapDays: 5 };
const monthly: PolicyTerms = { annualAllowanceDays: 18, accrual: 'monthly', carryOverCapDays: 0 };

describe('entitlement', () => {
  it('grants the full allowance up front to someone employed all year', () => {
    expect(entitlement(upfront, '2020-06-01', 2031, '2031-01-02')).toBe(18);
  });

  it('pro-rates the hire year, counting the hire month only if hired by the 15th', () => {
    expect(entitlement(upfront, '2031-07-15', 2031, '2031-07-15')).toBe(9); // Jul..Dec
    expect(entitlement(upfront, '2031-07-16', 2031, '2031-07-16')).toBe(7.5); // Aug..Dec
  });

  it('earns monthly up to and including the as-of month', () => {
    expect(entitlement(monthly, '2020-01-01', 2031, '2031-03-31')).toBe(4.5);
    expect(entitlement(monthly, '2020-01-01', 2031, '2032-02-01')).toBe(18);
    expect(entitlement(monthly, '2020-01-01', 2031, '2030-12-31')).toBe(0);
  });

  it('rounds down to half days', () => {
    const odd: PolicyTerms = { ...monthly, annualAllowanceDays: 25 };
    expect(entitlement(odd, '2020-01-01', 2031, '2031-01-10')).toBe(2); // 2.08
  });

  it('is zero before the employee starts', () => {
    expect(entitlement(upfront, '2032-02-01', 2031, '2031-06-01')).toBe(0);
  });
});

describe('available', () => {
  it('subtracts used and pending from entitlement plus carry-over', () => {
    expect(available(18, { carriedOverDays: 3, usedDays: 10, pendingDays: 2 })).toBe(9);
  });
});

describe('carryOver', () => {
  it('caps unused days at the policy limit', () => {
    expect(carryOver(upfront, 18, { carriedOverDays: 2, usedDays: 4, pendingDays: 0 })).toBe(5);
  });

  it('carries what is left when under the cap', () => {
    expect(carryOver(upfront, 18, { carriedOverDays: 0, usedDays: 15, pendingDays: 0 })).toBe(3);
  });

  it('counts pending days as spent', () => {
    expect(carryOver(upfront, 18, { carriedOverDays: 0, usedDays: 15, pendingDays: 3 })).toBe(0);
  });

  it('never carries a negative balance', () => {
    expect(carryOver(upfront, 9, { carriedOverDays: 0, usedDays: 12, pendingDays: 0 })).toBe(0);
  });
});

describe('carryOverInUse', () => {
  it('is what is booked beyond the entitlement', () => {
    expect(carryOverInUse(18, { usedDays: 16, pendingDays: 4 })).toBe(2);
  });

  it('is zero while bookings fit the entitlement', () => {
    expect(carryOverInUse(18, { usedDays: 10, pendingDays: 0 })).toBe(0);
  });
});
