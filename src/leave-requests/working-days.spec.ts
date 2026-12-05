import { countWorkingDays } from './working-days';

describe('countWorkingDays', () => {
  it('counts a single weekday', () => {
    expect(countWorkingDays('2031-03-03', '2031-03-03')).toBe(1); // Monday
  });

  it('skips weekends', () => {
    expect(countWorkingDays('2031-03-07', '2031-03-10')).toBe(2); // Fri..Mon
  });

  it('is zero for a weekend-only range', () => {
    expect(countWorkingDays('2031-03-08', '2031-03-09')).toBe(0);
  });

  it('counts across a month boundary', () => {
    expect(countWorkingDays('2031-03-31', '2031-04-04')).toBe(5);
  });
});
