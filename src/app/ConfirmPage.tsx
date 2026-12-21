/* eslint-disable no-restricted-globals */

import React, { FC, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { PrivateDataPermission } from '@miden-sdk/miden-wallet-adapter-base';
import classNames from 'clsx';
import { useTranslation } from 'react-i18next';

import { ShieldConfirmStandalone } from 'app/components/shield/ShieldConfirmSheet';
import ErrorBoundary from 'app/ErrorBoundary';
import { useApprovalPrompt } from 'app/hooks/useDappApprovalTelemetry';
import ContentContainer from 'app/layouts/ContentContainer';
import Unlock, { useRetireLockoutOnReady } from 'app/pages/Unlock';
import { Button, ButtonVariant } from 'components/Button';
import { NetworkModeBanner } from 'components/NetworkModeBanner';
import { SpendingLimitChallenge } from 'components/SpendingLimitChallenge';
import { DappOrigin } from 'components/ui/DappOrigin';
import { DetailCard } from 'components/ui/DetailCard';
import { HeaderRule } from 'components/ui/HeaderRule';
import { Spinner } from 'components/ui/Spinner';
import { useAccount, useMidenContext } from 'lib/miden/front';
import { parseSerializedSpendingLimitAssessment } from 'lib/miden/spending-limits/types';
import { MidenDAppPayload } from 'lib/miden/types';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectBurnerShieldEnabled } from 'lib/remote-config/values';
import { isDelegateProofEnabled } from 'lib/settings/helpers';
import { WalletAccount } from 'lib/shared/types';
import { useRetryableSWR } from 'lib/swr';
import { annotateCrash } from 'lib/telemetry/crash-diagnostics';
import type { ConfirmApprovalFailureOrigin } from 'lib/telemetry/ui-producer-diagnostics';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import { UserErrorId } from 'lib/telemetry/user-visible-error';
import useSafeState from 'lib/ui/useSafeState';
import { useLocation } from 'lib/woozie';
import { truncateAddress } from 'utils/string';

import { AdvancedDetails, FoldableField } from './confirm/AdvancedDetails';
import { ConnectRequest } from './confirm/ConnectRequest';
import { TxAssetView } from './confirm/decode';
import { NoteFlow } from './confirm/note-flow';
import { RequestTiles } from './confirm/RequestTiles';
import { SignatureRequest } from './confirm/SignatureRequest';
import {
  ConsumeRequest,
  CustomRequest,
  FailureNotice,
  RequestRows,
  SendRequest,
  TransactionRequestError
} from './confirm/TransactionRequest';
import { ConfirmPageSelectors } from './ConfirmPage.selectors';
import { IconName } from './icons/v2';

const ConfirmRouteBody: FC = () => {
  const loc = useLocation();
  const bridgeSnapshot = useBridgeConfigSnapshot();
  const burnerShieldEnabled = selectBurnerShieldEnabled(bridgeSnapshot);
  const rawShieldConfirmId = useMemo(() => new URLSearchParams(loc.search).get('shieldConfirm'), [loc.search]);
  if (rawShieldConfirmId && bridgeSnapshot.status !== 'ready') {
    return (
      <div className="flex flex-1 items-center justify-center bg-app-bg" data-testid="shield-confirm-loading">
        <Spinner />
      </div>
    );
  }
  if (burnerShieldEnabled && rawShieldConfirmId) {
    return <ShieldConfirmStandalone confirmId={rawShieldConfirmId} />;
  }
  return <ConfirmDAppForm />;
};

const ConfirmPage: FC = () => {
  const { t } = useTranslation();
  const { ready } = useMidenContext();
  // This window renders its own Unlock and never mounts PageRouter, so it retires the record itself.
  useRetireLockoutOnReady(ready);

  const page = useMemo(
    () =>
      ready ? (
        <ContentContainer padding={false} className="flex flex-col items-center justify-center bg-app-bg">
          <ErrorBoundary whileMessage={t('fetchingConfirmationDetails')}>
            <Suspense
              fallback={
                <div className="flex flex-1 items-center justify-center bg-app-bg">
                  <div>
                    <Spinner />
                  </div>
                </div>
              }
            >
              <ConfirmRouteBody />
            </Suspense>
          </ErrorBoundary>
        </ContentContainer>
      ) : (
        <Unlock openForgotPasswordInFullPage={true} />
      ),
    [ready, t]
  );

  // The network banner (#875) tops the confirm window the way PageRouter tops
  // every routed page, and dapp.ts sizes the popup for it (CONFIRM_WINDOW_HEIGHT).
  return (
    <div className="flex min-h-screen flex-col bg-app-bg">
      <NetworkModeBanner />
      {page}
    </div>
  );
};

