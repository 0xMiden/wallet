import React from 'react';

import { HomeGroupPaneBody } from 'app/layouts/HomeGroupPane';
import { useFlowPresentation, useRegisterCommandFlowBack } from 'components/flow/FlowPresentation';
import { PageHeader } from 'components/PageHeader';
import { useCommandWorkbenchSlots } from 'screens/command/CommandWorkbench';

export interface FlowLayoutProps {
  /** Page title, e.g. "Choose recipient", "Review details", "Processing". */
  title: React.ReactNode;
  /** Back button, top left. */
  onBack?: () => void;
  /** Close button, top right. */
  onClose?: () => void;
  /** Focus the title on mount, for screens that replace another in place. */
  focusTitleOnMount?: boolean;
  /**
   * The flow's first page is a tab root (Send's recipient step): its title is the tab's, drawn at
   * `text-title-tab` in the same 60px row as TabHeader's, not a pushed page's navigation bar.
   * It says nothing about the CTA's cushion: every flow page inside TabLayout clears the docked bar
   * while the bar is up, because a pushed step there still has it drawn over the page (FlowFooter).
   */
  tabRoot?: boolean;
  children: React.ReactNode;
  /** The page's CTAs, pinned to the bottom. */
  footer: React.ReactNode;
  /** Keep an Earn status receipt's actions in the Command workbench's outer pinned footer. */
  commandFooter?: boolean;
  /** No header row: a receipt whose own hero opens the page (the swap receipt). `title` still names it. */
  hideHeader?: boolean;
  /** The header's title alignment and rule (`PageHeader`'s `align` and `rule`). */
  headerAlign?: 'start' | 'center';
  headerRule?: boolean;
}

/**
 * The frame every page of a flow shares (send steps, review, processing, the receipt), so moving
 * through a flow changes only the content: the header (the shared PageHeader), the start of the
 * content and the CTA sit at the same position on each page.
 *
 * The body is `HomeGroupPaneBody`, the same box Receive and Earn are drawn in — a flow that starts
 * as a Home pane (Send, Swap) keeps one frame from its tab root through its pushed steps to its
 * receipt, at the one 16px page margin.
 */
export const FlowLayout: React.FC<FlowLayoutProps> = ({
  title,
  onBack,
  onClose,
  focusTitleOnMount,
  tabRoot = false,
  children,
  footer,
  commandFooter = false,
  hideHeader = false,
  headerAlign,
  headerRule
}) => {
  const command = useFlowPresentation() === 'command';
  useRegisterCommandFlowBack(onBack);
  const pinnedFooter = useCommandWorkbenchSlots(command && commandFooter ? footer : null);
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-app-bg">
      {!command && !tabRoot && !hideHeader && (
        // `PageHeader` carries no horizontal padding of its own — it takes the page's — and its
        // inset rule is a sibling of the row, so both sit in one wrapper at the page margin.
        <div className="shrink-0 px-4">
          <PageHeader
            title={title}
            onBack={onBack}
            onClose={onClose}
            focusTitleOnMount={focusTitleOnMount}
            backTestId="flow-back"
            closeTestId="flow-close"
            align={headerAlign}
            rule={headerRule}
          />
        </div>
      )}

      {/* A tab root's title is not a navigation bar: it is the first line of the page, above the
          field it names, exactly where the swap page puts "You Pay" - so the pane shell draws it,
          at the one offset every home-group pane's first line sits at. */}
      <HomeGroupPaneBody
        title={command ? undefined : tabRoot ? title : undefined}
        top={command ? 'header' : tabRoot ? 'root' : 'header'}
        footer={command && commandFooter ? null : footer}
      >
        {children}
      </HomeGroupPaneBody>
      {pinnedFooter}
    </div>
  );
};
