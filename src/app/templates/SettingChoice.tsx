import React, { FC, useId } from 'react';

import { AnimatePresence, motion } from 'framer-motion';

import { ReactComponent as ChevronDownIcon } from 'app/icons/v2/chevron-down-lucide.svg';
import { usePreset } from 'lib/animation';
import { hapticLight } from 'lib/mobile/haptics';
import { cn } from 'lib/ui/util';

interface SettingChoiceProps {
  title: string;
  /** The current choice, shown on the right of the row while its options are hidden. */
  value: React.ReactNode;
  /** An `InfoHint` beside the title. */
  info?: React.ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The choices (a `SegmentedControl`), revealed under the row while open. */
  children: React.ReactNode;
  testID?: string;
}

/**
 * A setting with a few choices, on one row like a `SettingToggle`: the title on the left, the
 * current choice and a chevron on the right. Tapping the row opens the choices under it. Goes in a
 * plain `ListGroup`, which sets its margin and its hairline's start.
 */
const SettingChoice: FC<SettingChoiceProps> = ({ title, value, info, open, onOpenChange, children, testID }) => {
  const regionId = useId();
  const titleId = useId();
  const valueId = useId();
  const reveal = usePreset('reveal');
  return (
    <div
      data-testid={testID}
      data-open={open}
      className="relative px-4 before:absolute before:top-0 before:right-0 before:h-px before:bg-hairline first:before:hidden"
    >
      <div className="relative flex min-h-16 items-center gap-3 py-3">
        {/* The whole row is the button; the (i) sits above it so its own tap stays its own. */}
        <button
          type="button"
          aria-expanded={open}
          aria-controls={regionId}
          aria-labelledby={`${titleId} ${valueId}`}
          data-testid={testID && `${testID}-toggle`}
          onClick={() => {
            hapticLight();
            onOpenChange(!open);
          }}
          className={cn(
            'absolute top-0 right-0 bottom-0 left-0 rounded-xl transition-colors active:bg-fill-pressed',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary focus-visible:ring-inset'
          )}
        />
        <span className="pointer-events-none relative flex min-w-0 flex-1 items-center gap-1.5">
          <span id={titleId} className="truncate text-row-title text-ink">
            {title}
          </span>
          {info && <span className="pointer-events-auto flex">{info}</span>}
        </span>
        <span className="pointer-events-none relative flex shrink-0 items-center gap-1">
          <span id={valueId} className="text-row-title text-muted">
            {value}
          </span>
          <ChevronDownIcon
            aria-hidden="true"
            className={cn(
              '-mr-1 h-5 w-5 shrink-0 stroke-muted transition-transform motion-reduce:transition-none',
              open && 'rotate-180'
            )}
          />
        </span>
      </div>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            key="choices"
            id={regionId}
            className="overflow-hidden"
            initial={reveal.initial}
            animate={reveal.animate}
            exit={reveal.exit}
            transition={reveal.transition}
          >
            <div className="pb-3">{children}</div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};

export default SettingChoice;
