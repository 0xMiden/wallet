import React, { createContext, useContext } from 'react';

import { FlowFooter } from 'components/flow/FlowFooter';
import {
  useCommandWorkbenchSlots,
  useFlowPresentation,
  useRegisterCommandFlowBack,
  useRegisterCommandFlowTitle
} from 'components/flow/FlowPresentation';
import { PageHeader } from 'components/PageHeader';
import { SectionHeader } from 'components/ui/SectionHeader';
import { cn } from 'lib/ui/util';

/** What the header row shows: a routed page's title, its back handler and whether it takes focus. */
export interface SubPageHeaderConfig {
  title?: React.ReactNode;
  /** The muted line under the title (`PageHeader`'s `subtitle`). */
  subtitle?: React.ReactNode;
  onBack?: () => void;
  /** Move focus to the title on mount, so the route change is announced. */
  focusTitleOnMount?: boolean;
}

const SubPageHeaderContext = createContext<SubPageHeaderConfig>({});

/**
 * Hands a sub-page its header from the route that opened it. Settings owns each sub-page's title,
 * back fallback and focus policy (they are properties of the tab, not of the page), so it provides
 * them here and every page renders the same `SubPageLayout` without repeating them.
 *
 * A nested provider merges over the one above it, so a flow that sets only its own title and back
 * keeps the host's focus policy.
 */
export const SubPageHeaderProvider: React.FC<{ value: SubPageHeaderConfig; children: React.ReactNode }> = ({
  value,
  children
}) => {
  const inherited = useContext(SubPageHeaderContext);
  return <SubPageHeaderContext.Provider value={{ ...inherited, ...value }}>{children}</SubPageHeaderContext.Provider>;
};

interface SubPageLayoutBaseProps extends SubPageHeaderConfig {
  /** A close button at the header's right, for a page that is dismissed rather than popped. */
  onClose?: () => void;
  /** Disable the back action (header button and Command slot) while an action cannot be abandoned. */
  backDisabled?: boolean;
  /** Optional title registered into CommandWorkbench's header when rendered inside Command mode. */
  commandTitle?: React.ReactNode;
  /** The page's sections, 20px apart. Optional: a page can be its header alone. */
  children?: React.ReactNode;
  /** Right side of the header row, e.g. an orange text action. */
  headerActions?: React.ReactNode;
  /**
   * The page's actions, pinned under the body, 10px apart. In a `row`, children split the width
   * with `flex-1 max-w-none`, so a pair shares it evenly and a single one spans it. In a `stack`,
   * every child keeps its own height whatever flex it carries.
   */
  footer?: React.ReactNode;
  /** `stack` puts the footer's children one above the other, for labels too long to share a row. */
  footerLayout?: 'row' | 'stack';
  /** The body form's id, for that footer button. Only meaningful with `onSubmit`. */
  formId?: string;
  /** The body form, for a page that focuses a field inside it on mount. Only with `onSubmit`. */
  formRef?: React.RefObject<HTMLFormElement>;
  /** Passed to `FlowFooter` as `navbarCushion`: `false` drops the bar's room, which only TabLayout's pages have. */
  footerNavbarCushion?: boolean;
  /** Layout only, on the scrolling body: an extra inset on top of the 16px page margin. */
  bodyClassName?: string;
  'data-testid'?: string;
}

// bodyRef watches the body's own div as a scroll parent; onSubmit turns that body into a form
// instead. A page cannot ask for both, so the two are mutually exclusive at the type level.
type SubPageLayoutBodyProps =
  | {
      /**
       * The body element, for a page whose content pages itself as the body scrolls (an infinite
       * list). Only the body scrolls, so it is the scroll parent such a list has to watch.
       */
      bodyRef?: React.RefObject<HTMLDivElement>;
      onSubmit?: never;
    }
  | {
      bodyRef?: never;
      /**
       * Makes the body itself the page's `<form>`, so Enter in any field submits it and a page
       * needs no wrapper of its own inside the scroll area (a wrapper is another element with its
       * own gap, which is how pages drifted apart). The pinned footer sits OUTSIDE it, so a button
       * there submits with `type="submit" form={formId}`.
       */
      onSubmit?: React.FormEventHandler<HTMLFormElement>;
    };

export type SubPageLayoutProps = SubPageLayoutBaseProps & SubPageLayoutBodyProps;

/**
 * The frame of every pushed Settings page: the shared `PageHeader`, a body that scrolls under it
 * with the 16px page margin and 20px between sections, and an optional footer holding the page's
 * actions. Only the body scrolls; the header and the footer never do.
 *
 * The footer clears the bottom with the 16px page margin. On mobile the body element already pads
 * the page by the keyboard; controls reserve the remaining safe-area inset themselves; these pages open in `FullScreenPage`, which has no tab bar to clear.
 *
 * Header props passed here win over the ones a `SubPageHeaderProvider` hands down, so a page that
 * owns its header (a multi-step flow) can set its own title and back per step.
 */
