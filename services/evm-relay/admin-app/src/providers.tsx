// The providers of the page, in one place so the app and the primitives page use the same ones.
import type { ReactNode } from 'react';

import { MotionConfig } from 'framer-motion';

import { Toaster } from '@/components/ui/toaster';
import { TooltipProvider } from '@/components/ui/tooltip';
import { DialogsProvider } from '@/lib/dialogs';
import { OverviewProvider, type OverviewDeps } from '@/lib/overview-store';
import { ThemeProvider } from '@/lib/theme';

export interface ProvidersProps {
  children: ReactNode;
  /** False: the overview store does not read (the primitives page). Default true. */
  autoStart?: boolean;
  deps?: OverviewDeps;
}

export function Providers({ children, autoStart = true, deps }: ProvidersProps) {
  return (
    <ThemeProvider>
      {/* reducedMotion="user": with the reduced-motion setting, Framer Motion keeps only opacity changes. */}
      <MotionConfig reducedMotion="user">
        <TooltipProvider delayDuration={300}>
          <OverviewProvider autoStart={autoStart} deps={deps}>
            <DialogsProvider>
              {children}
              <Toaster />
            </DialogsProvider>
          </OverviewProvider>
        </TooltipProvider>
      </MotionConfig>
    </ThemeProvider>
  );
}
