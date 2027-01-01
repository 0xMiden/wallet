import React, { FC, useCallback, useEffect, useRef, useState } from 'react';

import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import useNativeFeeFaucetId from 'app/hooks/useNativeFeeFaucetId';
import { useNetworkFeeEstimate } from 'app/hooks/useNetworkFeeEstimate';
import useVerificationBaseFee from 'app/hooks/useVerificationBaseFee';
import { Icon, IconName } from 'app/icons/v2';
import { Button, ButtonVariant } from 'components/Button';
import { FlowLayout } from 'components/flow/FlowLayout';
import { NetworkModeBanner } from 'components/NetworkModeBanner';
import { SpendingLimitChallenge, type SpendingLimitChallengeProps } from 'components/SpendingLimitChallenge';
import { DetailCard, DetailRow } from 'components/ui/DetailCard';
import { ErrorLine } from 'components/ui/ErrorLine';
import { Spinner } from 'components/ui/Spinner';
import { TextField } from 'components/ui/TextField';
import { formatAmountDisplay } from 'lib/i18n/amount-display';
import { compareAccountIds } from 'lib/miden/activity/utils';
import type { IConsumedAssetTotal } from 'lib/miden/db/types';
import { FEE_RESERVE_MULTIPLE } from 'lib/miden/fees/spendable';
import { useAccount, useAllBalances, useAllTokensBaseMetadata } from 'lib/miden/front';
import { useMidenContext } from 'lib/miden/front/client';
import { getMidenNameConfig, MIDEN_NAME_PAYMENT_METADATA } from 'lib/miden/name/config';
import { formatMidenName, type MidenLabelError, MIDEN_NAME_SUFFIX } from 'lib/miden/name/encoding';
import { MidenNameRegistryMismatchError } from 'lib/miden/name/errors';
import { assertRegistrationPreconditions } from 'lib/miden/name/guard';
import { buildRegisterNameRequest, registerNameRowAccounts, type RegisterNameRequest } from 'lib/miden/name/note';
import { getMidenNameScope } from 'lib/miden/name/scope';
import {
  isSpendingLimitPriceUnavailable,
  type SpendingLimitAuthorization,
  spendingLimitAssessmentFromError
} from 'lib/miden/spending-limits/types';
import { initiateRegisterNameTransaction } from 'lib/miden/transaction/initiate';
import { ensureSdkWasmReady } from 'lib/miden-chain/constants';
import { hapticMedium } from 'lib/mobile/haptics';
import { isDelegateProofEnabled } from 'lib/settings/helpers';
import { useWalletStore } from 'lib/store';
import type { MidenNameRegistrationClaimFailure } from 'lib/telemetry/ui-producer-diagnostics';
import { HistoryAction, navigate } from 'lib/woozie';
import { truncateAddress } from 'utils/string';

import { startMidenNameProcessing } from './processing';
import { type MidenNameQuoteState, useMidenNameQuote } from './useMidenNameQuote';

/** A built register request and the quote that it pays. One per tap on the CTA. */
interface PendingRegistration {
  accountId: string;
  scope: string;
  label: string;
  priceBaseUnits: bigint;
  networkFeeBaseUnits: bigint;
  request: RegisterNameRequest;
  spends: IConsumedAssetTotal[];
}

type ChallengeState = Pick<SpendingLimitChallengeProps, 'assessment' | 'spends' | 'unpriced'>;

/** Longest name length that has its own price. Longer names pay the 5+ price. */
const PRICE_TIER_CAP = 5;

function formatMiden(amount: bigint): string {
  return `${formatAmountDisplay(amount, { decimals: MIDEN_NAME_PAYMENT_METADATA.decimals, formatting: 'exact' })} ${MIDEN_NAME_PAYMENT_METADATA.symbol}`;
}

