import React, { FC } from 'react';

import HashChip from '../HashChip';
import { ExternalLinkValue } from './TransactionStatus';

interface HashValueProps {
  hash: string;
  href?: string;
  /** Opens the explorer in place of the link, for a page that does it itself. */
  onOpen?: () => void;
  /** The accessible name of the link. */
  label?: string;
}

/** A trimmed, copyable hash with its explorer link, or the hash alone when no explorer is known for it. */
export const HashValue: FC<HashValueProps> = ({ hash, href, onOpen, label }) => {
  const chip = <HashChip hash={hash} trimHash className="ml-2" />;
  return href || onOpen ? (
    <ExternalLinkValue displayValue={chip} href={href} onClick={onOpen} ariaLabel={label} />
  ) : (
    chip
  );
};
