'use client';

import { useState, useEffect, useLayoutEffect } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import Image from 'next/image';
import { cn } from '@/lib/utils';
import { APP_HISTORY_REQUEST, canNavigateTo } from '@/lib/utils/appNavigation';
import { Button } from '@/components/ui/button';
import {
  LayoutDashboard,
  Receipt,
  Wallet,
  CreditCard,
  RefreshCw,
  MessageSquare,
  Settings,
  Upload,
  ChevronLeft,
  ChevronRight,
} from 'lucide-react';
import { useUpload } from './UploadContext';
import { checkLLMConnection, subscribeToLLMConnection } from '@/lib/store/llmConnectionStore';
import { useOnboardingStore } from '@/lib/store/onboardingStore';

const navItems = [
  { href: '/', label: 'Dashboard', icon: LayoutDashboard },
  { href: '/transactions', label: 'Transactions', icon: Receipt },
  { href: '/budget', label: 'Budget', icon: Wallet },
  { href: '/credit-cards', label: 'Credit Cards', icon: CreditCard },
  { href: '/subscriptions', label: 'Subscriptions', icon: RefreshCw },
  { href: '/chat', label: 'Chat', icon: MessageSquare },
];

const bottomItems = [
  { href: '/settings', label: 'Settings', icon: Settings },
];

