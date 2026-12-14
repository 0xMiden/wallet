import React, { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import classNames from 'clsx';
import { useTranslation } from 'react-i18next';
import { Area, AreaChart, ReferenceLine, XAxis, YAxis } from 'recharts';

import { formatNetworkFeeEstimate, useNetworkFeeEstimateDetails } from 'app/hooks/useNetworkFeeEstimate';
import { formatMoneyAmount } from 'app/templates/history/transactionUtils';
import { amountCaptionClassName, amountFigureClassName } from 'components/AmountInput';
import { Button, ButtonVariant } from 'components/Button';
import { NetworkModeBanner } from 'components/NetworkModeBanner';
import { SpendingLimitChallenge, type SpendingLimitChallengeProps } from 'components/SpendingLimitChallenge';
import { TokenUsdValue } from 'components/TokenUsdValue';
import { Card } from 'components/ui/Card';
import { DetailCard, DetailRow } from 'components/ui/DetailCard';
import { Notice } from 'components/ui/Notice';
import { Spinner } from 'components/ui/Spinner';
import { TokenAmount } from 'components/ui/TokenAmount';
import { confirmSensitiveAction } from 'lib/biometric';
import {
  type EarnDepositReview as EarnDepositQuote,
  EarnDepositReviewChangedError,
  earnCollateralFaucetId,
  earnMarketForVault,
  earnVaultTakesDeposits,
  openEarnPosition,
  quoteEarnDeposit
} from 'lib/epoch';
import { formatUsdDisplay } from 'lib/i18n/amount-display';
import { amountExceedsTokenDecimals, stringToBigInt } from 'lib/i18n/numbers';
import { probeHardwareProtector } from 'lib/miden/back/protector-probe';
import { useAccount } from 'lib/miden/front';
import { useMidenContext } from 'lib/miden/front/client';
import { zustandProvider } from 'lib/miden/front/guardian-sync';
import {
  isSpendingLimitPriceUnavailable,
  type SpendingLimitAuthorization,
  spendingLimitAssessmentFromError
} from 'lib/miden/spending-limits/types';
import { normalizedFaucetId } from 'lib/miden/swap/faucet-ids';
import { useMobileBackHandler } from 'lib/mobile/useMobileBackHandler';
import { isAbortError, throwIfAborted } from 'lib/shared/abort';
import { useWalletStore } from 'lib/store';
import { classifyError } from 'lib/telemetry';
import { enterRouteFlow, reportRouteFlowStep, settleRouteFlow } from 'lib/telemetry/route-flow';
import { UserErrorId } from 'lib/telemetry/user-visible-error-contract';
import { CHART_DOT_RING, CHART_POSITIVE, CHART_RULE, ChartContainer } from 'lib/ui/charts';
import { goBack, navigate, Redirect, useLocation } from 'lib/woozie';

import {
  EarnAmountUnit,
  EarnAssetMark,
  EarnHero,
  EarnSubjectSubtitle,
  earnSubjectTitle,
  EarnVaultClosedNotice
} from './components';
import { EARN_PLACEHOLDER, placeholderVault } from './earn-mapping';
import { EarnCollateralNotice } from './EarnCollateralNotice';
import { EarnLoadError } from './EarnLoadError';
import { EarnLoading } from './EarnLoading';
import { EarnPageLayout } from './EarnPageLayout';
import { ChartDotProps, EarnVault } from './types';
import { useEarnCollateralState } from './useEarnCollateral';
import { earnItemLoadState, useEarnPositions } from './useEarnPositions';

// Fractions of a year for the projection columns; rewards = amount × APY × fraction.
const projectionPeriods = [
  { labelKey: 'earnProjection1Month', yearFraction: 1 / 12 },
  { labelKey: 'earnProjection6Months', yearFraction: 1 / 2 },
  { labelKey: 'earnProjection1Year', yearFraction: 1 }
];

const parseAmount = (value: string): number => Number(value.replace(/,/g, '')) || 0;

/** A token bridged to Miden ("USDCx") and its source token ("USDC") have the same value. */
const sameValueToken = (a: string, b: string) =>
  a.toUpperCase().replace(/X$/, '') === b.toUpperCase().replace(/X$/, '');

/** The quote's route fee in the underlying token's base units, only when the collateral and the credit can be compared. */
function earnDepositRouteFee(
  amount: bigint,
  collateral: { symbol: string; decimals: number },
  underlyingSymbol: string,
  quote: EarnDepositQuote
): bigint | undefined {
  if (!sameValueToken(collateral.symbol, underlyingSymbol)) return undefined;
  const shift = quote.outputDecimals - collateral.decimals;
  const deposited = shift >= 0 ? amount * 10n ** BigInt(shift) : amount / 10n ** BigInt(-shift);
  const fee = deposited - BigInt(quote.expectedAtomic);
  return fee > 0n ? fee : 0n;
}

/** The deposit quote, with its error key. The quote is asked again when it expires or when `refresh` changes. */
function useEarnDepositQuote(args: {
  amount: bigint | undefined;
  collateral: ReturnType<typeof useEarnCollateralState>['collateral'];
  collateralMatches: boolean;
  vault: EarnVault | undefined;
  evmAddress: string | undefined;
  senderPublicKey: string;
  refresh: number;
  paused: boolean;
  onQuoteError?: () => void;
}) {
  const { amount, collateral, collateralMatches, vault, evmAddress, senderPublicKey, refresh, paused, onQuoteError } =
    args;
  const vaultInfo = vault?.info;
  const [quoteState, setQuoteState] = useState<{
    key: string;
    quote?: EarnDepositQuote;
    error?: UserErrorId;
  }>();
  const [expired, setExpired] = useState(0);
  const target =
    amount !== undefined &&
    amount > 0n &&
    collateral !== null &&
    collateralMatches &&
    vaultInfo !== undefined &&
    earnVaultTakesDeposits(vaultInfo) &&
    evmAddress
      ? {
          amount,
          collateral,
          market: earnMarketForVault(vaultInfo),
          outputDecimals: vaultInfo.underlying.decimals,
          evmAddress,
          senderPublicKey
        }
      : undefined;
  // Every read rebuilds the collateral and the vault, so the quote follows only the values it is asked for.
  const targetKey =
    target &&
    JSON.stringify([
      target.amount.toString(),
      target.collateral.faucetId,
      target.collateral.decimals,
      target.market,
      target.outputDecimals,
      target.evmAddress,
      target.senderPublicKey
    ]);
  const targetRef = useRef(target);
  targetRef.current = target;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const quoteStateRef = useRef(quoteState);
  quoteStateRef.current = quoteState;
  const onQuoteErrorRef = useRef(onQuoteError);
  onQuoteErrorRef.current = onQuoteError;
  const canQuote = targetKey !== undefined;
  // A quote that only expired keeps the same requestKey, so it stays on screen until its successor lands.
  const requestKey = `${targetKey}|${refresh}`;
  useEffect(() => {
    let active = true;
    const current = targetRef.current;
    if (!current) {
      setQuoteState(undefined);
      return;
    }
    const controller = new AbortController();
    setQuoteState(prev => (prev?.key === requestKey ? prev : undefined));
    const isFrozenExpiry = () =>
      pausedRef.current && quoteStateRef.current?.key === requestKey && quoteStateRef.current.quote !== undefined;
    quoteEarnDeposit(current, controller.signal)
      .then(next => {
        if (!active || isFrozenExpiry()) return;
        setQuoteState({ key: requestKey, quote: next });
      })
      .catch((error: unknown) => {
        if (!active || controller.signal.aborted || isAbortError(error)) return;
        console.warn('[earn] deposit quote failed', error);
        if (isFrozenExpiry()) return;
        setQuoteState({ key: requestKey, error: 'earnDepositQuoteUnavailable' });
        onQuoteErrorRef.current?.();
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [requestKey, expired]);
  const current = quoteState?.key === requestKey ? quoteState : undefined;
  const quote = current?.quote;
  const quoteError = current?.error;
  useEffect(() => {
    if (!quote || paused) return;
    // An old quote is asked again while the review is idle, so the credit on the screen stays current.
    const timer = setTimeout(() => setExpired(n => n + 1), Math.max(0, quote.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [quote, paused]);
  return { quote, quoteError, quotePending: canQuote && !quote && !quoteError, canQuote, targetKey };
}

interface EarnDepositReviewProps {
  vaultId: string;
}

interface ReviewSnapshot {
  reviewedQuote: EarnDepositQuote;
  amountBaseUnits: bigint;
  collateral: NonNullable<ReturnType<typeof useEarnCollateralState>['collateral']>;
  faucetId: string;
  market: ReturnType<typeof earnMarketForVault>;
  protocol: NonNullable<EarnVault['info']>['listing']['protocol'];
  senderPublicKey: string;
  evmAddress: string;
  targetKey: string;
}

interface ReviewAttempt {
  controller: AbortController;
  rowCommitting: boolean;
  rowCommitted: boolean;
}

type ChallengeState = Pick<SpendingLimitChallengeProps, 'assessment' | 'spends' | 'unpriced'> & {
  snapshot: ReviewSnapshot;
};

const EarnDepositReview: FC<EarnDepositReviewProps> = ({ vaultId }) => {
  const { search } = useLocation();
  const amount = useMemo(() => new URLSearchParams(search).get('amount') ?? '0', [search]);
  const amountValue = parseAmount(amount);
  const { vaults, vaultsPending, isLoading, isRefreshing, loadError, refetch } = useEarnPositions();
  const found = useMemo(() => vaults.find(item => item.id === vaultId), [vaults, vaultId]);
  const vault = useMemo(() => found ?? placeholderVault(), [found]);
  // The vaults come from the derivation's catalogue, which can settle after the positions read.
  const { loadFailed, pending } = earnItemLoadState(found, { isLoading: isLoading || vaultsPending, error: loadError });

  const { t } = useTranslation();
  const account = useAccount();
  const { signTransaction } = useMidenContext();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const mountedRef = useRef(false);
  const activeAttemptRef = useRef<ReviewAttempt | null>(null);
  const [submitError, setSubmitError] = useState<{
    message: string;
    id: UserErrorId;
    origin?: 'preflight' | 'open_position';
  } | null>(null);
  const [spendingLimitChallenge, setSpendingLimitChallenge] = useState<ChallengeState>();
  const spendingLimitChallengeRef = useRef(spendingLimitChallenge);
  spendingLimitChallengeRef.current = spendingLimitChallenge;
  const assessSpendingLimit = useWalletStore(state => state.assessSpendingLimit);
  const readSpendingLimit = useWalletStore(state => state.readSpendingLimit);
  // Testnet uses discovered native USDCx (an E2E fixture override first); missing metadata blocks deposits.
  const earnCollateral = useEarnCollateralState();
  const { collateral } = earnCollateral;
  const depositSymbol = collateral?.symbol ?? '';
  // Bound to the faucet the amount step reviewed: a link that names none, or another, never deposits.
  const reviewedFaucet = new URLSearchParams(search).get('collateral');
  const collateralMatches =
    collateral !== null &&
    !!reviewedFaucet &&
    normalizedFaucetId(reviewedFaucet) === normalizedFaucetId(collateral.faucetId);
  const collateralReason =
    earnCollateral.state !== 'resolved' ? earnCollateral.state : collateralMatches ? null : 'mismatch';
  const collateralDecimals = collateral?.decimals;
  const amountBaseUnits = useMemo(() => {
    if (collateralDecimals === undefined) return undefined;
    try {
      const typed = amount.replace(/,/g, '');
      // The review URL is not bound to what the amount step allowed; finer than the scale would be cut, not refused.
      if (amountExceedsTokenDecimals(typed, collateralDecimals)) return undefined;
      return stringToBigInt(typed, collateralDecimals);
    } catch {
      return undefined;
    }
  }, [amount, collateralDecimals]);
  const faucetId = collateral ? earnCollateralFaucetId(collateral) : '';
  const [quoteRefresh, setQuoteRefresh] = useState(0);
  const { quote, quoteError, quotePending, canQuote, targetKey } = useEarnDepositQuote({
    amount: amountBaseUnits,
    collateral,
    collateralMatches,
    vault: found,
    evmAddress: account.evmAddress,
    senderPublicKey: account.publicKey,
    refresh: quoteRefresh,
    paused: isSubmitting || spendingLimitChallenge !== undefined,
    onQuoteError: () => setSubmitError(null)
  });
  const liveContextRef = useRef({
    account,
    amountBaseUnits,
    collateral,
    collateralMatches,
    found,
    targetKey,
    quote
  });
  liveContextRef.current = {
    account,
    amountBaseUnits,
    collateral,
    collateralMatches,
    found,
    targetKey,
    quote
  };

  const cancelActiveAttempt = useCallback(() => {
    const active = activeAttemptRef.current;
    if (!active || active.rowCommitted || active.rowCommitting) return;
    activeAttemptRef.current = null;
    active.controller.abort();
    submittingRef.current = false;
    if (mountedRef.current) {
      setIsSubmitting(false);
    }
  }, []);

  const isAttemptActive = (attempt: { controller: AbortController; rowCommitted: boolean }): boolean =>
    mountedRef.current &&
    activeAttemptRef.current === attempt &&
    !attempt.controller.signal.aborted &&
    !attempt.rowCommitted;

  const beginAttempt = (): ReviewAttempt => {
    const attempt: ReviewAttempt = {
      controller: new AbortController(),
      rowCommitting: false,
      rowCommitted: false
    };
    activeAttemptRef.current = attempt;
    submittingRef.current = true;
    setIsSubmitting(true);
    setSubmitError(null);
    return attempt;
  };

  const finishAttempt = (attempt: { controller: AbortController; rowCommitted: boolean }) => {
    if (activeAttemptRef.current !== attempt) return;
    activeAttemptRef.current = null;
    submittingRef.current = false;
    if (mountedRef.current) {
      setIsSubmitting(false);
    }
  };

  // Reaching review, and owning the terminal outcome. The amount screen began
  // this flow and deliberately does not settle it on handoff, so every exit from
  // here settles: leaving is abandonment at review, and the submit below reports
  // its own outcome and clears the handle first.
  useEffect(() => {
    mountedRef.current = true;
    enterRouteFlow('earn');
    reportRouteFlowStep('earn', 'review');
    return () => {
      mountedRef.current = false;
      const rowCommitting = activeAttemptRef.current?.rowCommitting ?? false;
      cancelActiveAttempt();
      if (!rowCommitting) {
        settleRouteFlow('earn', flow => flow.cancel());
      }
    };
  }, [cancelActiveAttempt]);

  const matchesLiveIdentityAndTarget = (snapshot: ReviewSnapshot): boolean => {
    const live = liveContextRef.current;
    const liveVaultInfo = live.found?.info;
    return (
      live.account.publicKey === snapshot.senderPublicKey &&
      live.account.evmAddress === snapshot.evmAddress &&
      live.collateral !== null &&
      live.collateralMatches &&
      live.amountBaseUnits === snapshot.amountBaseUnits &&
      liveVaultInfo !== undefined &&
      earnVaultTakesDeposits(liveVaultInfo) &&
      liveVaultInfo.listing.protocol === snapshot.protocol &&
      live.targetKey === snapshot.targetKey
    );
  };

  const matchesLiveSnapshot = (snapshot: ReviewSnapshot): boolean =>
    matchesLiveIdentityAndTarget(snapshot) && liveContextRef.current.quote === snapshot.reviewedQuote;

  const abortIfSnapshotStale = (snapshot: ReviewSnapshot): boolean => {
    if (matchesLiveSnapshot(snapshot)) return false;
    if (matchesLiveIdentityAndTarget(snapshot) && liveContextRef.current.quote !== snapshot.reviewedQuote) {
      setSubmitError({ message: t('earnDepositRefresh'), id: 'earnDepositRefresh' });
    }
    return true;
  };

  // The account's spending-limit revision never crosses the intercom port - `serializeInternalError`
  // / `deserializeInternalError` (`lib/intercom/helpers.ts`) carry only `code` and, for this error, `symbol`
  // - so the unpriced challenge reads the account's current revision fresh, the same value
  // `authorizationMatches` re-reads server-side at redemption.
  const openUnpricedChallenge = async (
    snapshot: ReviewSnapshot,
    attempt: { controller: AbortController; rowCommitted: boolean }
  ): Promise<boolean> => {
    const configuration = await readSpendingLimit(snapshot.senderPublicKey);
    if (!isAttemptActive(attempt) || configuration === undefined || !matchesLiveSnapshot(snapshot)) return false;
    setSpendingLimitChallenge({
      unpriced: {
        accountId: snapshot.senderPublicKey,
        spends: [{ faucetId: snapshot.faucetId, amount: snapshot.amountBaseUnits }],
        revision: configuration.revision
      },
      snapshot
    });
    return true;
  };

  const handleAttemptError = async (
    error: unknown,
    snapshot: ReviewSnapshot,
    attempt: ReviewAttempt,
    origin: 'preflight' | 'open_position'
  ): Promise<void> => {
    if (!isAttemptActive(attempt)) return;
    if (!matchesLiveIdentityAndTarget(snapshot)) {
      if (origin === 'open_position') {
        settleRouteFlow('earn', flow => flow.fail(classifyError(error)));
      }
      return;
    }
    // `openUnpricedChallenge` reads spending-limit config and can itself throw. The outer
    // `finally` already releases `isSubmitting` either way, but without this it does so
    // silently, with no error shown for what actually failed.
    try {
      if (isSpendingLimitPriceUnavailable(error) && (await openUnpricedChallenge(snapshot, attempt))) {
        return;
      }
    } catch (challengeError) {
      console.error(challengeError);
    }
    if (!isAttemptActive(attempt)) return;
    if (origin === 'open_position') {
      settleRouteFlow('earn', flow => flow.fail(classifyError(error)));
    }
    if (!matchesLiveIdentityAndTarget(snapshot)) return;
    setSubmitError(
      error instanceof Error
        ? { message: error.message, id: 'raw_earn_deposit_submit_failed', origin }
        : { message: t('earnFailedToOpenPosition'), id: 'earnFailedToOpenPosition' }
    );
  };

  const runOpenPosition = async (
    snapshot: ReviewSnapshot,
    authorization?: SpendingLimitAuthorization,
    existingAttempt?: ReviewAttempt
  ) => {
    let attempt: ReviewAttempt | undefined = existingAttempt;
    try {
      if (!mountedRef.current || (attempt !== undefined && !isAttemptActive(attempt))) return;
      const live = liveContextRef.current;
      if (authorization !== undefined && authorization.accountId !== live.account.publicKey) {
        setSpendingLimitChallenge(undefined);
        setSubmitError({ message: t('earnFailedToOpenPosition'), id: 'earnFailedToOpenPosition' });
        return;
      }
      if (!live.account.evmAddress) {
        setSpendingLimitChallenge(undefined);
        setSubmitError({ message: t('earnNoEvmAddress'), id: 'earnNoEvmAddress' });
        return;
      }
      if (abortIfSnapshotStale(snapshot)) {
        setSpendingLimitChallenge(undefined);
        return;
      }
      const activeAttempt = attempt ?? beginAttempt();
      attempt = activeAttempt;
      // A previous attempt that failed settled its flow errored and the user is
      // still on this screen, so a retry needs a flow of its own. Otherwise the
      // second attempt reports nothing at all and a deposit that failed once and
      // then succeeded is recorded only as the failure. Same contract as
      // `enterSendFlow` and the swap retry path.
      enterRouteFlow('earn');
      reportRouteFlowStep('earn', 'submitting');
      try {
        await openEarnPosition({
          amount: snapshot.amountBaseUnits,
          collateral: snapshot.collateral,
          market: snapshot.market,
          protocol: snapshot.protocol,
          evmAddress: snapshot.evmAddress,
          senderPublicKey: snapshot.senderPublicKey,
          deps: { signTransaction, guardianProvider: zustandProvider },
          beforeCommit: () => {
            if (!isAttemptActive(activeAttempt)) {
              throwIfAborted(activeAttempt.controller.signal);
              throw new EarnDepositReviewChangedError();
            }
            if (!matchesLiveIdentityAndTarget(snapshot)) {
              throw new EarnDepositReviewChangedError();
            }
          },
          onRowCommitting: () => {
            if (activeAttemptRef.current === activeAttempt && !activeAttempt.controller.signal.aborted) {
              activeAttempt.rowCommitting = true;
            }
          },
          onRowCreated: txId => {
            if (activeAttemptRef.current !== activeAttempt || activeAttempt.controller.signal.aborted) return;
            activeAttempt.rowCommitted = true;
            activeAttempt.rowCommitting = false;
            // A position row exists, which is what "the user deposited" means
            // here. Settled before navigating, since that unmounts this screen.
            settleRouteFlow('earn', flow => flow.complete());
            if (mountedRef.current) {
              navigate(`/generating-transaction-full/${encodeURIComponent(txId)}`);
            }
          },
          spendingLimitAuthorization: authorization,
          review: snapshot.reviewedQuote,
          signal: activeAttempt.controller.signal
        });
      } catch (e) {
        if (!isAttemptActive(activeAttempt)) return;
        if (e instanceof EarnDepositReviewChangedError) {
          // Nothing was submitted. A new quote replaces the one the user reviewed, and they confirm again.
          settleRouteFlow('earn', flow => flow.fail(classifyError(e)));
          if (matchesLiveIdentityAndTarget(snapshot)) {
            setSubmitError({ message: t('earnDepositRefresh'), id: 'earnDepositRefresh' });
            setQuoteRefresh(n => n + 1);
          }
          return;
        }
        if (matchesLiveIdentityAndTarget(snapshot)) {
          const assessment = spendingLimitAssessmentFromError(e);
          // Only open a challenge when the assessment belongs to this account and reviewed quote;
          // mismatched or stale assessments settle the route flow and surface a localized error.
          if (assessment !== undefined) {
            if (assessment.accountId === snapshot.senderPublicKey && matchesLiveSnapshot(snapshot)) {
              setSpendingLimitChallenge({
                assessment,
                spends: [{ faucetId: snapshot.faucetId, amount: snapshot.amountBaseUnits }],
                snapshot
              });
              return;
            }
            settleRouteFlow('earn', flow => flow.fail(classifyError(e)));
            if (assessment.accountId === snapshot.senderPublicKey) {
              setSubmitError({ message: t('earnDepositRefresh'), id: 'earnDepositRefresh' });
              setQuoteRefresh(n => n + 1);
            } else {
              setSubmitError({ message: t('earnFailedToOpenPosition'), id: 'earnFailedToOpenPosition' });
            }
            return;
          }
        }
        await handleAttemptError(e, snapshot, activeAttempt, 'open_position');
      } finally {
        activeAttempt.rowCommitting = false;
        if (activeAttemptRef.current === activeAttempt && !mountedRef.current && !activeAttempt.rowCommitted) {
          settleRouteFlow('earn', flow => flow.cancel());
        }
      }
    } finally {
      if (attempt !== undefined) {
        finishAttempt(attempt);
      }
    }
  };
  const runOpenPositionRef = useRef(runOpenPosition);
  runOpenPositionRef.current = runOpenPosition;

  const handleBack = useCallback(() => {
    if (activeAttemptRef.current?.rowCommitting) return;
    cancelActiveAttempt();
    setSpendingLimitChallenge(undefined);
    goBack();
  }, [cancelActiveAttempt]);

  useMobileBackHandler(() => {
    if (spendingLimitChallenge !== undefined) return false;
    handleBack();
    return true;
  }, [handleBack, spendingLimitChallenge]);

  // `Button` fires the tap haptic itself; calling it here too would buzz twice.
  const handleOpenPosition = async () => {
    if (submittingRef.current || isSubmitting) return;
    if (!account.evmAddress) {
      setSubmitError({ message: t('earnNoEvmAddress'), id: 'earnNoEvmAddress' });
      return;
    }
    if (
      amountValue <= 0 ||
      amountBaseUnits === undefined ||
      !collateral ||
      !collateralMatches ||
      !found?.info ||
      !earnVaultTakesDeposits(found.info)
    ) {
      setSubmitError({ message: t('earnFailedToOpenPosition'), id: 'earnFailedToOpenPosition' });
      return;
    }
    // The user confirms only a deposit whose credit is on the screen.
    if (!quote || targetKey === undefined) return;
    const snapshot: ReviewSnapshot = {
      reviewedQuote: quote,
      amountBaseUnits,
      collateral,
      faucetId,
      market: earnMarketForVault(found.info),
      protocol: found.info.listing.protocol,
      senderPublicKey: account.publicKey,
      evmAddress: account.evmAddress,
      targetKey
    };
    const attempt = beginAttempt();
    let handedOff = false;
    try {
      const spends = [{ faucetId: snapshot.faucetId, amount: snapshot.amountBaseUnits }];
      const assessment = await assessSpendingLimit(snapshot.senderPublicKey, spends);
      if (!isAttemptActive(attempt) || abortIfSnapshotStale(snapshot)) return;
      if (assessment !== undefined && assessment.breach !== undefined) {
        // Same as the submit catch: a mismatched assessment is not this deposit's challenge.
        if (assessment.accountId === snapshot.senderPublicKey) {
          setSpendingLimitChallenge({ assessment, spends, snapshot });
          return;
        }
        setSubmitError({ message: t('earnFailedToOpenPosition'), id: 'earnFailedToOpenPosition' });
        return;
      }
      const confirmed = await confirmSensitiveAction(t('confirmEarnDepositReason'), probeHardwareProtector);
      if (!confirmed || !isAttemptActive(attempt)) {
        return;
      }
      if (abortIfSnapshotStale(snapshot)) return;
      handedOff = true;
      await runOpenPositionRef.current(snapshot, undefined, attempt);
    } catch (error) {
      await handleAttemptError(error, snapshot, attempt, 'preflight');
    } finally {
      if (!handedOff) {
        finishAttempt(attempt);
      }
    }
  };

  // Cancel uncommitted attempts whenever live identity or deposit target drifts.
  const liveVaultTakesDeposits = found?.info !== undefined && earnVaultTakesDeposits(found.info);
  const liveProtocol = found?.info?.listing.protocol;
  useEffect(() => {
    const active = activeAttemptRef.current;
    if (active && !active.rowCommitted) {
      cancelActiveAttempt();
    }
  }, [
    account.publicKey,
    account.evmAddress,
    targetKey,
    collateralMatches,
    amountBaseUnits,
    liveVaultTakesDeposits,
    liveProtocol,
    cancelActiveAttempt
  ]);

  // Close the drawer if the active account, EVM address, deposit target, or reviewed quote changes.
  useEffect(() => {
    if (spendingLimitChallenge === undefined) return;
    const accountId = spendingLimitChallenge.assessment?.accountId ?? spendingLimitChallenge.unpriced?.accountId;
    const { snapshot } = spendingLimitChallenge;
    if (
      accountId !== account.publicKey ||
      snapshot.senderPublicKey !== account.publicKey ||
      snapshot.evmAddress !== account.evmAddress ||
      snapshot.targetKey !== targetKey ||
      quote !== snapshot.reviewedQuote
    ) {
      setSpendingLimitChallenge(undefined);
    }
  }, [account.publicKey, account.evmAddress, targetKey, quote, spendingLimitChallenge]);

  if (!reviewedFaucet) return <Redirect to={`/earn/vaults/${vaultId}/deposit`} />;

  return (
    <div className="flex h-full flex-col overflow-hidden bg-app-bg">
      <NetworkModeBanner />
      {/* The shared pushed-page frame: the earn flow's header, the 16px page margin its two
          hand-rolled ones diverged from, and the CTA pinned under the body. Until the vault is
          found the header names the route, and the CTA waits with the body. */}
      <EarnPageLayout
        data-testid="earn-deposit-review-page"
        showCommandSubject
        title={found ? earnSubjectTitle(found) : t('earnDeposit')}
        subtitle={found && <EarnSubjectSubtitle subject={found} />}
        onBack={handleBack}
        formId="earn-deposit-review-form"
        onSubmit={event => {
          event.preventDefault();
          void handleOpenPosition();
        }}
        headerActions={
          found && (
            <EarnAssetMark
              asset={found.asset}
              network={found.network}
              faucetId={collateral?.faucetId}
              fundingAsset={found.fundingAsset}
              decorative
            />
          )
        }
        footerLayout="stack"
        footer={
          (loadFailed && !found) || pending ? undefined : (
            <>
              {/* One reason at a time: a vault that accepts no deposits now says that, not the collateral. */}
              {vault.canOpen === false ? (
                <EarnVaultClosedNotice canOpen={vault.canOpen} depositsEnabled={vault.depositsEnabled} />
              ) : (
                <EarnCollateralNotice reason={collateralReason} />
              )}
              {submitError?.message && (
                <Notice
                  errorId={submitError.id}
                  errorDiagnostics={
                    submitError.origin
                      ? { kind: 'earn_deposit_submit', earnDepositSubmitOrigin: submitError.origin }
                      : undefined
                  }
                  tone="negative"
                  role="alert"
                  data-testid="earn-deposit-review-error"
                >
                  {submitError.message}
                </Notice>
              )}
              <Button
                data-testid="earn-deposit-review-confirm"
                type="submit"
                form="earn-deposit-review-form"
                title={t('earnOpenPosition')}
                aria-busy={isSubmitting || quotePending}
                iconLeft={(isSubmitting || quotePending) && <Spinner size="sm" />}
                variant={ButtonVariant.Primary}
                accent="earn"
                disabled={
                  isSubmitting ||
                  amountValue <= 0 ||
                  !vault.info ||
                  vault.canOpen === false ||
                  !collateralMatches ||
                  // A deposit that cannot be quoted stays tappable, so the tap says why it cannot open.
                  (canQuote && !quote)
                }
                className="w-full max-w-none"
              />
            </>
          )
        }
      >
        {loadFailed && !found ? (
          <EarnLoadError
            isRetrying={isRefreshing}
            onRetry={refetch}
            message={t('earnVaultLoadError')}
            errorId="earnVaultLoadError"
            className="mt-10"
          />
        ) : pending ? (
          <EarnLoading />
        ) : (
          <>
            {loadFailed && (
              <EarnLoadError
                isRetrying={isRefreshing}
                onRetry={refetch}
                message={t('earnVaultLoadError')}
                errorId="earnVaultLoadError"
              />
            )}
            <EarnHero
              layout="label-first"
              // As far under the divider as the vault page's caption and the Earn tab's.
              className="mt-7"
              labelId="earn-deposit-review-amount"
              // The amount step's own caption and entry sizes, so the figure doesn't shrink when the
              // review takes over from the screen it was typed on.
              labelClassName={amountCaptionClassName}
              figureClassName={classNames('mt-3 text-ink', amountFigureClassName(formatMoneyAmount(amount, 'typed')))}
              value={<TokenAmount amount={formatMoneyAmount(amount, 'typed')} formatting="exact" />}
              unit={<EarnAmountUnit symbol={depositSymbol} faucetId={collateral?.faucetId} compact />}
              label={t('earnDepositAmountTitle')}
              meta={
                collateral && (
                  <TokenUsdValue
                    amount={amount.replace(/,/g, '')}
                    decimals={collateral.decimals}
                    faucetId={collateral.faucetId}
                    symbol={collateral.symbol}
                  />
                )
              }
            />

            {quoteError && (
              <>
                <Notice errorId={quoteError} tone="negative" role="alert" data-testid="earn-deposit-quote-error">
                  {t(quoteError)}
                </Notice>
                <Button
                  title={t('earnWithdrawRefreshQuote')}
                  variant={ButtonVariant.Secondary}
                  disabled={isSubmitting}
                  onClick={() => {
                    setSubmitError(null);
                    setQuoteRefresh(n => n + 1);
                  }}
                />
              </>
            )}

            <DepositProjection
              vault={vault}
              amount={amountValue}
              receipt={
                quote && collateral && amountBaseUnits !== undefined && found?.info
                  ? {
                      quote,
                      symbol: found.info.underlying.symbol,
                      fee: earnDepositRouteFee(amountBaseUnits, collateral, found.info.underlying.symbol, quote)
                    }
                  : undefined
              }
            />
          </>
        )}
      </EarnPageLayout>

      {spendingLimitChallenge !== undefined && (
        <SpendingLimitChallenge
          assessment={spendingLimitChallenge.assessment}
          spends={spendingLimitChallenge.spends}
          unpriced={spendingLimitChallenge.unpriced}
          onResult={authorization => {
            if (submittingRef.current) return;
            const challenge = spendingLimitChallengeRef.current;
            setSpendingLimitChallenge(undefined);
            if (authorization !== undefined && challenge !== undefined) {
              void runOpenPositionRef.current(challenge.snapshot, authorization);
            }
          }}
        />
      )}
    </div>
  );
};

interface DepositReceipt {
  quote: EarnDepositQuote;
  /** The market's underlying token, the unit the position is credited in. */
  symbol: string;
  /** The route fee in the underlying token's base units, when the collateral and the credit can be compared. */
  fee: bigint | undefined;
}

const DepositProjection: FC<{ vault: EarnVault; amount: number; receipt: DepositReceipt | undefined }> = ({
  vault,
  amount,
  receipt
}) => {
  const { t } = useTranslation();
  const networkFeeDetails = useNetworkFeeEstimateDetails();
  const networkFee = formatNetworkFeeEstimate(networkFeeDetails);
  // `aprPercent` is the number `apy` is formatted from; reading it directly (rather than parsing
  // the display string back out) keeps this in step with a target `apy` can drift from, such as a
  // number still travelling in an AnimatedNumber elsewhere on the page.
  const apyFraction = (vault.aprPercent ?? 0) / 100;
  const projections = projectionPeriods.map(item => ({
    label: t(item.labelKey),
    yearFraction: item.yearFraction,
    reward: amount * apyFraction * item.yearFraction
  }));
  const chartData = [
    { label: t('earnProjectionNow'), value: amount },
    ...projections.map(item => ({
      label: item.label,
      value: amount + item.reward
    }))
  ];
  const endValue = chartData[chartData.length - 1]!.value;
  // A sliver of room above and below so the end dots aren't clipped; 1 when there's no climb at all.
  const yPadding = (endValue - amount) * 0.12 || 1;

  return (
    // Set wholly in Nunito, the projection and the details alike.
    <div className="face-heading flex flex-col gap-4">
      {/* An outline on the page, like the details under it, rather than a fill. */}
      <Card surface="outline" padding="tile">
        <div className="h-28">
          <ChartContainer config={{ projected: { color: CHART_POSITIVE } }} className="h-full w-full aspect-auto">
            <AreaChart data={chartData} margin={{ top: 12, right: 8, left: 8, bottom: 0 }}>
              <defs>
                <linearGradient id="earn-deposit-projection-area" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor={CHART_POSITIVE} stopOpacity={0.32} />
                  <stop offset="95%" stopColor={CHART_POSITIVE} stopOpacity={0} />
                </linearGradient>
              </defs>
              <XAxis dataKey="label" hide />
              {/* The curve spans the card: today's amount on the floor, the year's at the top. */}
              <YAxis domain={[amount - yPadding, endValue + yPadding]} hide />
              {/* A dashed rule level with today's amount, so the climb reads against where it starts. */}
              <ReferenceLine y={amount} stroke={CHART_RULE} strokeDasharray="5 6" />
              <Area
                dataKey="value"
                type="natural"
                stroke="var(--color-projected)"
                strokeWidth={3}
                fill="url(#earn-deposit-projection-area)"
                baseValue={amount}
                // Today as a hollow ring on the rule, the year's end as the filled point.
                dot={(props: ChartDotProps) =>
                  props.index === 0 ? (
                    <circle
                      key="start"
                      cx={props.cx}
                      cy={props.cy}
                      r={4}
                      fill={CHART_DOT_RING}
                      stroke="var(--ds-muted)"
                      strokeWidth={2}
                    />
                  ) : props.index === chartData.length - 1 ? (
                    <circle
                      key="end"
                      cx={props.cx}
                      cy={props.cy}
                      r={5}
                      fill={CHART_POSITIVE}
                      stroke={CHART_DOT_RING}
                      strokeWidth={2.5}
                    />
                  ) : (
                    <g key={props.index} />
                  )
                }
                activeDot={false}
              />
            </AreaChart>
          </ChartContainer>
        </div>

        <div className="mt-4 border-t border-hairline pt-4">
          <div className="grid grid-cols-3 gap-3 text-center">
            {projections.map(item => (
              <div key={item.label}>
                <div className="text-label uppercase tracking-wide text-muted">{item.label}</div>
                <div className="mt-1 text-value text-positive-tint-ink">
                  {t('earnProjectedRewardAmount', {
                    amount: formatUsdDisplay(item.reward)
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>
      </Card>

      <DetailCard>
        {/* The market credits less than the deposit: Epoch's route fee comes off the amount. */}
        <DetailRow label={t('earnDepositYouReceive')} data-testid="earn-deposit-receipt">
          {receipt ? (
            <TokenAmount
              amount={BigInt(receipt.quote.expectedAtomic)}
              decimals={receipt.quote.outputDecimals}
              symbol={receipt.symbol}
              rounding="down"
            />
          ) : (
            EARN_PLACEHOLDER
          )}
        </DetailRow>
        <DetailRow label={t('earnWithdrawMinimumReceipt')} data-testid="earn-deposit-minimum">
          {receipt ? (
            <TokenAmount
              amount={BigInt(receipt.quote.minimumAtomic)}
              decimals={receipt.quote.outputDecimals}
              symbol={receipt.symbol}
              rounding="down"
            />
          ) : (
            EARN_PLACEHOLDER
          )}
        </DetailRow>
        <DetailRow label={t('earnDepositRouteFee')} data-testid="earn-deposit-route-fee">
          {!receipt ? (
            EARN_PLACEHOLDER
          ) : receipt.fee === undefined ? (
            t('earnDepositRouteFeeIncluded')
          ) : (
            <TokenAmount
              amount={receipt.fee}
              decimals={receipt.quote.outputDecimals}
              symbol={receipt.symbol}
              rounding="up"
            />
          )}
        </DetailRow>
        <DetailRow label={t('earnCollateralLabel')}>{t('earnCollateralValue')}</DetailRow>
        <DetailRow label={t('route')}>
          {t('earnDepositRoute', { protocol: vault.protocol, network: vault.network })}
        </DetailRow>
        <DetailRow label={t('earnEstimatedTime')}>{t('earnEstimatedTimeValue')}</DetailRow>
        {/* The deposit is a fee-paying Miden transaction: `completeEarnDepositTransaction`
            records the charge and EarnSuccess renders it on the very next screen. */}
        {networkFee && (
          <DetailRow
            label={t('networkFeeMax')}
            token={networkFeeDetails?.faucetId ? { faucetId: networkFeeDetails.faucetId } : undefined}
            sub={
              networkFeeDetails && (
                <TokenUsdValue {...networkFeeDetails} faucetId={networkFeeDetails.faucetId ?? undefined} />
              )
            }
          >
            {networkFee}
          </DetailRow>
        )}
      </DetailCard>
    </div>
  );
};

export default EarnDepositReview;
