import React, { useRef } from 'react';

import * as Dialog from '@radix-ui/react-dialog';
import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import {
  CommandWorkbenchSlotsProvider,
  useCommandFlowBack,
  useCommandWorkbenchSlots,
  useCommandWorkbenchSlotsState
} from 'components/flow/FlowPresentation';
import { WorkbenchLayout } from 'components/flow/WorkbenchLayout';
import { navigate } from 'lib/woozie';

import type { CommandRoute } from './command-routes';

export { useCommandWorkbenchSlots };

export function CommandWorkbench({
  route,
  container,
  children
}: {
  route: Exclude<CommandRoute, { kind: 'dashboard' }>;
  container: HTMLElement | null;
  children: React.ReactNode;
}): React.ReactElement {
  const { t } = useTranslation();
  const fallbackBack = useBackWithFallback();
  const flowContext = useCommandFlowBack();
  const activeBack = flowContext?.activeBack;
  const activeTitle = flowContext?.activeTitle;
  const contentRef = useRef<HTMLDivElement>(null);
  const { owner, setFooterHost, setSummaryHost, slotContextValue } = useCommandWorkbenchSlotsState();
  const defaultTitle =
    route.kind === 'flow'
      ? t(route.action === 'bridge' ? 'commandBridge' : route.action)
      : route.kind === 'activity'
        ? t('activity')
        : route.kind === 'rewards'
          ? t('rewardsTitle')
          : t('commandOperation');
  const title = activeTitle ?? defaultTitle;
  return (
    <Dialog.Root
      open
      modal={false}
      onOpenChange={open => {
        if (!open) navigate('/');
      }}
    >
      <Dialog.Portal container={container ?? undefined}>
        <Dialog.Content
          asChild
          aria-describedby={undefined}
          onOpenAutoFocus={event => {
            event.preventDefault();
            contentRef.current?.focus();
          }}
          onInteractOutside={event => event.preventDefault()}
          onEscapeKeyDown={event => {
            if (event.target instanceof HTMLElement && event.target.closest('[data-command-popover]')) {
              event.preventDefault();
            }
          }}
        >
          <div
            ref={contentRef}
            tabIndex={-1}
            className="pointer-events-auto relative flex h-full min-h-0 w-full min-w-0 max-w-[66rem] flex-col outline-none sm:h-fit sm:max-h-full"
          >
            <Dialog.Title className="sr-only">{title}</Dialog.Title>
            <CommandWorkbenchSlotsProvider value={slotContextValue}>
              <WorkbenchLayout
                title={title}
                onBack={activeBack ?? fallbackBack}
                onMinimize={() => navigate('/')}
                footerOutlet={owner?.footer ? setFooterHost : undefined}
                summaryOutlet={owner?.summary ? setSummaryHost : undefined}
              >
                {children}
              </WorkbenchLayout>
            </CommandWorkbenchSlotsProvider>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
