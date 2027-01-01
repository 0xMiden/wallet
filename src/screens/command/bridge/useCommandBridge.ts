import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { useAppKitNetwork, useDisconnect } from '@reown/appkit/react';
import { isAddress } from 'viem';

import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import useNativeFeeFaucetId from 'app/hooks/useNativeFeeFaucetId';
import { deriveBridgeRoutes } from 'lib/bridge/catalog';
import { sameAsset } from 'lib/bridge/core/assets';
import type { TransferQuote } from 'lib/bridge/core/quote';
import { assertReviewedBridge, type BridgeReviewContext, type ReviewedTransfer } from 'lib/bridge/core/review';
import { configKey } from 'lib/bridge/core/routes';
import { validateTransferAmount } from 'lib/bridge/core/rules';
import { submitReviewedBridge, walletBridgeBalanceCap } from 'lib/bridge/wallet-submit';
import { quoteBridgeTransfer } from 'lib/bridge/wallet-transport';
import { buildEpochWalletClient, getEvmConnection, switchWebWalletChain } from 'lib/epoch/client';
import { EpochReviewChangedError } from 'lib/epoch/review-error';
import { readBalanceSnapshot } from 'lib/miden/balance-snapshot';
import { useAllBalances, useAllTokensBaseMetadata, useMidenContext } from 'lib/miden/front';
import { zustandProvider } from 'lib/miden/front/guardian-sync';
import { resolveDisplayMetadata } from 'lib/miden/metadata/resolve';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import { getEffectiveNetworkName, getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { useQuoteClock } from 'lib/prices/use-quote-clock';
import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';
import { hasSepoliaFunds, sepoliaFundingStatus } from 'lib/usdcx/funding';
import { isCurrentUsdcxFeeBudget } from 'lib/usdcx/sponsorship';
import { useBurnFeeReserve } from 'lib/usdcx/use-burn-fee-reserve';
import { useBurnMinimum } from 'lib/usdcx/use-burn-minimum';
import {
  isSepoliaWithdrawal,
  parseUsdcxAmount,
  usdcxBurnAmountIssue,
  UsdcxBurnError,
  usdcxMinimumBurn
} from 'lib/usdcx/withdrawal';
import { ensureNativeSessionChain } from 'lib/walletconnect/native';
import { useEvmWalletConnection } from 'lib/walletconnect/useEvmWalletConnection';

import { type CommandDrafts, useCommandDrafts } from '../command-drafts';
import { defaultBridgeRoute } from './bridge-selection';

export function useCommandBridge() {
  const drafts = useCommandDrafts();
  const account = useWalletStore(state => state.currentAccount);
  const { locked, signTransaction } = useMidenContext();
  const snapshot = useBridgeConfigSnapshot();
  const nativeFaucetId = useNativeFeeFaucetId();
  const metadata = useAllTokensBaseMetadata();
  const {
    mutate: retryBalanceRead,
    balanceReadInFlight,
    isLoading: balanceReadLoading,
    readFailed: balanceReadFailed,
    balanceRefreshFailed
  } = useAllBalances(account?.publicKey ?? '', metadata);
  const balanceUnavailable = balanceReadFailed || balanceRefreshFailed;
  const balanceUnavailableRef = useRef(balanceUnavailable);
  balanceUnavailableRef.current = balanceUnavailable;
  // Subscribe through the existing balance/price owners; submission rereads these same authoritative snapshots.
  useWalletStore(state => state.balances);
  useWalletStore(state => state.balancesLoading);
  useWalletStore(state => state.balanceReadFailed);
  useWalletStore(state => state.balanceRefreshFailed);
  const storageUnavailable = useWalletStore(state => Boolean(state.storageUnavailable));
  const balanceLoading = balanceReadLoading && !balanceUnavailable && !storageUnavailable;
  useWalletStore(state => state.tokenPrices);
  useWalletStore(state => state.tokenPricesStatus);
  const wallet = useEvmWalletConnection();
  const { chainId } = useAppKitNetwork();
  const { disconnect } = useDisconnect();
  const exit = useBackWithFallback();
  const clearDraft = drafts.clearDraft;
  useEffect(() => {
    if (locked) clearDraft('bridge');
  }, [locked, clearDraft]);
  const scope = configKey([account?.publicKey, getEffectiveNetworkName(), getEffectiveRpcUrl(), locked]);
  const initialDraft = drafts.readDraft('bridge');
  const autoReviewPending = useRef(Boolean(initialDraft?.autoReview));
  const [selection, setSelection] = useState<CommandDrafts['bridge']>(
    () =>
      initialDraft ?? {
        direction: 'in',
        route: '',
        amount: '',
        externalAccountId: ''
      }
  );
  const selected = useRef(selection);
  const normalizedDraft = useRef<CommandDrafts['bridge']>();
  const scopeRef = useRef(scope);
  const scopeLifetime = useRef(0);
  const generation = useRef(0);
  const alive = useRef(true);
  const consent = useRef<ReviewedTransfer>();
  const [review, setReview] = useState<ReviewedTransfer>();
  const [quote, setQuote] = useState<TransferQuote | null>(null);
  const [quoteFailure, setQuoteFailure] = useState<UsdcxBurnError>();
  const [isQuoting, setIsQuoting] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [operationId, setOperationId] = useState<string>();
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  const pending = useRef(false);
  const staleReviewError = useRef(false);
  // Admission vetoes new UI intent without revoking the original drive's live consent.
  const admittedRowId = useRef<string>();
  const invalidate = useCallback((preserveStaleError = false) => {
    generation.current++;
    consent.current = undefined;
    if (!preserveStaleError) staleReviewError.current = false;
    setReview(undefined);
    setQuoteFailure(undefined);
    setError(false);
  }, []);
  if (scopeRef.current !== scope) {
    scopeRef.current = scope;
    scopeLifetime.current++;
    normalizedDraft.current = undefined;
    admittedRowId.current = undefined;
    staleReviewError.current = false;
    selected.current = { direction: 'in', route: '', amount: '', externalAccountId: '' };
    setSelection(selected.current);
    invalidate();
    setQuote(null);
    setOperationId(undefined);
  }
  const lifetimeAtRender = scopeLifetime.current;
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      consent.current = undefined;
    };
  }, []);
  const routes = locked
    ? []
    : deriveBridgeRoutes(snapshot).filter(route => route.mode === (selection.direction === 'in' ? 'receive' : 'send'));
  const selectedRoute = routes.find(item => item.id === selection.route);
  const route = selectedRoute ?? (pending.current || operationId ? undefined : defaultBridgeRoute(routes));
  if (
    !locked &&
    !pending.current &&
    !operationId &&
    (selection.route || selection.amount) &&
    selection.route !== route?.id
  ) {
    selected.current = {
      direction: selection.direction,
      route: route?.id ?? '',
      amount: '',
      externalAccountId: selection.externalAccountId
    };
    normalizedDraft.current = selected.current;
    setSelection(selected.current);
    invalidate();
    setQuote(null);
  }
  // Clear input before fallback quoting; update the shared draft only after this render commits.
  useLayoutEffect(() => {
    const draft = normalizedDraft.current;
    normalizedDraft.current = undefined;
    if (draft && alive.current && !locked && !pending.current && !operationId) drafts.writeDraft('bridge', draft);
  });
  const isCircleSend = route?.provider === 'xreserve' && route.mode === 'send';
  const feeChain = isCircleSend ? route.recovery.config.supportedEvmChains[route.destination.network] : undefined;
  const burnFee = useBurnFeeReserve(
    isCircleSend && account && feeChain
      ? { accountPublicKey: account.publicKey, destinationChainId: feeChain.chainId }
      : undefined
  );
  const nativeMetadata = resolveDisplayMetadata(nativeFaucetId ?? undefined, metadata, nativeFaucetId);
  const nativeScaleKnown = hasKnownScale(nativeMetadata);
  const feeFaucetId = burnFee.status === 'measured' ? burnFee.faucetId : undefined;
  const feeMaxAmount =
    burnFee.status === 'measured' && burnFee.reserve !== undefined ? burnFee.reserve.toString() : undefined;
  const feeScope = burnFee.status === 'measured' ? burnFee.scope : undefined;
  const measuredFeeBudget = useMemo(
    () =>
      isCircleSend && nativeScaleKnown && feeFaucetId && feeMaxAmount !== undefined && feeScope
        ? { faucetId: feeFaucetId, maxAmount: feeMaxAmount, scope: feeScope }
        : undefined,
    [isCircleSend, nativeScaleKnown, feeFaucetId, feeMaxAmount, feeScope]
  );
  const networkFeeBudget =
    measuredFeeBudget && isCurrentUsdcxFeeBudget(measuredFeeBudget) ? measuredFeeBudget : undefined;
  // Only the selected, catalog-derived native Circle send has a feeChain.
  const sepolia = isCircleSend && isSepoliaWithdrawal(feeChain?.chainId);
  // A lock and unlock can be batched into one ready-to-ready render of the same account.
  const unlockId = useWalletStore(state => (sepolia ? state.unlockId : undefined));
  const faucetMinimum = useBurnMinimum(sepolia);
  const minimum = sepolia ? usdcxMinimumBurn(faucetMinimum, feeChain?.chainId) : undefined;
  const gross = sepolia ? parseUsdcxAmount(selection.amount) : undefined;
  const amountIssue =
    sepolia && selection.amount ? usdcxBurnAmountIssue(gross, faucetMinimum, feeChain?.chainId) : undefined;
  const funding =
    sepolia && !amountIssue && gross && account && networkFeeBudget
      ? balanceUnavailable
        ? 'unknown'
        : sepoliaFundingStatus(account.publicKey, gross, networkFeeBudget)
      : undefined;
  const externalAccountId = selection.direction === 'in' ? (wallet.address ?? '') : selection.externalAccountId;
  const context: BridgeReviewContext | undefined =
    route && account && !locked
      ? {
          route,
          amount: selection.amount,
          accounts: { midenAccount: account.publicKey, evmAddress: externalAccountId },
          ...(networkFeeBudget ? { networkFeeBudget } : {})
        }
      : undefined;
  const current = useRef(context);
  current.current = context;
  const material = configKey([
    scope,
    unlockId,
    route,
    networkFeeBudget,
    minimum?.toString(),
    funding,
    externalAccountId,
    wallet.connected,
    chainId,
    wallet.nativeReown.state?.chainIds
  ]);
  const materialRef = useRef(material);
  if (materialRef.current !== material) {
    materialRef.current = material;
    if (operationId) {
      // Keep the admitted review as readonly facts while revoking any unspent fresh permission.
      generation.current++;
      consent.current = undefined;
    } else invalidate(true);
    setQuote(null);
  }
  const change = (next: Partial<CommandDrafts['bridge']>) => {
    if (
      !alive.current ||
      scopeLifetime.current !== lifetimeAtRender ||
      locked ||
      pending.current ||
      admittedRowId.current
    )
      return;
    autoReviewPending.current = false;
    invalidate();
    setQuote(null);
    const updated = { ...selected.current, ...next };
    const available = deriveBridgeRoutes(getBridgeConfigSnapshot()).filter(item =>
      updated.direction === 'in' ? item.mode === 'receive' : item.mode === 'send'
    );
    const chosen = available.find(item => item.id === updated.route);
    if (updated.route && !chosen) updated.amount = '';
    updated.route = chosen?.id ?? defaultBridgeRoute(available)?.id ?? '';
    normalizedDraft.current = undefined;
    selected.current = {
      direction: updated.direction,
      route: updated.route,
      amount: updated.amount,
      externalAccountId: updated.externalAccountId
    };
    setSelection(selected.current);
    drafts.writeDraft('bridge', selected.current);
    setRevision(value => value + 1);
  };
  const selectRoute = (id: string) => {
    const available = deriveBridgeRoutes(getBridgeConfigSnapshot()).filter(item =>
      selected.current.direction === 'in' ? item.mode === 'receive' : item.mode === 'send'
    );
    const previous = available.find(item => item.id === selected.current.route);
    const next = available.find(item => item.id === id);
    if (!next) return;
    change({ route: id, amount: previous && sameAsset(previous.source, next.source) ? selected.current.amount : '' });
  };
  const sourceChain = route && route.recovery.config.supportedEvmChains[route.source.network]?.chainId;
  const sourceReady =
    selection.direction === 'out' ||
    Boolean(
      wallet.connected &&
      wallet.address &&
      sourceChain &&
      (wallet.useNativeReownWallet
        ? wallet.nativeReown.state.chainIds?.includes(sourceChain)
        : Number(chainId) === sourceChain)
    );
  const blocked = route?.provider === 'epoch' && route.mode === 'receive';
  const cap = context
    ? walletBridgeBalanceCap(context.route, context.amount, context.accounts.midenAccount)
    : { status: 'unavailable' };
  const quoteKey = configKey([material, selection.amount, revision]);
  const canQuote = !blocked && (!sepolia || (!operationId && funding === 'funded'));
  useEffect(() => {
    const abort = new AbortController();
    const original = generation.current;
    const active = () =>
      !abort.signal.aborted &&
      alive.current &&
      original === generation.current &&
      (!sepolia || useWalletStore.getState().unlockId === unlockId);
    const captured = current.current;
    setQuote(null);
    setIsQuoting(false);
    if (!captured || !sourceReady || !isAddress(captured.accounts.evmAddress) || !canQuote) return;
    try {
      validateTransferAmount(captured.route, captured.amount);
    } catch {
      return;
    }
    setIsQuoting(true);
    void quoteBridgeTransfer({ route: captured.route, amount: captured.amount, ...captured.accounts }, abort.signal)
      .then(result => {
        if (!active()) return;
        if (sepolia) assertReviewedBridge({ ...captured, quote: result ?? undefined }, captured, Date.now());
        setQuote(result);
      })
      .catch(reason => {
        if (!active()) return;
        if (sepolia) {
          const allowed =
            reason instanceof UsdcxBurnError &&
            (reason.translationKey === 'usdcxBelowMinimumBurn' ||
              reason.translationKey === 'usdcxBurnMinimumUnavailable' ||
              reason.translationKey === 'usdcxInvalidAmount' ||
              reason.translationKey === 'usdcxInvalidDestination' ||
              reason.translationKey === 'usdcxUnsupportedFaucet');
          setQuoteFailure(allowed ? reason : new UsdcxBurnError('usdcxPayoutQuoteUnavailable'));
        } else setError(true);
      })
      .finally(() => {
        if (active()) setIsQuoting(false);
      });
    return () => abort.abort();
  }, [quoteKey, sourceReady, canQuote, sepolia, unlockId]);
  const quoteDeadline =
    quote?.validity.kind === 'time'
      ? quote.validity.expiresAt
      : quote?.kind === 'cctp' && quote.authorization.expiresAt !== undefined
        ? quote.authorization.expiresAt * 1000
        : undefined;
  const balanceRows = sepolia && account ? useWalletStore.getState().balances[account.publicKey] : undefined;
  const balanceCapturedAt =
    sepolia && account && (funding === 'funded' || funding === 'insufficient') && balanceRows
      ? readBalanceSnapshot(balanceRows, {
          accountId: account.publicKey,
          network: getEffectiveNetworkName(),
          rpcUrl: getEffectiveRpcUrl()
        })?.capturedAt
      : undefined;
  const balanceExpiresAt = balanceCapturedAt !== undefined ? balanceCapturedAt + 60_000 : undefined;
  const clockDeadline =
    quoteDeadline !== undefined && balanceExpiresAt !== undefined
      ? Math.min(quoteDeadline, balanceExpiresAt)
      : (quoteDeadline ?? balanceExpiresAt);
  useQuoteClock(clockDeadline);
  useEffect(() => {
    if (!staleReviewError.current) return;
    staleReviewError.current = false;
    setError(true);
  }, [revision]);
  const refreshQuote = useCallback(
    (preserveStaleError = false) => {
      autoReviewPending.current = false;
      if (preserveStaleError) staleReviewError.current = true;
      invalidate(preserveStaleError);
      setQuote(null);
      setRevision(value => value + 1);
    },
    [invalidate]
  );
  const expired = sepolia && quoteDeadline !== undefined && quoteDeadline <= Date.now();
  useEffect(() => {
    if (!expired || operationId || pending.current) return;
    invalidate();
    setQuote(null);
    setQuoteFailure(new UsdcxBurnError('bridgeReviewChanged'));
  }, [expired, operationId, invalidate]);
  const generationAtRender = generation.current;
  const retryQuote = () => {
    if (
      !quoteFailure ||
      generationAtRender !== generation.current ||
      pending.current ||
      admittedRowId.current ||
      !alive.current
    )
      return;
    refreshQuote();
  };
  let canReview = false;
  if (context && sourceReady && canQuote && !isSubmitting && !operationId && cap.status === 'allowed') {
    try {
      assertReviewedBridge({ ...context, quote: quote ?? undefined }, context, Date.now());
      canReview = true;
    } catch {
      /* An incomplete quote or selection is not consent. */
    }
  }
  const reviewTransfer = useCallback(() => {
    if (!canReview || !current.current || pending.current || admittedRowId.current) return;
    if (sepolia && generation.current !== generationAtRender) return;
    if (
      sepolia &&
      (balanceUnavailableRef.current ||
        useWalletStore.getState().unlockId !== unlockId ||
        gross === undefined ||
        !current.current.networkFeeBudget ||
        !hasSepoliaFunds(current.current.accounts.midenAccount, gross, current.current.networkFeeBudget))
    ) {
      refreshQuote(true);
      setError(true);
      return;
    }
    const captured: ReviewedTransfer = structuredClone({ ...current.current, quote: quote ?? undefined });
    try {
      assertReviewedBridge(captured, current.current, Date.now());
    } catch {
      setError(true);
      return;
    }
    consent.current = captured;
    if (sepolia) setError(false);
    setReview(captured);
  }, [canReview, quote, sepolia, generationAtRender, gross, unlockId, refreshQuote]);

  useEffect(() => {
    if (!autoReviewPending.current || !canReview || review || operationId || isSubmitting) return;
    autoReviewPending.current = false;
    reviewTransfer();
  }, [canReview, review, operationId, isSubmitting, reviewTransfer]);

  const back = useCallback(() => {
    autoReviewPending.current = false;
    if (operationId || pending.current) {
      invalidate();
      exit();
      return;
    }
    if (review) invalidate();
    else {
      invalidate();
      exit();
    }
  }, [review, operationId, invalidate, exit]);
  const connectWallet = async () => {
    if (admittedRowId.current) return;
    invalidate();
    try {
      if (wallet.useNativeReownWallet) {
        if (wallet.connected) await wallet.nativeReown.disconnect();
        await wallet.nativeReown.present();
      } else {
        if (wallet.connected) await disconnect();
        const appkit = await import('lib/walletconnect/appkit');
        await appkit.prepareAppKitConnection();
        await appkit.openConnectModal();
      }
    } catch {
      if (alive.current) setError(true);
    }
  };
  const switchSource = async () => {
    const captured = current.current;
    if (!captured || captured.route.mode !== 'receive' || pending.current || admittedRowId.current) return;
    invalidate();
    const chain = captured.route.recovery.config.supportedEvmChains[captured.route.source.network];
    if (!chain) return;
    try {
      if (wallet.useNativeReownWallet) await ensureNativeSessionChain(wallet.nativeReown.state, chain.chainId);
      else await switchWebWalletChain(chain.chainId);
      if (alive.current) setRevision(value => value + 1);
    } catch {
      if (alive.current) setError(true);
    }
  };
  const submit = async () => {
    const captured = consent.current;
    if (!captured || captured !== review || pending.current || admittedRowId.current) return;
    const originalGeneration = generation.current;
    const originalScope = scopeRef.current;
    const getContext = (): BridgeReviewContext => {
      const live = current.current;
      const state = useWalletStore.getState();
      const latestScope = configKey([
        state.currentAccount?.publicKey,
        getEffectiveNetworkName(),
        getEffectiveRpcUrl(),
        state.status === WalletStatus.Locked
      ]);
      const latestRoute = live && deriveBridgeRoutes(getBridgeConfigSnapshot()).find(item => item.id === live.route.id);
      if (
        !alive.current ||
        consent.current !== captured ||
        originalGeneration !== generation.current ||
        scopeRef.current !== originalScope ||
        latestScope !== originalScope ||
        !live ||
        !latestRoute ||
        state.status === WalletStatus.Locked ||
        (sepolia && state.unlockId !== unlockId) ||
        state.currentAccount?.publicKey !== live.accounts.midenAccount ||
        (latestRoute.provider === 'xreserve' &&
          latestRoute.mode === 'send' &&
          (!isCurrentUsdcxFeeBudget(live.networkFeeBudget) ||
            (sepolia &&
              (balanceUnavailableRef.current ||
                gross === undefined ||
                !hasSepoliaFunds(live.accounts.midenAccount, gross, live.networkFeeBudget))) ||
            !hasKnownScale(
              resolveDisplayMetadata(
                live.networkFeeBudget.faucetId,
                state.assetsMetadata,
                live.networkFeeBudget.faucetId
              )
            )))
      )
        throw new EpochReviewChangedError();
      return { ...live, route: latestRoute };
    };
    if (sepolia) {
      try {
        assertReviewedBridge(captured, getContext(), Date.now());
      } catch {
        refreshQuote(true);
        setError(true);
        return;
      }
    }
    pending.current = true;
    setIsSubmitting(true);
    setError(false);
    try {
      const outcome = await submitReviewedBridge(captured, {
        signTransaction,
        guardianProvider: zustandProvider,
        getContext,
        getEvmWallet: async () => {
          const live = getContext();
          const connection = await getEvmConnection();
          getContext();
          const chain = live.route.recovery.config.supportedEvmChains[live.route.source.network];
          if (
            !chain ||
            !connection.address ||
            connection.address.toLowerCase() !== live.accounts.evmAddress.toLowerCase() ||
            (!connection.isNative && connection.chainId !== chain.chainId)
          )
            throw new EpochReviewChangedError();
          return buildEpochWalletClient(`0x${connection.address.slice(2)}`, { chainOverride: chain.chainId });
        },
        onOperation: id => {
          if (alive.current && consent.current === captured) {
            admittedRowId.current = id;
            setOperationId(id);
            drafts.clearDraft('bridge');
          }
        }
      });
      if (alive.current && consent.current === captured && outcome.kind === 'rejected') {
        if (admittedRowId.current) {
          generation.current++;
          consent.current = undefined;
        } else if (sepolia) {
          refreshQuote(true);
        } else invalidate();
        setError(true);
      }
    } finally {
      pending.current = false;
      if (alive.current) setIsSubmitting(false);
    }
  };
  return {
    ...selection,
    externalAccountId,
    routes,
    route,
    quote,
    review,
    cap,
    error,
    blocked,
    operationId,
    isQuoting,
    isSubmitting,
    canReview,
    sourceReady,
    connected: wallet.connected,
    environment: getEffectiveNetworkName(),
    burnFee,
    networkFeeBudget,
    minimum,
    amountIssue,
    quoteFailure,
    retryQuote,
    funding,
    balanceLoading,
    balanceReadInFlight,
    retryBalanceRead,
    setAmount: (amount: string) => change({ amount }),
    setExternalAccountId: (externalAccountId: string) => change({ externalAccountId }),
    setDirection: (direction: 'in' | 'out') => change({ direction, route: '', amount: '' }),
    selectRoute,
    reviewTransfer,
    submit,
    back,
    connectWallet,
    switchSource
  };
}
