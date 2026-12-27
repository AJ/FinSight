import { useTransactionStore } from './transactionStore';
import { useChatStore } from './chatStore';
import { useCreditCardStore } from './creditCardStore';
import { useInsightsStore } from './insightsStore';
import { useBudgetStore } from './budgetStore';
import { useMerchantRuleStore } from './merchantRuleStore';
import { useRecurringStore } from './recurringStore';
import { reviewSessionRepository } from '@/lib/review/reviewSessionRepository';

// Zustand publishes in memory first. If the browser rejects a write, reload
// just that store from its synchronous browser storage before reporting failure.
// Earlier successful clears stay cleared, and later stores are left alone.
function clearPersisted(store: { persist: { rehydrate(): void | Promise<void> } }, clear: () => void) {
  try {
    clear();
  } catch (error) {
    void store.persist.rehydrate();
    throw error;
  }
}

// The data stores "Clear All Data" wipes. Everything holding the user's financial
// information — imported or derived — is here. Settings and onboarding are
// intentionally excluded: they are setup/config, not data, and wiping them would
// silently discard the user's LLM/connection setup under a "clear data" action.
//
// Call via getState() so this works outside React (e.g. from a unit test or a
// non-component event handler).
export function clearAllUserData(): void {
  reviewSessionRepository.clear();
  clearPersisted(useTransactionStore, useTransactionStore.getState().clearAll);
  clearPersisted(useChatStore, useChatStore.getState().clearAll);
  clearPersisted(useCreditCardStore, useCreditCardStore.getState().clearStatements);
  useInsightsStore.getState().clear();
  useBudgetStore.getState().clearAll();
  clearPersisted(useMerchantRuleStore, useMerchantRuleStore.getState().clearAll);
  clearPersisted(useRecurringStore, useRecurringStore.getState().clearAll);
}
