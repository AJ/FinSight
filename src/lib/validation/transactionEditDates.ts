// Shared existing editor policy: a printed transaction day is between 2000 and today.
export const MIN_DATE = new Date('2000-01-01T00:00:00');

export function maxAllowedDate(now: Date = new Date()): Date {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date;
}

export function isFormDateValid(date: Date | null | undefined, now: Date = new Date()): boolean {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) return false;
  const day = new Date(date);
  day.setHours(0, 0, 0, 0);
  return day >= MIN_DATE && day <= maxAllowedDate(now);
}