function downloadData(filename: string, data: string) {
  const blob = new Blob([data], { type: 'application/json' });
  const link = document.createElement('a');

  link.href = URL.createObjectURL(blob);
  link.download = filename;

  document.body.appendChild(link);

  link.click();

  document.body.removeChild(link);
}

/** The line under the site on a data request: what this site is asking for. */
const RequestOriginBanner: FC<{ children: React.ReactNode }> = ({ children }) => (
  <p className="text-body-strong font-bold text-muted">{children}</p>
);

interface PayloadContentProps {
  payload: MidenDAppPayload;
  error?: any;
}

const PayloadContent: React.FC<PayloadContentProps> = ({ payload, error }) => {
  const { t } = useTranslation();
  let content: string | React.ReactNode = t('noPreview');
  let action: React.ReactNode = null;

  switch (payload.type) {
    case 'privateNotes': {
      content = (
        <div className="text-center">
          {t('sharePrivateNoteDataForAccount')}
          <br />
          {`${truncateAddress(payload.sourcePublicKey)}?`}
        </div>
      );
      action = (
        <Button
          type="button"
          variant={ButtonVariant.Secondary}
          size="sm"
          className="h-[52px] w-full"
          iconLeft={IconName.Download}
          title={t('downloadPrivateNoteData')}
          onClick={() => downloadData('privateNotes.json', JSON.stringify(payload.privateNotes, null, 2))}
        />
      );
      break;
    }
  }

  useUserVisibleError(error ? 'raw_confirm_payload_failed' : null, 'inline');

  return (
    <>
      <div className="w-full overflow-hidden rounded-2xl border border-hairline">
        <h2 className="border-b border-hairline bg-fill/50 px-4 py-3 text-value text-ink">{t('payload')}</h2>
        <div className="px-4 py-3 text-body-strong font-bold text-ink">{error ? error : content}</div>
      </div>
      {!error && action}
    </>
  );
};

