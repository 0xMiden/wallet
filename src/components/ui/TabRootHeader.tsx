import React, { ReactNode } from 'react';

import { HeaderRule } from './HeaderRule';
import { SegmentedControl, type SegmentedControlItem } from './SegmentedControl';
import { TabHeader, type TabHeaderProps } from './TabHeader';

/**
 * The filter row a tab root may carry under its rule: the items and the selection only. Size,
 * layout, look and padding are the header's, not the page's — three tab roots each styling their
 * own row is what this component exists to end.
 */
export interface TabRootFilter<T extends string = string> {
  items: readonly SegmentedControlItem<T>[];
  value: T;
  onChange: (id: T) => void;
  /** Already-translated accessible name for the row. */
  'aria-label': string;
  'data-testid'?: string;
}

export interface TabRootHeaderProps<T extends string = string> {
  title: string;
  /** Optional back button shown to the left of the title when pushed onto the stack. */
  onBack?: TabHeaderProps['onBack'];
  /** Test id for the optional back button. Defaults to `'page-back'`. */
  backTestId?: TabHeaderProps['backTestId'];
  /** Focus the title heading on mount when pushed onto the stack. */
  focusTitleOnMount?: TabHeaderProps['focusTitleOnMount'];
  /** Icon actions on the right of the title, e.g. a `TabHeaderAction` that opens a menu. */
  actions?: ReactNode;
  /** In-header search: its button opens into the field, which takes the title's place in the same row. */
  search?: TabHeaderProps['search'];
  /** The filter row under the title. Omitted on a tab root that does not filter (Settings). */
  filter?: TabRootFilter<T>;
}

/**
 * The top of every tab root — Predictions, Explore, Settings — in one piece: the 56px title row, the
 * 4px rule under it, 8px of air, then the filter row (or, on a tab root that does not filter, the
 * page's own content).
 *
 * Two numbers are the point of this component. The title row plus the rule is 60px, which is what
 * Home's `SegmentedActionBar` and rule occupy, so switching tabs never moves the content line. What
 * follows the rule is 8 + 48px, in place of the 72px of padding each page used to choose for
 * itself.
 *
 * The rule and that 8px are rendered HERE, not by `TabHeader` and not by the page, because a
 * divider and a gap each page draws for itself is how three tab roots ended up with three of them.
 * A page's body therefore starts flush: it adds no top padding of its own.
 */
export function TabRootHeader<T extends string = string>({
  title,
  onBack,
  backTestId,
  focusTitleOnMount,
  actions,
  search,
  filter
}: TabRootHeaderProps<T>) {
  return (
    <>
      <TabHeader
        title={title}
        onBack={onBack}
        backTestId={backTestId}
        focusTitleOnMount={focusTitleOnMount}
        actions={actions}
        search={search}
      />
      {/* Ahmad's rule: 4px on `fill`, inset to the page margin, the full width of the content
          under it. Flush under the title row — the 60px budget leaves nothing above it — with 8px
          under it, so the pills (or the page's first row) do not sit on the bar. */}
      <HeaderRule className="mx-4 mb-3" />
      {filter && (
        <SegmentedControl
          items={filter.items}
          value={filter.value}
          onChange={filter.onChange}
          aria-label={filter['aria-label']}
          data-testid={filter['data-testid']}
          // 4px above and below the 40px items — room for the raised bubble's shadow and the
          // focus ring, and nothing more. The 8px that separates the row from the rule is the
          // rule's, paid for out of what this row used to spend on padding.
          className="shrink-0 px-4 py-1"
        />
      )}
    </>
  );
}

export default TabRootHeader;
