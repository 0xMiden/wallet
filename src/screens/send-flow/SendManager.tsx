import React, { ChangeEvent, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { Clipboard } from '@capacitor/clipboard';
import { yupResolver } from '@hookform/resolvers/yup';
import { useForm } from 'react-hook-form';
import { v4 as uuid } from 'uuid';
import * as yup from 'yup';

import { useHiddenTokens } from 'app/hooks/useHiddenTokens';
import useNativeFeeFaucetId from 'app/hooks/useNativeFeeFaucetId';
import useVerificationBaseFee from 'app/hooks/useVerificationBaseFee';
import { HomeGroupPaneRoot } from 'app/layouts/HomeGroupPane';
import { usePageActive } from 'app/layouts/page-active';
import { useHideHomeActionsWhileOpen } from 'app/layouts/useHideHomeActionsWhileOpen';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { FlowStepStage } from 'components/flow/FlowStepStage';
import { InPlaceAnimationConfig, Navigator, NavigatorProvider, Route, useNavigator } from 'components/Navigator';
import { isQuoteReviewable } from 'lib/bridge/core/quote';
import { amountExceedsTokenDecimals, stringToBigInt, typedAmountExceedsBalance } from 'lib/i18n/numbers';
import { hasNoFeeAsset, maxSendableNative } from 'lib/miden/fees/spendable';
import { useAccount, useAllAccounts, useAllBalances, useAllTokensBaseMetadata } from 'lib/miden/front';
import { useFilteredContacts } from 'lib/miden/front/use-filtered-contacts.hook';
import { useSdkWasmReady } from 'lib/miden/front/use-sdk-wasm-ready';
import { resolveDisplayMetadata } from 'lib/miden/metadata/resolve';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import { isMidenNameSupported } from 'lib/miden/name/config';
import { formatMidenName, looksLikeMidenName, normalizeMidenNameInput } from 'lib/miden/name/encoding';
import { isMidenNameAbortedError } from 'lib/miden/name/errors';
import { resolveMidenName } from 'lib/miden/name/resolver';
import { getMidenNameScope, subscribeMidenNameScope } from 'lib/miden/name/scope';
import { sameWalletAccountId } from 'lib/miden/sdk/helpers';
import { buildContactKeyMap, lookupContactByAddress, normalizeMidenAddress } from 'lib/miden/transaction/recipient';
import { getEffectiveNetworkName, getEffectiveRpcUrl } from 'lib/miden-chain/effective-endpoints';
import { useHideNavbarWhileOpen } from 'lib/mobile/useHideNavbarWhileOpen';
import { useMobileBackHandler } from 'lib/mobile/useMobileBackHandler';
import { normalizeNearIntentsAddress } from 'lib/one-click/address';
import { isMobile } from 'lib/platform';
import { quoteExpiryMs, usdQuoteStatus } from 'lib/prices/amount';
import { evmQuote } from 'lib/prices/evm';
import { useQuoteClock } from 'lib/prices/use-quote-clock';
import { isScanAvailable, scanQRCode } from 'lib/qr';
import { isNewTransferTokenHeld, isRetiredTransferToken } from 'lib/remote-config/token-availability';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectAgglayerRegistryToken } from 'lib/remote-config/values';
import { useWalletStore } from 'lib/store';
import type { TelemetryStep } from 'lib/telemetry/types';
import {
  snapshotRecipientValidation,
  validateUiEvidence,
  type RecipientValidationStage
} from 'lib/telemetry/ui-producer-diagnostics';
import { useRouteDwell } from 'lib/telemetry/use-route-dwell';
import { usdcxPayoutFeeShortfall } from 'lib/usdcx/constant';
import { useBurnFeeReserve } from 'lib/usdcx/use-burn-fee-reserve';
import { useBurnMinimum } from 'lib/usdcx/use-burn-minimum';
import {
  isSepoliaWithdrawal,
  isUsdcxWithdrawalAvailable,
  isUsdcxWithdrawalNetwork,
  parseUsdcxAmount,
  usdcxBurnAmountIssue,
  usdcxMinimumBurn
} from 'lib/usdcx/withdrawal';
import { navigate, useLocation } from 'lib/woozie';
import { useOptionalCommandDrafts, type CommandDrafts } from 'screens/command/command-drafts';
import { isContactAddressChain } from 'screens/contacts/contact-network';
import {
  detectAddressChain,
  isValidEthereumAddress,
  isValidMidenAddress,
  isValidRecipientAddress,
  MidenAddressError
} from 'utils/miden';

import { AccountsListDrawer } from './AccountsList';
import { AddContactDrawer } from './AddContactDrawer';
import {
  BRIDGE_NETWORKS,
  isEpochBridgeNetwork,
  isSendNetworkId,
  SendNetworkId,
  sendNetworks,
  usdcxBridgeNetworks
} from './bridge-networks';
import { CommandSendComposer } from './CommandSendComposer';
import { ScanQrDrawer } from './ScanQrDrawer';
import { SelectRecipient, type SelectRecipientProps } from './SelectRecipient';
import { SelectTokenDrawer } from './SelectToken';
import {
  clearSendDraft,
  compactSendAdmissionKey,
  consumeSendDraft,
  hasOtherCompactSendAdmission,
  hasSendDraft,
  readCompactSendAdmission,
  sameSendDraft,
  setSendDraft,
  subscribeCompactSendHandoff
} from './send-draft';
import { sendNetworkKind } from './send-network-kind';
import {
  enterSendFlow,
  getSendSessionToken,
  hasActiveSendSession,
  hasOpenSendFlow,
  recordSendActionWithoutProgress,
  reportSendStep,
  settleSendFlow,
  transitionSendStep
} from './send-telemetry';
import { canSendTokenToNetwork, sendTokenRoutes } from './send-token-routes';
import { SendAmount, type SendAmountProps } from './SendAmount';
import { SendRoute, type SendRouteProps } from './SendRoute';
import {
  BridgeRoute,
  Contact,
  RecentRecipient,
  SendFlowAction,
  SendFlowActionId,
  SendFlowForm,
  SendFlowStep,
  UIToken
} from './types';
import { sameUIToken, uiTokenFromBalance } from './ui-token';
import { useEpochQuote } from './useEpochQuote';
import { useNearIntentsSendQuote } from './useNearIntentsSendQuote';
import { useRecentRecipients } from './useRecentRecipients';
import { useSendRouteEligibility } from './useSendRouteEligibility';
import { WalletType } from '../onboarding/types';

const ROUTES: Route[] = [
  {
    name: SendFlowStep.SelectRecipient,
    animationIn: 'push',
    animationOut: 'pop'
  },
  {
    name: SendFlowStep.SelectAmount,
    animationIn: 'push',
    animationOut: 'pop'
  },
  {
    name: SendFlowStep.Route,
    animationIn: 'push',
    animationOut: 'pop'
  }
];

/** Time to wait after the last keystroke before a Miden Name lookup starts. */
const MIDEN_NAME_RESOLVE_DEBOUNCE_MS = 400;

/**
 * Time to wait after the last keystroke before the recipient field shows an
 * error. A partly typed address is not valid yet; it must not turn red while
 * the user types. A scanned, pasted or picked recipient is complete and is
 * validated at once.
 */
export const RECIPIENT_VALIDATION_DEBOUNCE_MS = 1000;

function isRecipientPaste(event: ChangeEvent<HTMLTextAreaElement>) {
  return 'inputType' in event.nativeEvent && event.nativeEvent.inputType === 'insertFromPaste';
}

type MidenNameResolutionStatus = 'idle' | 'resolving' | 'resolved' | 'not-found' | 'error';

/** The lookup state of a recipient input that is a Miden Name (for example `alice.miden`). */
interface MidenNameResolution {
  /** The trimmed recipient input that this state is for. */
  input: string;
  status: MidenNameResolutionStatus;
  registryScope?: string;
  /** The label without ".miden". */
  label?: string;
  /** The resolved bech32 address. Only set when `status` is 'resolved'. */
  address?: string;
}

const IDLE_NAME_RESOLUTION: MidenNameResolution = { input: '', status: 'idle' };

function isSelfNameResolution(
  name: MidenNameResolution,
  recipientAddress: string | undefined,
  publicKey: string,
  registryScope = getMidenNameScope()
): boolean {
  return (
    name.status === 'resolved' &&
    name.input === recipientAddress?.trim() &&
    name.registryScope === registryScope &&
    name.address !== undefined &&
    sameWalletAccountId(name.address, publicKey)
  );
}

/** Context that the recipient schema gets from the form. */
interface RecipientValidationContext {
  /** The trimmed input of a Miden Name that resolved to an address. */
  resolvedMidenNameInput?: string;
}

/** True when the value is the Miden Name input that resolved to an address. */
function isResolvedMidenNameInput(value: string | undefined, context: RecipientValidationContext | undefined) {
  const input = context?.resolvedMidenNameInput;
  return !!input && value?.trim() === input;
}

const validations = {
  amount: yup
    .string()
    .required()
    .test('is-greater-than-zero', 'Amount must be greater than 0', value => {
      return parseFloat(value) > 0;
    }),
  // Chain-aware: a Miden bech32 address (same-chain) or a 0x address (bridge).
  // A Miden Name is valid only after it resolved; the form gives that input
  // through the schema context.
  recipientAddress: yup
    .string()
    .required()
    .test(
      'is-valid-address',
      'Invalid address',
      (value, testContext) =>
        isValidRecipientAddress(value ?? '') || isResolvedMidenNameInput(value, testContext.options.context)
    )
};

const validationSchema = yup.object().shape(validations).required();

const SEND_STEP_TELEMETRY: Readonly<Partial<Record<SendFlowStep, TelemetryStep>>> = {
  [SendFlowStep.SelectRecipient]: 'select_recipient',
  [SendFlowStep.SelectAmount]: 'select_amount',
  [SendFlowStep.Route]: 'select_route'
};

function stepForNavigatorRoute(routeName: unknown): TelemetryStep | undefined {
  return SEND_STEP_TELEMETRY[routeName as SendFlowStep];
}

function ensureSendFlowAtStep(step: unknown): void {
  if (!hasOpenSendFlow()) {
    enterSendFlow();
    const activeStep = stepForNavigatorRoute(step);
    if (activeStep) reportSendStep(activeStep);
  }
}

export interface SendManagerProps {
  isLoading: boolean;
  preselectedTokenId?: string | null;
  /** Values restored when the user backs out of the full-screen review page. */
  draft?: CommandDrafts['send'] | null;
  /** Recipient handed over by a contact's page, with its saved network for a `0x` contact. */
  preselectedRecipient?: string | null;
  preselectedNetwork?: string | null;
}

