import { format, isValid, parseISO } from 'date-fns';

/** A budget month is a calendar key, not a UTC timestamp. */
export function parseBudgetMonth(month: string): Date | null {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month.startsWith('0000-')) return null;
  const date = parseISO(`${month}-01`);
  return isValid(date) && format(date, 'yyyy-MM') === month ? date : null;
}

/** Use after a route or generated month has passed validation. */
export function budgetMonthDate(month: string): Date {
  const date = parseBudgetMonth(month);
  if (!date) throw new RangeError(`Invalid budget month: ${month}`);
  return date;
}
