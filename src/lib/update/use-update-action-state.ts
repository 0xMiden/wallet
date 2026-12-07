import { useCallback, useEffect, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';

export type UpdateActionState = 'idle' | 'loading' | 'failure';

export interface UseUpdateActionStateOptions {
  active?: boolean;
  actionLabelKey?: string;
}

export interface UseUpdateActionStateResult {
  actionState: UpdateActionState;
  isLoading: boolean;
  isFailure: boolean;
  buttonLabel: string;
  runAction: (execute: () => Promise<void>) => Promise<void>;
}

/**
 * Shared state machine, retry/progress copy resolution, and dwell-gated
 * inline error reporting for forced and soft update action buttons.
 */
export function useUpdateActionState({
  active = true,
  actionLabelKey
}: UseUpdateActionStateOptions): UseUpdateActionStateResult {
  const { t } = useTranslation();
  const [actionState, setActionState] = useState<UpdateActionState>('idle');
  const mountedRef = useRef(true);
  const runGenerationRef = useRef(0);

  const isActive = active && Boolean(actionLabelKey);

  useUserVisibleError(isActive && actionState === 'failure' ? 'updateNotificationActionFailed' : null, 'inline');

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runGenerationRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!isActive) {
      runGenerationRef.current += 1;
      setActionState('idle');
    }
  }, [isActive]);

  const runAction = useCallback(async (execute: () => Promise<void>) => {
    const generation = ++runGenerationRef.current;
    setActionState('loading');
    try {
      await execute();
      if (mountedRef.current && runGenerationRef.current === generation) {
        setActionState('idle');
      }
    } catch {
      if (mountedRef.current && runGenerationRef.current === generation) {
        setActionState('failure');
      }
    }
  }, []);

  const isLoading = actionState === 'loading';
  const isFailure = actionState === 'failure';
  const idleLabel = actionLabelKey ? t(actionLabelKey) : '';
  const buttonLabel = isLoading ? t('updateNotificationActionInProgress') : isFailure ? t('retry') : idleLabel;

  return { actionState, isLoading, isFailure, buttonLabel, runAction };
}
