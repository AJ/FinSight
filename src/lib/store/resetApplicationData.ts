// These are the app-owned browser keys. Keep this list aligned with persisted
// stores and direct browser-storage writers when adding new saved state.
const LOCAL_KEYS = [
  'chat-storage',
  'credit-card-storage',
  'budget-storage',
  'merchant-rule-storage',
  'recurring-storage',
  'insights-storage',
  'settings-storage',
  'confirmedRemoteLlmUrls',
  'onboarding-storage',
  // Remove this last so the recovery screen stays available after a partial failure.
  'transaction-storage',
] as const;

const SESSION_KEYS = [
  'review-session-v1',
  'pendingTransactions',
  'pendingVerificationReport',
] as const;

/** Delete all app-owned saved state. Never clear the whole origin's storage. */
export function resetApplicationData(): void {
  for (const key of SESSION_KEYS) {
    sessionStorage.removeItem(key);
    if (sessionStorage.getItem(key) !== null) throw new Error(`Could not remove ${key}`);
  }

  for (const key of LOCAL_KEYS) {
    localStorage.removeItem(key);
    if (localStorage.getItem(key) !== null) throw new Error(`Could not remove ${key}`);
  }
}
