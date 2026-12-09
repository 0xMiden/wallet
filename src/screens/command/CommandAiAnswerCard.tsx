import React from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import type { RedactedKind } from 'lib/command-ai/redactor';

import { BreadMascot, type BreadMascotMood } from './BreadMascot';

export function AnswerCardShell({
  testId,
  role,
  ariaLabel,
  mood,
  eyebrow,
  title,
  redactedKinds,
  onDismiss,
  dismissDisabled,
  tone = 'default',
  children
}: {
  testId: string;
  role: 'region' | 'status' | 'alert';
  ariaLabel?: string;
  mood: BreadMascotMood;
  eyebrow: string;
  title: string;
  redactedKinds?: RedactedKind[];
  onDismiss: () => void;
  dismissDisabled?: boolean;
  tone?: 'default' | 'accent' | 'error';
  children: React.ReactNode;
}): React.ReactElement {
  const { t } = useTranslation();
  const borderClass =
    tone === 'error'
      ? 'border-negative-tint-ink/35'
      : tone === 'accent'
        ? 'border-accent-tint-ink/35'
        : 'border-hairline';

  return (
    <div
      data-testid={testId}
      role={role}
      aria-label={ariaLabel}
      className={`relative mt-3 overflow-hidden rounded-3xl border ${borderClass} bg-linear-to-b from-fill/95 via-fill/85 to-page p-5 shadow-lg`}
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_top_left,color-mix(in_srgb,var(--accent-primary)_8%,transparent),transparent_58%)] dark:bg-[radial-gradient(ellipse_at_top_left,color-mix(in_srgb,var(--accent-primary)_12%,transparent),transparent_58%)]"
      />
      <div className="relative flex flex-col gap-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3.5">
            <div className="grid size-13 shrink-0 place-items-center rounded-2xl border border-hairline bg-page/70 shadow-xs">
              <BreadMascot mood={mood} size="md" />
            </div>
            <div className="min-w-0">
              <p className="text-caption font-semibold uppercase tracking-wider text-accent-tint-ink">{eyebrow}</p>
              <h3 className="text-body-lg font-semibold leading-snug text-ink">{title}</h3>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {redactedKinds && redactedKinds.length > 0 && (
              <span
                data-testid="command-ai-answer-privacy"
                className="hidden items-center gap-1 rounded-xl border border-hairline bg-page/75 px-2.5 py-1 text-caption text-muted sm:inline-flex"
              >
                <Icon name={IconName.ShieldCheck} size="xs" className="text-accent-receive-ink" aria-hidden="true" />
                {t('commandAiRedactedBadge', { kinds: redactedKinds.join(', ') })}
              </span>
            )}
            <button
              type="button"
              onClick={onDismiss}
              disabled={dismissDisabled}
              aria-label={t('close')}
              className="grid size-8 shrink-0 place-items-center rounded-full border border-hairline bg-page/70 text-muted transition-colors hover:bg-fill-pressed hover:text-ink focus-visible:outline-2 focus-visible:outline-accent-tint-ink dark:focus-visible:outline-accent-primary"
            >
              <Icon name={IconName.Close} size="xs" fill="currentColor" aria-hidden="true" />
            </button>
          </div>
        </div>

        {children}
      </div>
    </div>
  );
}
