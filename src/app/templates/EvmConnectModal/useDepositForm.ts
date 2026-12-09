import {
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useState
} from 'react';

import type { TFunction } from 'i18next';

import useMidenFaucetId from 'app/hooks/useMidenFaucetId';
import { ReceiveStep } from 'app/pages/Receive/steps';
import type { Route } from 'components/Navigator';
import { type Erc20Holding, readErc20Holdings } from 'lib/agglayer/token-holdings';
import type { RelaySource } from 'lib/evm-relay/source';
import { hapticLight } from 'lib/mobile/haptics';
import type { FeatureAvailability } from 'lib/remote-config/availability';
import type { MidenUsdc } from 'lib/remote-config/e2e-overrides';
import { epochArrivingTokenName, evmUsdcLabel } from 'lib/remote-config/token-labels';
import { useBridgeConfigSnapshot, useFeatureAvailability } from 'lib/remote-config/use-feature-availability';
import {
  type EvmUsdc,
  selectAgglayerChain,
  selectAgglayerDepositTokens,
  selectAgglayerRecoveryConfig,
  selectAgglayerRegistryToken,
  selectEpochDepositTokens,
  selectEvmUsdc
} from 'lib/remote-config/values';
import { useWalletStore } from 'lib/store';
import { CIRCLE_USDC_SYMBOL, defaultUsdcxChainId, usdcxSourceChains } from 'lib/usdcx/constant';
import { BridgeNetwork } from 'screens/send-flow/bridge-networks';
import { BridgeRoute } from 'screens/send-flow/types';

import type { RelayOpeningForm } from './deposit-handover';
import {
  ETH_DECIMALS,
  ETH_SYMBOL,
  isExecutorSource,
  NATIVE_TOKEN_ADDRESS,
  openingFormOf,
  openingRouteOf,
  routeForToken,
  sameTokenContract
} from './deposit-screen-helpers';
import type { DepositError, SlowBridgeStatus } from './deposit-screen-types';
import { type DepositToken, depositTokenKey, epochTokenKey, type OfferedErc20 } from './deposit-token';
import { arrivingTokenName } from './EvmBridgeDepositReview';
import type { RelayStep } from './relay-deposit-steps';
import { depositSourceNetworks } from './relay-token-choices';
import { useDepositToken } from './useDepositToken';

interface DepositFormInput {
  t: TFunction;
  evmAddress: string;
  relaySource: RelaySource | undefined;
  relayServedChains: readonly number[] | undefined;
  initialForm: RelayOpeningForm | undefined;
  /** True for a relay source: the deposit-address flow runs in the place of the Navigator steps. */
  relay: boolean;
  relayStep: RelayStep;
  activeRoute: Route | undefined;
  confirming: MutableRefObject<boolean>;
  clearTokenState: () => void;
  setSlowStatus: Dispatch<SetStateAction<SlowBridgeStatus>>;
  setSlowError: Dispatch<SetStateAction<DepositError | null>>;
}

/**
 * The form state of the deposit screen: the token, the chain, the route and the amount, with what the bridge config
 * says of them, and the handlers that change them. Both screens run it.
 */
