export interface AnomalyLike {
  isAnomaly?: boolean;
  anomalyDismissed?: boolean;
  anomalyTypes?: string[];
  dismissedAnomalyTypes?: string[];
}

export function filterActiveAnomalies(transactions: AnomalyLike[]): AnomalyLike[] {
  return transactions.filter(
    (t) => t.isAnomaly && !t.anomalyDismissed &&
      (!t.anomalyTypes?.length || t.anomalyTypes.some(type => !t.dismissedAnomalyTypes?.includes(type))),
  );
}

export function countAnomaliesByType(transactions: AnomalyLike[]): Record<string, number> {
  return transactions.reduce((acc, t) => {
    t.anomalyTypes?.filter(type => !t.dismissedAnomalyTypes?.includes(type)).forEach((type) => {
      acc[type] = (acc[type] || 0) + 1;
    });
    return acc;
  }, {} as Record<string, number>);
}
