// The frame of the page: the header (with the tabs of the page in `nav`), the facts strip on a narrow screen, then one
// content column with a fixed width and rhythm. Every section goes in `children`; the gap between sections is the same
// everywhere (gap-8).
import type { MouseEvent, ReactNode } from 'react';

import { AppHeader, EnvironmentStrip } from '@/components/app-header';

/**
 * The skip link moves the focus to the content without a change of the URL hash: the hash names the tab of the page
 * (page-hash.ts), and `#main` names no tab.
 */
function skipToContent(event: MouseEvent<HTMLAnchorElement>) {
  event.preventDefault();
  const main = document.getElementById('main');
  main?.focus();
  main?.scrollIntoView({ block: 'start' });
}

export function AppShell({
  nav,
  actions,
  children
}: {
  nav?: ReactNode;
  /** Controls of features in the header, before the theme menu. */
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex min-h-svh flex-col">
      <a
        href="#main"
        onClick={skipToContent}
        className="bg-background focus-visible:ring-ring/50 sr-only z-50 rounded-md px-3 py-2 text-sm font-medium focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus-visible:ring-[3px]"
      >
        Skip to the content
      </a>
      <AppHeader nav={nav} actions={actions} />
      <EnvironmentStrip />
      {/* scroll-mt: the sticky header covers the top of the page. */}
      <main id="main" tabIndex={-1} className="flex-1 scroll-mt-28 outline-none">
        <div className="mx-auto flex w-full max-w-7xl flex-col gap-8 px-4 py-6 sm:px-6 lg:px-8 lg:py-8">{children}</div>
      </main>
    </div>
  );
}
