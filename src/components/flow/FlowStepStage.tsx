import React, { useRef } from 'react';

import { useSwipeDownToClose } from 'lib/mobile/useSwipeDownToClose';

import { useCarryStep } from './useCarry';

interface FlowStepStageProps {
  /** Swiping the step down calls this. Omit it for a step with nothing to close. */
  onSwipeClose?: () => void;
}

/**
 * One step of a `Navigator` flow that carries its values (`data-carry`) to the next step and back while the rest
 * fades. Pair it with `InPlaceAnimationConfig`.
 */
export const FlowStepStage: React.FC<React.PropsWithChildren<FlowStepStageProps>> = ({ onSwipeClose, children }) => {
  const ref = useRef<HTMLDivElement>(null);
  useCarryStep(ref);
  useSwipeDownToClose(ref, () => onSwipeClose?.(), onSwipeClose !== undefined);
  return (
    <div ref={ref} className="flex min-h-0 flex-1 flex-col">
      {children}
    </div>
  );
};
