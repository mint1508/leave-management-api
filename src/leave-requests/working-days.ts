import { parseDate } from '../common/dates';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Weekdays between two dates, both inclusive. Public holidays are not modelled yet. */
export function countWorkingDays(startDate: string, endDate: string): number {
  const start = parseDate(startDate).getTime();
  const end = parseDate(endDate).getTime();
  let days = 0;
  for (let t = start; t <= end; t += DAY_MS) {
    const weekday = new Date(t).getUTCDay();
    if (weekday !== 0 && weekday !== 6) days++;
  }
  return days;
}
