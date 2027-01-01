import React, { type FC, useEffect, useRef, useState } from 'react';

import { AllowedPrivateData, PrivateDataPermission } from '@miden-sdk/miden-wallet-adapter-base';
import * as Dialog from '@radix-ui/react-dialog';
import { motion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { ConnectRequest } from 'app/confirm/ConnectRequest';
import { TransactionNoteFlow } from 'app/confirm/TransactionNoteFlow';
import { ReactComponent as BreadLogo } from 'app/icons/brand/new-bread.svg';
import { DappNetworkMismatchNotice } from 'components/DappNetworkMismatchNotice';
import { SpendingLimitChallenge } from 'components/SpendingLimitChallenge';
import { OriginatorChip } from 'components/tx-stage/OriginatorChip';
import { storyFromMessages } from 'components/tx-stage/tx-story';
import { TxStory } from 'components/tx-stage/TxStory';
import { Button, ButtonVariant } from 'components/ui/Button';
import { CheckboxConsent } from 'components/ui/Checkbox';
import { ErrorLine } from 'components/ui/ErrorLine';
import { useSprings } from 'lib/animation';
import { confirmSensitiveAction } from 'lib/biometric';
import {
  confirmationPromptKey,
  confirmationPromptValues,
  isDetailsConfirmation,
  type DAppConfirmationRequest,
  type DAppConfirmationResult
} from 'lib/dapp-browser/confirmation-store';
import { formatAllowedPrivateData, grantsStandingPrivateDataAccess } from 'lib/dapp-browser/private-data-scope';
import { probeHardwareProtector } from 'lib/miden/back/protector-probe';
import { sameWalletAccountId } from 'lib/miden/sdk/helpers';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { hapticLight, hapticMedium } from 'lib/mobile/haptics';
import { useMobileBackHandler } from 'lib/mobile/useMobileBackHandler';
import { isDelegateProofEnabled } from 'lib/settings/helpers';
import { useWalletStore } from 'lib/store';
import {
  classifyUiFailure,
  toDappApprovalRequestType,
  type UiEvidenceInput
} from 'lib/telemetry/ui-producer-diagnostics';
import { UserErrorId } from 'lib/telemetry/user-visible-error';
import { HOST_MODAL_LAYER, useImperativeModalFocus } from 'lib/ui/host-modal';
import { truncateAddress } from 'utils/string';

interface DappConfirmationModalProps {
  request: DAppConfirmationRequest;
  /** Full bech32 account id — sent back to the dApp on approve and
   *  truncated locally for the connection-panel display. */
  accountId: string | null;
  /** Called with the id of the request the user approved or denied. The store updates inside this callback. */
  onResolve: (result: DAppConfirmationResult, requestId: string) => void;
}

export const DappConfirmationModal: FC<DappConfirmationModalProps> = ({ request, accountId, onResolve }) => {
  const { t } = useTranslation();
  // PR-7: reduce-motion-aware springs.
  const springs = useSprings();
  // Every request kind but connect and loginSign (transaction, consume, sign,
  // importPrivateNote, privateData) renders the same detail-list body; only the
  // prompt line differs.
  const isTransaction = isDetailsConfirmation(request.type);
  const transactionMessages = request.transactionMessages ?? [];
  // A login signs with the login key of the account its request names, which the panel shows and the
  // approval reports.
  const shownAccountId = request.type === 'loginSign' ? request.accountId : accountId;
  const transactionAccountMatches =
    request.type !== 'transaction' ||
    (accountId !== null &&
      request.sourcePublicKey !== undefined &&
      sameWalletAccountId(accountId, request.sourcePublicKey));
  // Naming the site is the point of a login approval, so a login that names no site fails closed
  // exactly like one that names no account.
  const canApprove =
    request.type === 'transaction'
      ? transactionAccountMatches
      : request.type === 'loginSign'
        ? Boolean(request.domain && request.accountId)
        : isTransaction || Boolean(accountId);

  // Private-data scope of a connect request. `Auto` + a non-empty
  // `allowedPrivateData` is STANDING access: the private-notes /
  // consumable-notes / assets handlers then serve the origin on demand with no
  // further prompt, for as long as the session lives. The prompt used to render
  // none of this and echoed the dApp's requested permission straight back, so
  // the user approved a scope they were never shown.
  const requestsStandingPrivateData = grantsStandingPrivateDataAccess(
    request.privateDataPermission,
    request.allowedPrivateData
  );
  const allowedPrivateDataList = formatAllowedPrivateData(request.allowedPrivateData);
  const [acknowledgedRequestId, setAcknowledgedRequestId] = useState<string | null>(null);
  // Scope consent to the request id shown during render so a replacement never inherits the
  // previous request's checkbox state even on the frame before passive effects flush.
  const standingAccessAcknowledged = acknowledgedRequestId === request.id;
  const setStandingAccessAcknowledged = (checked: boolean) => setAcknowledgedRequestId(checked ? request.id : null);
  // A connect request is drawn by the extension window's own view (`ConnectRequest`), which shows the
  // account by name: it is used when the account the request answers with is the one in the store,
  // and the sheet's older body stays for every other case.
  const currentAccount = useWalletStore(state => state.currentAccount);
  const connectAccount =
    request.type === 'connect' &&
    accountId !== null &&
    currentAccount &&
    sameWalletAccountId(accountId, currentAccount.publicKey)
      ? currentAccount
      : null;
  // What this approval grants, as `resolveApproval` reports it: standing access only once the box is ticked.
  const grantedPrivateDataPermission =
    requestsStandingPrivateData && !standingAccessAcknowledged
      ? PrivateDataPermission.UponRequest
      : (request.privateDataPermission ?? PrivateDataPermission.UponRequest);
  const [spendingLimitRequestId, setSpendingLimitRequestId] = useState<string | null>(null);
  const showSpendingLimitChallenge = spendingLimitRequestId === request.id;
  // Kept with the request whose prompt failed and shown only while that request is on screen, so a
  // rejection that lands after a replacement never reads as the new request's failure.
  const [approvalError, setApprovalError] = useState<{
    requestId: string;
    message: string;
    errorId: UserErrorId;
    diagnostics?: UiEvidenceInput;
  } | null>(null);
  const previousAttemptError =
    request.previousAttemptError === undefined ? undefined : request.previousAttemptError || t('smthWentWrong');
  const shownError = approvalError?.requestId === request.id ? approvalError.message : previousAttemptError;
  const shownErrorId: UserErrorId | undefined =
    approvalError?.requestId === request.id
      ? approvalError.errorId
      : previousAttemptError !== undefined
        ? request.previousAttemptError
          ? 'raw_dapp_approval_failed'
          : 'smthWentWrong'
        : undefined;
  const dappApprovalRequestType = toDappApprovalRequestType(request.type);
  const shownErrorDiagnostics: UiEvidenceInput | undefined =
    shownErrorId !== 'raw_dapp_approval_failed' || dappApprovalRequestType === undefined
      ? undefined
      : approvalError?.requestId === request.id
        ? approvalError.diagnostics
        : {
            kind: 'dapp_approval_failure',
            dappApprovalRequestType,
            uiFailureKind: request.previousAttemptErrorKind ?? 'unavailable'
          };
  const resolvedRef = useRef(false);
  // A declined or failed prompt must leave Approve tappable again, so this is its own
  // latch rather than folded into `resolvedRef`, which marks a request as settled for good.
  const pendingApprovalRef = useRef(false);
  // The id of the request this mounted modal currently shows. `requestConfirmation`
  // replaces a still-pending entry for the same session before this component's
  // props catch up, so a confirm awaited for an earlier request must not resolve
  // whatever request now sits at that slot - null once unmounted.
  const currentRequestIdRef = useRef<string | null>(request.id);

  const containerRef = useRef<HTMLDivElement>(null);
  const focus = useImperativeModalFocus();
  const approveButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    resolvedRef.current = false;
    pendingApprovalRef.current = false;
    currentRequestIdRef.current = request.id;
    setSpendingLimitRequestId(null);
    setApprovalError(null);
    setAcknowledgedRequestId(null);
    return () => {
      currentRequestIdRef.current = null;
    };
  }, [request.id]);

  useEffect(() => {
    if (request.type !== 'transaction' || transactionAccountMatches || resolvedRef.current) return;
    resolvedRef.current = true;
    onResolve({ confirmed: false }, request.id);
  }, [onResolve, request.id, request.type, transactionAccountMatches]);

  // Escape and the back handler register once, so they deny through this to reach the request on screen now.
  const handleDenyRef = useRef(handleDeny);
  handleDenyRef.current = handleDeny;

  // Hardware back / iOS swipe-back closes the modal as a deny.
  useMobileBackHandler(
    () => {
      handleDenyRef.current();
      return true;
    },
    [],
    { overlay: true }
  );

  function handleDeny() {
    if (resolvedRef.current) return;
    resolvedRef.current = true;
    hapticLight();
    onResolve({ confirmed: false }, request.id);
  }

  function resolveApproval(spendingLimitAuthenticated?: true) {
    if (!canApprove) return;
    if (resolvedRef.current) return;
    resolvedRef.current = true;
    hapticMedium();
    onResolve(
      {
        confirmed: true,
        accountPublicKey: shownAccountId ?? undefined,
        // Standing access is granted only on an explicit affirmative gesture.
        // Approving without ticking the box downgrades to `UponRequest` (each
        // read prompts) instead of silently honouring what the dApp asked for.
        privateDataPermission: grantedPrivateDataPermission,
        // Mobile has no confirm-popup equivalent of ConfirmPage, which reads this
        // for the extension; without it the backend hard-coded delegated proving
        // and silently overrode the user's Delegated-proving setting.
        delegate: isDelegateProofEnabled(),
        ...(spendingLimitAuthenticated === true && { spendingLimitAuthenticated: true as const })
      },
      request.id
    );
  }

  async function handleApprove() {
    if (!canApprove || resolvedRef.current || pendingApprovalRef.current) return;
    setApprovalError(null);
    if (request.spendingLimitAssessment !== undefined) {
      setSpendingLimitRequestId(request.id);
      return;
    }
    const requestId = request.id;
    pendingApprovalRef.current = true;
    if (request.type === 'transaction') {
      try {
        const confirmed = await confirmSensitiveAction(t('confirmDappTransactionReason'), probeHardwareProtector);
        // This request may have been superseded (a new one replaced it at the same
        // session slot) or the modal may have unmounted while the prompt was open -
        // either way `currentRequestIdRef` no longer names it, and resolving now
        // would hand this approval to whatever request sits there instead.
        if (currentRequestIdRef.current !== requestId) return;
        if (!confirmed) {
          pendingApprovalRef.current = false;
          return;
        }
      } catch (error) {
        console.error(error);
        if (currentRequestIdRef.current === requestId) {
          pendingApprovalRef.current = false;
          const nextErrorId: UserErrorId =
            error instanceof Error && error.message ? 'raw_dapp_approval_failed' : 'smthWentWrong';
          const requestType = toDappApprovalRequestType(request.type);
          setApprovalError({
            requestId,
            errorId: nextErrorId,
            message: error instanceof Error && error.message ? error.message : t('smthWentWrong'),
            ...(nextErrorId === 'raw_dapp_approval_failed' && requestType !== undefined
              ? {
                  diagnostics: {
                    kind: 'dapp_approval_failure',
                    dappApprovalRequestType: requestType,
                    uiFailureKind: classifyUiFailure(error)
                  }
                }
              : {})
          });
        }
        return;
      }
    }
    resolveApproval();
  }

  const approvalModal = (
    <Dialog.Root open onOpenChange={open => !open && handleDenyRef.current()}>
      <Dialog.Portal>
        <Dialog.Content
          asChild
          aria-describedby={undefined}
          onOpenAutoFocus={event => {
            event.preventDefault();
            focus.remember();
            const target =
              approveButtonRef.current && !approveButtonRef.current.disabled
                ? approveButtonRef.current
                : containerRef.current?.querySelector<HTMLElement>(
                    'button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'
                  );
            target?.focus();
          }}
          onCloseAutoFocus={focus.restore}
          onPointerDownOutside={event => event.preventDefault()}
        >
          <motion.div
            key="dapp-confirmation-overlay"
            className={[
              'tx-stage-overlay fixed inset-0 flex items-end justify-center sm:items-center',
              HOST_MODAL_LAYER,
              'pt-[max(1rem,env(safe-area-inset-top))] pr-[max(1rem,env(safe-area-inset-right))]',
              'pb-0 sm:pb-[max(1rem,var(--app-safe-bottom,0px),env(safe-area-inset-bottom))]',
              'pl-[max(1rem,env(safe-area-inset-left))]'
            ].join(' ')}
            style={{
              background: 'var(--ds-scrim)',
              backdropFilter: 'blur(8px)',
              WebkitBackdropFilter: 'blur(8px)'
            }}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            role="dialog"
            aria-modal="true"
          >
            <motion.div
              ref={containerRef}
              className={[
                'tx-stage-popup tx-stage-sheet flex min-h-0 min-w-0 w-full max-w-[480px] flex-col overflow-hidden',
                'max-h-[min(92dvh,820px)] rounded-t-[28px] bg-surface-solid shadow-2xl',
                'sm:max-h-full sm:max-w-[480px] sm:rounded-2xl'
              ].join(' ')}
              initial={{ opacity: 0, y: 36 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 28 }}
              transition={springs.sheetPresent}
            >
              <div className="tx-stage-grabber sm:hidden" aria-hidden="true" />
              {connectAccount ? (
                // The connect view draws its own top (the tiles and the site in large type). The dialog still
                // needs a title, and the sheet its one fixed anchor: the origin, under the id the E2E reads.
                <Dialog.Title asChild>
                  <h2 className="sr-only" data-testid="dapp-confirmation-origin" title={request.origin}>
                    {request.origin}
                  </h2>
                </Dialog.Title>
              ) : (
                <>
                  {/* Header. The orange rule sits under the title, same as the extension window. */}
                  <div className="flex shrink-0 flex-col px-6 pt-5">
                    <div className="flex items-center pb-4">
                      <BreadLogo className="shrink-0" style={{ width: 32, height: 'auto' }} aria-label={t('appName')} />
                    </div>
                    {/* The injected providers send only the page's hostname as appMeta.name, so any other name is forged. */}
                    <OriginatorChip
                      origin={request.origin}
                      testId="dapp-confirmation-origin"
                      titleWrap={name => (
                        <Dialog.Title asChild>
                          <h2 className="m-0">{name}</h2>
                        </Dialog.Title>
                      )}
                    />
                    <div className="tx-stage-rule mt-4" aria-hidden="true" />
                  </div>
                </>
              )}

              {/* Body */}
              <div className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto px-6 py-5 wrap-anywhere">
                {connectAccount ? (
                  <ConnectRequest
                    origin={request.origin}
                    account={connectAccount}
                    isPublicAccount={connectAccount.isPublic}
                    // The facts state what this approval grants, so they follow the box as it is ticked.
                    privateDataPermission={grantedPrivateDataPermission}
                    allowedPrivateData={request.allowedPrivateData ?? AllowedPrivateData.None}
                    claimedNetwork={request.network}
                    requireConsent={requestsStandingPrivateData}
                    consentChecked={standingAccessAcknowledged}
                    onConsentChange={setStandingAccessAcknowledged}
                    error={
                      shownError === undefined
                        ? undefined
                        : {
                            message: shownError,
                            errorId: shownErrorId ?? null,
                            ...(shownErrorDiagnostics ? { diagnostics: shownErrorDiagnostics } : {})
                          }
                    }
                  />
                ) : (
                  <>
                    <p className="mb-4 text-sm text-muted">
                      {t(confirmationPromptKey(request.type), confirmationPromptValues(request))}
                    </p>

                    {request.type === 'loginSign' && (
                      <p className="mb-4 text-body-sm text-ink">
                        {t('loginSignatureNote', { domain: request.domain })}
                      </p>
                    )}

                    {isTransaction && transactionMessages.length > 0 && !request.noteFlow && (
                      <TxStory
                        hops={storyFromMessages(transactionMessages, { incoming: request.type === 'consume' })}
                      />
                    )}

                    {isTransaction && transactionMessages.length > 0 && (
                      <div className="tx-stage-list mb-4 rounded-xl bg-fill p-4">
                        {transactionMessages.map((msg, i) => (
                          <div
                            key={i}
                            data-testid="dapp-confirmation-message"
                            className="border-b border-border-light py-1 text-xs text-muted last:border-b-0 last:pb-0 first:pt-0"
                          >
                            {msg}
                          </div>
                        ))}
                      </div>
                    )}

                    {(request.type === 'transaction' || request.type === 'multisigProposalApproval') &&
                      request.noteFlow !== undefined &&
                      (request.noteFlow ? (
                        <TransactionNoteFlow
                          flow={request.noteFlow}
                          account={request.type === 'transaction' ? (accountId ?? undefined) : undefined}
                        />
                      ) : (
                        <p className="mb-4 text-sm text-muted">{t('verifiedNoteDetailsUnavailable')}</p>
                      ))}

                    {!isTransaction && (
                      <div className="mb-4 rounded-xl bg-fill p-4">
                        <p className="mb-1 text-xs text-muted">{t('account')}</p>
                        <p className="font-inter text-sm text-ink">
                          {shownAccountId ? truncateAddress(shownAccountId) : t('noAccountSelected')}
                        </p>
                      </div>
                    )}

                    {request.type === 'connect' && (
                      <div className="mb-4 rounded-xl bg-fill p-4" data-testid="private-data-scope">
                        <p className="text-sm font-semibold text-ink">
                          {requestsStandingPrivateData ? t('privateDataAccessAuto') : t('privateDataAccessUponRequest')}
                        </p>
                        {requestsStandingPrivateData ? (
                          <>
                            <p className="mt-1 text-xs text-muted">{t('accessWillBeGranted')}</p>
                            <p className="text-xs font-semibold text-ink">{allowedPrivateDataList}</p>
                            <p className="mt-2 text-xs text-muted">{t('confirmPrivateDataPermissionDescription')}</p>
                            <CheckboxConsent
                              className="mt-3"
                              checked={standingAccessAcknowledged}
                              onCheckedChange={checked => {
                                void hapticMedium();
                                setStandingAccessAcknowledged(checked);
                              }}
                              data-testid="dapp-standing-private-data"
                            >
                              {t('confirmRisk')}
                            </CheckboxConsent>
                          </>
                        ) : (
                          <p className="mt-1 text-xs text-muted">{t('confirmationRequired')}</p>
                        )}
                      </div>
                    )}

                    <div className="rounded-xl bg-fill p-4">
                      <p className="mb-1 text-xs text-muted">{t('network')}</p>
                      {/* Every request runs on the wallet's own network; `request.network` is only the dApp's claim. */}
                      <p className="text-sm text-ink" data-testid="dapp-confirmation-network">
                        {t(getEffectiveNetworkName())}
                      </p>
                    </div>

                    {request.type === 'connect' && (
                      <DappNetworkMismatchNotice claimedNetwork={request.network} className="mt-3" />
                    )}

                    {shownError !== undefined && (
                      <ErrorLine
                        errorId={shownErrorId}
                        errorDiagnostics={shownErrorDiagnostics}
                        data-testid="dapp-approval-error"
                        className="mt-3"
                      >
                        {shownError}
                      </ErrorLine>
                    )}
                  </>
                )}
              </div>

              {/* Actions */}
              <div
                className={[
                  'flex shrink-0 gap-2.5 border-t border-border-light px-6 pt-5',
                  'pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:pb-5'
                ].join(' ')}
              >
                {connectAccount ? (
                  <>
                    <Button
                      type="button"
                      variant={ButtonVariant.Secondary}
                      className="min-w-0 flex-1"
                      onClick={handleDeny}
                      data-testid="dapp-confirmation-deny"
                    >
                      {t('deny')}
                    </Button>
                    <Button
                      ref={approveButtonRef}
                      type="button"
                      variant={ButtonVariant.Primary}
                      className="min-w-0 flex-1"
                      disabled={!canApprove}
                      onClick={handleApprove}
                      data-testid="dapp-confirmation-approve"
                    >
                      {previousAttemptError === undefined ? t('connect') : t('retry')}
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      type="button"
                      variant={ButtonVariant.Secondary}
                      className="min-w-0 flex-1"
                      onClick={handleDeny}
                      data-testid="dapp-confirmation-deny"
                    >
                      {t('deny')}
                    </Button>
                    <Button
                      ref={approveButtonRef}
                      type="button"
                      variant={ButtonVariant.Primary}
                      className="tx-stage-cta min-w-0 flex-1"
                      disabled={!canApprove}
                      onClick={handleApprove}
                      data-testid="dapp-confirmation-approve"
                    >
                      {isTransaction ? t('confirm') : previousAttemptError === undefined ? t('approve') : t('retry')}
                    </Button>
                  </>
                )}
              </div>
            </motion.div>
          </motion.div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );

  return (
    <>
      {approvalModal}
      {showSpendingLimitChallenge && request.spendingLimitAssessment !== undefined && (
        <SpendingLimitChallenge
          assessment={request.spendingLimitAssessment}
          onResult={authorization => {
            setSpendingLimitRequestId(null);
            if (authorization === undefined) {
              handleDeny();
            } else {
              resolveApproval(true);
            }
          }}
        />
      )}
    </>
  );
};
