// The tabs of the page, in the second row of the header: Overview, Transactions, Configuration. The tab is in the URL
// hash (page-hash.ts), so a reload keeps it and the Back button goes to the tab before. The arrow keys move the focus
// between the tabs, and Enter or Space opens a tab (manual activation): one press of an arrow key does not add a
// history entry.
import type { ReactNode } from 'react';

import { LayoutDashboardIcon, ListIcon, SlidersHorizontalIcon, type LucideIcon } from 'lucide-react';

import { TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { PageTab } from '@/lib/page-hash';

const TABS: { tab: PageTab; label: string; icon: LucideIcon }[] = [
  { tab: 'overview', label: 'Overview', icon: LayoutDashboardIcon },
  { tab: 'transactions', label: 'Transactions', icon: ListIcon },
  { tab: 'configuration', label: 'Configuration', icon: SlidersHorizontalIcon }
];

/**
 * @param badges a mark after the label of a tab, for example the count of the "Needs attention" lines on Overview
 *   while another tab is open.
 */
export function PageNav({ badges = {} }: { badges?: Partial<Record<PageTab, ReactNode>> }) {
  return (
    // The list scrolls sideways on a narrow screen. `overflow-x: auto` alone makes the other axis `auto` too, and
    // then a 1 px overflow shows a vertical scrollbar: so the vertical axis is hidden, and no scrollbar is drawn.
    <TabsList
      variant="line"
      aria-label="Page"
      className="max-w-full overflow-x-auto overflow-y-hidden [scrollbar-width:none]"
    >
      {TABS.map(({ tab, label, icon: IconOf }) => (
        <TabsTrigger key={tab} value={tab} data-tab={tab}>
          <IconOf aria-hidden="true" className="hidden sm:block" />
          {label}
          {badges[tab] ?? null}
        </TabsTrigger>
      ))}
    </TabsList>
  );
}
