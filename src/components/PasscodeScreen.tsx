import React from 'react';

import { Numpad } from 'components/Numpad';
import { PasscodeDots } from 'components/PasscodeDots';
import type { BiometricAvailability } from 'lib/biometric';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import { UserErrorId } from 'lib/telemetry/user-visible-error';
import { cn } from 'lib/ui/util';

export interface PasscodeScreenProps {
  /** Identifies the displayed error for reporting; null marks a display that is not an error. */
  errorId?: UserErrorId | null;
  title: string;
  /** The line under the title: the instruction, or the error / lockout message when `isError`. */
  message: string;
  isError?: boolean;
  /** How many digits are entered. */
  filled: number;
  length: number;
  /** Bumped on each failed attempt; see `PasscodeDots`. */
  errorKey?: number;
  onDigit: (digit: string) => void;
  onDelete: () => void;
  /** Refuses the entry keys: they take the native disabled attribute (no press animation, no haptic). */
  disabled?: boolean;
  /** Refuses the biometric key alone; it has its own guard (see `Numpad`). */
  biometricDisabled?: boolean;
  /** Biometric key in the keypad's bottom-left slot, where a biometric unlock is available. */
  onBiometric?: () => void;
  /** The device's biometric sensor, which picks the key's glyph. */
  biometryType?: BiometricAvailability['biometryType'];
  /**
   * What a screen reader announces, when it must differ from `message`. Pass it when `message`
   * changes on a clock rather than on a state change, so the live region stays quiet between.
   */
  announcement?: string;
  /** The screen's root, for the opening animations (`lib/animation/wallet-opening.ts`). */
  screenRef?: React.Ref<HTMLDivElement>;
  /** A picture over the title (unlock's load-screen art). Left out on a screen too short to hold it. */
  art?: string;
  /** A text action centred under the keypad (unlock's "Forgot passcode?"). */
  action?: React.ReactNode;
  /** `centre` (default): prompt and keypad sit as one group above centre. `top`: the title starts under the header, as an onboarding step's does. */
  align?: 'centre' | 'top';
  /** Replaces the title's type style, e.g. the onboarding step title. */
  titleClassName?: string;
  'data-testid'?: string;
}

/**
 * A full-screen passcode page, laid out for the thumb: the title, message and dots, then the keypad,
 * sit as one group a little above centre - the leftover height splits 1:2 above the prompt and
 * below the keypad, so the prompt starts high enough to read first and the keys stay in reach. An optional
 * text action (unlock's "Forgot passcode?") sits 16px under the last key row, far enough that a
 * thumb aimed at 0 does not land on an action that leaves the screen. Unlock and onboarding's
 * set-up/confirm steps both draw it, so both share one keypad and one layout.
 */
export const PasscodeScreen: React.FC<PasscodeScreenProps> = ({
  title,
  message,
  isError = false,
  errorId,
  filled,
  length,
  errorKey,
  onDigit,
  onDelete,
  onBiometric,
  biometryType,
  disabled,
  biometricDisabled,
  announcement,
  screenRef,
  art,
  action,
  align = 'centre',
  titleClassName = 'text-title-tab text-ink',
  'data-testid': dataTestId
}) => {
  useUserVisibleError(isError ? errorId : null, 'passcode');
  const messageClass = cn(
    // Nunito semibold, like an onboarding step's explainer line.
    'mt-2 min-h-6 text-body-strong text-center wrap-break-word face-heading',
    isError ? 'text-negative-ink' : 'text-muted'
  );

  return (
    <div ref={screenRef} className="bg-page h-full overflow-y-auto select-none" data-testid={dataTestId}>
      <div
        className={cn(
          'min-h-full flex flex-col items-center px-4',
          action
            ? 'pb-[calc(0.5rem+var(--wallet-control-safe-bottom,0px))]'
            : 'pb-[calc(1.25rem+var(--wallet-control-safe-bottom,0px))]'
        )}
        data-testid="passcode-screen-layout"
      >
        {/* The leftover height splits 1:2 above the prompt and below the keypad, so prompt and keypad
          sit as one group above centre. */}
        {/* An onboarding step's title starts where every step's does, 16px under the header; the
          unlock screen centres the prompt and keypad instead. */}
        {align === 'top' ? (
          <div className="h-4 shrink-0" data-testid="passcode-top-space" />
        ) : (
          <div className="flex-[1] min-h-6" data-testid="passcode-top-space" />
        )}
        <div className="flex flex-col items-center w-full shrink-0" data-testid="passcode-header">
          {art && (
            <img
              src={art}
              alt=""
              draggable={false}
              data-passcode-art=""
              className="mb-3.5 h-30 w-auto [@media(max-height:830px)]:h-22 [@media(max-height:760px)]:hidden"
            />
          )}
          <h1 data-passcode-text="" className={cn(titleClassName, 'text-center')}>
            {title}
          </h1>
          {/* The live region announces `announcement` when there is one and `message` otherwise. A
            caller whose message ticks (the lockout countdown) passes a static announcement, and the
            ticking text renders beside the region, hidden from assistive tech, so it is seen but
            not re-read every second. */}
          <p
            role="status"
            aria-live="polite"
            data-passcode-text=""
            className={announcement === undefined ? messageClass : 'sr-only'}
          >
            {announcement ?? message}
          </p>
          {announcement !== undefined && (
            <p aria-hidden="true" data-passcode-text="" className={messageClass} data-testid="passcode-message">
              {message}
            </p>
          )}
          <PasscodeDots className="mt-7" filled={filled} length={length} errorKey={errorKey} />
        </div>
        <div className="w-full shrink-0 pt-12 [@media(max-height:720px)]:pt-8" data-testid="passcode-keypad-dock">
          <Numpad
            onDigit={onDigit}
            onDelete={onDelete}
            onBiometric={onBiometric}
            biometryType={biometryType}
            disabled={disabled}
            biometricDisabled={biometricDisabled}
          />
          {action && (
            <div data-passcode-key="" className="mt-4 flex justify-center" data-testid="passcode-screen-action">
              {action}
            </div>
          )}
        </div>
        <div className="flex-[2]" data-testid="passcode-bottom-space" />
      </div>
    </div>
  );
};

export default PasscodeScreen;
