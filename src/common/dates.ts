/** Dates are ISO calendar dates (YYYY-MM-DD) and are interpreted in UTC throughout. */

export function todayUtc(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function parseDate(value: string): Date {
  return new Date(`${value}T00:00:00Z`);
}

export function yearOf(value: string): number {
  return Number(value.slice(0, 4));
}
