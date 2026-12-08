import React, { FC, ReactNode } from 'react';

import { DetailCard } from 'components/ui/DetailCard';
import { SectionHeader } from 'components/ui/SectionHeader';

/**
 * A history section (transfer details, bridge details, notes, …): a `SectionHeader` over a `DetailCard`.
 * On the plain surface the rule above the rows separates the sections, so the title is read to screen
 * readers only, unless `showTitle` keeps it on screen (a failure card's outcome is news, not a label).
 */
export const DetailSection: FC<{
  title?: string;
  children: ReactNode;
  className?: string;
  plain?: boolean;
  showTitle?: boolean;
}> = ({ title, children, className, plain = true, showTitle = false }) => (
  <section>
    {title && (
      <SectionHeader size="md" className={plain && !showTitle ? 'sr-only' : undefined}>
        {title}
      </SectionHeader>
    )}
    {/* `plain`: the rows sit on the page in Nunito, with semibold labels, under the section divider. */}
    <DetailCard surface={plain ? 'plain' : 'outline'} face={plain ? 'heading' : 'sans'} className={className}>
      {children}
    </DetailCard>
  </section>
);
