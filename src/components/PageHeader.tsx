import React, { useEffect, useRef } from 'react';

import clsx from 'clsx';
import { useTranslation } from 'react-i18next';

import { IconName } from 'app/icons/v2';
import { HeaderRule } from 'components/ui/HeaderRule';
import { IconButton } from 'components/ui/IconButton';

export interface PageHeaderProps {
  /** Omit when the page's body owns its heading, so there is never an empty `<h1>`. */
  title?: React.ReactNode;
  /** A muted line under the title, naming what the page is about when the title alone cannot, e.g. an earn vault's asset and network. */
  subtitle?: React.ReactNode;
  /** Back button, left. */
  onBack?: () => void;
  /** Disable the back button while an action on the page cannot be abandoned. */
  backDisabled?: boolean;
  /** Close button, right. */
  onClose?: () => void;
  /** Right side before Close, e.g. an Edit pill or a network chip. */
  actions?: React.ReactNode;
  /**
   * Move focus to the title on mount. A route change is not announced, and the control that
   * triggered it unmounts with its page, so without this the new page is never named.
   */
  focusTitleOnMount?: boolean;
  /** Draw the 4px rule under the row (default). Onboarding steps leave it out: their progress bar already divides. */
  rule?: boolean;
  /**
   * `center` centres the title in the row, between the back button and an equal space on the other
   * side, like a native navigation bar's title: a flow's steps (Send's recipient pill, the Send and
   * Swap reviews). Defaults to `start`.
   */
  align?: 'start' | 'center';
  backTestId?: string;
  closeTestId?: string;
  className?: string;
}

/**
 * The header of every pushed page: back, title, actions and close in one row of at least 60px, like
 * a native navigation bar, then the 4px rule under it. The row grows for a title that takes its
 * second line, so the rule is never drawn across it. Tab roots use TabHeader and sheets
 * DrawerHeader; everything else uses this, so a page's content starts at the same height wherever
 * its title fits one line. No
 * horizontal padding of its own: `className` lands on the block holding both the row and the rule,
 * so the page margin a caller passes insets them together.
 */
export const PageHeader: React.FC<PageHeaderProps> = ({
  title,
  subtitle,
  onBack,
  backDisabled = false,
  onClose,
  actions,
  focusTitleOnMount = false,
  rule = true,
  align = 'start',
  backTestId = 'page-back',
  closeTestId = 'page-close',
  className
}) => {
  const { t } = useTranslation();
  const titleRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (focusTitleOnMount) titleRef.current?.focus();
  }, [focusTitleOnMount]);

  return (
    <div className={clsx('flex shrink-0 flex-col', className)}>
      <header className="flex min-h-15 shrink-0 items-center gap-3">
        {onBack && (
          // The `back` appearance paints `back-glyph`: flow accents are under 3:1 on white.
          <IconButton
            icon={IconName.ArrowLeft}
            appearance="back"
            label={t('back')}
            disabled={backDisabled}
            onClick={backDisabled ? undefined : onBack}
            data-testid={backTestId}
          />
        )}
        {title ? (
          // One column in the title's slot whether or not a subtitle is given, so a subtitle that
          // arrives or leaves never recreates the h1 (and drops the focus `focusTitleOnMount` put
          // there). With one, the two stack one line each and the row keeps its 60px.
          <div className={clsx('flex min-w-0 flex-1 flex-col', align === 'center' && 'items-center text-center')}>
            <h1
              ref={titleRef}
              tabIndex={focusTitleOnMount ? -1 : undefined}
              className={clsx(
                'text-title-tab text-ink outline-none',
                // A centred token (a pill) clips its own text, so it takes no clamp; centred words do.
                align === 'center' && typeof title !== 'string'
                  ? 'flex max-w-full min-w-0 justify-center'
                  : // Clamped, not truncated: a long German title keeps its second line instead of an ellipsis.
                    subtitle
                    ? 'truncate'
                    : 'line-clamp-2 break-words'
              )}
            >
              {title}
            </h1>
            {subtitle && <p className="truncate text-caption-heading text-muted">{subtitle}</p>}
          </div>
        ) : (
          <span className="flex-1" />
        )}
        {actions}
        {/* Balances the back button, so a centred title sits on the row's centre line. */}
        {align === 'center' && onBack && !onClose && !actions && <span aria-hidden="true" className="w-11 shrink-0" />}
        {onClose && (
          // The bare glyph takes 24px of the row; a centred title needs it to take the back button's 44px.
          <span className={clsx('flex shrink-0 justify-end', align === 'center' && onBack && 'w-11')}>
            <IconButton
              icon={IconName.Close}
              appearance="bare"
              label={t('close')}
              onClick={onClose}
              data-testid={closeTestId}
            />
          </span>
        )}
      </header>
      {/*
        The 12px under the rule is the header's, not the page's: it is the same rule `TabRootHeader`
        draws and the same `mb-3` it puts under it, so the first line of content sits at one
        height whether the page is a tab root or pushed. Every page that used to set its own
        `pt-*` here started its body somewhere else (2, 3, 4, 6 and 8 all shipped), which is
        what made the encrypted-wallet-file page's first label sit against the rule while its
        siblings had air. A caller adds no top padding of its own.
      */}
      {rule && <HeaderRule className="mb-3" />}
    </div>
  );
};
