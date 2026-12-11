import React, { FC, useMemo, useState } from 'react';

import { useTranslation } from 'react-i18next';

import useNativeFeeFaucetId from 'app/hooks/useNativeFeeFaucetId';
import useVerificationBaseFee from 'app/hooks/useVerificationBaseFee';
import { SpendingLimitChallenge } from 'components/SpendingLimitChallenge';
import { Button, ButtonVariant } from 'components/ui/Button';
import { Card } from 'components/ui/Card';
import { Notice } from 'components/ui/Notice';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { formatAmountDisplay } from 'lib/i18n/amount-display';
import { stringToBigInt } from 'lib/i18n/numbers';
import { MAX_RED_PACKET_SLOTS } from 'lib/miden/claim-links/note-script-roots';
import { MAX_CLAIM_MEMO_UTF8_BYTES, encodeClaimLinkUrl, redactClaimUrl, sanitizeClaimMemo } from 'lib/miden/claim-links/payload';
import { queueCreateRedPacketTransaction, type QueueCreateRedPacketParams } from 'lib/miden/claim-links/queue';
import type { ClaimPacketDistribution, ClaimPacketMode } from 'lib/miden/claim-links/types';
import type { IConsumedAssetTotal } from 'lib/miden/db/types';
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

import { expiryBlocksFromHours, normalizeClaimPacketNetwork, utf8ByteLength } from './format';
import { ShareRedPacketSheet } from './ShareRedPacketSheet';

