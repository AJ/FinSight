export const APP_NAVIGATION_REQUEST = 'finsight:app-navigation-request';
export const APP_HISTORY_REQUEST = 'finsight:app-history-request';

/** Let the current page pause an in-app navigation while it has unsaved edits. */
export function canNavigateTo(href: string): boolean {
  return window.dispatchEvent(new CustomEvent<string>(APP_NAVIGATION_REQUEST, {
    cancelable: true,
    detail: href,
  }));
}
