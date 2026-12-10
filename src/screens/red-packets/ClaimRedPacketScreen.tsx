import React, { FC, useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import { useTranslation } from 'react-i18next';

import { Button, ButtonVariant } from 'components/ui/Button';
import { Card } from 'components/ui/Card';
import { Notice } from 'components/ui/Notice';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import {
  ClaimPacketAlreadyClaimedError,
  ClaimPacketExpiredError,
  ClaimPacketSpentError
} from 'lib/miden/claim-links/errors';
import { parseClaimLinkUrl, redactClaimUrl } from 'lib/miden/claim-links/payload';
import {
  clearPendingClaimLink,
  getPendingClaimLink,
  parseIncomingClaimUrl,
  subscribePendingClaimLink
} from 'lib/miden/claim-links/pending-claim';
import { queueClaimRedPacketTransaction } from 'lib/miden/claim-links/queue';
import { useAccount, useNetwork } from 'lib/miden/front';
import type { UserErrorId } from 'lib/telemetry/user-visible-error';
import { navigate } from 'lib/woozie';

import { formatPayloadHeadline, isPacketNetworkMismatch } from './format';

export const ClaimRedPacketScreen: FC = () => {
  const { t } = useTranslation();
  const account = useAccount();
  const network = useNetwork();
  const pending = useSyncExternalStore(subscribePendingClaimLink, getPendingClaimLink, getPendingClaimLink);

  const [rawInput, setRawInput] = useState(() => pending?.url ?? '');
  const [submitting, setSubmitting] = useState(false);
  const [errorState, setErrorState] = useState<{ id: UserErrorId; message: string } | null>(null);
  const [claimedTxId, setClaimedTxId] = useState<string | null>(null);

  useEffect(() => {
    if (pending?.url) {
      setRawInput(pending.url);
    }
  }, [pending?.url]);

  const parsedPayload = useMemo(() => {
    const trimmed = rawInput.trim();
    if (!trimmed) return null;
    return parseIncomingClaimUrl(trimmed)?.payload ?? parseClaimLinkUrl(trimmed);
  }, [rawInput]);

  const networkMismatch = parsedPayload ? isPacketNetworkMismatch(parsedPayload.network, network.id) : false;

  const handleClaim = async () => {
    if (!parsedPayload) {
      setErrorState({ id: 'redPacketsInvalidClaimLink', message: t('redPacketsInvalidClaimLink') });
      return;
    }
    setErrorState(null);
    setSubmitting(true);
    try {
      const result = await queueClaimRedPacketTransaction({
        accountId: account.publicKey,
        payload: parsedPayload,
        delegateTransaction: false
      });
      clearPendingClaimLink();
      setClaimedTxId(result.txId);
    } catch (error) {
      if (error instanceof ClaimPacketAlreadyClaimedError) {
        setErrorState({ id: 'redPacketsErrorAlreadyClaimed', message: t('redPacketsErrorAlreadyClaimed') });
      } else if (error instanceof ClaimPacketSpentError) {
        setErrorState({ id: 'redPacketsErrorAllClaimed', message: t('redPacketsErrorAllClaimed') });
      } else if (error instanceof ClaimPacketExpiredError) {
        setErrorState({ id: 'redPacketsErrorExpired', message: t('redPacketsErrorExpired') });
      } else {
        setErrorState({
          id: 'redPacketsClaimFailed',
          message: redactClaimUrl(error instanceof Error ? error.message : t('redPacketsClaimFailed'))
        });
      }
    } finally {
      setSubmitting(false);
    }
  };

  const headline = parsedPayload ? (formatPayloadHeadline(parsedPayload) ?? t('redPacketsSealedGiftFallback')) : null;

  return (
    <SubPageLayout
      title={t('redPacketsClaimTitle')}
      commandTitle={t('redPacketsClaimTitle')}
      onBack={() => navigate('/red-packets')}
      data-testid="claim-red-packet-screen"
    >
      <Card surface="outline" padding="tile" className="flex flex-col gap-3">
        <label className="flex flex-col gap-1">
          <span className="text-caption-heading font-semibold text-muted">{t('redPacketsPasteLinkLabel')}</span>
          <input
            type="text"
            placeholder={t('redPacketsClaimPlaceholder')}
            value={rawInput}
            onChange={e => {
              setRawInput(e.target.value);
              setErrorState(null);
            }}
            data-testid="claim-link-input"
            className="rounded-xl border border-hairline bg-page px-3 py-2.5 text-body-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent-primary"
          />
        </label>

        {rawInput.trim() && !parsedPayload && (
          <Notice tone="warning" data-testid="claim-link-invalid">
            {t('redPacketsInvalidClaimLink')}
          </Notice>
        )}

        {parsedPayload && (
          <div
            data-testid="claim-envelope-preview"
            className="rounded-2xl border border-accent-primary/30 bg-accent-tint/50 p-4"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-caption-heading font-semibold uppercase tracking-wide text-accent-tint-ink">
                {t('redPacketsSealedBadge')}
              </span>
              <span className="rounded-full bg-page px-2 py-0.5 text-caption font-medium text-muted">
                {parsedPayload.network}
              </span>
            </div>
            <div className="mt-1 font-heading text-2xl font-extrabold text-ink">{headline}</div>
            <div className="mt-1 text-caption text-muted">
              {parsedPayload.mode === 'group' && parsedPayload.slotCount > 1
                ? t('redPacketsGroupSlotsSummary', { count: parsedPayload.slotCount })
                : t('redPacketsSingleRecipient')}
              {parsedPayload.feeDustPerSlot ? ` · ${t('redPacketsIncludesFeeDust')}` : ''}
            </div>
            {parsedPayload.memo && (
              <div className="mt-1.5 text-caption italic text-ink">{`"${parsedPayload.memo}"`}</div>
            )}
          </div>
        )}

        {networkMismatch && parsedPayload && (
          <Notice tone="warning" data-testid="claim-network-mismatch">
            {t('redPacketsNetworkMismatch', { network: parsedPayload.network })}
          </Notice>
        )}
      </Card>

      {errorState && (
        <Notice errorId={errorState.id} tone="negative" role="alert" data-testid="claim-red-packet-error">
          {errorState.message}
        </Notice>
      )}

      {claimedTxId ? (
        <Card
          surface="outline"
          padding="tile"
          data-testid="claim-red-packet-success"
          className="flex flex-col gap-3 border-positive-tint-ink/30"
        >
          <div className="font-heading text-lg font-bold text-ink">{t('redPacketsClaimQueuedTitle')}</div>
          <div className="text-caption text-muted">{t('redPacketsClaimQueuedBody')}</div>
          <Button type="button" size="lg" variant={ButtonVariant.Primary} onClick={() => navigate('/red-packets')}>
            {t('redPacketsBackToList')}
          </Button>
        </Card>
      ) : (
        <Button
          type="button"
          size="lg"
          variant={ButtonVariant.Primary}
          isLoading={submitting}
          disabled={!parsedPayload || submitting}
          data-testid="claim-red-packet-submit"
          onClick={() => void handleClaim()}
        >
          {t('redPacketsOpenGiftButton')}
        </Button>
      )}
    </SubPageLayout>
  );
};