export const SubPageLayout: React.FC<SubPageLayoutProps> = ({
  children,
  headerActions,
  commandTitle,
  footer,
  footerLayout = 'row',
  bodyRef,
  footerNavbarCushion,
  onSubmit,
  formId,
  formRef,
  onClose,
  backDisabled = false,
  bodyClassName,
  'data-testid': dataTestId,
  ...header
}) => {
  const inherited = useContext(SubPageHeaderContext);
  const command = useFlowPresentation() === 'command';
  const title = header.title ?? inherited.title;
  const subtitle = header.subtitle ?? inherited.subtitle;
  const resolvedOnBack = header.onBack ?? inherited.onBack;
  useRegisterCommandFlowBack(backDisabled ? undefined : resolvedOnBack);
  useRegisterCommandFlowTitle(commandTitle);
  const pinnedFooter = useCommandWorkbenchSlots(
    command && footer ? (
      <div
        className={cn(
          'flex w-full gap-2.5 [&>*]:min-w-0 [&>*]:flex-1',
          footerLayout === 'stack' && 'flex-col [&>*]:flex-none'
        )}
      >
        {footer}
      </div>
    ) : null
  );
  const focusTitleOnMount = header.focusTitleOnMount ?? inherited.focusTitleOnMount;
  // One class string for both shapes: a form body scrolls, pads and spaces its sections exactly
  // like a div one, so a page gains nothing and loses nothing by needing a form.
  const bodyClasses = cn(
    'flex min-h-0 min-w-0 flex-1 flex-col gap-5 overflow-y-auto',
    command ? 'px-0' : 'px-4',
    footer ? 'pb-4' : 'pb-[calc(1rem+var(--wallet-control-safe-bottom,0px))]',
    bodyClassName
  );

  return (
    <div
      data-testid={dataTestId}
      className={cn('flex min-h-0 min-w-0 flex-1 flex-col', command ? 'bg-transparent' : 'bg-app-bg')}
    >
      {!command && (title !== undefined || resolvedOnBack || onClose) && (
        <PageHeader
          className="px-4"
          title={title}
          subtitle={subtitle}
          onBack={resolvedOnBack}
          backDisabled={backDisabled}
          onClose={onClose}
          actions={headerActions}
          focusTitleOnMount={focusTitleOnMount}
        />
      )}

      {/* No top padding: the 8px under the rule is `PageHeader`'s, the same gap a tab root's
          body starts at. */}
      {onSubmit ? (
        <form ref={formRef} id={formId} onSubmit={onSubmit} data-slot="body" className={bodyClasses}>
          {children}
        </form>
      ) : (
        <div ref={bodyRef} data-slot="body" className={bodyClasses}>
          {children}
        </div>
      )}

      {command
        ? pinnedFooter
        : footer && (
            // The flow's own pinned footer, so a sub-page's CTA rides the keyboard up and down on the
            // same spring as the send and swap CTAs instead of jumping with the layout. In a column, a
            // row-style `flex-1` sizes a child's height from a zero basis and squashes a button to its
            // label, so the stack resets every child to its own height.
            <FlowFooter
              data-slot="footer"
              navbarCushion={footerNavbarCushion}
              className={cn('flex gap-2.5 px-4', footerLayout === 'stack' && 'flex-col [&>*]:flex-none')}
            >
              {footer}
            </FlowFooter>
          )}
    </div>
  );
};

export interface SubPageSectionProps {
  /** The section label, drawn as a `SectionHeader`. */
  title?: React.ReactNode;
  /** The label's heading level: `h2` under the page title, `h3` under a hero's own `h2`. */
  titleAs?: 'h2' | 'h3';
  /** `md` draws the title as the 16px section label instead of the small one. Ignored with `icon`. */
  titleSize?: 'sm' | 'md';
  /**
   * The section's glyph, which also declares that its group is `plain`: the label then takes the
   * Settings root's treatment (a 20px `ink` title behind the glyph's 32px circle) and lines up
   * with rows that sit on the page margin, so every full-page list reads as one family. Leave it
   * off for a section whose content carries its own surface — that label stays the 13px one.
   */
  icon?: React.ReactNode;
  /** Colours of the glyph's circle (`SectionHeader`'s `iconClassName`). */
  iconClassName?: string;
  /** A `muted` paragraph under the label, above the section's content (`text-body`). */
  description?: React.ReactNode;
  /** `muted` secondary copy under the content, such as what a toggle above it does (`text-body-sm`). */
  footnote?: React.ReactNode;
  children?: React.ReactNode;
  /** Layout only (margins). */
  className?: string;
  'data-testid'?: string;
}

/** Copy on a sub-page, inset 4px like the section label above it: a description is a paragraph
 * (`text-body`), a footnote under a control is secondary (`text-body-sm`), both `muted`. */
const noteClass = 'text-muted';

/**
 * One section of a sub-page: an optional label, optional explanatory copy, then its content (a
 * `ListGroup`, a `DetailCard`, a field or an action). Sections sit 20px apart in the layout body.
 */
export const SubPageSection: React.FC<SubPageSectionProps> = ({
  title,
  titleAs,
  titleSize,
  icon,
  iconClassName,
  description,
  footnote,
  children,
  className,
  'data-testid': dataTestId
}) => {
  // A section with a glyph introduces a `plain` group, whose rows sit on the page margin: its
  // label and copy line up with them instead of taking the 4px list inset.
  const inset = icon ? 'px-0' : 'px-1';
  return (
    <section data-testid={dataTestId} className={cn('flex flex-col', className)}>
      {title && (
        <SectionHeader
          as={titleAs}
          size={icon ? 'lg' : titleSize}
          icon={icon}
          iconClassName={iconClassName}
          className={inset}
        >
          {title}
        </SectionHeader>
      )}
      {description && <div className={cn(noteClass, inset, 'text-body pb-3')}>{description}</div>}
      {children}
      {footnote && <div className={cn(noteClass, inset, 'text-body-sm pt-2')}>{footnote}</div>}
    </section>
  );
};