const CustomTransactionContent: React.FC<{
  payload: Extract<MidenDAppPayload, { type: 'transaction' }>;
  id: string;
  account: WalletAccount;
  error?: TransactionRequestError;
  /** Tells the form whether the simulated view is on the sheet, so it can block the approval until then. */
  onVerifiedChange: (verified: boolean) => void;
}> = ({ payload, id, account, error, onVerifiedChange }) => {
  const { t } = useTranslation();
  const { simulateCustomTransaction } = useMidenContext();

  // The user approves only the simulated view. The background refuses a request whose dry run fails before it raises
  // this sheet, and this sheet never shows the effects that the dApp declares in place of the simulated view.
  const [verifiedView, setVerifiedView] = useState<TxAssetView | null>(null);
  const [verifiedNoteFlow, setVerifiedNoteFlow] = useState<NoteFlow>();
  const [simError, setSimError] = useState(!payload.requestBytes);
  useUserVisibleError(simError ? 'customTransactionNotSimulated' : null, 'inline');

  useEffect(() => {
    onVerifiedChange(verifiedView !== null);
  }, [verifiedView, onVerifiedChange]);

  useEffect(() => {
    if (!payload.requestBytes) return;
    let cancelled = false;
    (async () => {
      try {
        const { view, noteFlow } = await simulateCustomTransaction(id);
        if (cancelled) return;
        if (view) {
          setVerifiedView(view);
          setVerifiedNoteFlow(noteFlow);
          return;
        }
        setSimError(true);
      } catch (e) {
        console.error('Custom transaction simulation failed:', e);
        if (!cancelled) setSimError(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id, payload.requestBytes, simulateCustomTransaction]);

  const advanced = (
    <AdvancedDetails label={t('rawTransactionData')}>
      {/* These labels are intentional raw payload-field keys (a JSON-like dump
          of the dApp-declared request), not user-facing copy — deliberately
          not translated via t(). */}
      {/* eslint-disable i18next/no-literal-string -- raw dApp payload-field keys, not user-facing copy */}
      <FoldableField label="recipient" value={payload.recipientAddress ?? '(none)'} />
      <FoldableField label="importNotes" value={payload.importNotes?.length ?? 0} />
      <FoldableField label="requestBytes" value={payload.requestBytes ?? '(none)'} />
      {/* eslint-enable i18next/no-literal-string */}
    </AdvancedDetails>
  );

  const shared = { origin: payload.origin, account, advanced, error };
  if (verifiedView) {
    return <CustomRequest {...shared} view={verifiedView} noteFlow={verifiedNoteFlow} />;
  }

  // Every state of the window names the site that asks, as the verified view's request card does.
  const requestCard = (
    <DetailCard face="heading">
      <RequestRows origin={payload.origin} />
    </DetailCard>
  );

  if (simError) {
    return (
      <div className="flex w-full flex-col gap-4 face-heading">
        <p className="text-body-sm font-semibold text-ink" data-testid="tx-simulation-failed">
          {t('customTransactionNotSimulated')}
        </p>
        {requestCard}
        {advanced}
      </div>
    );
  }

  return (
    <div className="flex w-full flex-col gap-4 face-heading">
      <div className="flex w-full justify-center py-6" data-testid="tx-simulation-pending">
        <Spinner />
      </div>
      {requestCard}
    </div>
  );
};

/** Send, consume and custom-transaction requests: the amount, who it moves between, then the request's details. */
const TransactionBody: React.FC<{
  payload: Extract<MidenDAppPayload, { type: 'transaction' | 'consume' }>;
  account: WalletAccount;
  viewKey: string;
  error?: TransactionRequestError;
  onCustomVerifiedChange: (verified: boolean) => void;
}> = ({ payload, account, viewKey, error, onCustomVerifiedChange }) => {
  if (payload.type === 'consume') {
    return (
      <ConsumeRequest
        origin={payload.origin}
        account={account}
        messages={payload.transactionMessages}
        noteId={payload.noteId}
        error={error}
      />
    );
  }
  if (payload.txKind === 'custom') {
    return (
      <CustomTransactionContent
        payload={payload}
        id={viewKey}
        account={account}
        error={error}
        onVerifiedChange={onCustomVerifiedChange}
      />
    );
  }
  return <SendRequest origin={payload.origin} account={account} messages={payload.transactionMessages} error={error} />;
};

export default ConfirmPage;

const ConfirmDAppForm: FC = () => {
  const { t } = useTranslation();
  const {
    getDAppPayload,
    confirmDAppPermission,
    confirmDAppTransaction,
    confirmDAppPrivateNotes,
    confirmDAppSign,
    confirmDAppAssets,
    confirmDAppImportPrivateNote,
    confirmDAppConsumableNotes,
    confirmDAppUnlock
  } = useMidenContext();
  const account = useAccount();
  const isPublicAccount = account.isPublic;

  const loc = useLocation();
  const id = useMemo(() => {
    const usp = new URLSearchParams(loc.search);
    const pageId = usp.get('id');
    if (!pageId) {
      const error = new Error(t('notIdentified'));
      annotateCrash(error, { operation: 'confirm_payload', confirmationId: pageId === null ? 'missing' : 'empty' });
      throw error;
    }
    return pageId;
  }, [loc.search, t]);

  const { data } = useRetryableSWR<MidenDAppPayload>([id], getDAppPayload, {
    suspense: true,
    shouldRetryOnError: false,
    revalidateOnFocus: false,
    revalidateOnReconnect: false
  });
  const payload = data!;
  const payloadError = data!.error;
  const spendingLimitAssessment = useMemo(
    () =>
      payload.type === 'transaction' && payload.spendingLimitAssessment !== undefined
        ? parseSerializedSpendingLimitAssessment(payload.spendingLimitAssessment)
        : undefined,
    [payload]
  );
  let requirePrivateDataCheckbox = false;
  let privateDataPermission = PrivateDataPermission.UponRequest;
  if (payload.type === 'connect') {
    privateDataPermission = payload.privateDataPermission;
  }
  requirePrivateDataCheckbox = privateDataPermission === PrivateDataPermission.Auto && !isPublicAccount;
  const [isPrivateDataChecked, setIsPrivateDataChecked] = useState(false);
  const delegate = isDelegateProofEnabled();
  const [showSpendingLimitChallenge, setShowSpendingLimitChallenge] = useState(false);
  const confirmationInFlightRef = useRef(false);
  // A custom transaction is approved only once its simulated view is on the sheet.
  const [customVerified, setCustomVerified] = useState(false);
  const awaitsCustomVerification = payload.type === 'transaction' && payload.txKind === 'custom' && !customVerified;

  const onConfirm = useCallback(
    async (confirmed: boolean, spendingLimitAuthenticated?: true) => {
      switch (payload.type) {
        case 'connect':
          return confirmDAppPermission(
            id,
            confirmed,
            account.publicKey,
            privateDataPermission,
            payload.allowedPrivateData
          );
        case 'transaction':
        case 'consume':
          if (spendingLimitAuthenticated === true) {
            await confirmDAppTransaction(id, confirmed, delegate, true);
          } else {
            await confirmDAppTransaction(id, confirmed, delegate);
          }
          // No navigation after an approval: this window never mounts PageRouter, so a route change only
          // drops `?id=` and crashes this form while the background closes the window.
          return;
        case 'privateNotes':
          return confirmDAppPrivateNotes(id, confirmed);
        case 'sign':
        case 'loginSign':
        case 'guardianAuth':
        case 'multisigProposalApproval':
          return confirmDAppSign(id, confirmed);
        case 'assets':
          return confirmDAppAssets(id, confirmed);
        case 'importPrivateNote':
          return confirmDAppImportPrivateNote(id, confirmed);
        case 'consumableNotes':
          return confirmDAppConsumableNotes(id, confirmed);
        case 'unlock':
          return confirmDAppUnlock(id);
      }
    },
    [
      id,
      payload,
      confirmDAppPermission,
      account.publicKey,
      privateDataPermission,
      confirmDAppTransaction,
      confirmDAppPrivateNotes,
      confirmDAppSign,
      confirmDAppAssets,
      confirmDAppImportPrivateNote,
      confirmDAppConsumableNotes,
      confirmDAppUnlock,
      delegate
    ]
  );

  const [error, setError] = useSafeState<any>(null);
  const [errorReport, setErrorReport] = useSafeState<{
    id: UserErrorId;
    origin?: ConfirmApprovalFailureOrigin;
  } | null>(null);
  const errorId = errorReport?.id ?? null;
  const [confirming, setConfirming] = useSafeState(false);
  const [declining, setDeclining] = useSafeState(false);

  // The extension's approval telemetry. The confirmation store the other
  // platforms report from is unreachable here — see `useApprovalPrompt`.
  //
  // Suppressed for the auto-approved reconnect answered below, where the user is
  // shown nothing and asked nothing, so there is no approval to measure.
  // An unlock-only request (#1414) asks nothing either.
  const autoApproved = payload.type === 'unlock' || (payload.type === 'connect' && Boolean(payload.existingPermission));
  const settleApproval = useApprovalPrompt(payload.type, !autoApproved);

  const confirm = useCallback(
    async (
      confirmed: boolean,
      spendingLimitAuthenticated?: true,
      origin: ConfirmApprovalFailureOrigin = confirmed ? 'approve' : 'decline'
    ) => {
      setError(null);
      try {
        // An existing permission's consent was given when its session was saved, so its answer and Retry skip the box.
        if (confirmed && requirePrivateDataCheckbox && !isPrivateDataChecked && !autoApproved) {
          setErrorReport({ id: 'confirmError' });
          throw new Error(t('confirmError'));
        }
        await onConfirm(confirmed, spendingLimitAuthenticated);
        // Settled only once the decision has actually been delivered: the
        // private-data check above throws before that and the user is still
        // being asked, so the flow stays open for their next attempt.
        settleApproval(confirmed);
      } catch (err: any) {
        console.error(err);

        // Human delay.
        await new Promise(res => setTimeout(res, 300));
        setError(err);
        if (!confirmed || !requirePrivateDataCheckbox || isPrivateDataChecked || autoApproved) {
          const id = err?.message == null ? 'smthWentWrong' : 'raw_confirm_approval_failed';
          setErrorReport(payload.type === 'connect' && id === 'raw_confirm_approval_failed' ? { id, origin } : { id });
        }
      }
    },
    [
      onConfirm,
      setError,
      setErrorReport,
      requirePrivateDataCheckbox,
      isPrivateDataChecked,
      autoApproved,
      settleApproval,
      payload.type,
      t
    ]
  );

  // An unlock-only request has nothing to approve: once the user has unlocked, answer it.
  const unlockAnsweredRef = useRef(false);
  useEffect(() => {
    if (payload.type !== 'unlock' || unlockAnsweredRef.current) return;
    unlockAnsweredRef.current = true;
    void confirm(true);
  }, [payload.type, confirm]);

  // An existing permission is answered once, unasked, through `confirm` like its Retry (#1471).
  const existingPermissionAnsweredRef = useRef(false);
  useEffect(() => {
    if (payload.type !== 'connect' || !payload.existingPermission || existingPermissionAnsweredRef.current) return;
    existingPermissionAnsweredRef.current = true;
    void confirm(true, undefined, 'automatic_reconnect');
  }, [payload, confirm]);

  // A new Auto permission on a private account needs the consent box: Connect waits for the tick
  // instead of answering an unticked press with an error.
  const consentMissing = requirePrivateDataCheckbox && !isPrivateDataChecked && !autoApproved;

  const handleConfirmClick = useCallback(async () => {
    if (confirming || declining || confirmationInFlightRef.current || awaitsCustomVerification) return;
    if (spendingLimitAssessment !== undefined) {
      setShowSpendingLimitChallenge(true);
      return;
    }

    confirmationInFlightRef.current = true;
    setConfirming(true);
    await confirm(true);
    setConfirming(false);
    confirmationInFlightRef.current = false;
  }, [confirming, declining, setConfirming, confirm, spendingLimitAssessment, awaitsCustomVerification]);

  const handleDeclineClick = useCallback(async () => {
    if (confirming || declining) return;

    setDeclining(true);
    await confirm(false);
    setDeclining(false);
  }, [confirming, declining, setDeclining, confirm]);

  const transactionError: TransactionRequestError | undefined = error
    ? { message: error?.message ?? t('smthWentWrong'), errorId }
    : undefined;

  const content = useMemo(() => {
    switch (payload.type) {
      case 'connect':
        return {
          title: t('connectToWebsite'),
          declineActionTitle: t('deny'),
          declineActionTestID: ConfirmPageSelectors.ConnectAction_CancelButton,
          confirmActionTitle: error ? t('retry') : t('connect'),
          confirmActionTestID: error
            ? ConfirmPageSelectors.ConnectAction_RetryButton
            : ConfirmPageSelectors.ConnectAction_ConnectButton,
          // ConnectRequest draws the connect window's whole body, its access sentence included.
          want: null
        };
      case 'transaction':
        return {
          title: t('confirmAction', { action: t('transactionAction') }),
          declineActionTitle: t('cancel'),
          declineActionTestID: ConfirmPageSelectors.TransactionAction_RejectButton,
          confirmActionTitle: error ? t('tryAgain') : t('confirm'),
          confirmActionTestID: ConfirmPageSelectors.TransactionAction_AcceptButton,
          want: (
            <RequestOriginBanner>
              <span>{t('requestsATransaction')}</span>
            </RequestOriginBanner>
          )
        };
      case 'consume':
        return {
          title: t('confirmAction', { action: t('transactionAction') }),
          declineActionTitle: t('cancel'),
          declineActionTestID: ConfirmPageSelectors.ConsumeAction_RejectButton,
          confirmActionTitle: error ? t('tryAgain') : t('confirm'),
          confirmActionTestID: ConfirmPageSelectors.ConsumeAction_AcceptButton,
          want: (
            <RequestOriginBanner>
              <span>{t('requestsToConsumeNote')}</span>
            </RequestOriginBanner>
          )
        };
      case 'privateNotes':
        return {
          title: t('requestPrivateNotes'),
          declineActionTitle: t('cancel'),
          declineActionTestID: ConfirmPageSelectors.RequestPrivateNotes_RejectButton,
          confirmActionTitle: error ? t('tryAgain') : t('confirm'),
          confirmActionTestID: ConfirmPageSelectors.RequestPrivateNotes_AcceptButton,
          want: (
            <RequestOriginBanner>
              <span>{t('requestsPrivateNotes')}</span>
            </RequestOriginBanner>
          )
        };
      case 'sign':
        return {
          title: t('confirmSignature'),
          declineActionTitle: t('cancel'),
          declineActionTestID: ConfirmPageSelectors.SignData_RejectButton,
          confirmActionTitle: error ? t('tryAgain') : t('confirm'),
          confirmActionTestID: ConfirmPageSelectors.SignData_AcceptButton,
          // SignatureRequest draws the signature window's whole body.
          want: null
        };
      case 'loginSign':
        return {
          title: t('confirmLoginSignature', { domain: payload.domain }),
          declineActionTitle: t('cancel'),
          declineActionTestID: ConfirmPageSelectors.LoginSign_RejectButton,
          confirmActionTitle: error ? t('tryAgain') : t('confirm'),
          confirmActionTestID: ConfirmPageSelectors.LoginSign_AcceptButton,
          // SignatureRequest draws the signature window's whole body.
          want: null
        };
      case 'guardianAuth':
        return {
          title: t('confirmGuardianAuth'),
          declineActionTitle: t('cancel'),
          declineActionTestID: ConfirmPageSelectors.GuardianAuth_RejectButton,
          confirmActionTitle: error ? t('tryAgain') : t('confirm'),
          confirmActionTestID: ConfirmPageSelectors.GuardianAuth_AcceptButton,
          want: null
        };
      case 'multisigProposalApproval':
        return {
          title: t('confirmMultisigProposal'),
          declineActionTitle: t('cancel'),
          declineActionTestID: ConfirmPageSelectors.MultisigProposal_RejectButton,
          confirmActionTitle: error ? t('tryAgain') : t('confirm'),
          confirmActionTestID: ConfirmPageSelectors.MultisigProposal_AcceptButton,
          want: null
        };
      case 'assets':
        return {
          title: t('requestAssets'),
          declineActionTitle: t('cancel'),
          declineActionTestID: ConfirmPageSelectors.RequestAssets_RejectButton,
          confirmActionTitle: error ? t('tryAgain') : t('confirm'),
          confirmActionTestID: ConfirmPageSelectors.RequestAssets_AcceptButton,
          want: (
            <RequestOriginBanner>
              <span>{t('requestsAssets')}</span>
            </RequestOriginBanner>
          )
        };
      case 'importPrivateNote':
        return {
          title: t('requestImportPrivateNote'),
          declineActionTitle: t('cancel'),
          declineActionTestID: ConfirmPageSelectors.RequestImportPrivateNote_RejectButton,
          confirmActionTitle: error ? t('tryAgain') : t('confirm'),
          confirmActionTestID: ConfirmPageSelectors.RequestImportPrivateNote_AcceptButton,
          want: (
            <RequestOriginBanner>
              <span>{t('importPrivateNote')}</span>
            </RequestOriginBanner>
          )
        };
      case 'consumableNotes':
        return {
          title: t('requestConsumableNotes'),
          declineActionTitle: t('cancel'),
          declineActionTestID: ConfirmPageSelectors.RequestConsumableNotes_RejectButton,
          confirmActionTitle: error ? t('tryAgain') : t('confirm'),
          confirmActionTestID: ConfirmPageSelectors.RequestConsumableNotes_AcceptButton,
          want: (
            <RequestOriginBanner>
              <span>{t('requestsConsumableNotes')}</span>
            </RequestOriginBanner>
          )
        };
      case 'unlock':
        return null;
    }
  }, [error, payload, t]);

  if (content === null) {
    return (
      <div className="flex flex-1 items-center justify-center bg-app-bg">
        <Spinner />
      </div>
    );
  }

  return (
    <div
      className={classNames('relative bg-page text-ink rounded-md shadow-md overflow-y-auto', 'flex flex-col')}
      style={{
        width: 440,
        minHeight: 694
      }}
    >
      <div className="flex flex-col items-left px-4">
        {/* The pushed-page header: the `text-title-tab` title left, the 4px rule under it. */}
        <div className="flex min-h-[60px] items-center gap-3">
          {/* A long title ("Sign in to app.darwin.market") steps down to 24px so it stays on one line. */}
          <h2
            className="flex min-w-0 text-title-tab text-ink"
            style={content.title.length > 22 ? { fontSize: 24, lineHeight: '30px' } : undefined}
          >
            {content.title}
          </h2>
        </div>
        <HeaderRule className="mb-4" />

        {payload.type === 'connect' ? (
          <ConnectRequest
            origin={payload.origin}
            account={account}
            isPublicAccount={isPublicAccount}
            privateDataPermission={privateDataPermission}
            allowedPrivateData={payload.allowedPrivateData}
            claimedNetwork={payload.network}
            requireConsent={requirePrivateDataCheckbox}
            consentChecked={isPrivateDataChecked}
            onConsentChange={setIsPrivateDataChecked}
            error={
              transactionError && {
                ...transactionError,
                diagnostics:
                  errorReport?.origin === undefined
                    ? undefined
                    : { kind: 'confirm_approval_failure', confirmApprovalFailureOrigin: errorReport.origin }
              }
            }
          />
        ) : payload.type === 'sign' ||
          payload.type === 'loginSign' ||
          payload.type === 'guardianAuth' ||
          payload.type === 'multisigProposalApproval' ? (
          <SignatureRequest payload={payload} payloadError={payloadError} error={transactionError} />
        ) : (payload.type === 'transaction' || payload.type === 'consume') && !payloadError ? (
          <TransactionBody
            payload={payload}
            account={account}
            viewKey={id}
            error={transactionError}
            onCustomVerifiedChange={setCustomVerified}
          />
        ) : (
          <div className="flex w-full flex-col gap-5 face-heading">
            {/* The connect window's top: Bread ··· the site, the site in large type, then what it asks for. */}
            <div className="flex flex-col items-center gap-2 pt-1 text-center">
              <RequestTiles className="mb-1" />
              <DappOrigin
                origin={payload.origin}
                className="justify-center text-center text-hero-name text-ink"
                data-testid="confirm-request-origin"
              />
              {content.want}
            </div>

            {/* A failed answer sits above the request, which stays, so Try again is taken with it in view. */}
            {error && <FailureNotice message={error.message ?? t('smthWentWrong')} errorId={errorId} />}
            <PayloadContent payload={payload} error={payloadError} />
          </div>
        )}
      </div>

      <div className="flex-1" />

      <div
        className={classNames(
          'sticky bottom-0 w-full',
          'bg-surface-solid shadow-md',
          'flex items-stretch',
          'px-4 pt-2 pb-6'
        )}
      >
        <div className="w-1/2 pr-2">
          <Button
            type="button"
            variant={ButtonVariant.Secondary}
            className="w-full"
            isLoading={declining}
            onClick={handleDeclineClick}
            data-testid={content.declineActionTestID}
          >
            {content.declineActionTitle}
          </Button>
        </div>

        <div className="tx-stage-cta w-1/2 pl-2">
          <Button
            type="button"
            variant={ButtonVariant.Primary}
            className="w-full"
            isLoading={confirming}
            disabled={consentMissing || awaitsCustomVerification}
            onClick={handleConfirmClick}
            data-testid={content.confirmActionTestID}
          >
            {content.confirmActionTitle}
          </Button>
        </div>
      </div>
      {showSpendingLimitChallenge && spendingLimitAssessment !== undefined && (
        <SpendingLimitChallenge
          assessment={spendingLimitAssessment}
          onResult={authorization => {
            setShowSpendingLimitChallenge(false);
            if (confirmationInFlightRef.current) return;
            confirmationInFlightRef.current = true;
            setConfirming(true);
            void confirm(authorization !== undefined, authorization === undefined ? undefined : true).finally(() => {
              setConfirming(false);
              confirmationInFlightRef.current = false;
            });
          }}
        />
      )}
    </div>
  );
};
