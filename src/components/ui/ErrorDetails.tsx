import React, { useId, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { type ClipboardCopyStatus, useClipboardCopy } from 'lib/ui/useClipboardCopy';
import { cn } from 'lib/ui/util';

import { TextAction } from './TextAction';

/** The copy action's label: the action, then the result of the last copy for a short time. */
function copyLabelKey(status: ClipboardCopyStatus): string {
  switch (status) {
    case 'success':
      return 'copied';
    case 'failure':
      return 'copyErrorDetailsFailed';
    case 'idle':
    default:
      return 'copyErrorDetails';
  }
}

export interface ErrorDetailsProps {
  /** The raw error. With no `details` and no `report`, nothing renders, so a caller passes what it has. */
  details?: string;
  /**
   * The text that "Copy error details" copies (`formatErrorReport` in `lib/ui/error-report`): the error with the ids
   * that support needs. Without it the action copies `details`.
   */
  report?: string;
  /** Layout only (width, alignment, margins). */
  className?: string;
  'data-testid'?: string;
}

/**
 * The raw error behind a friendly failure message: a "Show full error" text action that reveals it
 * in muted caption text, selectable so it can go into a bug report, and a "Copy error details" action
 * that puts it on the clipboard, because a user on a phone cannot select and send a long error easily.
 *
 * `wrap-anywhere`, not `wrap-break-word`: a raw error carries long unbreakable tokens (ids, URLs),
 * and only `anywhere` lowers the min-content width a fit-content box (a centred flex column) sizes
 * to, so the text wraps instead of widening its box past the screen.
 */
export const ErrorDetails: React.FC<ErrorDetailsProps> = ({
  details,
  report,
  className,
  'data-testid': dataTestId
}) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const copyText = report || details || '';
  const { status, copy } = useClipboardCopy(copyText);

  if (!copyText) return null;

  return (
    <div data-testid={dataTestId} className={cn('flex flex-col items-start gap-2', className)}>
      <div className="-mx-1 flex flex-wrap items-center gap-x-4">
        {details && (
          <TextAction
            aria-expanded={open}
            aria-controls={open ? detailsId : undefined}
            onClick={() => setOpen(v => !v)}
          >
            {open ? t('hideFullError') : t('showFullError')}
          </TextAction>
        )}
        <TextAction data-testid="error-details-copy" onClick={copy}>
          <span role="status">{t(copyLabelKey(status))}</span>
        </TextAction>
      </div>
      {open && details && (
        <p id={detailsId} className="w-full text-caption text-muted wrap-anywhere select-text">
          {details}
        </p>
      )}
    </div>
  );
};