export function Sidebar() {
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [llmConnected, setLlmConnected] = useState<boolean | null>(null); // null = checking
  const hasCompletedOnboarding = useOnboardingStore((state) => state.hasCompletedOnboarding);
  const pathname = usePathname();
  const router = useRouter();
  const { openUpload } = useUpload();

  // Subscribe to LLM connection status (uses centralized cache)
  // Only check if user has completed onboarding
  useEffect(() => {
    if (!hasCompletedOnboarding) return;

    // Check connection on mount (uses cache + deduplication)
    checkLLMConnection().catch(() => {
      // Error already handled by store
    });

    // Subscribe to status changes
    return subscribeToLLMConnection((status) => {
      setLlmConnected(status?.connected ?? false);
    });
  }, [hasCompletedOnboarding]);

  useEffect(() => {
    if (!mobileOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMobileOpen(false);
    };
    const onHistoryChange = () => setMobileOpen(false);
    const desktop = window.matchMedia('(min-width: 768px)');
    const onViewportChange = () => {
      if (desktop.matches) setMobileOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('popstate', onHistoryChange);
    desktop.addEventListener('change', onViewportChange);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('popstate', onHistoryChange);
      desktop.removeEventListener('change', onViewportChange);
    };
  }, [mobileOpen]);

  useLayoutEffect(() => {
    // Register before Next processes browser history in its passive effect.
    const checkNavigation = (event: PopStateEvent) => {
      const href = window.location.pathname + window.location.search + window.location.hash;
      const canNavigate = window.dispatchEvent(new CustomEvent<string>(APP_HISTORY_REQUEST, {
        detail: href,
        cancelable: true,
      }));
      if (!canNavigate) event.stopImmediatePropagation();
    };
    window.addEventListener('popstate', checkNavigation, true);
    return () => window.removeEventListener('popstate', checkNavigation, true);
  }, []);

  const navigate = (href: string) => {
    setMobileOpen(false);
    if (canNavigateTo(href)) router.push(href);
  };

  const isActive = (href: string) => {
    if (href === '/') return pathname === '/';
    return pathname.startsWith(href);
  };

  const expandedContentClass = cn(!mobileOpen && 'max-md:hidden', collapsed && 'md:hidden');
  const expandedContentVisible = mobileOpen || !collapsed;

  return (
    <>
    {mobileOpen && <button type="button" aria-label="Close navigation" onClick={() => setMobileOpen(false)}
      className="fixed inset-0 z-40 bg-black/50 md:hidden" />}
    <div className={cn('w-16 shrink-0', collapsed ? 'md:w-16' : 'md:w-56')}>
    <aside
      aria-label="Main navigation"
      className={cn(
        'fixed inset-y-0 left-0 z-50 flex h-screen flex-col border-r border-border bg-card transition-[width] duration-300 motion-reduce:transition-none md:static md:z-auto',
        mobileOpen ? 'w-56' : 'w-16',
        collapsed ? 'md:w-16' : 'md:w-56'
      )}
    >
      {/* Header */}
      <div className="flex items-center justify-between h-14 px-3 border-b border-border">
        {expandedContentVisible && (
          <Image
            src="/primary-logo.svg"
            alt="FinSight"
            width={100}
            height={24}
            className={cn('pl-[10px]', expandedContentClass)}
            style={{ width: 'auto', height: '24px' }}
            priority
          />
        )}
        <Button
          variant="ghost"
          size="icon"
          aria-label={mobileOpen ? 'Collapse navigation' : 'Expand navigation'}
          aria-controls="primary-navigation"
          aria-expanded={mobileOpen}
          onClick={() => setMobileOpen(value => !value)}
          className="ml-auto md:hidden"
        >
          {mobileOpen ? <ChevronLeft className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        </Button>
        <Button
          variant="ghost"
          size="icon"
          aria-label={collapsed ? 'Expand navigation' : 'Collapse navigation'}
          onClick={() => setCollapsed(!collapsed)}
          className="ml-auto hidden md:inline-flex"
        >
          {collapsed ? (
            <ChevronRight className="w-4 h-4" />
          ) : (
            <ChevronLeft className="w-4 h-4" />
          )}
        </Button>
      </div>

      {/* Main Navigation */}
      <nav id="primary-navigation" className="flex-1 px-2 py-2 space-y-1 overflow-y-auto">
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = isActive(item.href);
          const isChat = item.href === '/chat';
          const showOfflineIndicator = isChat && llmConnected === false;

          return (
            <button
              key={item.href}
              onClick={() => navigate(item.href)}
              aria-label={item.label}
              className={cn(
                'w-full flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-colors',
                active
                  ? 'bg-primary/20 text-primary'
                  : 'text-foreground hover:bg-muted',
                !mobileOpen && 'max-md:justify-center max-md:px-0',
                collapsed && 'md:justify-center md:px-0'
              )}
              title={showOfflineIndicator ? 'AI is offline — check Settings' : collapsed || !mobileOpen ? item.label : undefined}
            >
              <div className="relative">
                <Icon className="w-5 h-5 flex-shrink-0" />
                {showOfflineIndicator && (
                  <span
                    className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 bg-red-500 rounded-full ring-2 ring-card"
                    title={expandedContentVisible ? 'AI is offline — check Settings' : undefined}
                  />
                )}
              </div>
              {expandedContentVisible && (
                <span className={cn('truncate flex-1 text-left', expandedContentClass)}>{item.label}</span>
              )}
              {expandedContentVisible && showOfflineIndicator && (
                <span className={cn('text-[10px] text-red-500 font-medium', expandedContentClass)}>Offline</span>
              )}
            </button>
          );
        })}
      </nav>

      {/* Bottom Section - Upload & Settings */}
      <div className="px-2 py-2 space-y-1">
        {/* Upload Button */}
        <button
          onClick={() => { setMobileOpen(false); openUpload(); }}
          aria-label="Upload"
          className={cn(
            'w-full flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-colors',
            'text-primary border border-primary/30 hover:bg-primary/10',
            !mobileOpen && 'max-md:justify-center max-md:px-0',
            collapsed && 'md:justify-center md:px-0'
          )}
          title={collapsed || !mobileOpen ? 'Upload' : undefined}
        >
          <Upload className="w-5 h-5 flex-shrink-0" />
          {expandedContentVisible && <span className={cn('truncate', expandedContentClass)}>Upload</span>}
        </button>
      </div>

      {/* Settings with top border */}
      <div className="px-2 py-2 border-t border-border space-y-1">
        {bottomItems.map((item) => {
          const Icon = item.icon;
          const active = isActive(item.href);
          return (
            <button
              key={item.href}
              onClick={() => navigate(item.href)}
              aria-label={item.label}
              className={cn(
                'w-full flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-colors',
                active
                  ? 'bg-primary/20 text-primary'
                  : 'text-foreground hover:bg-muted',
                !mobileOpen && 'max-md:justify-center max-md:px-0',
                collapsed && 'md:justify-center md:px-0'
              )}
              title={collapsed || !mobileOpen ? item.label : undefined}
            >
              <Icon className="w-5 h-5 flex-shrink-0" />
              {expandedContentVisible && <span className={cn('truncate', expandedContentClass)}>{item.label}</span>}
            </button>
          );
        })}
      </div>
    </aside>
    </div>
    </>
  );
}
