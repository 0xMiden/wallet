import React, { FC, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { useTranslation } from 'react-i18next';

import useNativeFeeFaucetId from 'app/hooks/useNativeFeeFaucetId';
import { Icon, IconName } from 'app/icons/v2';
import { Button, ButtonVariant } from 'components/ui/Button';
import { Card } from 'components/ui/Card';
import { Notice } from 'components/ui/Notice';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { TokenAmount } from 'components/ui/TokenAmount';
import {
  ClaimPacketAlreadyClaimedError,
  ClaimPacketExpiredError,
  ClaimPacketSpentError,
  ClaimPacketStatusUnavailableError
} from 'lib/miden/claim-links/errors';
import { DEFAULT_CLAIM_LINK_BASE_URL, redactClaimUrl, sanitizeClaimMemo } from 'lib/miden/claim-links/payload';
import {
  clearPendingClaimLink,
  getPendingClaimLink,
  parseIncomingClaimUrl,
  subscribePendingClaimLink
} from 'lib/miden/claim-links/pending-claim';
import {
  inspectClaimPacketAvailability,
  queueClaimRedPacketTransaction,
  type ClaimPacketAvailability
} from 'lib/miden/claim-links/queue';
import { useAccount, useAllTokensBaseMetadata, useNetwork } from 'lib/miden/front';
import { hapticLight } from 'lib/mobile/haptics';
import type { UserErrorId } from 'lib/telemetry/user-visible-error';
import { navigate } from 'lib/woozie';

import { isPacketNetworkMismatch, resolvePayloadAmountDisplay } from './format';
import { RedPacketOpening } from './RedPacketOpening';

type ClaimSubmission =
  | { key: string; state: 'queued'; txId: string }
  | { key: string; state: 'unavailable' }
  | { key: string; state: 'failed'; error: { id: UserErrorId; message: string } };

export const ClaimRedPacketScreen: FC = () => {
  const { t } = useTranslation();
  const accountId = useAccount().publicKey;
  const networkId = useNetwork().id;
  const allTokensMetadata = useAllTokensBaseMetadata();
  const nativeFeeFaucetId = useNativeFeeFaucetId() ?? null;
  const pending = useSyncExternalStore(subscribePendingClaimLink, getPendingClaimLink, getPendingClaimLink);

  const [rawInput, setRawInput] = useState(() => pending?.url ?? '');
  const [detailsKey, setDetailsKey] = useState<string>();
  const giftDetailsId = useId();
  const [editingLink, setEditingLink] = useState(!pending?.url);
  const claimInFlight = useRef(false);
  const restoreResultFocus = useRef(false);
  const resultButton = useRef<HTMLButtonElement>(null);
  const envelopePreview = useRef<HTMLDivElement>(null);
  const [inspection, setInspection] = useState<{ key: string; availability: ClaimPacketAvailability }>();
  const [submittingKey, setSubmittingKey] = useState<string>();
  const [lastSubmission, setLastSubmission] = useState<ClaimSubmission>();

  useEffect(() => {
    if (pending?.url) {
      setRawInput(pending.url);
    }
  }, [pending?.url]);

  const parsedClaim = useMemo(() => {
    const trimmed = rawInput.trim();
    if (trimmed.startsWith('#')) {
      return parseIncomingClaimUrl(`${DEFAULT_CLAIM_LINK_BASE_URL}${trimmed}`);
    }
    if (trimmed.startsWith('v=')) {
      return parseIncomingClaimUrl(`${DEFAULT_CLAIM_LINK_BASE_URL}#${trimmed}`);
    }
    return parseIncomingClaimUrl(trimmed);
  }, [rawInput]);
  const parsedPayload = parsedClaim?.payload ?? null;
  const claimKey = `${accountId}/${networkId}/${parsedClaim?.url ?? ''}`;
  const networkMismatch = parsedPayload ? isPacketNetworkMismatch(parsedPayload.network, networkId) : false;
  const submitting = submittingKey === claimKey;
  const availability = inspection?.key === claimKey ? inspection.availability : undefined;
  const submission = lastSubmission?.key === claimKey ? lastSubmission : undefined;
  const queuedClaim = submission?.state === 'queued' ? submission : undefined;
  const claimed = queuedClaim !== undefined;
  const detailsOpen = detailsKey === claimKey;
  const errorState = submission?.state === 'failed' ? submission.error : undefined;

  useEffect(() => {
    if (!claimed || !restoreResultFocus.current) return;
    restoreResultFocus.current = false;
    if (document.activeElement === document.body) resultButton.current?.focus();
  }, [claimed]);

  useEffect(() => {
    if (!parsedClaim || claimed || networkMismatch) {
      setInspection(undefined);
      return;
    }
    let cancelled = false;
    inspectClaimPacketAvailability(parsedClaim.payload)
      .then(result => {
        if (!cancelled) setInspection({ key: claimKey, availability: result });
      })
      .catch(() => {
        if (!cancelled) setInspection(undefined);
      });
    return () => {
      cancelled = true;
    };
  }, [parsedClaim, claimKey, claimed, networkMismatch]);

  const blockedStatusErrorId: UserErrorId | null =
    availability?.state === 'already-claimed'
      ? 'redPacketsErrorAlreadyClaimed'
      : availability?.state === 'all-claimed'
        ? 'redPacketsErrorAllClaimed'
        : availability?.state === 'expired'
          ? 'redPacketsErrorExpired'
          : null;
  const statusUnavailable = availability?.state === 'unavailable' || submission?.state === 'unavailable';

  const previewAmount = parsedPayload
    ? resolvePayloadAmountDisplay(parsedPayload, networkMismatch ? undefined : allTokensMetadata, nativeFeeFaucetId)
    : null;
  const safeMemo = parsedPayload ? sanitizeClaimMemo(parsedPayload.memo) : undefined;

  const clearDisplayedPending = () => {
    if (pending && pending.url === parsedClaim?.url && getPendingClaimLink() === pending) clearPendingClaimLink();
  };

  const handleClaim = async (restoreFocus: boolean) => {
    if (!parsedClaim || networkMismatch || claimInFlight.current) return;
    claimInFlight.current = true;
    restoreResultFocus.current = restoreFocus;
    envelopePreview.current?.scrollIntoView?.({ block: 'start', behavior: 'instant' });
    const { payload } = parsedClaim;
    const verifiedDisplay = previewAmount?.unverified ? null : previewAmount;
    setLastSubmission(undefined);
    setSubmittingKey(claimKey);
    try {
      const { txId } = await queueClaimRedPacketTransaction({
        accountId,
        payload,
        displaySymbol: verifiedDisplay?.symbol,
        displayDecimals: verifiedDisplay?.decimals
      });
      clearDisplayedPending();
      setLastSubmission({ key: claimKey, state: 'queued', txId });
    } catch (error) {
      const fail = (id: UserErrorId, message = t(id)) =>
        setLastSubmission({ key: claimKey, state: 'failed', error: { id, message } });
      if (error instanceof ClaimPacketAlreadyClaimedError) {
        fail('redPacketsErrorAlreadyClaimed');
      } else if (error instanceof ClaimPacketSpentError) {
        fail('redPacketsErrorAllClaimed');
      } else if (error instanceof ClaimPacketExpiredError) {
        fail('redPacketsErrorExpired');
      } else if (error instanceof ClaimPacketStatusUnavailableError) {
        setLastSubmission({ key: claimKey, state: 'unavailable' });
      } else {
        fail(
          'redPacketsClaimFailed',
          redactClaimUrl(error instanceof Error ? error.message : t('redPacketsClaimFailed'))
        );
      }
    } finally {
      claimInFlight.current = false;
      setSubmittingKey(undefined);
    }
  };

  return (
    <SubPageLayout
      title={t('redPacketsClaimTitle')}
      commandTitle={t('claim')}
      onBack={() => {
        clearDisplayedPending();
        navigate('/red-packets');
      }}
      footer={
        claimed ? (
          <div className="flex w-full gap-2">
            <Button
              ref={resultButton}
              type="button"
              size="sm"
              variant={ButtonVariant.Primary}
              className="h-auto min-h-11 min-w-0 flex-[1.4] px-2 py-2 text-body-sm"
              onClick={() => navigate(`/generating-transaction/${encodeURIComponent(queuedClaim.txId)}`)}
            >
              {t('redPacketsViewClaim')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={ButtonVariant.Secondary}
              className="h-auto min-h-11 min-w-0 flex-1 px-2 py-2 text-body-sm"
              onClick={() => navigate('/red-packets?tab=received')}
            >
              {t('redPacketsTabReceived')}
            </Button>
          </div>
        ) : (
          <Button
            type="button"
            size="lg"
            variant={ButtonVariant.Primary}
            isLoading={submitting}
            disabled={!parsedPayload || networkMismatch || submittingKey !== undefined || Boolean(blockedStatusErrorId)}
            data-testid="claim-red-packet-submit"
            onClick={event => void handleClaim(event.detail === 0)}
          >
            {t('redPacketsOpenGiftButton')}
          </Button>
        )
      }
      data-testid="claim-red-packet-screen"
    >
      {parsedPayload && (
        <Card surface="fill" padding="tile" className="flex flex-col gap-3 border border-hairline">
          <div
            ref={envelopePreview}
            data-testid="claim-envelope-preview"
            data-unwrapped={claimed ? 'true' : 'false'}
            className="red-packet-paper overflow-hidden rounded-2xl border border-pure-white/25 text-pure-white shadow-sm"
          >
            <RedPacketOpening open={claimed} busy={submitting} />
            {claimed ? (
              <div
                data-testid="claim-red-packet-success"
                role="status"
                className="red-packet-paper__details red-packet-paper__result px-4 pb-4 pt-3 text-center"
              >
                <div className="text-title-section font-bold text-pure-white">{t('redPacketsClaimQueuedTitle')}</div>
                <p className="mt-1 text-caption text-pure-white/85">{t('redPacketsClaimQueuedBody')}</p>
              </div>
            ) : (
              <div className="red-packet-paper__details px-4 pb-4 pt-3">
                {parsedPayload.mode === 'group' && parsedPayload.slotCount > 1 && (
                  <div className="text-caption font-medium text-pure-white/85">{t('redPacketsPacketTotal')}</div>
                )}
                <div className="mt-1 text-hero-value text-pure-white tabular-nums">
                  {previewAmount ? (
                    <TokenAmount
                      amount={previewAmount.amount}
                      decimals={previewAmount.decimals}
                      symbol={previewAmount.symbol}
                    />
                  ) : (
                    t('redPacketsSealedGiftFallback')
                  )}
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-caption text-pure-white/90">
                  {previewAmount?.unverified && (
                    <span className="rounded-full border border-pure-white/25 px-2 py-0.5 text-pure-white">
                      {t('unverifiedToken')}
                    </span>
                  )}
                  <span>
                    {parsedPayload.mode === 'group' && parsedPayload.slotCount > 1
                      ? t('redPacketsGroupSlotsSummary', { count: parsedPayload.slotCount })
                      : t('redPacketsSingleRecipient')}
                  </span>
                  {availability &&
                    parsedPayload.mode === 'group' &&
                    parsedPayload.slotCount > 1 &&
                    availability.remainingSlots > 0 && (
                      <span className="rounded-full bg-pure-black/25 px-2 py-0.5 text-badge font-semibold text-pure-white">
                        {t('redPacketsSlotsRemaining', {
                          remaining: availability.remainingSlots,
                          total: availability.totalSlots
                        })}
                      </span>
                    )}
                </div>
                {safeMemo && <div className="mt-2 text-caption italic text-pure-white/90">{`"${safeMemo}"`}</div>}
                <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    data-testid="claim-gift-details"
                    aria-expanded={detailsOpen}
                    aria-controls={giftDetailsId}
                    onClick={() => {
                      void hapticLight();
                      setDetailsKey(detailsOpen ? undefined : claimKey);
                    }}
                    className="group -ml-2 inline-flex min-h-9 items-center gap-1 rounded-md px-2 text-left text-caption font-medium text-pure-white/85 hover:bg-pure-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pure-white/60"
                  >
                    {t('redPacketsPreviewGift')}
                    <Icon
                      name={IconName.ChevronDown}
                      fill="currentColor"
                      className="h-3.5 w-3.5 group-aria-expanded:rotate-180"
                      aria-hidden="true"
                    />
                  </button>
                  <span className="rounded-full bg-pure-black/25 px-2.5 py-0.5 text-caption font-medium text-pure-white">
                    {parsedPayload.network}
                  </span>
                </div>
                <div id={giftDetailsId} hidden={!detailsOpen} className="space-y-1 text-caption text-pure-white/85">
                  {parsedPayload.feeDustPerSlot !== undefined && parsedPayload.feeDustPerSlot > 0n && (
                    <p>{t('redPacketsIncludesFeeDust')}</p>
                  )}
                  {parsedPayload.reclaimHeight > 0 && (
                    <p>{`${t('redPacketsExpiryLabel')} Block #${parsedPayload.reclaimHeight}`}</p>
                  )}
                </div>
              </div>
            )}
          </div>

          {(blockedStatusErrorId || statusUnavailable) && (
            <Notice
              errorId={blockedStatusErrorId ?? undefined}
              tone="warning"
              role="status"
              data-testid="claim-status-banner"
            >
              {t(blockedStatusErrorId ?? 'tryAgain')}
            </Notice>
          )}

          {networkMismatch && parsedPayload && (
            <Notice tone="warning" data-testid="claim-network-mismatch">
              {t('redPacketsNetworkMismatch', { network: parsedPayload.network })}
            </Notice>
          )}
        </Card>
      )}

      <p className="sr-only" role="status">
        {claimed ? t('redPacketsClaimQueuedTitle') : submitting ? t('processing') : ''}
      </p>

      {errorState && (
        <Notice errorId={errorState.id} tone="negative" role="alert" data-testid="claim-red-packet-error">
          {errorState.message}
        </Notice>
      )}

      {!claimed && (
        <details
          open={editingLink}
          onToggle={event => setEditingLink(event.currentTarget.open)}
          className="rounded-2xl border border-hairline bg-page p-3"
        >
          <summary className="cursor-pointer rounded-md text-body-sm font-medium text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary">
            {t('redPacketsPasteLinkLabel')}
          </summary>
          <div className="mt-3 flex flex-col gap-2">
            <label className="flex flex-col gap-1">
              <span className="sr-only">{t('redPacketsPasteLinkLabel')}</span>
              <input
                type="text"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder={t('redPacketsClaimPlaceholder')}
                value={rawInput}
                onChange={e => {
                  setRawInput(e.target.value);
                  setDetailsKey(undefined);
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
          </div>
        </details>
      )}
    </SubPageLayout>
  );
};
