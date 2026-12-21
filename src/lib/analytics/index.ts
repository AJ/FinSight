// The analytics public surface. Every consumer imports metric/role helpers from here — no consumer
// re-derives inflow/outflow/spend/balances from raw data.
export { rolesOf, hasRole, isExcludedRole, spendingContributionOf, receiptContributionOf } from './routing';
export type { MetricRole, SpendingContribution, ReceiptContribution } from './routing';
export {
  computeFlowMetrics,
  computeSpendByCategory,
  computeCardActivity,
  computeCardFeeActivity,
  computeUtilization,
  analyzeNetPosition,
  outstandingByCard,
  mostRecentPerCard,
  outstandingOf,
  cardAmountCoverage,
  STALENESS_DAYS,
} from './aggregation';
export type { FlowMetrics, Period } from './aggregation';
export { resolveAccountCurrency, checkMonetaryInputs } from './inputs';
export type { CurrencyResolution, MonetaryInput, MonetaryInputIssue, MonetaryInputReadiness } from './inputs';
export { computeChangePercent } from './comparison';
