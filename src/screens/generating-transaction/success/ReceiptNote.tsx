import React, { FC, ReactNode } from 'react';

import { ReactComponent as InfoIcon } from 'app/icons/information.svg';

/** The line under a receipt's rows that says what happens next. */
export const ReceiptNote: FC<{ children: ReactNode }> = ({ children }) => (
  <p className="mt-2 flex w-full items-start gap-1.5 text-left text-caption text-muted">
    <InfoIcon className="mt-0.5 h-4 w-4 shrink-0 fill-current" aria-hidden="true" />
    <span>{children}</span>
  </p>
);
