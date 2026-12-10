import React, { FC, useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import { motion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import useNativeFeeFaucetId from 'app/hooks/useNativeFeeFaucetId';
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
import { hapticLight, hapticMedium } from 'lib/mobile/haptics';
import type { UserErrorId } from 'lib/telemetry/user-visible-error';
import { navigate } from 'lib/woozie';

import { isPacketNetworkMismatch, resolvePayloadAmountDisplay } from './format';

export const ClaimRedPacketScreen: FC = () => {
  const { t } = useTranslation();
  const account = useAccount();
  const network = useNetwork();
  const allTokensMetadata = useAllTokensBaseMetadata();
  const nativeFeeFaucetId = useNativeFeeFaucetId() ?? null;
  const pending = useSyncExternalStore(subscribePendingClaimLink, getPendingClaimLink, getPendingClaimLink);

  const [rawInput, setRawInput] = useState(() => pending?.url ?? '');
  const [unwrapped, setUnwrapped] = useState(false);
  const [availability, setAvailability] = useState<ClaimPacketAvailability | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [errorState, setErrorState] = useState<{ id: UserErrorId; message: string } | null>(null);
  const [claimedTxId, setClaimedTxId] = useState<string | null>(null);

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

  useEffect(() => {
    setUnwrapped(false);
  }, [rawInput]);

  const networkMismatch = parsedPayload ? isPacketNetworkMismatch(parsedPayload.network, network.id) : false;

  useEffect(() => {
    if (!parsedPayload || claimedTxId || networkMismatch) {
      setAvailability(null);
      return;
    }
    let cancelled = false;
    inspectClaimPacketAvailability(parsedPayload)
      .then(result => {
        if (!cancelled) setAvailability(result);
      })
      .catch(() => {
        if (!cancelled) setAvailability(null);
      });
    return () => {
      cancelled = true;
    };
  }, [parsedPayload, claimedTxId, networkMismatch]);

  const blockedStatusErrorId: UserErrorId | null =
    availability?.state === 'already-claimed'
      ? 'redPacketsErrorAlreadyClaimed'
      : availability?.state === 'all-claimed'
        ? 'redPacketsErrorAllClaimed'
        : availability?.state === 'expired'
          ? 'redPacketsErrorExpired'
          : null;
  const statusUnavailable = availability?.state === 'unavailable';

  const previewAmount = parsedPayload
    ? resolvePayloadAmountDisplay(parsedPayload, networkMismatch ? undefined : allTokensMetadata, nativeFeeFaucetId)
    : null;
  const safeMemo = parsedPayload ? sanitizeClaimMemo(parsedPayload.memo) : undefined;

  const handleClaim = async () => {
    if (!parsedClaim) {
      setErrorState({ id: 'redPacketsInvalidClaimLink', message: t('redPacketsInvalidClaimLink') });
      return;
    }
    if (networkMismatch) return;
    const { payload } = parsedClaim;
    const submittedPending = pending?.url === parsedClaim.url ? pending : null;
    const verifiedDisplay = previewAmount?.unverified ? null : previewAmount;
    hapticMedium();
    setUnwrapped(true);
    setErrorState(null);
    setSubmitting(true);
    try {
      const result = await queueClaimRedPacketTransaction({
        accountId: account.publicKey,
        payload,
        displaySymbol: verifiedDisplay?.symbol,
        displayDecimals: verifiedDisplay?.decimals
      });
      if (submittedPending && getPendingClaimLink() === submittedPending) {
        clearPendingClaimLink();
      }
      setClaimedTxId(result.txId);
    } catch (error) {
      if (error instanceof ClaimPacketAlreadyClaimedError) {
        setErrorState({ id: 'redPacketsErrorAlreadyClaimed', message: t('redPacketsErrorAlreadyClaimed') });
      } else if (error instanceof ClaimPacketSpentError) {
        setErrorState({ id: 'redPacketsErrorAllClaimed', message: t('redPacketsErrorAllClaimed') });
      } else if (error instanceof ClaimPacketExpiredError) {
        setErrorState({ id: 'redPacketsErrorExpired', message: t('redPacketsErrorExpired') });
      } else if (error instanceof ClaimPacketStatusUnavailableError) {
        setAvailability({ state: 'unavailable', remainingSlots: 0, totalSlots: payload.slotCount });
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

  return (
    <SubPageLayout
      title={t('redPacketsClaimTitle')}
      commandTitle={t('redPacketsClaimTitle')}
      onBack={() => {
        clearPendingClaimLink();
        navigate('/red-packets');
      }}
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
          <motion.div
            data-testid="claim-envelope-preview"
            data-unwrapped={unwrapped ? 'true' : 'false'}
            initial={{ opacity: 0, y: 10, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: unwrapped ? 1.01 : 1 }}
            transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
            className="relative overflow-hidden rounded-2xl border border-amber-300/45 bg-gradient-to-br from-[#9F1D1B] via-[#C82A1E] to-[#E64D1E] p-4 text-pure-white shadow-lg"
          >
            <div className="pointer-events-none absolute -right-6 -top-6 size-24 rounded-full bg-amber-300/15" />
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                data-testid="claim-envelope-unwrap"
                onClick={() => {
                  hapticLight();
                  setUnwrapped(true);
                }}
                className="inline-flex items-center rounded-full border border-amber-200/45 bg-amber-300/20 px-2.5 py-0.5 text-caption-heading font-semibold uppercase tracking-wide text-amber-100 transition-colors hover:bg-amber-300/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-200"
              >
                {t(unwrapped ? 'redPacketsUnwrappedBadge' : 'redPacketsTapToUnwrap')}
              </button>
              <span className="rounded-full bg-pure-black/25 px-2.5 py-0.5 text-caption font-medium text-amber-50">
                {parsedPayload.network}
              </span>
            </div>
            <motion.div
              animate={{ opacity: 1, y: unwrapped ? 0 : 2 }}
              transition={{ duration: 0.2 }}
              className="mt-2 font-heading text-2xl font-extrabold text-pure-white"
            >
              {previewAmount ? (
                <TokenAmount
                  amount={previewAmount.amount}
                  decimals={previewAmount.decimals}
                  symbol={previewAmount.symbol}
                />
              ) : (
                t('redPacketsSealedGiftFallback')
              )}
            </motion.div>
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-caption text-amber-100/90">
              {previewAmount?.unverified && <span>{t('unverifiedToken')}</span>}
              <span>
                {parsedPayload.mode === 'group' && parsedPayload.slotCount > 1
                  ? t('redPacketsGroupSlotsSummary', { count: parsedPayload.slotCount })
                  : t('redPacketsSingleRecipient')}
              </span>
              {availability &&
                parsedPayload.mode === 'group' &&
                parsedPayload.slotCount > 1 &&
                availability.remainingSlots > 0 && (
                  <span className="rounded-full bg-pure-black/25 px-2 py-0.5 text-[11px] font-semibold text-amber-50">
                    {t('redPacketsSlotsRemaining', {
                      remaining: availability.remainingSlots,
                      total: availability.totalSlots
                    })}
                  </span>
                )}
              {parsedPayload.feeDustPerSlot !== undefined && parsedPayload.feeDustPerSlot > 0n && (
                <span className="rounded-full bg-amber-300/25 px-2 py-0.5 text-[11px] font-semibold text-amber-50">
                  {t('redPacketsIncludesFeeDust')}
                </span>
              )}
            </div>
            {parsedPayload.reclaimHeight > 0 && (
              <div className="mt-1.5 text-caption text-amber-100/80">
                {`${t('redPacketsExpiryLabel')}: Block #${parsedPayload.reclaimHeight}`}
              </div>
            )}
            {safeMemo && <div className="mt-2 text-caption italic text-amber-50">{`"${safeMemo}"`}</div>}
          </motion.div>
        )}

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
          disabled={!parsedPayload || networkMismatch || submitting || Boolean(blockedStatusErrorId)}
          data-testid="claim-red-packet-submit"
          onClick={() => void handleClaim()}
        >
          {t('redPacketsOpenGiftButton')}
        </Button>
      )}
    </SubPageLayout>
  );
};