const DEFAULT_FEE_DUST_PER_SLOT = 500n;
const EXPIRY_OPTIONS = [24, 72, 168] as const;
const PACKET_MODES = ['group', 'individual'] as const;
const SPLIT_MODES = ['equal', 'random'] as const;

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
  const { t } = useTranslation();
  const account = useAccount();
  const network = useNetwork();
  const allTokensMetadata = useAllTokensBaseMetadata();
  const { data: walletBalances = [] } = useAllBalances(account.publicKey, allTokensMetadata);
  const nativeFeeFaucetId = useNativeFeeFaucetId();
  const verificationBaseFee = useVerificationBaseFee();
  const dynamicFeeDust = redPacketClaimFeeDustBaseUnits(verificationBaseFee);
  const feeDustPerSlot = dynamicFeeDust > 0n ? dynamicFeeDust : DEFAULT_FEE_DUST_PER_SLOT;
  const packetNetwork = normalizeClaimPacketNetwork(network.id) ?? 'testnet';

  const [selectedFaucetId, setSelectedFaucetId] = useState<string>('');
  const capture =
    process.env.MIDEN_E2E_TEST === 'true' &&
    process.env.MIDEN_USE_MOCK_CLIENT === 'true' &&
    (globalThis as { __BREAD_PACKET_CAPTURE?: boolean }).__BREAD_PACKET_CAPTURE === true;
  const balances = useMemo<readonly TokenBalanceData[]>(
    () => capture ? [{
      tokenId: '0x4cbdcaffe75f0a317482224dae6436',
      tokenSlug: 'demo-usdcx',
      metadata: { decimals: 6, symbol: 'USDCx', name: 'USDCx' },
      balance: 100,
      balanceBaseUnits: '100000000',
      fiatPrice: 0,
      change24h: 0
    }] : walletBalances,
    [capture, walletBalances]
  );
  const [amountInput, setAmountInput] = useState('');
  const [slotCountInput, setSlotCountInput] = useState(capture ? '2' : '3');
  const [distribution, setDistribution] = useState<ClaimPacketDistribution>('equal');
  const [mode, setMode] = useState<ClaimPacketMode>('group');
  const [expiryHours, setExpiryHours] = useState<number>(72);
  const [memo, setMemo] = useState(capture ? 'A little thank-you' : '');
  const [includeFeeDust, setIncludeFeeDust] = useState(!capture);
  const [submitting, setSubmitting] = useState(false);
  const [spendingLimitChallenge, setSpendingLimitChallenge] = useState<{
    assessment: SpendingLimitAssessment;
    spends: IConsumedAssetTotal[];
    params: QueueCreateRedPacketParams;
  }>();
  const [errorState, setErrorState] = useState<{ id: UserErrorId; message: string } | null>(null);
  const [shareModal, setShareModal] = useState<{
    open: boolean;
    packId?: string;
    urls: string[];
    amount?: bigint;
    slotAmounts?: readonly bigint[];
    decimals?: number;
    symbol: string;
    memo: string;
    mode: ClaimPacketMode;
    slotCount: number;
  }>({ open: false, urls: [], symbol: '', memo: '', mode: 'group', slotCount: 1 });

  const activeToken = useMemo(() => {
    if (selectedFaucetId) {
      const found = balances.find(b => b.tokenId === selectedFaucetId);
      if (found) return found;
    }
    return balances[0];
  }, [balances, selectedFaucetId]);

  const activeFaucetId = activeToken?.tokenId ?? nativeFeeFaucetId ?? '';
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
    setSubmitting(true);
    try {
      if (capture) {
        const perSlot = params.totalAmount / BigInt(params.slotCount);
        const amounts = Array.from({ length: params.slotCount }, (_, index) =>
          perSlot + (index === 0 ? params.totalAmount % BigInt(params.slotCount) : 0n)
        );
        const url = encodeClaimLinkUrl({
          mode: 'group', network: 'testnet', slotIndex: 0, slotCount: params.slotCount,
          createdAtBlock: 120, reclaimHeight: 50_000,
          senderAccountIdHex: '0x8da911727d5b53916f2c221c00c091', faucetIdHex: params.faucetId,
          amounts, keyBytes: Uint8Array.from({ length: 16 }, (_, index) => index + 1),
          previewDecimals: params.displayDecimals, previewSymbol: params.displaySymbol, memo: params.memo
        });
        setShareModal({
          open: true, packId: 'simulator-demo', urls: [url], mode: 'group',
          amount: params.totalAmount, slotAmounts: amounts, decimals: params.displayDecimals,
          symbol: params.displaySymbol ?? '', memo: params.memo ?? '', slotCount: params.slotCount
        });
        return;
      }
      const created = await queueCreateRedPacketTransaction({
        ...params,
        ...(authorization && { spendingLimitAuthorization: authorization })
      });
      setShareModal({
        open: true,
        packId: created.packetRecord.packId,
        urls: created.shareUrls,
        amount: params.totalAmount,
        slotAmounts: created.packetRecord.slots.map(slot => BigInt(slot.amount)),
        decimals: params.displayDecimals,
        symbol: params.displaySymbol ?? '',
        memo: params.memo ?? '',
        mode: params.mode,
        slotCount: params.slotCount
      });
    } catch (error) {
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
      setSubmitting(false);
    }
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submitting || spendingLimitChallenge) return;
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
      accountId: account.publicKey,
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
        <Button
          type="submit"
          form="create-red-packet-form"
          size="lg"
          variant={ButtonVariant.Primary}
          isLoading={submitting}
          disabled={submitting || spendingLimitChallenge !== undefined}
          data-testid="create-red-packet-submit"
        >
          {t('redPacketsCreateSubmit')}
        </Button>
      }
      data-testid="create-red-packet-screen"
    >
      {errorState && (
        <Notice errorId={errorState.id} tone="negative" role="alert" data-testid="create-red-packet-error">
          {errorState.message}
        </Notice>
      )}

      <Card surface="outline" padding="tile" className="flex flex-col gap-3">
        <label className="flex flex-col gap-1">
          <span className="text-caption-heading font-semibold text-muted">{t('redPacketsTokenLabel')}</span>
          <select
            data-testid="red-packet-token-select"
            value={activeFaucetId}
            onChange={e => setSelectedFaucetId(e.target.value)}
            className="rounded-xl border border-hairline bg-page px-3 py-2.5 text-body-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent-primary"
          >
            {balances.length > 0 ? (
              balances.map(asset => {
                const assetMeta =
                  asset.metadata ?? resolveDisplayMetadata(asset.tokenId, allTokensMetadata, nativeFeeFaucetId ?? null);
                const assetLabel = hasKnownScale(assetMeta)
                  ? `${assetMeta.symbol} (${formatAmountDisplay(asset.balance)})`
                  : assetMeta.symbol;
                return (
                  <option key={asset.tokenId} value={asset.tokenId}>
                    {assetLabel}
                  </option>
                );
              })
            ) : (
              <option value={activeFaucetId}>{activeSymbol}</option>
            )}
          </select>
        </label>

        <div className="grid grid-cols-2 gap-3">
          <label className="flex flex-col gap-1">
            <span className="text-caption-heading font-semibold text-muted">{t('amount')}</span>
            <input
              type="text"
              inputMode="decimal"
              placeholder={t('redPacketsAmountPlaceholder')}
              value={amountInput}
              onChange={e => setAmountInput(e.target.value)}
              data-testid="red-packet-amount-input"
              className="rounded-xl border border-hairline bg-page px-3 py-2.5 text-body-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent-primary"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-caption-heading font-semibold text-muted">{t('redPacketsRecipientsLabel')}</span>
            <input
              type="text"
              inputMode="numeric"
              value={slotCountInput}
              onChange={e => setSlotCountInput(e.target.value)}
              data-testid="red-packet-slots-input"
              className="rounded-xl border border-hairline bg-page px-3 py-2.5 text-body-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent-primary"
            />
          </label>
        </div>

        <div className="flex flex-col gap-1">
          <span className="text-caption-heading font-semibold text-muted">{t('redPacketsLinkModeLabel')}</span>
          <div className="grid grid-cols-2 gap-2">
            {PACKET_MODES.map(item => (
              <button
                key={item}
                type="button"
                data-testid={`red-packet-mode-${item}`}
                onClick={() => setMode(item)}
                className={`rounded-xl border px-3 py-2 text-caption font-semibold transition-colors ${
                  mode === item
                    ? 'border-accent-primary bg-accent-tint text-accent-tint-ink'
                    : 'border-hairline bg-page text-ink'
                }`}
              >
                {t(item === 'group' ? 'redPacketsModeGroup' : 'redPacketsModeIndividual')}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-col gap-1">
          <span className="text-caption-heading font-semibold text-muted">{t('redPacketsSplitModeLabel')}</span>
          <div className="grid grid-cols-2 gap-2">
            {SPLIT_MODES.map(item => (
              <button
                key={item}
                type="button"
                data-testid={`red-packet-split-${item}`}
                onClick={() => setDistribution(item)}
                className={`rounded-xl border px-3 py-2 text-caption font-semibold transition-colors ${
                  distribution === item
                    ? 'border-accent-primary bg-accent-tint text-accent-tint-ink'
                    : 'border-hairline bg-page text-ink'
                }`}
              >
                {t(item === 'equal' ? 'redPacketsSplitEqual' : 'redPacketsSplitLucky')}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-col gap-1">
          <span className="text-caption-heading font-semibold text-muted">{t('redPacketsExpiryLabel')}</span>
          <div className="grid grid-cols-3 gap-2">
            {EXPIRY_OPTIONS.map(hours => (
              <button
                key={hours}
                type="button"
                data-testid={`red-packet-expiry-${hours}h`}
                onClick={() => setExpiryHours(hours)}
                className={`rounded-xl border px-3 py-2 text-caption font-semibold transition-colors ${
                  expiryHours === hours
                    ? 'border-accent-primary bg-accent-tint text-accent-tint-ink'
                    : 'border-hairline bg-page text-ink'
                }`}
              >
                {t('redPacketsExpiryHours', { hours })}
              </button>
            ))}
          </div>
        </div>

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
            className="rounded-xl border border-hairline bg-page px-3 py-2.5 text-body-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent-primary"
          />
        </label>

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
              sameSpendingLimitIdentity(account.publicKey, params.accountId)
            ) {
              void submitPacket(params, authorization);
            }
          }}
        />
      )}

      <ShareRedPacketSheet
        open={shareModal.open}
        onOpenChange={open => {
          setShareModal(prev => ({ ...prev, open }));
          if (!open) navigate('/red-packets');
        }}
        packId={shareModal.packId}
        shareUrls={shareModal.urls}
        mode={shareModal.mode}
        amount={shareModal.amount}
        slotAmounts={shareModal.slotAmounts}
        decimals={shareModal.decimals}
        symbol={shareModal.symbol}
        memo={shareModal.memo || undefined}
        slotCount={shareModal.slotCount}
      />
    </SubPageLayout>
  );
};
