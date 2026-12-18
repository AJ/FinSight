/** Reported figures, not inferred changes to the closing points balance. */
export interface ReportedPointsChange {
  label: string;
  points: number;
}

/** Relative wording stays relative; it does not establish an exact expiry date. */
export interface ReportedPointsExpiry {
  label: string;
  points: number | null;
  date: string | null;
  days: number | null;
  basis: 'in' | 'within' | 'unspecified';
}

export interface ReportedRewardDetails {
  /** Undefined supports old records; null means unknown, [] explicitly none. */
  changes?: ReportedPointsChange[] | null;
  expiry?: ReportedPointsExpiry[] | null;
}