function invalidKeyOf(reason: MidenLabelError): string {
  switch (reason) {
    case 'empty':
      return 'midenNameInvalidEmpty';
    case 'too-long':
      return 'midenNameInvalidTooLong';
    case 'invalid-chars':
      return 'midenNameInvalidChars';
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : '';
}

/** One balance row, as far as the claim gate reads it. Decimals and symbol may be absent. */
interface ClaimBalanceRow {
  tokenId: string;
  balance: number;
  balanceBaseUnits?: string;
  metadata: { decimals?: number; symbol?: string };
}

/**
 * Facts for the queue-time balance gate. Written on every render and read from
 * the ref, so a tap that is already in flight sees the latest rows.
 */
interface ClaimBalanceFacts {
  rows: readonly ClaimBalanceRow[] | undefined;
  balancesLoading: boolean;
  accountId: string;
  scope: string;
  paymentFaucetId: string | undefined;
  nativeFaucetId: string | null;
  baseFee: number | null;
  shownQuote?: { priceBaseUnits: bigint; networkFeeBaseUnits: bigint };
}

type ClaimFunding =
  | { kind: 'unknown' }
  | { kind: 'short-payment' }
  | { kind: 'short-native'; symbol: string | undefined }
  | { kind: 'covered' };

function feeReserveOf(baseFee: number | null): bigint {
  return baseFee !== null && baseFee > 0 ? BigInt(Math.round(baseFee * FEE_RESERVE_MULTIPLE)) : 0n;
}

function balanceRow(rows: readonly ClaimBalanceRow[] | undefined, faucetId: string): ClaimBalanceRow | undefined {
  return rows?.find(row => compareAccountIds(row.tokenId, faucetId));
}

/**
 * Base units on hand, when that read can be trusted.
 * While balances are loading, a missing row or the zero placeholder is unknown,
 * even when the placeholder carries base units. A positive balance stays known.
 * A finished read with no row is zero. Base units win over the display balance.
 * `displayDecimals` is the payment token's scale, or the native row's own.
 */
function knownBaseUnits(
  rows: readonly ClaimBalanceRow[] | undefined,
  balancesLoading: boolean,
  faucetId: string | undefined | null,
  displayDecimals: number | undefined
): bigint | undefined {
  if (!faucetId) return undefined;
  const row = balanceRow(rows, faucetId);
  if (!row) return balancesLoading ? undefined : 0n;
  // The placeholder zero row before the first read is not a known balance.
  if (balancesLoading && row.balance === 0) return undefined;
  if (row.balanceBaseUnits !== undefined) return BigInt(row.balanceBaseUnits);
  if (displayDecimals === undefined) return undefined;
  return BigInt(Math.round(row.balance * 10 ** displayDecimals));
}

function nonEmptySymbol(symbol: string | undefined): string | undefined {
  return symbol !== undefined && symbol.length > 0 ? symbol : undefined;
}

/**
 * A claim needs every asset it spends to be known and sufficient.
 * The same faucet pays the price and the native fee together. Two faucets are
 * judged apart: the payment row against the price, the native row against the
 * sponsorship fee plus the verification reserve.
 */
function claimFunding(
  facts: Pick<ClaimBalanceFacts, 'rows' | 'balancesLoading' | 'paymentFaucetId' | 'nativeFaucetId' | 'baseFee'>,
  price: bigint,
  networkFee: bigint
): ClaimFunding {
  const reserve = feeReserveOf(facts.baseFee);
  const sameAsset = compareAccountIds(facts.paymentFaucetId ?? '', facts.nativeFaucetId ?? '');
  const payment = knownBaseUnits(
    facts.rows,
    facts.balancesLoading,
    facts.paymentFaucetId,
    MIDEN_NAME_PAYMENT_METADATA.decimals
  );
  if (payment === undefined) return { kind: 'unknown' };
  if (sameAsset) {
    return payment < price + networkFee + reserve ? { kind: 'short-payment' } : { kind: 'covered' };
  }
  const nativeRow = facts.nativeFaucetId ? balanceRow(facts.rows, facts.nativeFaucetId) : undefined;
  const native = knownBaseUnits(facts.rows, facts.balancesLoading, facts.nativeFaucetId, nativeRow?.metadata.decimals);
  if (native === undefined) return { kind: 'unknown' };
  if (payment < price) return { kind: 'short-payment' };
  if (native < networkFee + reserve) {
    return { kind: 'short-native', symbol: nonEmptySymbol(nativeRow?.metadata.symbol) };
  }
  return { kind: 'covered' };
}

function claimShortfall(
  funding: ClaimFunding | undefined
): { key: 'notEnoughCurrencyFunds'; currency: string } | { key: 'notEnoughFunds' } | undefined {
  if (funding?.kind === 'short-payment') {
    return { key: 'notEnoughCurrencyFunds', currency: MIDEN_NAME_PAYMENT_METADATA.symbol };
  }
  if (funding?.kind === 'short-native') {
    return funding.symbol ? { key: 'notEnoughCurrencyFunds', currency: funding.symbol } : { key: 'notEnoughFunds' };
  }
  return undefined;
}

function uncoveredFundingMessage(funding: Exclude<ClaimFunding, { kind: 'covered' }>, t: TFunction): string {
  const shortfall = claimShortfall(funding);
  if (shortfall === undefined) return t('tokenDetailBalanceUnavailable');
  return shortfall.key === 'notEnoughFunds'
    ? t('notEnoughFunds')
    : t('notEnoughCurrencyFunds', { currency: shortfall.currency });
}

/**
 * The claim form of a Miden Name: the user types a label, the screen reads its
 * price and availability, and the CTA queues a `register-name` transaction.
 * On success the status page REPLACES this form in the history.
 */
export const MidenNameClaim: FC = () => {
  const { t } = useTranslation();
  const account = useAccount();
  const { signTransaction } = useMidenContext();
  const goBack = useBackWithFallback('/receive');

  const [input, setInput] = useState('');
  const quoteState = useMidenNameQuote(input);
  const { label, quote, recheck } = quoteState;

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<{
    message: string;
    failure: MidenNameRegistrationClaimFailure;
  }>();
  const [challenge, setChallenge] = useState<ChallengeState>();
  const [wasmReady, setWasmReady] = useState(false);

  useEffect(() => {
    let active = true;
    void ensureSdkWasmReady().then(
      () => {
        if (active) setWasmReady(true);
      },
      () => undefined
    );
    return () => {
      active = false;
    };
  }, []);
  // The request of the last tap. A spending-limit re-submit uses this SAME
  // object: its serial number and fee salt are random and must not change.
  const pendingRef = useRef<PendingRegistration | null>(null);

  const assessSpendingLimit = useWalletStore(state => state.assessSpendingLimit);
  const readSpendingLimit = useWalletStore(state => state.readSpendingLimit);

  const nativeFaucetId = useNativeFeeFaucetId();
  const paymentFaucetId = getMidenNameConfig()?.paymentFaucetIdHex;
  const allTokensBaseMetadata = useAllTokensBaseMetadata();
  const { data: balances, isLoading: balancesLoading } = useAllBalances(account.publicKey, allTokensBaseMetadata);
  const baseFee = useVerificationBaseFee();
  const txFeeLabel = useNetworkFeeEstimate();

  const feeReserve = feeReserveOf(baseFee);
  const quoteForLabel = quote && quote.label === label ? quote : undefined;
  const shownQuote = quoteState.status === 'available' || quoteState.status === 'checking' ? quote : undefined;
  const activePaymentFaucetId = wasmReady ? paymentFaucetId : undefined;
  const activeNativeFaucetId = wasmReady ? nativeFaucetId : null;
  const sameFeeAsset = Boolean(
    activePaymentFaucetId && activeNativeFaucetId && compareAccountIds(activePaymentFaucetId, activeNativeFaucetId)
  );
  const total =
    shownQuote && sameFeeAsset ? shownQuote.priceBaseUnits + shownQuote.networkFeeBaseUnits + feeReserve : undefined;
  const paymentBalance = knownBaseUnits(
    balances,
    balancesLoading,
    paymentFaucetId,
    MIDEN_NAME_PAYMENT_METADATA.decimals
  );
  const funding =
    shownQuote === undefined
      ? undefined
      : claimFunding(
          {
            rows: balances,
            balancesLoading,
            paymentFaucetId: activePaymentFaucetId,
            nativeFaucetId: activeNativeFaucetId,
            baseFee
          },
          shownQuote.priceBaseUnits,
          shownQuote.networkFeeBaseUnits
        );
  const shortfall = claimShortfall(funding);
  const feeAsset = activeNativeFaucetId
    ? balances?.find(balance => compareAccountIds(balance.tokenId, activeNativeFaucetId))
    : undefined;
  const sponsorshipFee = shownQuote?.networkFeeBaseUnits;
  const sponsorshipFeeLabel =
    sponsorshipFee !== undefined && feeAsset?.metadata.decimals !== undefined && feeAsset.metadata.symbol
      ? `${formatAmountDisplay(sponsorshipFee, { decimals: feeAsset.metadata.decimals, rounding: 'up' })} ${feeAsset.metadata.symbol}`
      : undefined;
  const canClaim = quoteState.status === 'available' && quoteForLabel !== undefined && funding?.kind === 'covered';
  // The queue reads this ref. A challenge or a spending check can still be in
  // flight when these rows change, and that tap closed over the earlier ones.
  const claimFactsRef = useRef<ClaimBalanceFacts | null>(null);
  claimFactsRef.current = {
    rows: balances,
    balancesLoading,
    accountId: account.publicKey,
    scope: getMidenNameScope(),
    paymentFaucetId,
    nativeFaucetId,
    baseFee,
    shownQuote:
      shownQuote === undefined
        ? undefined
        : { priceBaseUnits: shownQuote.priceBaseUnits, networkFeeBaseUnits: shownQuote.networkFeeBaseUnits }
  };

  // Close the challenge when the account changes while it is open. The backend
  // checks the authorization again when it redeems it.
  useEffect(() => {
    if (challenge === undefined) return;
    const accountId = challenge.assessment?.accountId ?? challenge.unpriced?.accountId;
    if (accountId !== account.publicKey) setChallenge(undefined);
  }, [account.publicKey, challenge]);

  const openUnpricedChallenge = useCallback(
    async (pending: PendingRegistration): Promise<boolean> => {
      const configuration = await readSpendingLimit(pending.accountId);
      if (configuration === undefined) return false;
      setChallenge({
        unpriced: { accountId: pending.accountId, spends: [...pending.spends], revision: configuration.revision }
      });
      return true;
    },
    [readSpendingLimit]
  );

  const handleUncoveredFunding = useCallback(
    (
      facts: ClaimBalanceFacts,
      priceBaseUnits: bigint,
      networkFeeBaseUnits: bigint,
      fundingResult: Exclude<ClaimFunding, { kind: 'covered' }>,
      onRecheck: () => void
    ) => {
      onRecheck();
      if (
        fundingResult.kind === 'unknown' ||
        facts.shownQuote === undefined ||
        facts.shownQuote.priceBaseUnits !== priceBaseUnits ||
        facts.shownQuote.networkFeeBaseUnits !== networkFeeBaseUnits
      ) {
        const failure: MidenNameRegistrationClaimFailure =
          fundingResult.kind === 'unknown'
            ? 'funding_unavailable'
            : fundingResult.kind === 'short-payment'
              ? 'short_payment'
              : 'short_native';
        setSubmitError({ message: uncoveredFundingMessage(fundingResult, t), failure });
      }
    },
    [t]
  );

  /** Show the error of a failed submit. Returns when the screen shows it. */
  const showSubmitError = useCallback(
    async (error: unknown, pending: PendingRegistration | null) => {
      const assessment = spendingLimitAssessmentFromError(error);
      if (assessment !== undefined && pending) {
        if (assessment.accountId === pending.accountId) setChallenge({ assessment, spends: pending.spends });
        return;
      }
      if (pending && isSpendingLimitPriceUnavailable(error)) {
        try {
          if (await openUnpricedChallenge(pending)) return;
        } catch (challengeError) {
          console.error(challengeError);
        }
      }
      switch (errorName(error)) {
        case 'MidenNameTakenError':
          quoteState.recheck();
          setSubmitError({ message: t('midenNameTaken', { name: formatMidenName(label) }), failure: 'taken' });
          return;
        case 'MidenNamePriceChangedError':
          quoteState.recheck();
          setSubmitError({ message: t('midenNamePriceChanged'), failure: 'price_changed' });
          return;
        case 'MidenNameScriptNotAllowedError':
          setSubmitError({ message: t('midenNameRegistryUnavailable'), failure: 'script_not_allowed' });
          return;
        case 'MidenNameRegistryMismatchError':
          quoteState.recheck();
          setSubmitError({ message: t('midenNameRegistryUnavailable'), failure: 'registry_mismatch' });
          return;
        default:
          console.error('[miden-name] claim failed', error);
          setSubmitError({
            message: error instanceof Error ? error.message : String(error),
            failure: 'unexpected'
          });
      }
    },
    [label, openUnpricedChallenge, quoteState, t]
  );

  const queueRegistration = useCallback(
    async (pending: PendingRegistration, authorization?: SpendingLimitAuthorization) => {
      const facts = claimFactsRef.current;
      if (facts === null) {
        recheck();
        setSubmitError({ message: t('tokenDetailBalanceUnavailable'), failure: 'funding_unavailable' });
        return;
      }
      if (facts.accountId !== pending.accountId) return;
      if (facts.scope !== pending.scope || getMidenNameScope() !== pending.scope) {
        throw new MidenNameRegistryMismatchError('the deployment changed after the quote');
      }
      const currentFunding = claimFunding(facts, pending.priceBaseUnits, pending.networkFeeBaseUnits);
      if (currentFunding.kind !== 'covered') {
        handleUncoveredFunding(facts, pending.priceBaseUnits, pending.networkFeeBaseUnits, currentFunding, recheck);
        return;
      }
      const txId = await initiateRegisterNameTransaction({
        accountId: pending.accountId,
        label: pending.label,
        priceBaseUnits: pending.priceBaseUnits,
        networkFeeBaseUnits: pending.networkFeeBaseUnits,
        request: pending.request,
        delegateTransaction: isDelegateProofEnabled(),
        spendingLimitAuthorization: authorization
      });
      startMidenNameProcessing(signTransaction);
      navigate(`/miden-name/status/${encodeURIComponent(txId)}`, HistoryAction.Replace);
    },
    [handleUncoveredFunding, recheck, signTransaction, t]
  );

  const handleClaim = async () => {
    hapticMedium();
    if (isSubmitting || !canClaim || !quoteForLabel) return;
    setIsSubmitting(true);
    setSubmitError(undefined);
    pendingRef.current = null;
    try {
      const scope = getMidenNameScope();
      const fresh = await assertRegistrationPreconditions(label, quoteForLabel.priceBaseUnits);
      const facts = claimFactsRef.current;
      if (facts === null || facts.accountId !== account.publicKey) return;
      if (getMidenNameScope() !== scope || facts.scope !== scope) {
        throw new MidenNameRegistryMismatchError('the deployment changed after the quote');
      }
      const freshFunding = claimFunding(facts, fresh.priceBaseUnits, fresh.networkFeeBaseUnits);
      if (freshFunding.kind !== 'covered') {
        handleUncoveredFunding(facts, fresh.priceBaseUnits, fresh.networkFeeBaseUnits, freshFunding, recheck);
        return;
      }
      const request = await buildRegisterNameRequest({
        senderAccountId: account.publicKey,
        label,
        priceBaseUnits: fresh.priceBaseUnits
      });
      const pending: PendingRegistration = {
        accountId: account.publicKey,
        scope,
        label,
        priceBaseUnits: fresh.priceBaseUnits,
        networkFeeBaseUnits: fresh.networkFeeBaseUnits,
        request,
        spends: [{ faucetId: registerNameRowAccounts().paymentFaucetId, amount: fresh.priceBaseUnits }]
      };
      pendingRef.current = pending;
      // Same pre-check as the earn deposit: a breach opens the challenge before the queue refuses.
      const assessment = await assessSpendingLimit(pending.accountId, pending.spends);
      if (assessment?.breach !== undefined) {
        if (assessment.accountId === pending.accountId) setChallenge({ assessment, spends: pending.spends });
        return;
      }
      await queueRegistration(pending);
    } catch (error) {
      await showSubmitError(error, pendingRef.current);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleChallengeResult = async (authorization: SpendingLimitAuthorization | undefined) => {
    setChallenge(undefined);
    const pending = pendingRef.current;
    if (authorization === undefined || !pending) return;
    if (authorization.accountId !== pending.accountId) return;
    setIsSubmitting(true);
    setSubmitError(undefined);
    try {
      await queueRegistration(pending, authorization);
    } catch (error) {
      await showSubmitError(error, pending);
    } finally {
      setIsSubmitting(false);
    }
  };

  const ctaTitle =
    canClaim && quoteForLabel
      ? t('midenNameClaimName', { name: formatMidenName(label), price: formatMiden(quoteForLabel.priceBaseUnits) })
      : t('midenNameClaimCta');

  const fieldError = (() => {
    switch (true) {
      case input.trim().length > 0 && label.length === 0:
        return t('midenNameInvalidEmpty');
      case quoteState.status === 'invalid' && quoteState.reason !== undefined:
        return t(invalidKeyOf(quoteState.reason ?? 'empty'));
      default:
        return undefined;
    }
  })();

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-app-bg **:font-heading" data-testid="miden-name-claim-page">
      <NetworkModeBanner />
      <FlowLayout
        title={t('midenNameClaimTitle')}
        onBack={goBack}
        footer={
          <div className="flex w-full flex-col gap-2">
            {shortfall !== undefined && (
              <p className="text-center text-caption text-negative-ink" data-testid="miden-name-insufficient">
                {shortfall.key === 'notEnoughFunds'
                  ? t('notEnoughFunds')
                  : t('notEnoughCurrencyFunds', { currency: shortfall.currency })}
              </p>
            )}
            <ErrorLine
              className="text-center"
              errorId="raw_miden_name_registration_failed"
              errorDiagnostics={
                submitError
                  ? {
                      kind: 'miden_name_registration_claim',
                      midenNameRegistrationProducer: 'claim',
                      midenNameRegistrationFailure: submitError.failure
                    }
                  : undefined
              }
              data-testid="miden-name-error"
            >
              {submitError?.message}
            </ErrorLine>
            <Button
              data-testid="miden-name-claim-cta"
              title={ctaTitle}
              variant={ButtonVariant.Primary}
              onClick={handleClaim}
              isLoading={isSubmitting}
              disabled={isSubmitting || !canClaim}
              className="w-full max-w-none"
            />
          </div>
        }
      >
        <div className="flex flex-col gap-4 pb-4">
          <TextField
            value={input}
            onChange={event => setInput(event.target.value)}
            placeholder={t('midenNameSearchPlaceholder')}
            aria-label={t('midenNameClaimTitle')}
            autoFocus
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="done"
            hint={t('midenNameRules')}
            error={fieldError}
            errorId="raw_miden_name_invalid_label"
            trailing={<span className="text-body text-muted">{MIDEN_NAME_SUFFIX}</span>}
            data-testid="miden-name-input"
            errorTestId="miden-name-input-error"
          />

          <AvailabilityLine state={quoteState} />

          {shownQuote && (
            <DetailCard face="heading">
              <DetailRow
                label={t('midenNamePrice', {
                  length:
                    shownQuote.label.length >= PRICE_TIER_CAP ? `${PRICE_TIER_CAP}+` : String(shownQuote.label.length)
                })}
                token={activePaymentFaucetId ? { faucetId: activePaymentFaucetId } : undefined}
                data-testid="miden-name-price"
              >
                {formatMiden(shownQuote.priceBaseUnits)}
              </DetailRow>
              {(sameFeeAsset || sponsorshipFeeLabel) && (
                <DetailRow
                  label={t('midenNameNetworkFee')}
                  token={{ faucetId: sameFeeAsset ? activePaymentFaucetId : (activeNativeFaucetId ?? undefined) }}
                  data-testid="miden-name-network-fee"
                >
                  {sameFeeAsset ? formatMiden(shownQuote.networkFeeBaseUnits) : sponsorshipFeeLabel}
                </DetailRow>
              )}
              {txFeeLabel && (
                <DetailRow
                  label={t('midenNameTxFee')}
                  token={activeNativeFaucetId ? { faucetId: activeNativeFaucetId } : undefined}
                  data-testid="miden-name-tx-fee"
                >
                  {txFeeLabel}
                </DetailRow>
              )}
              {total !== undefined && (
                <DetailRow
                  label={t('midenNameTotal')}
                  token={{ faucetId: activePaymentFaucetId }}
                  data-testid="miden-name-total"
                >
                  {formatMiden(total)}
                </DetailRow>
              )}
              <DetailRow
                label={t('midenNameGoesTo')}
                sub={truncateAddress(account.publicKey, false, 10, 6)}
                data-testid="miden-name-goes-to"
              >
                {account.name}
              </DetailRow>
              {total !== undefined && paymentBalance !== undefined && paymentBalance >= total && (
                <DetailRow
                  label={t('midenNameBalanceAfter')}
                  token={{ faucetId: activePaymentFaucetId }}
                  data-testid="miden-name-balance-after"
                >
                  {formatMiden(paymentBalance - total)}
                </DetailRow>
              )}
            </DetailCard>
          )}

          <p className="text-body-sm text-muted">{t('midenNamePermanentNote')}</p>
        </div>
      </FlowLayout>
      {challenge !== undefined && (
        <SpendingLimitChallenge
          assessment={challenge.assessment}
          spends={challenge.spends}
          unpriced={challenge.unpriced}
          onResult={handleChallengeResult}
        />
      )}
    </div>
  );
};

const AvailabilityLine: FC<{ state: MidenNameQuoteState }> = ({ state }) => {
  const { t } = useTranslation();
  const name = formatMidenName(state.label);

  const content = (() => {
    switch (state.status) {
      case 'checking':
        return (
          <span className="flex items-center gap-2 text-muted">
            <Spinner size="sm" />
            {t('midenNameChecking')}
          </span>
        );
      case 'available':
        return (
          <span className="flex items-center gap-2 text-positive-ink">
            <Icon name={IconName.CheckboxCircleFill} size="xs" fill="currentColor" />
            {t('midenNameAvailable', { name })}
          </span>
        );
      case 'taken':
        return <span className="text-negative-ink">{t('midenNameTaken', { name })}</span>;
      case 'unsupported':
        return <span className="text-negative-ink">{t('midenNameRegistryUnavailable')}</span>;
      case 'error':
        return <span className="text-negative-ink">{t('midenNameServiceUnavailable')}</span>;
      default:
        return null;
    }
  })();

  return (
    <div role="status" aria-live="polite" className="min-h-5 text-body-sm" data-testid="miden-name-availability">
      {content}
    </div>
  );
};

export default MidenNameClaim;