export function useDepositForm({
  t,
  evmAddress,
  relaySource,
  relayServedChains,
  initialForm,
  relay,
  relayStep,
  activeRoute,
  confirming,
  clearTokenState,
  setSlowStatus,
  setSlowError
}: DepositFormInput) {
  const [opening] = useState(() => openingFormOf(initialForm));
  const { token, selectToken } = useDepositToken(clearTokenState, opening.token);
  const [tokenDrawerOpen, setTokenDrawerOpen] = useState(false);
  const [networkDrawerOpen, setNetworkDrawerOpen] = useState(false);
  const [switchDrawerOpen, setSwitchDrawerOpen] = useState(false);
  const [route, setRoute] = useState<BridgeRoute>(() => openingRouteOf(opening.route, token));
  // A route that the hand-over names is the user's pick, so no preselection replaces it.
  const [routeChosen, setRouteChosen] = useState(opening.route !== undefined);
  // The one chain picked in the network drawer. Every route starts from it, and the token drawer offers what it bridges.
  const [pickedChainId, setPickedChainId] = useState<number | undefined>(opening.chainId);
  const bridgeConfig = useBridgeConfigSnapshot();
  const usdcxSources = useMemo(() => usdcxSourceChains(bridgeConfig), [bridgeConfig]);
  // Every chain a deposit can start from, in the document's order: a Circle source, a chain whose Epoch route offers a
  // token, or an AggLayer chain that takes deposits. The list is the same for every token. A relay source takes only a
  // chain that the relay service serves, and none while that answer is not known.
  const sourceNetworks = useMemo<readonly BridgeNetwork[]>(
    () => depositSourceNetworks(bridgeConfig, relaySource === undefined ? null : (relayServedChains ?? [])),
    [bridgeConfig, relaySource, relayServedChains]
  );
  // The picked chain, else Circle's default source, else the first chain listed. Zero while the config lists none: the
  // form then asks for a network instead of naming a compiled default.
  const sourceChainId = (() => {
    if (pickedChainId !== undefined) return pickedChainId;
    const circleDefault = defaultUsdcxChainId();
    if (sourceNetworks.some(network => network.chainId === circleDefault)) return circleDefault;
    return sourceNetworks[0]?.chainId ?? 0;
  })();
  // Circle's source on the picked chain, when that chain is one.
  const usdcxSource = usdcxSources.get(sourceChainId);
  // Circle's executor route burns on this chain and Circle executes on Arc. A relay source takes its fee out of the
  // amount sent; an external wallet pays it on top.
  const usdcxExecutorRoute = isExecutorSource(usdcxSource);
  const [amount, setAmount] = useState(opening.amount);
  // Circle's Arc USDC is a source token only where its one route, xReserve, can start.
  const usdcxAvailability = useFeatureAvailability('usdcxDeposit', { chainId: usdcxSource?.chain.id });
  const usdcxAvailable = usdcxAvailability.state === 'available';
  const usdcxPending = usdcxAvailability.state === 'loading';
  const allocatorUrl = bridgeConfig.config?.['bridge-providers'].epoch.allocatorUrl;
  // The selectors build new objects on every snapshot publish. Rebuilt from their fields, these keep their identity
  // until a value moves, so the balance read and the quote keyed on them run again only then.
  const usdPrices = useWalletStore(state => state.tokenPrices);
  const nativeUsdFaucetId = useMidenFaucetId();
  // The AggLayer route of the picked chain, when it has one: ETH and the registered ERC-20s are offered only there.
  const agglayerChain = selectAgglayerChain(bridgeConfig, sourceChainId);
  const agglayerChainId = agglayerChain?.chainId;
  const agglayerRecovery = selectAgglayerRecoveryConfig(bridgeConfig, agglayerChainId);
  // The tokens the picked chain's Epoch route takes a deposit of, each with the Miden faucet it delivers into.
  const epochTokens = useMemo(
    () => selectEpochDepositTokens(bridgeConfig, sourceChainId),
    [bridgeConfig, sourceChainId]
  );
  const epochTokensKey = epochTokens
    .map(({ key, address, chainId, decimals }) => `${chainId}:${key}:${address}:${decimals}`)
    .join(',');
  // Circle's USDC and AggLayer's native ETH offer the Epoch route only for an Epoch token on the picked chain
  // whose contract is that provider's contract.
  const circleOffered = usdcxSource !== undefined && usdcxAvailable;
  const epochTokenAt = (contract: string | undefined) =>
    contract === undefined ? undefined : epochTokens.find(candidate => sameTokenContract(candidate.address, contract));
  const circleFastToken = epochTokenAt(circleOffered ? usdcxSource?.usdc : undefined);
  const agglayerFastToken = epochTokenAt(agglayerChain !== null ? NATIVE_TOKEN_ADDRESS : undefined);
  const sharedFastToken = token === 'CIRCLE_USDC' ? circleFastToken : token === 'ETH' ? agglayerFastToken : undefined;
  // The token's own Epoch key: the Epoch route is its only route, but for the Epoch USDC's AggLayer one.
  const ownFastKey = epochTokenKey(token);
  // The matched token's key, and only while that Circle or ETH pick is on the Fast route.
  const fastKey =
    token === 'CIRCLE_USDC' || token === 'ETH'
      ? route === 'epoch' && sharedFastToken !== undefined
        ? sharedFastToken.key
        : null
      : ownFastKey;
  const fastToken = fastKey === null ? null : (epochTokens.find(candidate => candidate.key === fastKey) ?? null);
  // The Fast pair, named for the USDC it first carried: the picked Epoch token and the Miden faucet the solver delivers
  // it into. While the route lists no such token the Fast route reads unavailable, and nothing below quotes or bridges.
  const evmUsdcAddress = fastToken?.address;
  const evmUsdcChainId = fastToken?.chainId;
  const usdcSymbol = fastToken?.symbol ?? '';
  // A native coin is deposited as the call's value, with no approval, and its balance is the account's own.
  const fastNative = evmUsdcAddress?.toLowerCase() === NATIVE_TOKEN_ADDRESS;
  // The one name the drawer, the amount step and the Review give the bridge's own USDC, while its read is pending
  // too. Circle's USDC on Arc Testnet is another token: it keeps its symbol and never takes that label, and so does
  // any other Epoch token.
  const usdcLabel = fastKey === 'USDC' ? evmUsdcLabel(bridgeConfig, usdcSymbol || 'USDC') : usdcSymbol;
  // Keep the list stable between config updates, including an empty list. A new list restarts the balance reads.
  const depositTokens = useMemo(
    () => selectAgglayerDepositTokens(bridgeConfig, agglayerChainId),
    [bridgeConfig, agglayerChainId]
  );
  // On a test network the picker also offers the connected wallet's holdings, read from the chain's Blockscout: the
  // testnet bridge registers a token's faucet on its first deposit. Mainnet offers the document's list alone.
  const tokenApiUrl = agglayerChain?.bridges.agglayer?.tokenApiUrl;
  const offersHoldings = bridgeConfig.config?.network !== 'mainnet' && tokenApiUrl !== undefined;
  const [holdings, setHoldings] = useState<{ status: 'idle' | 'loading' | 'ok' | 'error'; tokens: Erc20Holding[] }>({
    status: 'idle',
    tokens: []
  });
  // A relay source reads no holdings of its deposit address: its balance is read only on the address step.
  useEffect(() => {
    if (relay || !offersHoldings || tokenApiUrl === undefined) {
      setHoldings({ status: 'idle', tokens: [] });
      return;
    }
    let cancelled = false;
    setHoldings({ status: 'loading', tokens: [] });
    readErc20Holdings(tokenApiUrl, evmAddress)
      .then(tokens => {
        if (!cancelled) setHoldings({ status: 'ok', tokens });
      })
      .catch(err => {
        console.warn('[EvmBridgeDepositScreen] token holdings read failed', err);
        if (!cancelled) setHoldings({ status: 'error', tokens: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [relay, offersHoldings, tokenApiUrl, evmAddress]);
  // What the picker offers: the document's tokens first, then the wallet's other holdings, each once by address. A
  // holding takes its faucet from the registry when the bridge holds one for it already.
  const offeredErc20s = useMemo<OfferedErc20[]>(() => {
    const offered: OfferedErc20[] = (depositTokens ?? []).map(candidate => ({
      symbol: candidate.symbol,
      contractAddress: candidate.contractAddress,
      decimals: candidate.decimals,
      delivery: { midenFaucetId: candidate.midenFaucetId, scale: candidate.scale }
    }));
    const listed = new Set(offered.map(candidate => candidate.contractAddress));
    for (const held of holdings.tokens) {
      if (listed.has(held.contractAddress)) continue;
      listed.add(held.contractAddress);
      const registered = selectAgglayerRegistryToken(bridgeConfig, held.contractAddress, agglayerChainId);
      offered.push({
        symbol: held.symbol,
        contractAddress: held.contractAddress,
        decimals: held.decimals,
        ...(registered ? { delivery: { midenFaucetId: registered.midenFaucetId, scale: registered.scale } } : {})
      });
    }
    return offered;
  }, [depositTokens, holdings.tokens, bridgeConfig, agglayerChainId]);
  // The picked ERC-20, resolved from the live list on every render: a document or a wallet that drops it leaves the
  // pick unresolved, which the route step reports instead of bridging it.
  const erc20 = useMemo<OfferedErc20 | null>(
    () =>
      typeof token === 'string' || token.kind !== 'erc20'
        ? null
        : (offeredErc20s.find(candidate => candidate.contractAddress === token.contractAddress) ?? null),
    [token, offeredErc20s]
  );
  // True for a pick of an ERC-20 offered on the AggLayer chain, resolved in `erc20` or not.
  const erc20Picked = typeof token !== 'string' && token.kind === 'erc20';
  // The bridge's own USDC keeps its testnet label wherever it is picked from; any other ERC-20 is its symbol.
  const bridgeUsdcAddress = selectEvmUsdc(bridgeConfig, sourceChainId)?.address.toLowerCase();
  const erc20Label = (candidate: OfferedErc20): string =>
    candidate.contractAddress === bridgeUsdcAddress ? evmUsdcLabel(bridgeConfig, candidate.symbol) : candidate.symbol;
  const { tokenSymbol, tokenLabel } = (() => {
    if (fastKey !== null) return { tokenSymbol: usdcSymbol, tokenLabel: usdcLabel };
    if (erc20Picked) return { tokenSymbol: erc20?.symbol ?? '', tokenLabel: erc20 ? erc20Label(erc20) : '' };
    switch (token) {
      case 'ETH':
        return { tokenSymbol: ETH_SYMBOL, tokenLabel: ETH_SYMBOL };
      case 'CIRCLE_USDC':
      default:
        return { tokenSymbol: CIRCLE_USDC_SYMBOL, tokenLabel: CIRCLE_USDC_SYMBOL };
    }
  })();
  // The Miden token another Epoch token arrives as; the Epoch USDC arrives under its label, as it always has.
  const deliveredSymbol = fastKey === 'USDC' ? undefined : fastToken?.midenSymbol;
  // The name of the Miden token that an Epoch deposit arrives as, from the faucet the solver delivers into and never
  // from the EVM token: USDC arrives as USDCx where that is its faucet. Undefined while the route lists no such token.
  const epochArrivingName = fastToken === null ? undefined : epochArrivingTokenName(bridgeConfig, fastToken);
  // The route stays chosen when the user steps back, so the amount step names the arriving token as the Review does.
  const arrivingName = arrivingTokenName(route, tokenSymbol, tokenLabel, epochArrivingName);
  const usdcDecimals = fastToken?.decimals ?? 0;
  // The decimals a Slow (AggLayer) deposit converts the typed amount with: the picked token's own.
  const slowSourceDecimals = (() => {
    if (token === 'ETH') return ETH_DECIMALS;
    if (erc20) return erc20.decimals;
    return usdcDecimals;
  })();
  const evmUsdc = useMemo<EvmUsdc | null>(
    () =>
      evmUsdcAddress && evmUsdcChainId !== undefined
        ? { address: evmUsdcAddress, chainId: evmUsdcChainId, symbol: usdcSymbol, decimals: usdcDecimals }
        : null,
    [evmUsdcAddress, evmUsdcChainId, usdcSymbol, usdcDecimals]
  );
  const midenUsdcFaucetId = fastToken?.midenFaucetId;
  const midenUsdcSymbol = fastToken?.midenSymbol ?? '';
  const midenUsdcDecimals = fastToken?.midenDecimals ?? 0;
  const midenUsdc = useMemo<MidenUsdc | null>(
    () =>
      midenUsdcFaucetId ? { faucetId: midenUsdcFaucetId, symbol: midenUsdcSymbol, decimals: midenUsdcDecimals } : null,
    [midenUsdcFaucetId, midenUsdcSymbol, midenUsdcDecimals]
  );
  // A chain not named yet while the snapshot loads is a wait, not a failure.
  const agglayerPending = agglayerChainId === undefined && bridgeConfig.status === 'loading';
  // The config moves the token or route below only on the opening amount step and never under a confirm, so a publish
  // cannot flip a deposit on its way to, or on, Review.
  const onAmountStep = relay ? relayStep === 'amount' : activeRoute?.name === ReceiveStep.ShowBridgePageTakeAmount;
  // What the picked chain offers, in the order a token it does not offer falls back to: Circle USDC, then native ETH,
  // then each Epoch token. An Epoch token that names the same contract as Circle's USDC or AggLayer's native ETH is
  // that row, with Fast as its other route. A registered ERC-20 is offered wherever ETH is, and is never a fallback.
  const ownRowCarries = useCallback(
    (entry: { address: string }) =>
      (circleFastToken !== undefined && sameTokenContract(entry.address, circleFastToken.address)) ||
      (agglayerFastToken !== undefined && sameTokenContract(entry.address, agglayerFastToken.address)),
    [circleFastToken, agglayerFastToken]
  );
  const fallbackTokens = useMemo(() => {
    const tokens: DepositToken[] = [];
    if (circleOffered) tokens.push('CIRCLE_USDC');
    if (agglayerChain) tokens.push('ETH');
    for (const candidate of epochTokens) {
      if (!ownRowCarries(candidate)) tokens.push({ kind: 'epoch', key: candidate.key });
    }
    return tokens;
  }, [circleOffered, epochTokens, agglayerChain, ownRowCarries]);
  const tokenOffered = erc20Picked
    ? agglayerChain !== null
    : fallbackTokens.some(candidate => depositTokenKey(candidate) === depositTokenKey(token));
  // A token the picked chain does not offer, the opening Circle USDC on a chain without Circle deposits included, moves
  // to the first token it does. Nothing moves while the config or Circle's availability is still loading.
  useEffect(() => {
    if (confirming.current || !onAmountStep) return;
    if (tokenOffered || bridgeConfig.status === 'loading' || usdcxPending) return;
    const first = fallbackTokens[0];
    if (first === undefined) return;
    selectToken(first);
    setRoute(routeForToken(first));
    setRouteChosen(false);
  }, [confirming, onAmountStep, tokenOffered, bridgeConfig.status, usdcxPending, fallbackTokens, selectToken]);
  // A Circle or ETH pick on the Fast route moves back to its own route when no Epoch token names the same contract,
  // including after the picked chain changes.
  useEffect(() => {
    if (confirming.current || !onAmountStep) return;
    if ((token === 'CIRCLE_USDC' || token === 'ETH') && route === 'epoch' && sharedFastToken === undefined) {
      setRoute(routeForToken(token));
    }
  }, [confirming, onAmountStep, token, route, sharedFastToken]);
  // The status page is the one step that leads to no route card these grey out.
  const routesAhead = relay ? relayStep !== 'processing' : activeRoute?.name !== ReceiveStep.ShowBridgePageStatus;
  const configuredFastAvailability = useFeatureAvailability('fastBridgeIn', {
    hold: routesAhead,
    chainId: sourceChainId
  });
  const configuredSlowAvailability = useFeatureAvailability('bridgeIn', {
    hold: routesAhead,
    chainId: agglayerChainId
  });
  // An Epoch token bridges through Epoch, and an ERC-20 only through AggLayer; ETH takes AggLayer, and Epoch too where
  // the chain's Epoch route lists it. The Epoch USDC can also take the AggLayer route where that route is on the same
  // chain.
  const slowAvailability: FeatureAvailability = (() => {
    if (ownFastKey !== null && (ownFastKey !== 'USDC' || !evmUsdcChainId || evmUsdcChainId !== agglayerChainId)) {
      return {
        state: 'unavailable',
        reason: 'not-configured',
        detail: 'AggLayer has no supported token on this chain'
      };
    }
    if (erc20Picked && erc20 === null) {
      return { state: 'unavailable', reason: 'not-configured', detail: t('bridgeDepositTokenNotListed') };
    }
    return configuredSlowAvailability;
  })();
  // The Fast card is open to an Epoch token the route lists, and to Circle's USDC or AggLayer's ETH while an Epoch
  // token on this chain names the same contract.
  const fastAvailability = useMemo<FeatureAvailability>(() => {
    if (token === 'CIRCLE_USDC' || token === 'ETH') {
      return sharedFastToken
        ? configuredFastAvailability
        : { state: 'unavailable', reason: 'not-configured', detail: 'The Epoch route lists no such token here' };
    }
    if (ownFastKey === null) {
      return { state: 'unavailable', reason: 'not-configured', detail: 'This token bridges through AggLayer only' };
    }
    if (fastToken === null) {
      return { state: 'unavailable', reason: 'not-configured', detail: t('bridgeDepositTokenNotListed') };
    }
    return configuredFastAvailability;
  }, [token, sharedFastToken, ownFastKey, fastToken, configuredFastAvailability, t]);

  // `confirming` and the state setters keep one identity for the life of the screen, so they are in the lists below
  // only for the lint rule: they never run a hook again.
  const handleAmountChange = useCallback(
    (value?: string) => {
      if (confirming.current) return;
      setAmount(value ?? '');
    },
    [confirming]
  );

  const handleTokenSelect = useCallback(
    (next: DepositToken) => {
      if (confirming.current) return;
      setTokenDrawerOpen(false);
      selectToken(next);
      setRoute(routeForToken(next));
      setRouteChosen(false);
    },
    [confirming, selectToken]
  );

  const handleOpenSwitchDrawer = useCallback(() => {
    if (confirming.current) return;
    setSwitchDrawerOpen(true);
  }, [confirming]);

  const handleOpenTokenDrawer = useCallback(() => {
    if (confirming.current) return;
    setTokenDrawerOpen(true);
  }, [confirming]);

  const handleOpenNetworkDrawer = useCallback(() => {
    if (confirming.current) return;
    setNetworkDrawerOpen(true);
  }, [confirming]);

  const handleNetworkSelect = useCallback(
    (next: BridgeNetwork) => {
      if (confirming.current) return;
      hapticLight();
      setNetworkDrawerOpen(false);
      if (next.chainId !== pickedChainId) setRouteChosen(false);
      setPickedChainId(next.chainId);
    },
    [confirming, pickedChainId]
  );

  const handleRouteChange = useCallback(
    (next: BridgeRoute) => {
      if (confirming.current) return;
      setRouteChosen(true);
      if (next === route) return;
      setRoute(next);
      setSlowStatus('idle');
      setSlowError(null);
    },
    [confirming, route, setSlowError, setSlowStatus]
  );

  return {
    token,
    selectToken,
    tokenDrawerOpen,
    setTokenDrawerOpen,
    networkDrawerOpen,
    setNetworkDrawerOpen,
    switchDrawerOpen,
    setSwitchDrawerOpen,
    route,
    setRoute,
    routeChosen,
    setRouteChosen,
    setPickedChainId,
    bridgeConfig,
    sourceNetworks,
    sourceChainId,
    usdcxSource,
    usdcxExecutorRoute,
    amount,
    setAmount,
    usdcxAvailability,
    usdcxAvailable,
    usdcxPending,
    allocatorUrl,
    usdPrices,
    nativeUsdFaucetId,
    agglayerChain,
    agglayerChainId,
    agglayerRecovery,
    epochTokens,
    epochTokensKey,
    circleOffered,
    sharedFastToken,
    ownFastKey,
    fastKey,
    fastToken,
    usdcSymbol,
    fastNative,
    depositTokens,
    holdings,
    offeredErc20s,
    erc20,
    erc20Picked,
    erc20Label,
    tokenSymbol,
    tokenLabel,
    deliveredSymbol,
    epochArrivingName,
    arrivingName,
    usdcDecimals,
    slowSourceDecimals,
    evmUsdc,
    midenUsdcFaucetId,
    midenUsdc,
    agglayerPending,
    ownRowCarries,
    configuredFastAvailability,
    slowAvailability,
    fastAvailability,
    handleAmountChange,
    handleTokenSelect,
    handleOpenSwitchDrawer,
    handleOpenTokenDrawer,
    handleOpenNetworkDrawer,
    handleNetworkSelect,
    handleRouteChange
  };
}
