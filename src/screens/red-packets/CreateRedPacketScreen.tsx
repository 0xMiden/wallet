import React, { FC, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import useNativeFeeFaucetId from 'app/hooks/useNativeFeeFaucetId';
import useVerificationBaseFee from 'app/hooks/useVerificationBaseFee';
import { usePageActive } from 'app/layouts/page-active';
import { AmountInput } from 'components/AmountInput';
import { SpendingLimitChallenge } from 'components/SpendingLimitChallenge';
import { Button, ButtonVariant } from 'components/ui/Button';
import { Card } from 'components/ui/Card';
import { Notice } from 'components/ui/Notice';
import { SegmentedControl } from 'components/ui/SegmentedControl';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { formatAmountDisplay } from 'lib/i18n/amount-display';
import { stringToBigInt } from 'lib/i18n/numbers';
import { MAX_RED_PACKET_SLOTS } from 'lib/miden/claim-links/note-script-roots';
import { MAX_CLAIM_MEMO_UTF8_BYTES, redactClaimUrl, sanitizeClaimMemo } from 'lib/miden/claim-links/payload';
import { queueCreateRedPacketTransaction, type QueueCreateRedPacketParams } from 'lib/miden/claim-links/queue';
import { listClaimablePacketSlotIndices } from 'lib/miden/claim-links/transport';
import type {
  ClaimPacketDistribution,
  ClaimPacketMode,
  QueuedClaimPacketCreateResult
} from 'lib/miden/claim-links/types';
import { ITransactionStatus, type IConsumedAssetTotal } from 'lib/miden/db/types';
import { redPacketClaimFeeDustBaseUnits } from 'lib/miden/fees/spendable';
import {
  useAccount,
  useAllBalances,
  useAllTokensBaseMetadata,
  useNetwork,
  type TokenBalanceData
} from 'lib/miden/front';
import { resolveDisplayMetadata } from 'lib/miden/metadata/resolve';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import { sameSpendingLimitIdentity } from 'lib/miden/spending-limits/identity';
import {
  spendingLimitAssessmentFromError,
  type SpendingLimitAssessment,
  type SpendingLimitAuthorization
} from 'lib/miden/spending-limits/types';
import type { UserErrorId } from 'lib/telemetry/user-visible-error';
import { navigate } from 'lib/woozie';
import { useTransactionRow } from 'screens/generating-transaction/useTransactionRow';

import { expiryBlocksFromHours, normalizeClaimPacketNetwork, utf8ByteLength } from './format';
import { RedPacketOpening } from './RedPacketOpening';
import { ShareRedPacketSheet } from './ShareRedPacketSheet';

const DEFAULT_FEE_DUST_PER_SLOT = 500n;
const EXPIRY_OPTIONS = [24, 72, 168] as const;
const PACKET_MODES = ['group', 'individual'] as const;
const SPLIT_MODES = ['equal', 'random'] as const;
const SHARE_READY_RETRY_DELAYS_MS = [1_000, 2_500, 5_000, 10_000, 15_000, 20_000] as const;
const SHARE_READY_WINDOW_MS = 60_000;

function resolveTokenBaseUnits(token: TokenBalanceData | undefined): bigint | null {
  if (!token) return null;
  if (typeof token.balanceBaseUnits === 'string' && /^\d+$/.test(token.balanceBaseUnits)) {
    return BigInt(token.balanceBaseUnits);
  }
  const decimals = hasKnownScale(token.metadata) ? token.metadata?.decimals : undefined;
  if (decimals === undefined) return null;
  try {
    return stringToBigInt(String(token.balance), decimals);
  } catch {
    return null;
  }
}

export const CreateRedPacketScreen: FC = () => {
  const accountId = useAccount().publicKey;
  const networkId = useNetwork().id;
  return <CreateRedPacketForm key={`${accountId}/${networkId}`} accountId={accountId} networkId={networkId} />;
};

const CreateRedPacketForm: FC<{ accountId: string; networkId: string }> = ({ accountId, networkId }) => {
  const { t } = useTranslation();
  const pageActive = usePageActive();
  const allTokensMetadata = useAllTokensBaseMetadata();
  const { data: balances = [] } = useAllBalances(accountId, allTokensMetadata);
  const nativeFeeFaucetId = useNativeFeeFaucetId();
  const verificationBaseFee = useVerificationBaseFee();
  const dynamicFeeDust = redPacketClaimFeeDustBaseUnits(verificationBaseFee);
  const feeDustPerSlot = dynamicFeeDust > 0n ? dynamicFeeDust : DEFAULT_FEE_DUST_PER_SLOT;
  const packetNetwork = normalizeClaimPacketNetwork(networkId) ?? 'testnet';

  const [selectedFaucetId, setSelectedFaucetId] = useState<string>('');
  const [amountInput, setAmountInput] = useState('');
  const [slotCountInput, setSlotCountInput] = useState('3');
  const [distribution, setDistribution] = useState<ClaimPacketDistribution>('equal');
  const [mode, setMode] = useState<ClaimPacketMode>('group');
  const [expiryHours, setExpiryHours] = useState<number>(72);
  const [memo, setMemo] = useState('');
  const [includeFeeDust, setIncludeFeeDust] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [spendingLimitChallenge, setSpendingLimitChallenge] = useState<{
    assessment: SpendingLimitAssessment;
    spends: IConsumedAssetTotal[];
    params: QueueCreateRedPacketParams;
  }>();
  const [errorState, setErrorState] = useState<{ id: UserErrorId; message: string } | null>(null);
  const [creation, setCreation] = useState<{
    result: QueuedClaimPacketCreateResult;
    params: QueueCreateRedPacketParams;
  }>();
  const [shareAvailable, setShareAvailable] = useState<boolean>();
  const [shareCheck, setShareCheck] = useState(0);
  const mounted = useRef(false);
  const result = creation?.result;
  const { row, readFailed } = useTransactionRow(result?.txId ?? '');
  const fundingRow =
    result &&
    !readFailed &&
    row?.id === result.txId &&
    row.type === 'send' &&
    sameSpendingLimitIdentity(row.accountId, accountId) &&
    row.extraInputs?.claimPacket?.packId === result.packetRecord.packId &&
    !row.restoredOutcomeUnconfirmed
      ? row
      : undefined;
  const fundingCompleted = fundingRow?.status === ITransactionStatus.Completed;
  const readyToShare = pageActive && fundingCompleted && shareAvailable === true;
  const fundingFailed =
    fundingRow?.status === ITransactionStatus.Failed &&
    (fundingRow.neverCommittedAt !== undefined ||
      (!fundingRow.mayHaveSubmitted &&
        fundingRow.cancelledInFlightAt === undefined &&
        !fundingRow.transactionId &&
        !fundingRow.submitEvidence?.length));
  const fundingUnverified =
    readFailed ||
    fundingRow?.status === ITransactionStatus.Unconfirmed ||
    fundingRow?.status === ITransactionStatus.Failed ||
    (fundingCompleted && shareAvailable === false);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!fundingFailed) return;
    setCreation(undefined);
    setErrorState({ id: 'redPacketsCreateFailed', message: t('redPacketsCreateFailed') });
  }, [fundingFailed, t]);

  useEffect(() => {
    setShareAvailable(undefined);
    if (!result || !fundingCompleted || !pageActive) return;
    let current = true;
    let retry: number | undefined;
    const deadline = performance.now() + SHARE_READY_WINDOW_MS;
    const { packetRecord } = result;

    const verify = async (attempt: number) => {
      const indices = await listClaimablePacketSlotIndices(packetRecord).catch(() => undefined);
      if (!current) return;
      if (indices && packetRecord.slots.length > 0 && packetRecord.slots.every(slot => indices.includes(slot.index))) {
        setShareAvailable(true);
        return;
      }

      const delay = SHARE_READY_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || performance.now() + delay > deadline) {
        setShareAvailable(false);
        return;
      }
      // A committed transaction can reach the wallet before its notes reach the RPC index.
      retry = window.setTimeout(() => void verify(attempt + 1), delay);
    };

    void verify(0);
    return () => {
      current = false;
      window.clearTimeout(retry);
    };
  }, [result, fundingCompleted, pageActive, shareCheck]);

  const activeToken = selectedFaucetId ? balances.find(balance => balance.tokenId === selectedFaucetId) : balances[0];
  const activeFaucetId = activeToken?.tokenId ?? '';
  const activeMeta =
    activeToken?.metadata ??
    (activeFaucetId ? resolveDisplayMetadata(activeFaucetId, allTokensMetadata, nativeFeeFaucetId ?? null) : undefined);
  const hasActiveScale = hasKnownScale(activeMeta);
  const activeSymbol = activeMeta?.symbol ?? 'MIDEN';
  const activeDecimals = hasActiveScale ? activeMeta?.decimals : undefined;
  const isNonNativeToken = Boolean(
    nativeFeeFaucetId && activeFaucetId && !sameSpendingLimitIdentity(activeFaucetId, nativeFeeFaucetId)
  );
  const memoBytes = utf8ByteLength(memo);
  const memoTooLong = memoBytes > MAX_CLAIM_MEMO_UTF8_BYTES;
  const trimmedSlots = slotCountInput.trim();
  const parsedSlots = /^\d+$/.test(trimmedSlots) ? Number.parseInt(trimmedSlots, 10) : Number.NaN;
  const validSlotCount = Number.isInteger(parsedSlots) && parsedSlots >= 1 && parsedSlots <= MAX_RED_PACKET_SLOTS;

  const submitPacket = async (params: QueueCreateRedPacketParams, authorization?: SpendingLimitAuthorization) => {
    if (!mounted.current) return;
    setSubmitting(true);
    try {
      const created = await queueCreateRedPacketTransaction({
        ...params,
        ...(authorization && { spendingLimitAuthorization: authorization })
      });
      if (!mounted.current) return;
      setShareAvailable(undefined);
      setCreation({ result: created, params });
    } catch (error) {
      if (!mounted.current) return;
      const assessment = spendingLimitAssessmentFromError(error);
      if (assessment?.breach && sameSpendingLimitIdentity(assessment.accountId, params.accountId)) {
        const spends = [{ faucetId: params.faucetId, amount: params.totalAmount }];
        if (params.feeDustFaucetId && params.feeDustPerSlot) {
          spends.push({
            faucetId: params.feeDustFaucetId,
            amount: params.feeDustPerSlot * BigInt(params.slotCount)
          });
        }
        setSpendingLimitChallenge({ assessment, spends, params });
        return;
      }
      setErrorState({
        id: 'redPacketsCreateFailed',
        message: redactClaimUrl(error instanceof Error ? error.message : t('redPacketsCreateFailed'))
      });
    } finally {
      if (mounted.current) setSubmitting(false);
    }
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submitting || spendingLimitChallenge || creation) return;
    setErrorState(null);

    if (!activeFaucetId || !hasActiveScale || activeDecimals === undefined) {
      setErrorState({ id: 'redPacketsSelectTokenError', message: t('redPacketsSelectTokenError') });
      return;
    }
    if (!validSlotCount) {
      setErrorState({
        id: 'redPacketsInvalidSlotsError',
        message: t('redPacketsInvalidSlotsError', { max: MAX_RED_PACKET_SLOTS })
      });
      return;
    }
    if (memoTooLong) {
      setErrorState({
        id: 'redPacketsMemoTooLongError',
        message: t('redPacketsMemoTooLongError', { max: MAX_CLAIM_MEMO_UTF8_BYTES })
      });
      return;
    }

    let totalBaseUnits: bigint;
    try {
      totalBaseUnits = stringToBigInt(amountInput.trim(), activeDecimals);
    } catch {
      setErrorState({ id: 'redPacketsInvalidAmountError', message: t('redPacketsInvalidAmountError') });
      return;
    }
    if (totalBaseUnits < BigInt(parsedSlots)) {
      setErrorState({ id: 'redPacketsAmountTooSmallError', message: t('redPacketsAmountTooSmallError') });
      return;
    }

    const activeBaseUnits = resolveTokenBaseUnits(activeToken);
    if (activeBaseUnits !== null && totalBaseUnits > activeBaseUnits) {
      setErrorState({
        id: 'redPacketsInsufficientBalanceError',
        message: t('redPacketsInsufficientBalanceError', { symbol: activeSymbol })
      });
      return;
    }

    if (isNonNativeToken && includeFeeDust && nativeFeeFaucetId) {
      const nativeToken = balances.find(b => b.tokenId === nativeFeeFaucetId);
      const nativeBaseUnits = resolveTokenBaseUnits(nativeToken);
      const requiredDust = feeDustPerSlot * BigInt(parsedSlots);
      if (nativeBaseUnits !== null && requiredDust > nativeBaseUnits) {
        setErrorState({
          id: 'redPacketsInsufficientBalanceError',
          message: t('redPacketsInsufficientBalanceError', {
            symbol: nativeToken?.metadata?.symbol ?? 'MIDEN'
          })
        });
        return;
      }
    }

    const safeMemo = sanitizeClaimMemo(memo);

    await submitPacket({
      accountId,
      faucetId: activeFaucetId,
      totalAmount: totalBaseUnits,
      slotCount: parsedSlots,
      distribution,
      mode,
      network: packetNetwork,
      blocksUntilExpiry: expiryBlocksFromHours(expiryHours),
      ...(isNonNativeToken && includeFeeDust && nativeFeeFaucetId
        ? { feeDustFaucetId: nativeFeeFaucetId, feeDustPerSlot }
        : {}),
      memo: safeMemo,
      displaySymbol: activeSymbol,
      displayDecimals: activeDecimals
    });
  };

  return (
    <SubPageLayout
      title={t('redPacketsCreateTitle')}
      commandTitle={t('redPacketsCreateTitle')}
      onBack={() => navigate('/red-packets')}
      formId="create-red-packet-form"
      onSubmit={event => void handleSubmit(event)}
      footer={
        readyToShare ? null : creation ? (
          <Button type="button" size="lg" variant={ButtonVariant.Secondary} onClick={() => navigate('/red-packets')}>
            {t('redPacketsBackToList')}
          </Button>
        ) : (
          <Button
            type="submit"
            form="create-red-packet-form"
            size="lg"
            accent="packet"
            variant={ButtonVariant.Primary}
            isLoading={submitting}
            disabled={submitting || spendingLimitChallenge !== undefined}
            data-testid="create-red-packet-submit"
          >
            {t('redPacketsCreateSubmit')}
          </Button>
        )
      }
      data-testid="create-red-packet-screen"
    >
      {errorState && (
        <Notice errorId={errorState.id} tone="negative" role="alert" data-testid="create-red-packet-error">
          {errorState.message}
        </Notice>
      )}

      {creation && !readyToShare && (
        <Card surface="fill" padding="tile" className="flex flex-col gap-3 border border-hairline">
          <div className="red-packet-paper flex items-center gap-3 rounded-xl p-2 text-pure-white">
            <RedPacketOpening open={false} busy={false} compact />
            <p className="text-body-sm font-medium text-pure-white" role="status">
              {t(fundingUnverified ? 'redPacketsCreateFundingUnverified' : 'redPacketsCreateFunding')}
            </p>
          </div>
          {fundingCompleted && shareAvailable === false && (
            <Button
              type="button"
              variant={ButtonVariant.Secondary}
              onClick={() => {
                setShareAvailable(undefined);
                setShareCheck(attempt => attempt + 1);
              }}
            >
              {t('tryAgain')}
            </Button>
          )}
        </Card>
      )}

      {!creation && (
        <div className="grid items-start gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,21rem),1fr))]">
          <Card surface="fill" padding="tile" className="flex flex-col gap-4 border border-hairline">
            <label className="flex flex-col gap-1">
              <span className="text-caption-heading font-semibold text-muted">{t('redPacketsTokenLabel')}</span>
              <select
                data-testid="red-packet-token-select"
                value={activeFaucetId}
                onChange={e => {
                  setSelectedFaucetId(e.target.value);
                  setAmountInput('');
                }}
                className="min-h-11 rounded-full border border-hairline bg-page px-3 py-2 text-body-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent-packet"
              >
                {!activeToken && <option value="">{t('selectAToken')}</option>}
                {balances.map(asset => {
                  const assetMeta =
                    asset.metadata ??
                    resolveDisplayMetadata(asset.tokenId, allTokensMetadata, nativeFeeFaucetId ?? null);
                  const assetLabel = hasKnownScale(assetMeta)
                    ? `${assetMeta.symbol} (${formatAmountDisplay(asset.balance)})`
                    : assetMeta.symbol;
                  return (
                    <option key={asset.tokenId} value={asset.tokenId}>
                      {assetLabel}
                    </option>
                  );
                })}
              </select>
            </label>

            <AmountInput
              aria-label={t('redPacketsPacketTotal')}
              label={t('redPacketsPacketTotal')}
              placeholder={t('redPacketsAmountPlaceholder')}
              value={activeToken ? amountInput : ''}
              onValueChange={value => {
                if (value) setSelectedFaucetId(activeFaucetId);
                setAmountInput(value ?? '');
              }}
              preservePrecision
              decimalsLimit={activeDecimals ?? 0}
              maxLength={80}
              disabled={!hasActiveScale}
              accent="packet"
              size="compact"
              data-testid="red-packet-amount-input"
            />

            <label className="flex flex-col gap-1">
              <div className="flex items-center justify-between">
                <span className="text-caption-heading font-semibold text-muted">{t('redPacketsMemoLabel')}</span>
                <span className={`text-caption tabular-nums ${memoTooLong ? 'text-negative-ink' : 'text-muted'}`}>
                  {`${memoBytes}/${MAX_CLAIM_MEMO_UTF8_BYTES}`}
                </span>
              </div>
              <input
                type="text"
                placeholder={t('redPacketsMemoPlaceholder')}
                value={memo}
                onChange={e => setMemo(e.target.value)}
                data-testid="red-packet-memo-input"
                className="min-h-11 rounded-full border border-hairline bg-page px-3 py-2 text-body-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent-packet"
              />
            </label>
          </Card>

          <Card surface="fill" padding="tile" className="flex flex-col gap-4 border border-hairline">
            <label className="flex flex-col gap-1">
              <span className="text-caption-heading font-semibold text-muted">{t('redPacketsRecipientsLabel')}</span>
              <input
                type="text"
                inputMode="numeric"
                value={slotCountInput}
                onChange={e => setSlotCountInput(e.target.value)}
                data-testid="red-packet-slots-input"
                className="min-h-11 rounded-full border border-hairline bg-page px-3 py-2 text-body-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent-packet"
              />
            </label>

            <div className="flex flex-col gap-1">
              <span className="text-caption-heading font-semibold text-muted">{t('redPacketsLinkModeLabel')}</span>
              <SegmentedControl
                aria-label={t('redPacketsLinkModeLabel')}
                value={mode}
                onChange={setMode}
                size="lg"
                bubble="tint"
                accent="packet"
                items={PACKET_MODES.map(item => ({
                  id: item,
                  label: t(item === 'group' ? 'redPacketsModeGroup' : 'redPacketsModeIndividual'),
                  'data-testid': `red-packet-mode-${item}`
                }))}
              />
            </div>

            <div className="flex flex-col gap-1">
              <span className="text-caption-heading font-semibold text-muted">{t('redPacketsSplitModeLabel')}</span>
              <SegmentedControl
                aria-label={t('redPacketsSplitModeLabel')}
                value={distribution}
                onChange={setDistribution}
                size="lg"
                bubble="tint"
                accent="packet"
                items={SPLIT_MODES.map(item => ({
                  id: item,
                  label: t(item === 'equal' ? 'redPacketsSplitEqual' : 'redPacketsSplitLucky'),
                  'data-testid': `red-packet-split-${item}`
                }))}
              />
            </div>
          </Card>

          <Card surface="fill" padding="tile" className="col-span-full flex flex-col gap-3 border border-hairline">
            <h2 className="text-body-sm font-semibold text-ink">{t('advancedOptions')}</h2>
            <div className="flex flex-col gap-1">
              <span className="text-caption-heading font-semibold text-muted">{t('redPacketsExpiryLabel')}</span>
              <SegmentedControl
                aria-label={t('redPacketsExpiryLabel')}
                value={String(expiryHours)}
                onChange={value => setExpiryHours(Number(value))}
                size="lg"
                bubble="tint"
                accent="packet"
                items={EXPIRY_OPTIONS.map(hours => ({
                  id: String(hours),
                  label: t('redPacketsExpiryHours', { hours }),
                  'data-testid': `red-packet-expiry-${hours}h`
                }))}
              />
            </div>

            {isNonNativeToken && (
              <label
                data-testid="red-packet-fee-dust-toggle"
                className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-hairline bg-page p-3"
              >
                <input
                  type="checkbox"
                  checked={includeFeeDust}
                  onChange={e => setIncludeFeeDust(e.target.checked)}
                  className="mt-0.5"
                />
                <span className="text-caption text-ink">{t('redPacketsFeeDustHint')}</span>
              </label>
            )}
          </Card>
        </div>
      )}

      {spendingLimitChallenge && (
        <SpendingLimitChallenge
          assessment={spendingLimitChallenge.assessment}
          spends={spendingLimitChallenge.spends}
          onResult={authorization => {
            setSpendingLimitChallenge(undefined);
            const { params } = spendingLimitChallenge;
            if (
              authorization &&
              packetNetwork === params.network &&
              sameSpendingLimitIdentity(accountId, params.accountId)
            ) {
              void submitPacket(params, authorization);
            }
          }}
        />
      )}

      {creation && readyToShare && (
        <ShareRedPacketSheet
          open
          onOpenChange={open => {
            if (!open) {
              setCreation(undefined);
              navigate('/red-packets');
            }
          }}
          packId={creation.result.packetRecord.packId}
          shareUrls={creation.result.shareUrls}
          mode={creation.params.mode}
          amount={creation.params.totalAmount}
          slotAmounts={creation.result.packetRecord.slots.map(slot => BigInt(slot.amount))}
          decimals={creation.params.displayDecimals}
          symbol={creation.params.displaySymbol ?? ''}
          memo={creation.params.memo}
          slotCount={creation.params.slotCount}
        />
      )}
    </SubPageLayout>
  );
};
