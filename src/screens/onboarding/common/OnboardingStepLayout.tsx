import React from 'react';

import { SubPageLayout, SubPageLayoutProps } from 'components/ui/SubPageLayout';
import { cn } from 'lib/ui/util';

/** Every onboarding step's title: Nunito ExtraBold 32/36, as the onboarding design sets it. */
export const ONBOARDING_TITLE_CLASS = 'text-hero-value font-extrabold tracking-[-0.5px] text-ink';

export interface OnboardingStepLayoutProps {
  /** Above the title: a tag such as the network's chip. */
  eyebrow?: React.ReactNode;
  /** The step's title: `text-title-tab`, left, the step's one `h1`. */
  title?: React.ReactNode;
  /** The `text-explainer` line under the title, in `muted`. */
  description?: React.ReactNode;
  /** Under the description: a text action such as "Learn more". */
  aside?: React.ReactNode;
  /** Layout only: the heading's top padding, for a step whose title should line up with an eyebrow on its neighbours. */
  headingClassName?: string;
  /** The step's content, 20px between blocks. */
  children?: React.ReactNode;
  /** The step's actions, pinned under the body: the primary CTA first. */
  footer?: React.ReactNode;
  /** `stack` (default) puts the footer's buttons one above the other; `row` splits the row. */
  footerLayout?: SubPageLayoutProps['footerLayout'];
  /**
   * Makes the body the step's `<form>`, so Enter in a field submits it. The footer sits outside
   * it, so a submit button there passes `form={formId}`.
   */
  onSubmit?: React.FormEventHandler<HTMLFormElement>;
  formId?: string;
  'data-testid'?: string;
}

/**
 * The frame of every onboarding step, on `SubPageLayout`: the onboarding navigator owns the progress
 * indicator above it, so there is no page header; a body that scrolls with the 16px page margin,
 * opening on the step's `text-title-tab` title and its `text-explainer` line; and the step's CTA pinned under the
 * body, never scrolled away on a short screen.
 */
export const OnboardingStepLayout: React.FC<OnboardingStepLayoutProps> = ({
  eyebrow,
  title,
  description,
  aside,
  headingClassName,
  children,
  footer,
  footerLayout = 'stack',
  onSubmit,
  formId,
  'data-testid': dataTestId
}) => (
  // No tab bar is ever drawn over onboarding, so the pinned CTA keeps the flat 16px margin.
  <SubPageLayout
    data-testid={dataTestId}
    footer={footer}
    footerLayout={footerLayout}
    footerNavbarCushion={false}
    onSubmit={onSubmit}
    formId={formId}
  >
    {(eyebrow || title || description || aside) && (
      <div data-slot="step-heading" className={cn('flex shrink-0 flex-col items-start gap-2 pt-4', headingClassName)}>
        {eyebrow && <div className="self-stretch pb-1">{eyebrow}</div>}
        {title && <h1 className={ONBOARDING_TITLE_CLASS}>{title}</h1>}
        {/* The explainer's size and leading, in Nunito semibold like the rest of the step's text. */}
        {description && (
          <div className="text-explainer leading-[21px] font-semibold text-muted face-heading">{description}</div>
        )}
        {aside}
      </div>
    )}
    {children}
  </SubPageLayout>
);

export default OnboardingStepLayout;