export const SendManager: React.FC<SendManagerProps> = ({
  isLoading,
  preselectedTokenId,
  draft,
  preselectedRecipient,
  preselectedNetwork
}) => {
  const { navigateTo, goBack, cardStack } = useNavigator();
  const command = useFlowPresentation() === 'command';
  const commandDrafts = useOptionalCommandDrafts();
  const restoredSendIntent = draft?.reviewId
    ? JSON.stringify([
        draft.reviewId,
        draft.amount,
        draft.recipientAddress,
        draft.tokenId,
        draft.bridgeNetwork,
        draft.bridgeRoute
      ])
    : undefined;
  const { pathname } = useLocation();
  const allAccounts = useAllAccounts();
  const { publicKey } = useAccount();
  const bridgeConfig = useBridgeConfigSnapshot();

  const { contacts: addressBookContacts } = useFilteredContacts();

  // Token picker is a bottom sheet over the Amount step, not a Navigator step.
  const [showTokenDrawer, setShowTokenDrawer] = useState(false);
  const tokenAnchorRef = useRef<HTMLButtonElement>(null);
  // Each recipient dropdown hangs from its own pill, so Escape returns focus to the control
  // that opened it rather than to the first pill in the shared row.
  const addressBookAnchorRef = useRef<HTMLElement>(null);
  const addContactAnchorRef = useRef<HTMLElement>(null);
  const scanAnchorRef = useRef<HTMLElement>(null);
  // Contact picker is likewise a bottom sheet over the recipient step.
  const [showContactsDrawer, setShowContactsDrawer] = useState(false);
  // EVM destination networks are selected in a bottom sheet from the recipient step.
  // Saving an unknown-but-valid recipient to the address book, also a bottom sheet.
  const [showAddContactDrawer, setShowAddContactDrawer] = useState(false);
  const [addContactSaving, setAddContactSaving] = useState(false);
  // Extension-only: the webcam QR scanner is a bottom sheet over the recipient
  // step (mobile scans through its native plugin instead — see onScan below).
  const [showScanDrawer, setShowScanDrawer] = useState(false);

  // Hide the floating BottomNav once the user moves past recipient selection,
  // so the step CTAs can sit at the actual bottom of the screen. SendManager
  // stays mounted inside HomePanes while another home-group page is
  // shown; the hook releases the hold while this page is not active.
  const currentStep = cardStack[cardStack.length - 1]?.name;
  const pastRecipientStep = currentStep !== SendFlowStep.SelectRecipient;
  useHideNavbarWhileOpen(pastRecipientStep);
  useHideHomeActionsWhileOpen(pastRecipientStep);

  const wasmReady = useSdkWasmReady();
  const allContactsList: Contact[] = useMemo(() => {
    void wasmReady;
    const walletContacts: Contact[] = allAccounts
      .filter(c => !publicKey || !sameWalletAccountId(c.publicKey, publicKey))
      .map(contact => ({
        id: contact.publicKey,
        name: contact.name,
        isOwned: true,
        contactType: contact.isPublic ? ('public' as const) : ('private' as const),
        isGuardian: contact.type === WalletType.Guardian
      }));

    const externalContacts: Contact[] = addressBookContacts
      .filter(
        c =>
          (!publicKey || !sameWalletAccountId(c.address, publicKey)) &&
          !allAccounts.some(acc => sameWalletAccountId(acc.publicKey, c.address))
      )
      .map(contact => ({
        id: contact.address,
        name: contact.name,
        isOwned: false,
        contactType: 'external' as const,
        network: BRIDGE_NETWORKS.find(n => n.id === contact.network)?.id
      }));

    return [...walletContacts, ...externalContacts];
  }, [allAccounts, addressBookContacts, publicKey, wasmReady]);

  const onClose = useCallback(() => {
    transitionSendStep('close');
    navigate('/');
  }, []);

  // Receive, offered on the amount step when the account has no MIDEN for the fee.
  const onReceive = useCallback(() => navigate('/receive'), []);

  // On-screen back for the steps after the recipient. Same rule as the hardware
  // back below: pop a step, or close the flow if a step somehow is the root.
  const onStepBack = useCallback(() => {
    if (cardStack.length > 1) {
      transitionSendStep('back', stepForNavigatorRoute(cardStack[cardStack.length - 2]?.name));
      goBack();
      return;
    }
    onClose();
  }, [cardStack, goBack, onClose]);

  // Handle mobile back button/gesture. Open bottom sheets close first;
  // otherwise back pops the Navigator step or exits the flow.
  useMobileBackHandler(() => {
    if (showAddContactDrawer) {
      // Consume the gesture either way, but do not tear the sheet down mid-write: SheetBody's
      // error node is the only place a failed save can be reported, and this path does not go
      // through the drawer's own dismiss guard.
      if (!addContactSaving) setShowAddContactDrawer(false);
      return true;
    }
    if (showContactsDrawer) {
      setShowContactsDrawer(false);
      return true;
    }
    if (showTokenDrawer) {
      setShowTokenDrawer(false);
      return true;
    }
    if (cardStack.length > 1) {
      transitionSendStep('back', stepForNavigatorRoute(cardStack[cardStack.length - 2]?.name));
      goBack(); // Go to previous step
      return true;
    }
    // On first step, close entire flow
    onClose();
    return true;
    // `addContactSaving` must stay in this list: the hook registers only when a dep changes, so a
    // handler reading it without it here keeps the closure captured while the save had not started.
  }, [showAddContactDrawer, addContactSaving, showContactsDrawer, showTokenDrawer, cardStack, goBack, onClose]);

  // Reset the leftover completion state on send-flow entry.
  //
  // `lastCompletedTxHash` is set by the send/swap success path and read by the
  // receipt view; entering /send is a clear "I'm starting a new transaction"
  // signal, so clear it (and, defensively, any `isTransactionModalOpen` flag —
  // the progress modal that used to consume it has been removed, so in practice
  // that branch no longer fires).
  //
  // Gated on `/send` (not run-once-on-mount): submit happens on the full-screen
  // `/send/review` route where TabLayout is unmounted, so the post-success
  // navigate('/') freshly mounts SendManager — a mount effect would instantly
  // null the Midenscan hash on the receipt.
  useEffect(() => {
    if (pathname !== '/send') return;
    const state = useWalletStore.getState();
    if (state.isTransactionModalOpen) {
      state.closeTransactionModal(true);
    }
    if (state.lastCompletedTxHash !== null) {
      state.setLastCompletedTxHash(null);
    }
  }, [pathname]);

  // Entering the send form begins the `send` flow. It deliberately outlives
  // this component: navigating to /send/review is a handoff (a draft is left
  // behind for back-restore), and the review page makes the terminal call. Any
  // other unmount is the user leaving the flow, so it is recorded as cancelled
  // rather than left as an unmatched `started`.
  // Gated on the route, NOT on mount. TabLayout renders this screen inside a
  // five-page stack that mounts every page at once and keeps them mounted, so
  // a mount-triggered flow fired on every single app open — reporting a send the
  // user had not asked for, and then never ending it, since switching away does
  // not unmount either. Every wallet launch produced a phantom abandoned send.
  // `pathname` is the stack's own source of truth for which page is showing.
  //
  // Dwelled on rather than merely current, because quick taps or back pops
  // through Send commit /send on the way past (see `useRouteDwell`).
  const pageActive = usePageActive();
  const onSendForm = pathname === '/send' && pageActive;
  const dwelledOnSend = useRouteDwell(onSendForm);
  const [adoptingReturn, setAdoptingReturn] = useState(() => onSendForm && hasActiveSendSession());
  const onSendRoute = onSendForm && (dwelledOnSend || adoptingReturn);
  useEffect(() => {
    if (adoptingReturn && (!onSendForm || dwelledOnSend)) {
      setAdoptingReturn(false);
    }
  }, [adoptingReturn, dwelledOnSend, onSendForm]);
  // Set when this screen navigates to review. That unmount is the handoff, not
  // the user leaving, so the review page still owns the terminal call.
  const reviewHandoffRef = useRef(false);
  useEffect(() => {
    if (!onSendRoute) return;
    enterSendFlow();
    return () => {
      if (reviewHandoffRef.current) return;
      settleSendFlow(flow => flow.cancel());
    };
  }, [onSendRoute]);

  // Returning from `/send/review` on a retained layer (mobile slide) flips
  // `onSendForm` false -> true without remounting `SendManager`: clear the
  // handoff guard (so leaving `/send` later cancels cleanly) and adopt/reopen
  // the flow when a send session exists.
  const wasOnSendFormRef = useRef(onSendForm);
  useEffect(() => {
    const returnedToForm = onSendForm && !wasOnSendFormRef.current;
    wasOnSendFormRef.current = onSendForm;
    if (!returnedToForm) return;
    reviewHandoffRef.current = false;
    if (hasActiveSendSession()) {
      setAdoptingReturn(true);
      enterSendFlow();
    }
  }, [onSendForm]);

  // Report the step the user reached, so an abandoned send says WHERE it was
  // abandoned. Without it every drop-out arrives as one bare `send_started` and
  // "people give up at the amount screen" is not a statement the data can make.
  // Derived from the navigator rather than pushed at each transition, so a step
  // reached by back-navigation or by draft restore counts the same as one
  // reached by tapping forward.
  //
  // Keyed on the route gate as well as the step: the flow now begins when the
  // user arrives at /send, which is AFTER this screen mounted inside the
  // stack. Without `onSendRoute` here, the first step would be reported into
  // a flow that did not exist yet and every send would arrive stepless.
  useEffect(() => {
    if (!onSendRoute || !onSendForm) return;
    const step = stepForNavigatorRoute(currentStep);
    if (step) reportSendStep(step);
  }, [currentStep, onSendForm, onSendRoute]);

  const registryScope = useSyncExternalStore(subscribeMidenNameScope, getMidenNameScope);
  const draftName = draft?.midenName;
  const restoredName =
    draftName && (draft?.recipientAddress === draftName.input || draft?.recipientAddress === draftName.address)
      ? draftName
      : undefined;
  // A restored name keeps its typed value, but only reuses a lookup from the same registry.
  const [cachedNameResolution, setNameResolution] = useState<MidenNameResolution>(() =>
    restoredName?.registryScope === registryScope && isMidenNameSupported()
      ? { ...restoredName, input: restoredName.input.trim(), status: 'resolved' }
      : IDLE_NAME_RESOLUTION
  );
  const nameResolution =
    cachedNameResolution.registryScope === registryScope ? cachedNameResolution : IDLE_NAME_RESOLUTION;
  const nameResolutionRef = useRef(nameResolution);
  const nameLookupTimingRef = useRef<{ input: string; startedAt: number } | null>(null);
  const logNameLookupStage = useCallback((input: string, stage: string) => {
    const timing = nameLookupTimingRef.current;
    if (timing?.input !== input) return;
    console.log(`[registry-debug] resolve.ui:${stage}`, {
      elapsedMs: Math.round(performance.now() - timing.startedAt)
    });
  }, []);
  nameResolutionRef.current = nameResolution;
  const resolvedMidenNameInput = nameResolution.status === 'resolved' ? nameResolution.input : undefined;
  const recipientValidationContext = useMemo<RecipientValidationContext>(
    () => ({ resolvedMidenNameInput }),
    [resolvedMidenNameInput]
  );

  const {
    register,
    watch,
    setError,
    clearErrors,
    setValue,
    getValues,
    trigger,
    formState: { errors }
  } = useForm<SendFlowForm>({
    defaultValues: {
      amount: draft?.amount,
      recipientAddress: restoredName?.input ?? draft?.recipientAddress,
      token: undefined,
      bridgeNetwork: draft?.bridgeNetwork,
      bridgeRoute: draft?.bridgeRoute ?? 'epoch'
    },
    context: recipientValidationContext,
    resolver: yupResolver(validationSchema) as any
  });

  useEffect(() => {
    register('amount');
    register('recipientAddress');
    register('token');
    register('bridgeNetwork');
    register('bridgeRoute');
  }, [register]);

  const saveCommandDraft = useCallback(
    (changes: Partial<CommandDrafts['send']>) => {
      const admission = commandDrafts?.readSendAdmission();
      if (!commandDrafts || (admission && (admission.status === 'pending' || admission.intent === restoredSendIntent)))
        return;
      const previous = commandDrafts.readDraft('send');
      const network = getValues('bridgeNetwork');
      commandDrafts.writeDraft('send', {
        ...previous,
        amount: getValues('amount') ?? '',
        recipientAddress: getValues('recipientAddress') ?? '',
        tokenId: getValues('token')?.id ?? previous?.tokenId ?? '',
        bridgeNetwork: network === 'miden' ? undefined : network,
        bridgeRoute: getValues('bridgeRoute'),
        midenName: changes.recipientAddress === undefined ? previous?.midenName : undefined,
        ...changes
      });
    },
    [commandDrafts, getValues, restoredSendIntent]
  );

  const amount = watch('amount');
  const recipientAddress = watch('recipientAddress');
  const token = watch('token');
  const pickedNetwork = watch('bridgeNetwork');
  const bridgeNetwork = pickedNetwork === 'miden' ? undefined : pickedNetwork;
  const bridgeRoute = watch('bridgeRoute');

  // A recipient on another chain (0x, Solana, Bitcoin, NEAR) routes cross-chain instead of a same-chain Miden send.
  const chain = detectAddressChain(recipientAddress ?? '');
  // Undefined for a Miden address.
  const networkKind = sendNetworkKind(chain);
  const isBridge = !!recipientAddress && networkKind !== undefined;
  // The name and address of a recipient input that is a resolved Miden Name.
  // Undefined for every other input.
  const resolvedMidenName = useMemo(() => {
    const { status, input, label, address } = nameResolution;
    if (status !== 'resolved' || !label || !address || input !== (recipientAddress ?? '').trim()) return undefined;
    return { label, address, input: recipientAddress, registryScope };
  }, [nameResolution, recipientAddress, registryScope]);
  // The address that the send goes to: the resolved address for a Miden Name,
  // else the input.
  const effectiveRecipientAddress = resolvedMidenName?.address ?? recipientAddress;
  const resolvedNameIsSelf = isSelfNameResolution(nameResolution, recipientAddress, publicKey, registryScope);
  // The bridge networks and the NEAR Intents chains. One array per config snapshot, so effects can depend on it.
  const offeredNetworks = sendNetworks(isUsdcxWithdrawalNetwork());
  // The selected destination, only when it is offered and matches the address chain.
  const offeredNetwork = offeredNetworks.find(n => n.id === bridgeNetwork);
  const selectedNetwork = isBridge && offeredNetwork?.kind === networkKind ? offeredNetwork : undefined;
  // Epoch, Agglayer and USDCx serve only a network with a bridge and an EVM chain id.
  const bridgeChainId = selectedNetwork?.bridge ? selectedNetwork.chainId : undefined;
  const destinationChainId = bridgeChainId;
  const contactByKey = useMemo(() => {
    void wasmReady;
    return buildContactKeyMap(allContactsList, contact => contact.id);
  }, [allContactsList, wasmReady]);
  const selectedContact = useMemo(
    () => lookupContactByAddress(contactByKey, effectiveRecipientAddress),
    [contactByKey, effectiveRecipientAddress]
  );
  const recipientName = resolvedMidenName ? formatMidenName(resolvedMidenName.label) : selectedContact?.name;

  // A Solana, Bitcoin or NEAR address needs NEAR Intents for its chain. Derived on each render, so the message
  // follows the config when it arrives or changes.
  const recipientNetworkUnsupported =
    isBridge && networkKind !== 'evm' && !offeredNetworks.some(n => n.kind === networkKind);
  const recipientError =
    errors.recipientAddress?.message?.toString() ??
    (resolvedNameIsSelf ? 'cannotSendToSelf' : recipientNetworkUnsupported ? 'recipientNetworkUnsupported' : undefined);
  const isValidRecipient =
    !resolvedNameIsSelf &&
    !errors.recipientAddress &&
    !recipientNetworkUnsupported &&
    validations.recipientAddress.isValidSync(recipientAddress, { context: recipientValidationContext });
  const isMidenRecipient = !isBridge && isValidRecipient;
  const displayedNetwork: SendNetworkId | undefined = isMidenRecipient
    ? 'miden'
    : isValidRecipient
      ? selectedNetwork?.id
      : pickedNetwork === 'miden'
        ? pickedNetwork
        : offeredNetwork?.id;
  // A network that only USDCx serves takes only USDCx. NEAR Intents and Epoch take other tokens.
  const displayedSendNetwork = offeredNetworks.find(n => n.id === displayedNetwork);
  const usdcxOnly =
    !!displayedSendNetwork?.bridge &&
    !displayedSendNetwork.nearIntentsChainId &&
    !isEpochBridgeNetwork(displayedNetwork);
  // A valid address that isn't in the wallet or the address book can be saved
  // straight from the recipient step — the pill offers "Add to contacts?".
  // The address book takes only Miden and EVM addresses.
  const canAddContact = isValidRecipient && !selectedContact && isContactAddressChain(chain);

  // Previous recipients, resolved against the contact list for display names.
  const recentSendRecipients = useRecentRecipients(publicKey);
  const recents: RecentRecipient[] = useMemo(
    () =>
      recentSendRecipients.map(recipient => ({
        ...recipient,
        name: lookupContactByAddress(contactByKey, recipient.address)?.name
      })),
    [recentSendRecipients, contactByKey]
  );

  // Keep the choice through partial input and route availability changes.
  useEffect(() => {
    const incompatible = isMidenRecipient
      ? bridgeNetwork !== undefined
      : (isValidRecipient || recipientNetworkUnsupported) &&
        isBridge &&
        (pickedNetwork === 'miden' || (offeredNetwork !== undefined && !selectedNetwork));
    if (!incompatible) return;
    setValue('bridgeNetwork', undefined);
    saveCommandDraft({ bridgeNetwork: undefined });
  }, [
    isMidenRecipient,
    bridgeNetwork,
    isValidRecipient,
    recipientNetworkUnsupported,
    isBridge,
    pickedNetwork,
    offeredNetwork,
    selectedNetwork,
    setValue,
    saveCommandDraft
  ]);

  // Forward-quote the USDC output for the Fast (Epoch) route, so the Route
  // screen can show a live fee regardless of which route is selected.
  const amountBaseUnits = useMemo(() => {
    if (!token || !amount || !validations.amount.isValidSync(amount)) return undefined;
    // A finer amount stays on screen and is never quoted from its truncated base units.
    if (amountExceedsTokenDecimals(amount, token.decimals)) return undefined;
    try {
      return stringToBigInt(amount, token.decimals);
    } catch {
      return undefined;
    }
  }, [token, amount]);

  const usdcxAvailable = isUsdcxWithdrawalAvailable(token?.id, destinationChainId);
  // Set while the effect below, not the user, moved the route off Epoch, so it can move back once Epoch recovers.
  const routeMovedOffEpochRef = useRef(false);
  // True while this effect, not the user, set the NEAR Intents route (a network that only NEAR Intents serves).
  const nearIntentsRouteIsAutomaticRef = useRef(false);
  useEffect(() => {
    // NEAR Intents is the only route to a network that no bridge serves (Solana, Bitcoin, NEAR).
    if (selectedNetwork && !selectedNetwork.bridge) {
      if (bridgeRoute !== 'near-intents') {
        nearIntentsRouteIsAutomaticRef.current = true;
        setValue('bridgeRoute', 'near-intents');
      }
      return;
    }
    if (bridgeRoute === 'near-intents') {
      // Keep the route until a network is selected. Keep a route that the user selected while NEAR Intents serves
      // the network. Else go back to the default route of a bridge network.
      if (!selectedNetwork) return;
      if (!nearIntentsRouteIsAutomaticRef.current && selectedNetwork.nearIntentsChainId) return;
      nearIntentsRouteIsAutomaticRef.current = false;
      setValue('bridgeRoute', usdcxAvailable ? 'usdcx' : 'epoch');
      return;
    }
    if (usdcxAvailable && bridgeRoute !== 'usdcx') setValue('bridgeRoute', 'usdcx');
    if (!usdcxAvailable && bridgeRoute === 'usdcx' && destinationChainId === undefined) {
      setValue('bridgeRoute', 'epoch');
    }
    if (!usdcxAvailable && token && destinationChainId !== undefined) {
      const routes = sendTokenRoutes(bridgeConfig, token.id, destinationChainId);
      const selected = bridgeRoute ?? 'epoch';
      if (routeMovedOffEpochRef.current && selected === 'agglayer' && routes.epoch) {
        routeMovedOffEpochRef.current = false;
        setValue('bridgeRoute', 'epoch');
        return;
      }
      const nextRoute = routes.epoch ? 'epoch' : 'agglayer';
      if (routes[nextRoute] && !routes[selected] && (!command || selected !== 'usdcx')) {
        routeMovedOffEpochRef.current = nextRoute === 'agglayer';
        setValue('bridgeRoute', nextRoute);
      }
    }
  }, [selectedNetwork, usdcxAvailable, bridgeRoute, setValue, token, destinationChainId, bridgeConfig, command]);

  // Legacy route cards preview their variable payout fee before selection.
  const availableUsdcxChainId = useMemo(
    () =>
      usdcxAvailable && bridgeChainId !== undefined
        ? usdcxBridgeNetworks().find(network => network.id === bridgeNetwork)?.chainId
        : undefined,
    [usdcxAvailable, bridgeChainId, bridgeNetwork]
  );
  // The token may also be sent through NEAR Intents. Only the selected Circle route owns these checks.
  const usdcxChainId = bridgeRoute === 'usdcx' ? availableUsdcxChainId : undefined;
  const sepoliaBurn = isSepoliaWithdrawal(usdcxChainId);
  // Compact Send chooses a provider after Amount. RouteOptions replaces Epoch and AggLayer with
  // Circle for this token, but may also offer NEAR Intents. Until Route, use the common fee reserve.
  const sharedSepolia = !command && sepoliaBurn && selectedNetwork?.nearIntentsChainId !== undefined;
  const prepareBurn = !sharedSepolia || currentStep === SendFlowStep.Route;
  const faucetMinimum = useBurnMinimum(sepoliaBurn && prepareBurn);
  const burnMinimum = sepoliaBurn ? usdcxMinimumBurn(faucetMinimum, usdcxChainId) : undefined;
  const burnUnits = sepoliaBurn && amount ? parseUsdcxAmount(amount) : amountBaseUnits;
  const burnIssue = useMemo(() => {
    if (usdcxChainId === undefined || !amount) return;
    if (burnMinimum !== undefined) return usdcxBurnAmountIssue(burnUnits, burnMinimum, usdcxChainId);
    const fee = burnUnits && usdcxPayoutFeeShortfall(usdcxChainId, burnUnits);
    return fee ? { key: 'usdcxSendMoreThanPayoutFee', values: fee } : undefined;
  }, [amount, burnMinimum, burnUnits, usdcxChainId]);

  const trimmedRecipient = recipientAddress?.trim() ?? '';
  const epochQuoteEnabled = isBridge && isValidRecipient && bridgeChainId !== undefined && !usdcxAvailable;
  const epochQuote = useEpochQuote({
    destinationChainId: bridgeChainId,
    amount: amountBaseUnits,
    faucetId: token?.id,
    destinationAddress: trimmedRecipient,
    senderPublicKey: publicKey ?? undefined,
    enabled: epochQuoteEnabled
  });
  const epochExpiry = epochQuote.validity?.kind === 'time' ? epochQuote.validity.expiresAt : undefined;
  useQuoteClock(epochExpiry);
  const epochReviewQuote = useMemo(
    () =>
      !epochQuote.loading && !epochQuote.error && epochQuote.amount !== undefined && epochQuote.validity
        ? { kind: 'epoch' as const, received: epochQuote.amount, validity: epochQuote.validity }
        : undefined,
    [epochQuote.amount, epochQuote.error, epochQuote.loading, epochQuote.validity]
  );
  const currentEpochQuote = isQuoteReviewable(epochReviewQuote, Date.now()) ? epochReviewQuote : undefined;
  const requiresEpochQuote = isBridge && (bridgeRoute ?? 'epoch') === 'epoch';

  // The NEAR Intents quote input of the Route step, when NEAR Intents serves the selected network.
  const nearIntentsChainId = selectedNetwork?.nearIntentsChainId;
  const nearIntents = useMemo(
    () =>
      nearIntentsChainId !== undefined && networkKind !== undefined
        ? {
            chainId: nearIntentsChainId,
            recipient: normalizeNearIntentsAddress(networkKind, trimmedRecipient),
            amount: amountBaseUnits
          }
        : undefined,
    [nearIntentsChainId, networkKind, trimmedRecipient, amountBaseUnits]
  );

  // The one NEAR Intents quote of the send flow: the Route step and the Command composer both read it.
  const nearIntentsQuote = useNearIntentsSendQuote({
    chainId: nearIntents?.chainId,
    faucetId: token?.id ?? '',
    amount: nearIntents?.amount,
    recipient: nearIntents?.recipient,
    enabled:
      pathname === '/send' &&
      isBridge &&
      isValidRecipient &&
      nearIntents !== undefined &&
      (command || currentStep === SendFlowStep.Route)
  });
  const routeEligibility = useSendRouteEligibility(
    token?.id ?? '',
    destinationChainId,
    bridgeRoute ?? 'epoch',
    usdcxAvailable,
    pathname === '/send' && isBridge && (command || currentStep === SendFlowStep.Route),
    command ? nearIntentsQuote.status === 'ready' : nearIntents !== undefined
  );

  // E2E-only hook: mirror the forward-quote's state so the harness can assert on
  // WHY a quote is missing instead of on the "$" the fee happens to render.
  // `fastFeeUsd` below is undefined for unrelated reasons - no token, an unpriced, unscaled or
  // nominally priced one, no amount, or no quote - and all paint the same empty-value placeholder,
  // so a test gated on the rendered text cannot tell a quote-service outage from a token that never
  // loaded. `useEpochQuote` already captures the failure reason and nothing reads
  // it. Mirrors the __TEST_STORE__ / __TEST_SET_SHARE_PRIVATELY__ gate; zero
  // production impact.
  useEffect(() => {
    if (process.env.MIDEN_E2E_TEST !== 'true') return;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).__TEST_EPOCH_QUOTE__ = {
      enabled: epochQuoteEnabled,
      loading: epochQuote.loading,
      amount: epochQuote.amount ?? null,
      symbol: epochQuote.symbol ?? null,
      error: epochQuote.error ?? null,
      hasToken: !!token,
      hasAmount: amountBaseUnits != null,
      fiatPrice: token?.fiatPrice ?? null
    };
  }, [
    epochQuoteEnabled,
    epochQuote.loading,
    epochQuote.amount,
    epochQuote.symbol,
    epochQuote.error,
    token,
    amountBaseUnits
  ]);

  // Re-render when the sent token's quote expires, so the fee below stops using it on time.
  useQuoteClock(token?.fiatPriceExpiresAt);
  const fastQuoteExpired = token?.fiatPriceExpiresAt !== undefined && Date.now() >= token.fiatPriceExpiresAt;

  const tokenPrices = useWalletStore(s => s.tokenPrices);
  // The USD price of the Epoch output token, from the same source as the Review's "You receive" line
  // (`EvmUsdValue`): the destination chain and the token contract, never the display symbol.
  const fastOutputQuote = evmQuote(tokenPrices, bridgeChainId, epochQuote.address, bridgeConfig);
  // Re-render when the output token's quote becomes stale, so the fee below stops using it on time.
  useQuoteClock(quoteExpiryMs(fastOutputQuote));
  const fastOutputPrice = usdQuoteStatus(fastOutputQuote) === 'ready' ? fastOutputQuote?.price : undefined;

  // Fast-route fee = the USD value the user sends minus the USD value of the output they receive.
  const fastFeeUsd = useMemo(() => {
    // Unpriced (0), unscaled or at the nominal $1 (a display figure, not a quote), the input has no
    // dollar value, and a fee from it is invented. An output token with no ready USD price (none,
    // nominal or stale) also gives no fee.
    if (
      !token ||
      !token.scaleIsKnown ||
      !(token.fiatPrice > 0) ||
      token.fiatPriceIsNominal ||
      fastQuoteExpired ||
      !amount ||
      !currentEpochQuote ||
      fastOutputPrice === undefined
    ) {
      return undefined;
    }
    const input = parseFloat(amount) * token.fiatPrice;
    const output = parseFloat(currentEpochQuote.received) * fastOutputPrice;
    if (!isFinite(input) || !isFinite(output)) return undefined;
    return Math.max(0, input - output);
  }, [token, amount, currentEpochQuote, fastQuoteExpired, fastOutputPrice]);

  // Pre-select token when navigating from token detail page
  const allTokensBaseMetadata = useAllTokensBaseMetadata();
  const { data: balanceData, isLoading: balancesLoading } = useAllBalances(publicKey, allTokensBaseMetadata);
  const nativeFaucetId = useNativeFeeFaucetId();
  const verificationBaseFee = useVerificationBaseFee();
  const { loaded: hiddenTokensLoaded, isHidden } = useHiddenTokens(publicKey);
  // A Developer Settings save drops every cached balance, so after a network change balances read as loading.
  const tokenScope = `${publicKey}:${getEffectiveNetworkName()}:${getEffectiveRpcUrl()}`;
  const previousTokenScopeRef = useRef(tokenScope);
  const automaticTokenIdRef = useRef<string | null>(null);
  // The held tokens a send could spend, before the destination's routes are applied.
  const sendableHoldings = useMemo(() => {
    if (isLoading || balancesLoading || !hiddenTokensLoaded || !publicKey || !balanceData) return [];
    if (hasNoFeeAsset(balanceData, nativeFaucetId, verificationBaseFee)) return [];
    return balanceData.filter(row => {
      if (
        isHidden(row.tokenId) ||
        !hasKnownScale(row.metadata) ||
        isNewTransferTokenHeld(bridgeConfig, row.tokenId, nativeFaucetId)
      )
        return false;
      const available =
        row.tokenId === nativeFaucetId
          ? maxSendableNative(row.balance, verificationBaseFee, row.metadata.decimals)
          : row.balance;
      return Number.isFinite(available) && available > 0;
    });
  }, [
    isLoading,
    balancesLoading,
    hiddenTokensLoaded,
    publicKey,
    balanceData,
    nativeFaucetId,
    verificationBaseFee,
    isHidden,
    bridgeConfig
  ]);
  const defaultCandidates = useMemo(
    () => sendableHoldings.filter(row => canSendTokenToNetwork(bridgeConfig, row.tokenId, selectedNetwork)),
    [sendableHoldings, bridgeConfig, selectedNetwork]
  );
  // Balances and prices refresh on timers, so the preselection is applied once per id and a
  // refresh only rebuilds whichever token is in the form; re-applying it undid the user's pick.
  // Rebuilding the whole token lets a placeholder scale recover once the real metadata lands.
  const appliedPreselectionRef = useRef<string | null>(null);
  useEffect(() => {
    if (previousTokenScopeRef.current !== tokenScope) {
      previousTokenScopeRef.current = tokenScope;
      appliedPreselectionRef.current = null;
      automaticTokenIdRef.current = null;
      setValue('token', undefined);
      setValue('amount', '');
    }
    if (!preselectedTokenId) appliedPreselectionRef.current = null;
    if (!balanceData) return;
    if (preselectedTokenId && appliedPreselectionRef.current !== preselectedTokenId) {
      const match = balanceData.find(t => t.tokenId === preselectedTokenId);
      // A link is a new selection; a restored draft is the user's own, so only a retired faucet keeps it out.
      const held = draft
        ? isRetiredTransferToken(bridgeConfig, preselectedTokenId, nativeFaucetId)
        : isNewTransferTokenHeld(bridgeConfig, preselectedTokenId, nativeFaucetId);
      if (match && !held && canSendTokenToNetwork(bridgeConfig, preselectedTokenId, selectedNetwork)) {
        appliedPreselectionRef.current = preselectedTokenId;
        automaticTokenIdRef.current = null;
        setValue('token', uiTokenFromBalance(match, tokenPrices));
        return;
      }
      if (draft && held) {
        appliedPreselectionRef.current = preselectedTokenId;
        setValue('amount', '');
      }
    }
    let current = getValues('token');
    if (current && isRetiredTransferToken(bridgeConfig, current.id, nativeFaucetId)) {
      automaticTokenIdRef.current = null;
      setValue('token', undefined);
      setValue('amount', '');
      current = undefined;
    }
    if (
      current &&
      automaticTokenIdRef.current === current.id &&
      !isLoading &&
      !balancesLoading &&
      hiddenTokensLoaded &&
      // Holdings, not route-filtered candidates: a route the destination loses clears the token only through the
      // destination check below, so a config refresh alone keeps it.
      !sendableHoldings.some(row => row.tokenId === current?.id)
    ) {
      automaticTokenIdRef.current = null;
      setValue('token', undefined);
      setValue('amount', '');
      current = undefined;
    }
    if (!current) {
      // Explicit links and restored drafts own preselection, even while their row is absent.
      // The only token they could send, else the network's own (USDCX).
      const preset =
        defaultCandidates.length === 1
          ? defaultCandidates[0]
          : defaultCandidates.find(row => row.tokenId === nativeFaucetId);
      if (!preselectedTokenId && preset) {
        automaticTokenIdRef.current = preset.tokenId;
        setValue('token', uiTokenFromBalance(preset, tokenPrices));
      }
      return;
    }
    const held = balanceData.find(t => t.tokenId === current.id);
    // A token that left a loaded snapshot has nothing to send; its old balance would still confirm.
    if (!held && balancesLoading) return;
    const metadata = resolveDisplayMetadata(
      current.id,
      {
        [current.id]: allTokensBaseMetadata[current.id] ?? {
          symbol: current.name,
          name: current.name,
          decimals: current.decimals,
          scaleIsUnknown: !current.scaleIsKnown
        }
      },
      nativeFaucetId
    );
    const refreshed = uiTokenFromBalance(held ?? { tokenId: current.id, metadata, balance: 0 }, tokenPrices);
    if (sameUIToken(refreshed, current)) return;
    setValue('token', refreshed);
  }, [
    preselectedTokenId,
    draft,
    tokenScope,
    token,
    isLoading,
    hiddenTokensLoaded,
    defaultCandidates,
    sendableHoldings,
    balanceData,
    balancesLoading,
    tokenPrices,
    allTokensBaseMetadata,
    nativeFaucetId,
    setValue,
    getValues,
    bridgeConfig,
    selectedNetwork
  ]);

  // Only the token Continue would send: the chosen one, else a link not yet applied. The picker explains the rows it
  // leaves out, and a retired token goes silently.
  const sendingTokenId = token?.id ?? (draft ? undefined : (preselectedTokenId ?? undefined));
  const tokenHeld =
    isNewTransferTokenHeld(bridgeConfig, sendingTokenId, nativeFaucetId) &&
    !isRetiredTransferToken(bridgeConfig, sendingTokenId, nativeFaucetId);

  // Clear a token that the selected destination cannot receive. Only a new destination or a new token clears it: a
  // config refresh whose read failed for a moment keeps the user's token and amount, and Continue stays blocked.
  const checkedSelectionRef = useRef<{ chainId?: number; nearIntentsChainId?: string; tokenId?: string }>({});
  const selectedNearIntentsChainId = selectedNetwork?.nearIntentsChainId;
  useEffect(() => {
    const checked = checkedSelectionRef.current;
    // A destination the config stops offering for a moment reads as no destination; it is not a new one, so its return
    // is not a change either.
    const chainId = destinationChainId ?? checked.chainId;
    if (
      checked.chainId === chainId &&
      checked.nearIntentsChainId === selectedNearIntentsChainId &&
      checked.tokenId === token?.id
    )
      return;
    checkedSelectionRef.current = { chainId, nearIntentsChainId: selectedNearIntentsChainId, tokenId: token?.id };
    if (token && !canSendTokenToNetwork(bridgeConfig, token.id, selectedNetwork)) {
      setValue('token', undefined);
      setValue('amount', '');
    }
  }, [bridgeConfig, destinationChainId, selectedNearIntentsChainId, selectedNetwork, token, setValue]);

  // What the user may actually send. The fee is withdrawn from this account's own
  // vault, so the full NATIVE balance is not spendable -- a send of everything is
  // accepted here and then fails in the epilogue on its own fee, which is the failure
  // `maxSendableNative` exists to prevent and which nothing was calling it to prevent.
  // Non-native tokens are unaffected (their fee comes out of a different asset), and
  // `maxSendableNative` fails open on an unknown or zero fee, so a zero-fee chain and
  // the pre-discovery window both keep the full balance.
  //
  // A USDCx burn of the native token costs more than that static reserve (on mainnet its fee plus the
  // faucet execution sponsorship came to 36 base fees against a reserve of 30, so "Max" failed with a
  // vault shortfall). Its cost is measured by a dry run of the burn, and the cap holds back the larger
  // of the two reserves. Until the measurement lands the burn has no cap at all: Max and Continue stay
  // disabled, the amount field says why, and Available keeps the static figure.
  // Keyed on the account and chain only, so editing the recipient never measures again.
  const feeChainId = prepareBurn && !(sharedSepolia && burnIssue) ? usdcxChainId : undefined;
  const burnFeeTarget = useMemo(
    () =>
      publicKey && token && nativeFaucetId !== null && token.id === nativeFaucetId && feeChainId !== undefined
        ? { accountPublicKey: publicKey, destinationChainId: feeChainId }
        : undefined,
    [publicKey, token, nativeFaucetId, feeChainId]
  );
  const burnFee = useBurnFeeReserve(burnFeeTarget);
  const burnFeeUnmeasured = burnFeeTarget !== undefined && burnFee.status !== 'measured';
  const burnFeeMessage = burnFee.status === 'failed' ? 'usdcxBurnFeeUnavailable' : 'usdcxBurnFeeMeasuring';
  const spendableBalance = useMemo(() => {
    if (!token) return 0;
    if (nativeFaucetId === null || token.id !== nativeFaucetId) return token.balance;
    const staticCap = maxSendableNative(token.balance, verificationBaseFee, token.decimals);
    if (burnFee.reserve === undefined) return staticCap;
    const burnCap = Math.max(0, token.balance - Number(burnFee.reserve) / 10 ** token.decimals);
    return Math.min(staticCap, burnCap);
  }, [token, nativeFaucetId, verificationBaseFee, burnFee.reserve]);

  // On a shared destination a failed or unaffordable burn must leave the other card selectable.
  const burnOverCap = !!(
    burnFeeTarget &&
    amount &&
    token &&
    typedAmountExceedsBalance(amount, spendableBalance, token.decimals)
  );
  const burnFeeIssue = burnFeeUnmeasured ? burnFeeMessage : burnOverCap ? 'insufficientFeeAsset' : undefined;
  const routeFeeIssue = sharedSepolia ? burnFeeIssue : undefined;
  const routeBlocked =
    isBridge &&
    (routeEligibility.blocked ||
      (sepoliaBurn && !!burnIssue) ||
      !!routeFeeIssue ||
      (requiresEpochQuote && !currentEpochQuote));
  const previewChainId = isSepoliaWithdrawal(availableUsdcxChainId) ? usdcxChainId : availableUsdcxChainId;
  const usdcxPayout: SendRouteProps['usdcxPayout'] =
    previewChainId === undefined || burnUnits === undefined
      ? undefined
      : { chainId: previewChainId, amount: burnUnits, minimum: burnMinimum, feeIssue: routeFeeIssue };

  // Shown on the Amount step so the quoted "Available" is the number the validation
  // below actually enforces. The form's own `token` keeps the true balance, which is
  // what review and submit read.
  const spendableToken = useMemo(
    () => (token ? { ...token, balance: spendableBalance } : token),
    [token, spendableBalance]
  );

  // Re-validate the amount whenever the selected token changes. In the new
  // flow the user can type an amount before picking a token, so the balance
  // check in onAmountChange may have run with no token (or a different one).
  // Without this, an over-balance amount could reach Review with Confirm
  // still enabled.
  useEffect(() => {
    // A resolved fee shortfall matters before typing, but the balance hook's
    // initial zero is a loading placeholder, not evidence of missing MIDEN.
    if (!balancesLoading && hasNoFeeAsset(balanceData ?? [], nativeFaucetId, verificationBaseFee)) {
      setError('amount', { type: 'manual', message: 'insufficientFeeAsset' });
      return;
    }
    // Ahead of every amount check, so a restored or earlier amount never passes against the static cap.
    if (burnFeeUnmeasured) {
      setError('amount', { type: 'manual', message: burnFeeMessage });
      return;
    }
    if (amount === undefined) {
      // Clear a previous shortfall once funds arrive, even before typing.
      // A cleared field ('') still follows the invalid-amount path below.
      if (errors.amount) clearErrors('amount');
      return;
    }
    if (!validations.amount.isValidSync(amount)) {
      setError('amount', { type: 'manual', message: 'invalidAmount' });
    } else if (token && amountExceedsTokenDecimals(amount, token.decimals)) {
      setError('amount', { type: 'manual', message: 'amountExceedsTokenDecimals' });
    } else if (token && typedAmountExceedsBalance(amount, spendableBalance, token.decimals)) {
      // Between one base fee and the 30x reserve the whole native balance is held back,
      // so `Available` reads 0 and "amount must be less than balance" is true but useless:
      // the user sees a balance and no amount clears the check. `hasNoFeeAsset` above
      // refuses only BELOW one base fee, and that asymmetry is deliberate — so name the
      // reserve here rather than widen the refusal.
      const reserveHoldsWholeBalance = spendableBalance <= 0 && (token?.balance ?? 0) > 0;
      setError('amount', {
        type: 'manual',
        message: reserveHoldsWholeBalance ? 'feeReserveBlocksSend' : 'amountMustBeLessThanBalance'
      });
    } else {
      clearErrors('amount');
    }
    // Also re-run when the balances or the chain's fee resolve: both arrive
    // asynchronously, so an amount typed before they landed was validated against an
    // empty balance list and an unknown fee and then never re-checked.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    token,
    spendableBalance,
    balanceData,
    balancesLoading,
    nativeFaucetId,
    verificationBaseFee,
    burnFeeUnmeasured,
    burnFeeMessage
  ]);

  const onAction = useCallback(
    (action: SendFlowAction) => {
      switch (action.id) {
        case SendFlowActionId.Navigate:
          navigateTo(action.step);
          break;
        case SendFlowActionId.GoBack:
          goBack();
          break;
        case SendFlowActionId.Finish:
          onClose?.();
          break;
        case SendFlowActionId.SetFormValues:
          Object.entries(action.payload).forEach(([key, value]) => {
            setValue(key as keyof SendFlowForm, value);
          });
          if (action.triggerValidation) {
            trigger();
          }
          break;
        default:
          break;
      }
    },
    [navigateTo, goBack, onClose, setValue, trigger]
  );

  // A pick in the drawer settles any pending preselection, so a preselected token that
  // appears later cannot replace it.
  const onSelectToken = useCallback(
    (selectedToken: UIToken) => {
      automaticTokenIdRef.current = null;
      appliedPreselectionRef.current = preselectedTokenId ?? null;
      onAction({ id: SendFlowActionId.SetFormValues, payload: { token: selectedToken } });
      saveCommandDraft({ tokenId: selectedToken.id });
    },
    [preselectedTokenId, onAction, saveCommandDraft]
  );

  // Hand off to the full-screen review page, which owns the transaction
  // pipeline. The draft lets SendManager restore the form (on the Amount
  // step) when the user backs out of review — see send-draft.ts.
  //
  // A cross-chain send carries its network + route along, so the review page
  // can quote the Epoch output and pick the right submit path.
  //
  // A Miden Name recipient goes to review as its resolved address (`to`) and
  // the name (`name`). The raw name is never the `to` value, because review
  // signs `to`. An unresolved name cannot go to review.
  const goToReview = useCallback(() => {
    if (isSelfNameResolution(nameResolutionRef.current, recipientAddress, publicKey)) {
      recordSendActionWithoutProgress();
      return;
    }
    if (reviewHandoffRef.current) return;
    const admission = commandDrafts?.readSendAdmission();
    if (command && admission?.status === 'admitted' && admission.intent === restoredSendIntent && admission.txId) {
      ensureSendFlowAtStep(currentStep);
      transitionSendStep('continue');
      settleSendFlow(flow => flow.complete());
      reviewHandoffRef.current = true;
      navigate(`/generating-transaction-full/${encodeURIComponent(admission.txId)}`);
      return;
    }
    if (commandDrafts && admission?.status === 'pending') {
      const original = commandDrafts.readDraft('send');
      if (!original?.reviewId) {
        recordSendActionWithoutProgress();
        return;
      }
      ensureSendFlowAtStep(currentStep);
      transitionSendStep('continue');
      reviewHandoffRef.current = true;
      const params = new URLSearchParams({
        amount: original.amount,
        to: original.recipientAddress,
        tokenId: original.tokenId,
        commandReviewId: original.reviewId
      });
      const name = original.midenName;
      if (
        name?.address === original.recipientAddress &&
        name.registryScope === getMidenNameScope() &&
        isMidenNameSupported()
      ) {
        params.set('name', formatMidenName(name.label));
      }
      if (original.bridgeNetwork) params.set('network', original.bridgeNetwork);
      if (original.bridgeRoute) params.set('route', original.bridgeRoute);
      navigate(`/send/review?${params.toString()}`);
      return;
    }
    if (
      !token ||
      !amount ||
      !recipientAddress ||
      (looksLikeMidenName(recipientAddress) && resolvedMidenName?.registryScope !== getMidenNameScope()) ||
      ((sepoliaBurn || command) && !!burnIssue) ||
      !!routeFeeIssue ||
      (command &&
        (!isValidRecipient ||
          !!errors.amount ||
          !validations.amount.isValidSync(amount) ||
          !token.scaleIsKnown ||
          typedAmountExceedsBalance(amount, spendableBalance, token.decimals))) ||
      isNewTransferTokenHeld(bridgeConfig, token.id, nativeFaucetId) ||
      !canSendTokenToNetwork(bridgeConfig, token.id, selectedNetwork) ||
      (isBridge &&
        (!selectedNetwork ||
          (bridgeRoute === 'near-intents' ? nearIntents === undefined : destinationChainId === undefined) ||
          routeEligibility.blocked)) ||
      (requiresEpochQuote && !isQuoteReviewable(epochReviewQuote, Date.now()))
    ) {
      recordSendActionWithoutProgress();
      return;
    }
    if (isBridge && destinationChainId !== undefined && bridgeRoute !== 'near-intents') {
      const routes = sendTokenRoutes(bridgeConfig, token.id, destinationChainId);
      if (!routes[bridgeRoute ?? 'epoch']) {
        recordSendActionWithoutProgress();
        return;
      }
    }
    // Precision is decided before the balance comparison, and the typed string is left unchanged.
    if (amountExceedsTokenDecimals(amount, token.decimals)) {
      setError('amount', { type: 'manual', message: 'amountExceedsTokenDecimals' });
      recordSendActionWithoutProgress();
      return;
    }
    // The one way into review, so the burn's cap is checked here too: an amount accepted on the Amount step
    // before the measured reserve landed, or under a smaller one, goes back there with the reason shown.
    if (burnFeeUnmeasured || burnOverCap) {
      const reserveHoldsWholeBalance = spendableBalance <= 0 && token.balance > 0;
      const overCapMessage = reserveHoldsWholeBalance ? 'feeReserveBlocksSend' : 'amountMustBeLessThanBalance';
      setError('amount', { type: 'manual', message: burnFeeUnmeasured ? burnFeeMessage : overCapMessage });
      if (currentStep === SendFlowStep.Route) {
        transitionSendStep('back', 'select_amount');
        goBack();
      } else {
        recordSendActionWithoutProgress();
      }
      return;
    }
    // A route the user confirmed is theirs: a later Epoch recovery no longer moves it, as for a restored draft.
    routeMovedOffEpochRef.current = false;
    const rawResolvedTo = (resolvedMidenName?.address ?? recipientAddress).trim();
    const resolvedTo = isBridge ? rawResolvedTo : normalizeMidenAddress(rawResolvedTo);
    const reviewDraft = {
      amount,
      recipientAddress,
      tokenId: token.id,
      bridgeNetwork: isBridge ? bridgeNetwork : undefined,
      bridgeRoute: isBridge ? bridgeRoute : undefined,
      ...(resolvedMidenName ? { midenName: resolvedMidenName } : {})
    };
    const scope = publicKey
      ? { accountId: publicKey, network: getEffectiveNetworkName(), rpcUrl: getEffectiveRpcUrl() }
      : undefined;
    const restoredEntry = !command && scope && draft?.reviewEntry ? draft.reviewEntry : undefined;
    const retainedEntry =
      restoredEntry &&
      scope &&
      draft &&
      sameSendDraft(draft, reviewDraft) &&
      readCompactSendAdmission(compactSendAdmissionKey(restoredEntry, scope))
        ? restoredEntry
        : undefined;
    const compactReviewEntry = command ? undefined : (retainedEntry ?? uuid());
    const compactKey = scope && compactReviewEntry ? compactSendAdmissionKey(compactReviewEntry, scope) : undefined;
    if (!command && hasOtherCompactSendAdmission(compactKey, getSendSessionToken())) {
      settleSendFlow(flow => flow.cancel());
    }
    if (!retainedEntry) {
      ensureSendFlowAtStep(currentStep);
      transitionSendStep('continue');
    }
    reviewHandoffRef.current = true;
    const commandReviewId = command ? uuid() : undefined;
    if (command) saveCommandDraft({ ...reviewDraft, recipientAddress: resolvedTo, reviewId: commandReviewId });
    else setSendDraft(retainedEntry ? { ...reviewDraft, reviewEntry: retainedEntry } : reviewDraft);
    const params = new URLSearchParams({ amount, to: resolvedTo, tokenId: token.id });
    if (resolvedMidenName) params.set('name', formatMidenName(resolvedMidenName.label));
    if (commandReviewId) params.set('commandReviewId', commandReviewId);
    if (compactReviewEntry) params.set('reviewEntry', compactReviewEntry);
    if (isBridge && bridgeNetwork) params.set('network', bridgeNetwork);
    if (isBridge && bridgeRoute) params.set('route', bridgeRoute);
    navigate(`/send/review?${params.toString()}`);
  }, [
    amount,
    draft,
    recipientAddress,
    resolvedMidenName,
    publicKey,
    token,
    isBridge,
    bridgeNetwork,
    bridgeRoute,
    burnOverCap,
    burnFeeUnmeasured,
    burnFeeMessage,
    spendableBalance,
    setError,
    currentStep,
    goBack,
    bridgeConfig,
    nativeFaucetId,
    destinationChainId,
    selectedNetwork,
    isValidRecipient,
    errors.amount,
    sepoliaBurn,
    burnIssue,
    command,
    commandDrafts,
    restoredSendIntent,
    saveCommandDraft,
    nearIntents,
    routeEligibility.blocked,
    routeFeeIssue,
    requiresEpochQuote,
    epochReviewQuote
  ]);

  // From the Amount screen: a cross-chain send picks a route next; a same-chain
  // Miden send goes straight to review.
  const onConfirmAmount = useCallback(() => {
    if (isBridge) {
      transitionSendStep('continue', 'select_route');
      navigateTo(SendFlowStep.Route);
      return;
    }
    goToReview();
  }, [isBridge, navigateTo, goToReview]);

  const onRouteChange = useCallback(
    (route: BridgeRoute) => {
      routeMovedOffEpochRef.current = false;
      // A route that the user selects is not automatic, so the route effect keeps it.
      nearIntentsRouteIsAutomaticRef.current = false;
      onAction({ id: SendFlowActionId.SetFormValues, payload: { bridgeRoute: route } });
      saveCommandDraft({ bridgeRoute: route });
    },
    [onAction, saveCommandDraft]
  );

  // Chain-aware address validation: 0x → Ethereum (hex + EIP-55), otherwise a
  // strict Miden bech32 decode via the SDK. The error copy matches the detected
  // chain, and a well-formed address for a different Miden network gets its own
  // message instead of failing later in the transaction pipeline.
  //
  // A Miden Name input (on a network with a Miden Name deployment) shows the
  // lookup state until it resolves.
  // After that, the same checks apply to the RESOLVED address. The state for a
  // different input means that the lookup for this input did not start yet.
  const recipientErrorKey = useCallback(
    (raw: string): { key: string; stage?: RecipientValidationStage } | null => {
      const trimmed = raw.trim();
      if (!trimmed) return null;
      switch (detectAddressChain(trimmed)) {
        case 'ethereum':
          return isValidEthereumAddress(trimmed) ? null : { key: 'invalidEthereumAddress' };
        case 'solana':
        case 'bitcoin':
        case 'near':
          // The chain is detected only from a valid address. Whether NEAR Intents serves the chain is checked on
          // each render (`recipientNetworkUnsupported`), because the config can change.
          return null;
        case 'miden':
          break;
      }
      let address = trimmed;
      if (isMidenNameSupported() && looksLikeMidenName(trimmed)) {
        const status = nameResolution.input === trimmed ? nameResolution.status : 'resolving';
        switch (status) {
          case 'resolved':
            if (!nameResolution.address) return { key: 'midenNameNotFound' };
            address = nameResolution.address;
            break;
          case 'not-found':
            return { key: 'midenNameNotFound' };
          case 'error':
            return { key: 'midenNameResolveFailed' };
          default:
            return { key: 'midenNameResolving' };
        }
      }
      // Self-send guard: a P2IDE to yourself consumes through the kernel's
      // target branch, so recall semantics are meaningless and auto-consume
      // would claim it right back. Block it at entry, before the decode check —
      // it's the more specific message for the account's own address.
      if (sameWalletAccountId(address, publicKey)) return { key: 'cannotSendToSelf' };
      try {
        isValidMidenAddress(address);
      } catch (error) {
        return error instanceof MidenAddressError && error.reason === 'wrong-network'
          ? { key: 'midenAddressWrongNetwork' }
          : { key: 'invalidMidenAccountId', stage: snapshotRecipientValidation(error) ?? 'validator_exception' };
      }
      return null;
    },
    [publicKey, nameResolution]
  );

  // The validation that waits for the user to stop typing (see `onAddressChange`).
  const validationTimerRef = useRef<ReturnType<typeof setTimeout>>();
  const cancelPendingValidation = useCallback(() => {
    if (validationTimerRef.current === undefined) return;
    clearTimeout(validationTimerRef.current);
    validationTimerRef.current = undefined;
  }, []);
  useEffect(() => cancelPendingValidation, [cancelPendingValidation]);

  /** Validate the recipient now. A pending typing validation is dropped: this one is newer. */
  const applyRecipientValidation = useCallback(
    (address: string, pasted = false) => {
      cancelPendingValidation();
      const result = recipientErrorKey(address);
      const picked = getValues('bridgeNetwork');
      const pastedInvalidEvm = pasted && result?.key === 'invalidEthereumAddress';
      const pickedKind = pastedInvalidEvm ? offeredNetworks.find(network => network.id === picked)?.kind : undefined;
      const incompatible =
        (pasted && result?.key === 'invalidMidenAccountId') ||
        (pastedInvalidEvm && (picked === 'miden' || (pickedKind !== undefined && pickedKind !== 'evm')));
      if (picked !== undefined && incompatible) {
        setValue('bridgeNetwork', undefined);
        saveCommandDraft({ bridgeNetwork: undefined });
      }
      if (result) {
        setError('recipientAddress', {
          type: 'manual',
          message: result.key,
          types: result.stage ? { recipientValidationStage: result.stage } : {}
        });
      } else {
        clearErrors('recipientAddress');
      }
      return result;
    },
    [
      cancelPendingValidation,
      recipientErrorKey,
      getValues,
      offeredNetworks,
      setValue,
      saveCommandDraft,
      setError,
      clearErrors
    ]
  );
  // The timer callback reads the newest validation, with the lookup state of that moment.
  const applyRecipientValidationRef = useRef(applyRecipientValidation);
  applyRecipientValidationRef.current = applyRecipientValidation;

  // Look up a Miden Name recipient (on a network with a Miden Name deployment).
  // The lookup starts 400 ms after the last change of the input. A change of the input or an unmount stops
  // the timer and aborts the lookup. A result for an input that is not the
  // current input is ignored. A bech32 or 0x input starts no lookup.
  useEffect(() => {
    const input = (recipientAddress ?? '').trim();
    if (!isMidenNameSupported() || !looksLikeMidenName(input)) {
      setNameResolution(prev => (prev.status === 'idle' ? prev : IDLE_NAME_RESOLUTION));
      return;
    }
    const current = nameResolutionRef.current;
    // A restored draft is resolved already.
    if (current.input === input && current.status === 'resolved') return;

    if (nameLookupTimingRef.current?.input !== input) {
      nameLookupTimingRef.current = { input, startedAt: performance.now() };
    }
    logNameLookupStage(input, 'effect');

    const label = normalizeMidenNameInput(input);
    const applyForInput = (next: MidenNameResolution) =>
      setNameResolution(prev =>
        prev.input === input && prev.registryScope === registryScope ? { ...next, registryScope } : prev
      );
    setNameResolution({ input, status: 'resolving', label, registryScope });

    const controller = new AbortController();
    const timer = setTimeout(async () => {
      logNameLookupStage(input, 'debounce-fired');
      try {
        const address = await resolveMidenName(label, { signal: controller.signal });
        logNameLookupStage(input, 'resolver-returned');
        if (controller.signal.aborted) return;
        applyForInput(address ? { input, status: 'resolved', label, address } : { input, status: 'not-found', label });
      } catch (error) {
        logNameLookupStage(input, 'resolver-failed');
        if (controller.signal.aborted || isMidenNameAbortedError(error)) return;
        console.warn('Miden Name lookup failed', error);
        applyForInput({ input, status: 'error', label });
      }
    }, MIDEN_NAME_RESOLVE_DEBOUNCE_MS);

    return () => {
      clearTimeout(timer);
      controller.abort();
      logNameLookupStage(input, 'cancelled');
    };
  }, [recipientAddress, registryScope, logNameLookupStage]);

  useEffect(() => {
    if (nameResolution.status !== 'resolved' || !isValidRecipient) return;
    const input = nameResolution.input;
    logNameLookupStage(input, 'confirm-enabled');
    const frame = requestAnimationFrame(() => logNameLookupStage(input, 'next-frame'));
    return () => cancelAnimationFrame(frame);
  }, [nameResolution, isValidRecipient, logNameLookupStage]);

  // Show the new lookup state on the recipient field when it is for the
  // current input.
  useEffect(() => {
    const input = (recipientAddress ?? '').trim();
    if (nameResolution.status === 'idle' || nameResolution.input !== input) return;
    // The user is still typing: the typing validation shows this state when it runs.
    if (validationTimerRef.current !== undefined) return;
    applyRecipientValidation(input);
    // Only a change of the lookup state starts this. A change of the input
    // already validated the field in its own handler.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nameResolution]);

  const onAddressChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => {
      const address = event.target.value;
      if (looksLikeMidenName(address.trim())) {
        const startedAt = performance.now();
        nameLookupTimingRef.current = { input: address.trim(), startedAt };
        console.log('[registry-debug] resolve.ui:input', {
          eventLagMs: Math.max(0, Math.round(startedAt - event.timeStamp))
        });
      }
      onAction({
        id: SendFlowActionId.SetFormValues,
        payload: { recipientAddress: address }
      });
      saveCommandDraft({ recipientAddress: address });
      // Do not show an error in the middle of the entry: remove the one on
      // show, and validate RECIPIENT_VALIDATION_DEBOUNCE_MS after the last keystroke.
      cancelPendingValidation();
      clearErrors('recipientAddress');
      if (!address.trim()) return;
      if (isRecipientPaste(event)) {
        applyRecipientValidation(address, true);
        return;
      }
      validationTimerRef.current = setTimeout(() => {
        validationTimerRef.current = undefined;
        applyRecipientValidationRef.current(address);
      }, RECIPIENT_VALIDATION_DEBOUNCE_MS);
    },
    [onAction, saveCommandDraft, cancelPendingValidation, clearErrors, applyRecipientValidation]
  );

  const setRecipientAddress = useCallback(
    (address: string, pasted = false) => {
      onAction({
        id: SendFlowActionId.SetFormValues,
        payload: { recipientAddress: address }
      });
      applyRecipientValidation(address, pasted);
      saveCommandDraft({ recipientAddress: address, bridgeRoute: 'epoch' });
    },
    [onAction, applyRecipientValidation, saveCommandDraft]
  );

  const onCommandRecipientChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => {
      setRecipientAddress(event.target.value, isRecipientPaste(event));
    },
    [setRecipientAddress]
  );

  // Apply a scanned recipient address. Shared by the mobile native scanner and
  // the extension webcam drawer so both go through the same validation — scanning
  // your own receive QR is the easy way to self-send, and a QR from another
  // network's wallet should surface the wrong-network message here.
  const applyScannedAddress = useCallback((address: string) => setRecipientAddress(address), [setRecipientAddress]);

  // Surface a scan error (from either scan path) on the recipient field.
  const applyScanError = useCallback(
    (errorKey: string) => {
      setError('recipientAddress', { type: 'manual', message: errorKey, types: {} });
    },
    [setError]
  );

  // Mobile: the native barcode plugin (iOS Swift / Android npm) returns a single
  // scan result. The extension has no such plugin — it opens the webcam drawer.
  const runNativeScan = useCallback(async () => {
    const result = await scanQRCode();
    if (result.success && result.address) {
      applyScannedAddress(result.address);
    } else if (result.errorKey && result.errorKey !== 'scanCancelled') {
      applyScanError(result.errorKey);
    }
  }, [applyScannedAddress, applyScanError]);

  const openScanDrawer = useCallback(() => setShowScanDrawer(true), []);

  // Paste goes through the scanned-address path so a pasted address gets the same validation and
  // wrong-network messaging as a scan. Mobile only, gated like the scanner below: the native
  // clipboard is the one read that works. A WebView's own readText() raises the platform's paste
  // callout rather than returning text, and in the extension it never settles at all, because the
  // manifest holds clipboardWrite and not clipboardRead — so a pill there would do nothing, with
  // no way to report it. Off mobile the field is a textarea and the platform's own paste works.
  // Only text is used: an image on the pasteboard comes back as a base64 data URL in `value`.
  const onPaste = useCallback(async () => {
    try {
      const { value, type } = await Clipboard.read();
      const text = type?.startsWith('text') ? value.trim() : '';
      if (text) setRecipientAddress(text, true);
    } catch {
      // An empty clipboard or a refused system prompt leaves the field as it is; both are the
      // user's own doing, so neither needs a message.
    }
  }, [setRecipientAddress]);

  const onScan = isMobile() ? runNativeScan : openScanDrawer;

  const onSelectContact = useCallback(
    (contact: Contact) => {
      onAction({
        id: SendFlowActionId.SetFormValues,
        payload: contact.network
          ? { recipientAddress: contact.id, bridgeNetwork: contact.network }
          : { recipientAddress: contact.id }
      });
      // A saved contact can be the account's own address — same guard as typed entry.
      applyRecipientValidation(contact.id);
      saveCommandDraft({ recipientAddress: contact.id, bridgeRoute: 'epoch' });
    },
    [onAction, applyRecipientValidation, saveCommandDraft]
  );

  // Opened from a contact's page (`/send?to=…&network=…`): start with that contact as the recipient.
  useEffect(() => {
    if (!preselectedRecipient) return;
    // An EVM network or a NEAR Intents chain ('solana', 'bitcoin', 'near').
    const network = isSendNetworkId(preselectedNetwork) ? preselectedNetwork : undefined;
    onAction({
      id: SendFlowActionId.SetFormValues,
      payload: network
        ? { recipientAddress: preselectedRecipient, bridgeNetwork: network }
        : { recipientAddress: preselectedRecipient }
    });
    applyRecipientValidation(preselectedRecipient);
    saveCommandDraft({ recipientAddress: preselectedRecipient });
    // Once per contact opened, not on every change of the callbacks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preselectedRecipient, preselectedNetwork]);

  const onSelectNetwork = useCallback(
    (network: SendNetworkId) => {
      onAction({ id: SendFlowActionId.SetFormValues, payload: { bridgeNetwork: network } });
      saveCommandDraft({ bridgeNetwork: network === 'miden' ? undefined : network });
    },
    [onAction, saveCommandDraft]
  );

  // An address for a non-EVM chain has only one destination. EVM destinations stay explicit.
  useEffect(() => {
    if (!isBridge || !isValidRecipient || selectedNetwork || networkKind === 'evm') return;
    const next = offeredNetworks.find(n => n.kind === networkKind);
    if (next) onSelectNetwork(next.id);
  }, [isBridge, isValidRecipient, selectedNetwork, networkKind, offeredNetworks, onSelectNetwork]);

  // A "Recent" row fills the recipient exactly like picking a contact does;
  // `useRecentRecipients` already normalizes uniform-uppercase Miden addresses.
  const onSelectRecent = useCallback(
    (recipient: RecentRecipient) => {
      setRecipientAddress(recipient.address);
    },
    [setRecipientAddress]
  );

  const onAmountChange = useCallback(
    (amountString: string) => {
      onAction({
        id: SendFlowActionId.SetFormValues,
        payload: { amount: amountString }
      });
      saveCommandDraft({ amount: amountString });

      if (!validations.amount.isValidSync(amountString)) {
        setError('amount', { type: 'manual', message: 'invalidAmount' });
      } else if (!balancesLoading && hasNoFeeAsset(balanceData ?? [], nativeFaucetId, verificationBaseFee)) {
        // The fee is taken from this account's own vault, so with no native
        // asset the transaction cannot succeed however small the amount.
        setError('amount', { type: 'manual', message: 'insufficientFeeAsset' });
      } else if (burnFeeUnmeasured) {
        // A burn has no cap until its reserve is measured, so no keystroke may clear this.
        setError('amount', { type: 'manual', message: burnFeeMessage });
      } else if (token && amountExceedsTokenDecimals(amountString, token.decimals)) {
        setError('amount', { type: 'manual', message: 'amountExceedsTokenDecimals' });
      } else if (token && typedAmountExceedsBalance(amountString, spendableBalance, token.decimals)) {
        // Between one base fee and the 30x reserve the whole native balance is held back,
        // so `Available` reads 0 and "amount must be less than balance" is true but useless:
        // the user sees a balance and no amount clears the check. `hasNoFeeAsset` above
        // refuses only BELOW one base fee. Name the reserve
        // here rather than widen the refusal.
        const reserveHoldsWholeBalance = spendableBalance <= 0 && (token?.balance ?? 0) > 0;
        setError('amount', {
          type: 'manual',
          message: reserveHoldsWholeBalance ? 'feeReserveBlocksSend' : 'amountMustBeLessThanBalance'
        });
      } else {
        clearErrors('amount');
      }
    },
    [
      onAction,
      saveCommandDraft,
      token,
      setError,
      clearErrors,
      // The fee-reserved cap, not the raw balance (see `spendableBalance`).
      spendableBalance,
      burnFeeUnmeasured,
      burnFeeMessage,
      // These feed the `insufficientFeeAsset` branch above. Omitted, the check
      // runs against first-render values -- an empty balance list and an unresolved
      // base fee -- so it either blocks a send that can pay its fee or admits one
      // that cannot, and the amount field's error stops tracking reality.
      balanceData,
      balancesLoading,
      nativeFaucetId,
      verificationBaseFee
    ]
  );

  const goToStep = useCallback(
    (step: SendFlowStep) => {
      onAction({ id: SendFlowActionId.Navigate, step });
    },
    [onAction]
  );

  const recipientProps: SelectRecipientProps = {
    networks: offeredNetworks,
    address: recipientAddress || '',
    resolvedAddress: effectiveRecipientAddress,
    isValidAddress: isValidRecipient,
    error: recipientError,
    errorDiagnostics: validateUiEvidence(errors.recipientAddress?.message, 'inline', {
      kind: 'recipient_validation',
      recipientValidationStage: errors.recipientAddress?.types?.recipientValidationStage
    }),
    chain,
    network: displayedNetwork,
    recipientName,
    recents,
    canAddContact,
    onAddressChange,
    onAddressBook: () => setShowContactsDrawer(true),
    onAddContact: () => setShowAddContactDrawer(true),
    onSelectRecent,
    onSelectNetwork,
    onScan: isScanAvailable() ? onScan : undefined,
    onPaste: isMobile() ? onPaste : undefined,
    addressBookAnchorRef,
    addContactAnchorRef,
    scanAnchorRef,
    onConfirm: () => {
      if (isSelfNameResolution(nameResolutionRef.current, recipientAddress, publicKey)) {
        recordSendActionWithoutProgress();
        return;
      }
      transitionSendStep('continue', 'select_amount');
      goToStep(SendFlowStep.SelectAmount);
    }
  };
  const amountBurnIssue = sharedSepolia && burnIssue?.key === 'usdcxBelowMinimumBurn' ? undefined : burnIssue;
  const amountProps: SendAmountProps = {
    token: spendableToken,
    amount: amount || '',
    isValidAmount: !errors.amount && !amountBurnIssue && validations.amount.isValidSync(amount),
    error: errors.amount?.message?.toString() ?? amountBurnIssue?.key,
    errorValues: errors.amount ? undefined : amountBurnIssue?.values,
    errorDiagnostics: validateUiEvidence(errors.amount?.message, 'field', {
      kind: 'burn_fee',
      burnFeeFailure: burnFee.failure
    }),
    recipientAddress: effectiveRecipientAddress || '',
    recipientName,
    network: displayedNetwork,
    maxDisabled: burnFeeUnmeasured,
    tokenHeld,
    onAmountChange,
    onSelectToken: () => setShowTokenDrawer(true),
    tokenAnchorRef: command ? tokenAnchorRef : undefined,
    onReceive,
    onBack: onStepBack,
    onConfirm: onConfirmAmount
  };
  const fastPayout =
    destinationChainId !== undefined && epochQuote.address && currentEpochQuote
      ? {
          assetId: `${destinationChainId}:${epochQuote.address.toLowerCase()}`,
          amount: currentEpochQuote.received,
          symbol: epochQuote.symbol
        }
      : undefined;
  const sameAgglayerAsset =
    fastPayout && destinationChainId !== undefined && epochQuote.address && token
      ? selectAgglayerRegistryToken(bridgeConfig, epochQuote.address.toLowerCase(), destinationChainId)?.midenFaucetId
      : undefined;
  const slowPayout =
    fastPayout &&
    sameAgglayerAsset &&
    token &&
    amount &&
    amountBaseUnits &&
    sameWalletAccountId(sameAgglayerAsset, token.id)
      ? { ...fastPayout, amount }
      : undefined;
  const routeProps: SendRouteProps = {
    nearIntents,
    nearIntentsQuote,
    bridgeRoutesAvailable: bridgeChainId !== undefined,
    eligibility: { ...routeEligibility, blocked: routeBlocked },
    usdcxAvailable,
    usdcxPayout,
    route: bridgeRoute ?? 'epoch',
    onRouteChange,
    fastFeeUsd,
    payouts: { epoch: fastPayout, agglayer: slowPayout },
    fastQuoteLoading: epochQuote.loading,
    onBack: onStepBack,
    onConfirm: goToReview
  };

  const renderStep = (route: Route) => {
    switch (route.name) {
      case SendFlowStep.SelectRecipient:
        return <SelectRecipient {...recipientProps} />;
      case SendFlowStep.SelectAmount:
        return <SendAmount {...amountProps} />;
      case SendFlowStep.Route:
        return <SendRoute {...routeProps} />;
      default:
        return <></>;
    }
  };

  const content = (
    <>
      {command ? (
        <CommandSendComposer
          recipient={recipientProps}
          onRecipientChange={onCommandRecipientChange}
          amount={amountProps}
          onReview={goToReview}
          routeBlocked={routeBlocked}
          route={isBridge ? <SendRoute {...routeProps} embedded /> : null}
        />
      ) : (
        <Navigator
          renderRoute={route => (
            // The recipient step is a home tab with no page to close; every later one swipes down to Home.
            <FlowStepStage onSwipeClose={route.name === SendFlowStep.SelectRecipient ? undefined : onClose}>
              {renderStep(route)}
            </FlowStepStage>
          )}
          animationConfig={InPlaceAnimationConfig}
        />
      )}

      <SelectTokenDrawer
        open={showTokenDrawer}
        onOpenChange={setShowTokenDrawer}
        anchorRef={command ? tokenAnchorRef : undefined}
        onSelect={onSelectToken}
        usdcxOnly={usdcxOnly}
        destinationNetwork={selectedNetwork}
      />

      <AccountsListDrawer
        open={showContactsDrawer}
        onOpenChange={setShowContactsDrawer}
        recipientAccountId={recipientAddress}
        accounts={allContactsList}
        onSelectContact={onSelectContact}
        anchorRef={addressBookAnchorRef}
      />

      <AddContactDrawer
        open={showAddContactDrawer}
        onOpenChange={setShowAddContactDrawer}
        onBusyChange={setAddContactSaving}
        address={effectiveRecipientAddress ?? ''}
        initialName={resolvedMidenName ? formatMidenName(resolvedMidenName.label) : undefined}
        network={chain === 'ethereum' ? bridgeNetwork : undefined}
        anchorRef={addContactAnchorRef}
      />

      <ScanQrDrawer
        open={showScanDrawer}
        onOpenChange={setShowScanDrawer}
        onDetected={applyScannedAddress}
        onError={applyScanError}
        anchorRef={scanAnchorRef}
      />
    </>
  );
  // Compact owns the home pane frame; Command's workbench already supplies its only frame.
  return command ? (
    <div data-testid="send-flow">{content}</div>
  ) : (
    <HomeGroupPaneRoot testId="send-flow">{content}</HomeGroupPaneRoot>
  );
};

const NavigatorWrapper: React.FC<{ isLoading: boolean }> = props => {
  const { search } = useLocation();
  // One-shot: a draft exists only when the user backed out of /send/review.
  // Restore their values and reopen on the Amount step; the token restores
  // through the preselect effect via its id.
  const commandDrafts = useOptionalCommandDrafts();
  const [draft] = useState(() => (commandDrafts ? (commandDrafts.readDraft('send') ?? null) : consumeSendDraft()));
  const params = new URLSearchParams(search);
  const preselectedTokenId = draft?.tokenId ?? params.get('tokenId');
  // A restored draft already carries its recipient.
  const preselectedRecipient = draft ? null : params.get('to');
  const preselectedNetwork = draft ? null : params.get('network');
  // Otherwise start at recipient selection; a preselected token just pre-fills
  // the token for the Amount step (see the preselect effect in SendManager).
  // A restored draft reopens on Amount with Recipient beneath it, so back returns
  // to the (prefilled) address instead of closing the flow. Starting the stack at
  // Amount alone left no way back to the address: back closed the flow, and the
  // still-mounted Send pane reopened on Amount.
  const initialRoutes = draft
    ? [SendFlowStep.SelectRecipient, SendFlowStep.SelectAmount]
    : [SendFlowStep.SelectRecipient];

  return (
    <NavigatorProvider routes={ROUTES} initialRouteNames={initialRoutes}>
      <SendManager
        {...props}
        preselectedTokenId={preselectedTokenId}
        draft={draft}
        preselectedRecipient={preselectedRecipient}
        preselectedNetwork={preselectedNetwork}
      />
    </NavigatorProvider>
  );
};

/**
 * Tab panes stay mounted, so the form would keep its recipient and amount after the user
 * left Send for another page. Leaving every `/send` route (the form and its review page)
 * starts the next visit on an empty form; moving between the form and review keeps it.
 */
const SendFlowHost: React.FC<{ isLoading: boolean }> = props => {
  const { pathname } = useLocation();
  const commandDrafts = useOptionalCommandDrafts();
  const onSendPath = pathname === '/send' || pathname.startsWith('/send/');
  const wasOnSendPathRef = useRef(onSendPath);
  const [visit, setVisit] = useState(0);
  useEffect(() => {
    const left = wasOnSendPathRef.current && !onSendPath;
    const arrived = !wasOnSendPathRef.current && onSendPath;
    wasOnSendPathRef.current = onSendPath;
    // The helper fills the form in before it opens Send, and a form that stayed mounted has already read its draft.
    if (arrived && !commandDrafts && hasSendDraft()) setVisit(current => current + 1);
    // The review page clears its own draft when it closes or sends, so also clear any unconsumed draft left here.
    if (!left || commandDrafts) return;
    if (hasSendDraft()) clearSendDraft();
    setVisit(current => current + 1);
  }, [commandDrafts, onSendPath]);

  useEffect(() => {
    if (commandDrafts) return;
    return subscribeCompactSendHandoff(() => {
      if (wasOnSendPathRef.current && hasSendDraft()) setVisit(current => current + 1);
    });
  }, [commandDrafts]);

  return <NavigatorWrapper key={visit} {...props} />;
};

export { SendFlowHost as SendFlow };
