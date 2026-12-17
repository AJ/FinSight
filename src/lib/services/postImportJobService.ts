import { useTransactionStore } from "@/lib/store/transactionStore";
import { debugError } from "@/lib/utils/debug";

export function runPostImportJobs(): string[] {
  // Confirmed review classifications are final. Reclassification is an explicit
  // user action, not a second automatic pass over this and earlier imports.
  return runStoredTransactionAnomalyDetection() ? ["anomaly_detection"] : [];
}

function runStoredTransactionAnomalyDetection(): boolean {
  const { transactions } = useTransactionStore.getState();
  if (transactions.length === 0) {
    return false;
  }

  try {
    useTransactionStore.getState().refreshAnomalies();
  } catch (error) {
    debugError({ file: 'lib/services/postImportJobService.ts', method: 'runStoredTransactionAnomalyDetection', sensitive: true }, "AnomalyDetection", error);
  }

  return true;
}
