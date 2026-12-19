import type { ReportedPointsChange, ReportedPointsExpiry, ReportedRewardDetails } from '@/types/rewards';
import { readStatementDate } from '@/lib/statements/statementDates';
import { format } from 'date-fns';

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

const exactDay = /^\d{4}-\d{2}-\d{2}$/;

/** Shared import/restored-store boundary: never render arbitrary saved structures. */
export function checkRewardDetails(value: { changes?: unknown; expiry?: unknown }, path = 'rewardPoints') {
  const data: ReportedRewardDetails = {};
  const errors: string[] = [];
  if (value.changes !== undefined) {
    data.changes = null;
    if (value.changes !== null) {
      if (!Array.isArray(value.changes)) errors.push(`${path}.changes must be an array or null`);
      else {
        const changes: ReportedPointsChange[] = [];
        value.changes.forEach((item: unknown, index) => {
          const key = `${path}.changes[${index}]`;
          if (!record(item) || typeof item.label !== 'string' || !item.label.trim() || !finite(item.points)) {
            errors.push(`${key} requires a nonempty label and finite points`);
            return;
          }
          changes.push({ label: item.label.trim(), points: item.points });
        });
        if (!errors.length) data.changes = changes;
      }
    }
  }
  if (value.expiry !== undefined) {
    data.expiry = null;
    if (value.expiry !== null) {
      if (!Array.isArray(value.expiry)) errors.push(`${path}.expiry must be an array or null`);
      else {
        const expiry: ReportedPointsExpiry[] = [];
        const errorsBefore = errors.length;
        value.expiry.forEach((item: unknown, index) => {
          const key = `${path}.expiry[${index}]`;
          if (!record(item)) { errors.push(`${key} must be an object`); return; }
          const { label, points = null, date = null, days = null, basis = 'unspecified' } = item;
          if (typeof label !== 'string' || !label.trim()
            || (points !== null && (!finite(points) || points < 0))
            || (date !== null && (typeof date !== 'string' || !readStatementDate(date)))
            || (days !== null && (!finite(days) || !Number.isSafeInteger(days) || days <= 0))
            || (basis !== 'in' && basis !== 'within' && basis !== 'unspecified')) {
            errors.push(`${key} requires a label, nonnegative finite points or null, valid date or null, positive whole days or null and supported basis`);
            return;
          }
          // Only a normalized calendar date can schedule an alert. Retain
          // other printed dates as text without deciding their date order.
          if (date && !exactDay.test(date)) {
            const text = label.includes(date) ? label.trim() : `${label.trim()} ${date}`;
            expiry.push({ label: text, points, date: null, days, basis });
          } else {
            expiry.push({ label: label.trim(), points, date, days, basis });
          }
        });
        if (errors.length === errorsBefore) data.expiry = expiry;
      }
    }
  }
  return { data, errors };
}

/** Compare collection meaning without treating reordered rows as a disagreement. */
export function rewardCollectionSignature(items: readonly (ReportedPointsChange | ReportedPointsExpiry)[]): string {
  return JSON.stringify(items.map(item => !('basis' in item)
    ? JSON.stringify({ points: item.points, label: item.label })
    : JSON.stringify({ points: item.points, date: item.date, days: item.days, basis: item.basis,
      label: item.date === null && item.days === null ? item.label : undefined })).sort());
}

export function rewardExpiryLabel(entry: ReportedPointsExpiry): string {
  const date = entry.date && exactDay.test(entry.date) ? readStatementDate(entry.date) : null;
  if (date) return `On ${format(date, 'dd MMM yyyy')}`;
  if (entry.days !== null && entry.basis !== 'unspecified') {
    return `${entry.basis === 'within' ? 'Within' : 'In'} ${entry.days} day${entry.days === 1 ? '' : 's'}`;
  }
  return entry.label;
}

