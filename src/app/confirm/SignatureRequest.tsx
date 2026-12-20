import React, { FC, useMemo } from 'react';

import { SigningInputs, SigningInputsType, Word } from '@miden-sdk/miden-sdk/lazy';
import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { Button, ButtonVariant } from 'components/Button';
import { CopyButton } from 'components/ui/CopyButton';
import { DetailCard, DetailRow } from 'components/ui/DetailCard';
import { IconCircle } from 'components/ui/FactRow';
import { Notice } from 'components/ui/Notice';
import { formatGuardianUtcSeconds, SESSION_GRANT_SCOPE } from 'lib/miden/guardian-auth/digest';
import { MidenDAppPayload } from 'lib/miden/types';
import { b64ToU8 } from 'lib/shared/helpers';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import { UserErrorId } from 'lib/telemetry/user-visible-error';
import { truncateAddress } from 'utils/string';

import { AdvancedDetails } from './AdvancedDetails';
import { TxAssetView } from './decode';
import { NoteFlow } from './note-flow';
import { RequestTiles } from './RequestTiles';
import { fromSimulatedEffectsWire, SimulatedEffectsWire } from './simulated-wire';
import { quantityOf, useResolvedAssets } from './TransactionAssetView';
import { TransactionNoteFlow } from './TransactionNoteFlow';
import {
  AmountHeader,
  FailureNotice,
  HeldNotesRow,
  RequestRows,
  SummaryPill,
  TransactionRequestError
} from './TransactionRequest';

/**
 * The body of the extension's signature windows (`sign` and `loginSign`): the Bread ··· site
 * tiles, then what is being signed, then the request card (which site, which network). The
 * transaction summary takes the transaction windows' header: the amount, then the summary pill.
 */

type SignaturePayload = Extract<
  MidenDAppPayload,
  { type: 'sign' | 'loginSign' | 'guardianAuth' | 'multisigProposalApproval' }
>;

/** Which site asked, on which network, and any rows of the request's own. */
const RequestCard: FC<{ origin: string; children?: React.ReactNode }> = ({ origin, children }) => (
  <DetailCard face="heading">
    <RequestRows origin={origin} />
    {children}
  </DetailCard>
);

/** A sentence under the tiles: what the window asks, without a box around it. */
const Lead: FC<{ children: React.ReactNode }> = ({ children }) => (
  <p className="-mt-2 px-1 text-body-strong font-bold text-muted">{children}</p>
);

/** The body's heading: a toned glyph in its circle and a title, then the sentence that explains it. */
const Headline: FC<{
  icon: React.ReactNode;
  tone: string;
  title: string;
  children: React.ReactNode;
  'data-testid'?: string;
}> = ({ icon, tone, title, children, 'data-testid': testId }) => (
  <div className="flex flex-col gap-2 px-1" data-testid={testId}>
    <div className="flex items-center gap-2.5">
      <IconCircle className={tone}>{icon}</IconCircle>
      <h3 className="text-title-page text-ink">{title}</h3>
    </div>
    <p className="text-body-strong font-bold text-muted">{children}</p>
  </div>
);

/** The value to be signed, shown open. */
const RawValue: FC<{ value: string; errorId?: UserErrorId | null }> = ({ value, errorId }) => {
  const { t } = useTranslation();
  useUserVisibleError(errorId, 'inline');
  return (
    <div className="overflow-hidden rounded-2xl border border-hairline">
      <div className="px-4 py-3 text-value text-ink">{t('rawValue')}</div>
      <div
        className="whitespace-pre-wrap break-all border-t border-hairline bg-fill/50 px-4 py-3 text-body-sm font-semibold text-ink"
        data-testid="confirm-sign-raw-value"
      >
        {value}
      </div>
    </div>
  );
};

/** The site's host for the lead sentence; the origin itself if it does not parse. */
const hostOf = (origin: string) => {
  try {
    return new URL(origin).host || origin;
  } catch {
    return origin;
  }
};

/**
 * A word, an arbitrary payload or a blind commitment: nothing the wallet can read. The caution is the
 * body's heading, with a lead under it like the sign-in window's, then the value and the request.
 */
const OpaqueSignature: FC<{
  origin: string;
  value: string;
  errorId?: UserErrorId | null;
  /** An unmeasured transaction summary is still a transaction; this sentence is for every other signature. */
  showNotATransaction?: boolean;
}> = ({ origin, value, errorId, showNotATransaction = true }) => {
  const { t } = useTranslation();
  return (
    <>
      <Headline
        icon={<Icon name={IconName.Exclamation} size="xs" fill="currentColor" />}
        tone="bg-pending-tint-ink text-page"
        title={t('opaqueSignatureTitle')}
        data-testid="confirm-sign-opaque"
      >
        {t('opaqueSignatureWarning', { domain: hostOf(origin) })}
      </Headline>
      {showNotATransaction && (
        <Lead>
          <span data-testid="opaque-signature-not-a-transaction">{t('opaqueSignatureNotATransaction')}</span>
        </Lead>
      )}
      <RawValue value={value} errorId={errorId} />
      <RequestCard origin={origin} />
    </>
  );
};

const WordSignature: FC<{ origin: string; bytes: Uint8Array }> = ({ origin, bytes }) => {
  const { t } = useTranslation();
  const hex = useMemo(() => {
    try {
      return Word.deserialize(bytes).toHex();
    } catch (e) {
      console.error('Failed to deserialize payload for sign:', e);
      return null;
    }
  }, [bytes]);
  return (
    <OpaqueSignature
      origin={origin}
      value={hex ?? t('invalidPayload')}
      errorId={hex === null ? 'invalidPayload' : null}
    />
  );
};

/** A transaction summary's holdings as the background measured them, the same measure the mobile sheet prints. */
const SummarySignature: FC<{
  origin: string;
  view: TxAssetView;
  noteFlow?: NoteFlow;
  bytes?: Uint8Array;
  hideAccountRow?: boolean;
}> = ({ origin, view, noteFlow, bytes, hideAccountRow }) => {
  const { t } = useTranslation();
  const outgoing = useResolvedAssets(view.outgoing);
  const incoming = useResolvedAssets(view.incoming);
  const feeAssets = useMemo(() => (view.fee ? [view.fee] : []), [view.fee]);
  const [feeAsset] = useResolvedAssets(feeAssets);

  const lines = [
    ...outgoing.map(a => ({ amount: `-${quantityOf(a)}`, symbol: a.symbol ?? t('unknown'), incoming: false })),
    ...view.outgoingNfts.map(nft => ({ amount: `-${t('nft')} ${nft.assetId}`, incoming: false })),
    ...incoming.map(a => ({ amount: `+${quantityOf(a)}`, symbol: a.symbol ?? t('unknown'), incoming: true })),
    ...view.incomingNfts.map(nft => ({ amount: `+${t('nft')} ${nft.assetId}`, incoming: true }))
  ];

  return (
    <div className="contents" data-testid="tx-asset-view" data-mode="verified" data-account={view.account ?? ''}>
      <AmountHeader
        lines={lines}
        pill={
          <SummaryPill>
            <Icon name={IconName.Code} size="xs" fill="currentColor" className="shrink-0 text-muted" />
            <span className="truncate">{t('confirmSignTransactionSummary')}</span>
          </SummaryPill>
        }
      />

      {view.unlistedAssets > 0 && (
        <Notice
          variant="fact"
          tone="warning"
          icon={<Icon name={IconName.FactAlert} size="xs" fill="currentColor" />}
          data-testid="tx-unlisted-assets"
        >
          {t('unlistedAssetsWarning')}
        </Notice>
      )}

      <RequestCard origin={origin}>
        {!hideAccountRow && view.account && <DetailRow label={t('account')}>{truncateAddress(view.account)}</DetailRow>}
        <HeldNotesRow heldNotesSpent={view.heldNotesSpent} />
        <DetailRow label={t('inputNotesConsumed')}>{view.inputNotesConsumed}</DetailRow>
        <DetailRow label={t('outputNotesCreated')}>
          <span data-testid="tx-output-notes-created">{view.outputNotesCreated}</span>
        </DetailRow>
        {view.fee && (
          <DetailRow label={t('networkFee')}>
            <span data-testid="tx-network-fee">
              {feeAsset ? `${quantityOf(feeAsset)} ${feeAsset.symbol ?? t('unknown')}` : t('loading')}
            </span>
          </DetailRow>
        )}
        <DetailRow label={t('storageChanged')}>
          {view.storageChanged ? (
            <span className="flex items-center gap-1.5">
              <Icon name={IconName.WarningFill} size="xs" fill="currentColor" className="text-pending-ink" />
              <span data-testid="tx-storage-changed" data-changed="true">
                {t('yes')}
              </span>
            </span>
          ) : (
            <span data-testid="tx-storage-changed" data-changed="false">
              {t('no')}
            </span>
          )}
        </DetailRow>
      </RequestCard>

      {noteFlow ? (
        <TransactionNoteFlow flow={noteFlow} account={view.account} />
      ) : (
        <p className="px-1 text-center text-body-strong font-bold text-muted" data-testid="tx-note-flow-unavailable">
          {t('verifiedNoteDetailsUnavailable')}
        </p>
      )}

      {bytes !== undefined && (
        <Button
          type="button"
          variant={ButtonVariant.Ghost}
          size="sm"
          className="h-11 w-full"
          iconLeft={IconName.Download}
          title={t('downloadFullSummary')}
          onClick={() => downloadBytes('transaction_summary.bin', bytes)}
        />
      )}
    </div>
  );
};

/** A summary the background measured: its holdings, or the unmeasured caution if the measure does not read. */
const MeasuredSummarySignature: FC<{
  origin: string;
  effects: SimulatedEffectsWire;
  bytes?: Uint8Array;
  hideAccountRow?: boolean;
}> = ({ origin, effects, bytes, hideAccountRow }) => {
  const { t } = useTranslation();
  const measured = useMemo(() => {
    try {
      return fromSimulatedEffectsWire(effects);
    } catch (e) {
      console.error('Signing summary holdings unavailable:', e);
      return null;
    }
  }, [effects]);

  if (!measured) return <OpaqueSignature origin={origin} value={t('noPreview')} showNotATransaction={false} />;
  return (
    <SummarySignature
      origin={origin}
      view={measured.view}
      noteFlow={measured.noteFlow}
      bytes={bytes}
      hideAccountRow={hideAccountRow}
    />
  );
};

const SigningInputsSignature: FC<{ origin: string; bytes: Uint8Array }> = ({ origin, bytes }) => {
  const { t } = useTranslation();
  const signingInputs = useMemo(() => {
    try {
      return SigningInputs.deserialize(bytes);
    } catch (e) {
      console.error('Failed to deserialize payload for sign:', e);
      return null;
    }
  }, [bytes]);

  if (!signingInputs) {
    return (
      <>
        <Notice
          variant="fact"
          tone="negative"
          role="alert"
          errorId="failedToParseSigningPayload"
          title={t('failedToParseSigningPayload')}
          icon={<Icon name={IconName.FactCross} size="xs" fill="currentColor" />}
          data-testid="confirm-sign-parse-failed"
        />
        <RequestCard origin={origin} />
      </>
    );
  }

  // The background measures every summary it lets through and sends that measure, so a summary arriving without
  // one is shown as unmeasured. It is still a transaction, so the not-a-transaction line stays off.
  if (signingInputs.variantType === SigningInputsType.TransactionSummary) {
    return <OpaqueSignature origin={origin} value={t('noPreview')} showNotATransaction={false} />;
  }

  if (
    signingInputs.variantType === SigningInputsType.Arbitrary ||
    signingInputs.variantType === SigningInputsType.Blind
  ) {
    return (
      <OpaqueSignature
        origin={origin}
        value={
          signingInputs.variantType === SigningInputsType.Arbitrary
            ? t('signArbitraryPayload')
            : t('signBlindCommitment')
        }
      />
    );
  }

  return <NoPreview origin={origin} />;
};

const NoPreview: FC<{ origin: string }> = ({ origin }) => {
  const { t } = useTranslation();
  return (
    <>
      <Lead>{t('noPreview')}</Lead>
      <RequestCard origin={origin} />
    </>
  );
};

/**
 * A Guardian account's message of field elements, the only signature it signs (`DAPP_SIGN_RULE`): an `Arbitrary`
 * signing input whose preimage has no protocol message layout. The wallet cannot say what it means, so the caution is
 * the body's heading and the elements are shown open.
 */
const MessageSignature: FC<{ origin: string; elements: string[] }> = ({ origin, elements }) => {
  const { t } = useTranslation();
  return (
    <>
      <Headline
        icon={<Icon name={IconName.Exclamation} size="xs" fill="currentColor" />}
        tone="bg-pending-tint-ink text-page"
        title={t('signMessageTitle')}
        data-testid="confirm-sign-message"
      >
        {t('signMessageWarning', { count: elements.length })}
      </Headline>
      <RawValue value={elements.join(', ')} />
      <RequestCard origin={origin} />
    </>
  );
};

const SignBody: FC<{ payload: Extract<SignaturePayload, { type: 'sign' }> }> = ({ payload }) => {
  const bytes = useMemo(() => b64ToU8(payload.payload), [payload.payload]);
  if (payload.messageElements) return <MessageSignature origin={payload.origin} elements={payload.messageElements} />;
  switch (payload.kind) {
    case 'word':
      return <WordSignature origin={payload.origin} bytes={bytes} />;
    case 'signingInputs':
      return payload.signingEffects ? (
        <MeasuredSummarySignature origin={payload.origin} effects={payload.signingEffects} bytes={bytes} />
      ) : (
        <SigningInputsSignature origin={payload.origin} bytes={bytes} />
      );
    default:
      return <NoPreview origin={payload.origin} />;
  }
};

// The login key signs only sign-ins to its own site, so a login shows no opaque-signature warning.
const LoginBody: FC<{ payload: Extract<SignaturePayload, { type: 'loginSign' }> }> = ({ payload }) => {
  const { t } = useTranslation();
  return (
    <>
      <Headline
        icon={<Icon name={IconName.SignInKey} size="xs" fill="currentColor" />}
        tone="bg-positive-tint-ink text-page [&>svg]:h-5 [&>svg]:w-5"
        title={t('loginSignatureTitle')}
        data-testid="confirm-login-headline"
      >
        {t('loginSignatureNote', { domain: payload.domain })}
      </Headline>
      <RequestCard origin={payload.origin}>
        <DetailRow label={t('account')} stacked data-testid="confirm-login-account">
          <span className="min-w-0">{payload.accountId}</span>
          <CopyButton text={payload.accountId} data-testid="confirm-login-account-copy" />
        </DetailRow>
      </RequestCard>
    </>
  );
};

const GuardianAuthBody: FC<{ payload: Extract<SignaturePayload, { type: 'guardianAuth' }> }> = ({ payload }) => {
  const { t } = useTranslation();
  const { operation } = payload;

  let title: string;
  let description: string;
  switch (operation.kind) {
    case 'sessionGrant':
      title = t('guardianAuthSessionGrantTitle');
      description = operation.guardianEndpoint
        ? t('guardianAuthSessionGrantDescription', { guardian: operation.guardianEndpoint })
        : t('guardianAuthSessionGrantDescriptionNoEndpoint');
      break;
    case 'sessionRevokeAll':
      title = t('guardianAuthRevokeAllTitle');
      description = operation.guardianEndpoint
        ? t('guardianAuthRevokeAllDescription', { guardian: operation.guardianEndpoint })
        : t('guardianAuthRevokeAllDescriptionNoEndpoint');
      break;
    case 'lookup':
      title = t('guardianAuthLookupTitle');
      description = operation.guardianEndpoint
        ? t('guardianAuthLookupDescription', { guardian: operation.guardianEndpoint })
        : t('guardianAuthLookupDescriptionNoEndpoint');
      break;
    case 'accountRequest':
      title = t('guardianAuthAccountRequestTitle');
      description = operation.guardianEndpoint
        ? t('guardianAuthAccountRequestDescription', {
            account: truncateAddress(operation.accountId),
            guardian: operation.guardianEndpoint
          })
        : t('guardianAuthAccountRequestDescriptionNoEndpoint', {
            account: truncateAddress(operation.accountId)
          });
      break;
  }

  return (
    <>
      <Headline
        icon={<Icon name={IconName.SignInKey} size="xs" fill="currentColor" />}
        tone="bg-accent-tint-ink text-page [&>svg]:h-5 [&>svg]:w-5"
        title={title}
        data-testid="confirm-guardian-auth-headline"
      >
        {description}
      </Headline>
      <RequestCard origin={payload.origin}>
        {operation.guardianEndpoint && (
          <DetailRow label={t('guardianEndpointLabel')} stacked data-testid="confirm-guardian-auth-endpoint">
            <span className="min-w-0 break-all">{operation.guardianEndpoint}</span>
          </DetailRow>
        )}
        {operation.kind === 'sessionGrant' && (
          <>
            <DetailRow label={t('signerCommitmentLabel')} stacked>
              <span className="min-w-0 break-all">{operation.grant.signerCommitment}</span>
            </DetailRow>
            <DetailRow label={t('sessionKeyLabel')} stacked>
              <span className="min-w-0 break-all">{operation.grant.sessionPublicKey}</span>
            </DetailRow>
            <DetailRow label={t('validFromLabel')}>{formatGuardianUtcSeconds(operation.grant.issuedAt)}</DetailRow>
            <DetailRow label={t('expiresLabel')}>{formatGuardianUtcSeconds(operation.grant.expiresAt)}</DetailRow>
            <DetailRow label={t('scopeLabel')} stacked>
              <span className="min-w-0">{SESSION_GRANT_SCOPE}</span>
            </DetailRow>
            <DetailRow label={t('guardianKeyLabel')} stacked>
              <span className="min-w-0 break-all">{operation.grant.guardianCommitment}</span>
            </DetailRow>
            <DetailRow label={t('network')}>{operation.grant.network}</DetailRow>
          </>
        )}
        {operation.kind === 'sessionRevokeAll' && (
          <>
            <DetailRow label={t('actionLabel')}>{t('guardianAuthRevokeAllAction')}</DetailRow>
            <DetailRow label={t('signerCommitmentLabel')} stacked>
              <span className="min-w-0 break-all">{operation.signerCommitment}</span>
            </DetailRow>
            <DetailRow label={t('timestampLabel')}>{new Date(operation.timestampMs).toISOString()}</DetailRow>
          </>
        )}
        {operation.kind === 'lookup' && (
          <>
            <DetailRow label={t('actionLabel')}>{t('guardianAuthLookupAction')}</DetailRow>
            <DetailRow label={t('signerCommitmentLabel')} stacked>
              <span className="min-w-0 break-all">{operation.keyCommitment}</span>
            </DetailRow>
            <DetailRow label={t('timestampLabel')}>{new Date(operation.timestampMs).toISOString()}</DetailRow>
          </>
        )}
        {operation.kind === 'accountRequest' && (
          <>
            <DetailRow label={t('actionLabel')}>
              {payload.requestPayloadPreview?.action ?? t('guardianAuthDefaultAction')}
            </DetailRow>
            <DetailRow label={t('targetAccountLabel')} stacked data-testid="confirm-guardian-auth-target">
              <span className="min-w-0 break-all">{operation.accountId}</span>
              <CopyButton text={operation.accountId} />
            </DetailRow>
            <DetailRow label={t('timestampLabel')}>{new Date(operation.timestamp).toISOString()}</DetailRow>
            {payload.requestPayloadPreview !== undefined ? (
              <DetailRow label={t('payloadLabel')} stacked data-testid="confirm-guardian-auth-payload">
                <span className="min-w-0 break-all">{payload.requestPayloadPreview.payloadText}</span>
              </DetailRow>
            ) : (
              <DetailRow label={t('formatLabel')}>{t('guardianAuthLegacyFormat')}</DetailRow>
            )}
          </>
        )}
      </RequestCard>
      <AdvancedDetails label={t('advancedDetails')}>
        <DetailCard face="heading">
          <DetailRow label={t('account')} stacked>
            <span className="min-w-0 break-all">{payload.accountId}</span>
          </DetailRow>
          <DetailRow label={t('digestLabel')} stacked data-testid="confirm-guardian-auth-digest">
            <span className="min-w-0 break-all">{payload.digestHex}</span>
            <CopyButton text={payload.digestHex} />
          </DetailRow>
        </DetailCard>
      </AdvancedDetails>
    </>
  );
};

const MultisigProposalBody: FC<{ payload: Extract<SignaturePayload, { type: 'multisigProposalApproval' }> }> = ({
  payload
}) => {
  const { t } = useTranslation();
  return (
    <>
      <Headline
        icon={<Icon name={IconName.Code} size="xs" fill="currentColor" />}
        tone="bg-pending-tint-ink text-page"
        title={t('multisigProposalTitle')}
        data-testid="confirm-multisig-proposal-headline"
      >
        {t('multisigProposalDescription', { account: truncateAddress(payload.multisigAccountId) })}
      </Headline>
      <DetailCard face="heading">
        {payload.guardianEndpoint && (
          <DetailRow label={t('guardianEndpointLabel')} stacked data-testid="confirm-multisig-endpoint">
            <span className="min-w-0 break-all">{payload.guardianEndpoint}</span>
          </DetailRow>
        )}
        <DetailRow label={t('multisigAccountLabel')} stacked data-testid="confirm-multisig-account">
          <span className="min-w-0 break-all">{payload.multisigAccountId}</span>
          <CopyButton text={payload.multisigAccountId} />
        </DetailRow>
        <DetailRow label={t('proposalCommitmentLabel')} stacked data-testid="confirm-multisig-commitment">
          <span className="min-w-0 break-all">{payload.proposalCommitmentHex}</span>
          <CopyButton text={payload.proposalCommitmentHex} />
        </DetailRow>
      </DetailCard>
      <MeasuredSummarySignature origin={payload.origin} effects={payload.signingEffects} hideAccountRow />
    </>
  );
};

export const SignatureRequest: FC<{
  payload: SignaturePayload;
  /** The payload could not be prepared: shown in place of what is signed. */
  payloadError?: React.ReactNode;
  /** A failed answer: shown above the request, which stays, so Retry is taken with it in view. */
  error?: TransactionRequestError;
}> = ({ payload, payloadError, error }) => {
  const { t } = useTranslation();
  return (
    <div className="contents face-heading">
      <div className="flex w-full flex-col gap-5">
        <RequestTiles className="self-center" />
        {error && <FailureNotice message={error.message} errorId={error.errorId} />}
        {payloadError ? (
          <>
            <Notice
              variant="fact"
              tone="negative"
              role="alert"
              errorId="raw_confirm_payload_failed"
              title={t('confirmTxFailedTitle')}
              icon={<Icon name={IconName.FactCross} size="xs" fill="currentColor" />}
              data-testid="confirm-sign-payload-error"
            >
              {payloadError}
            </Notice>
            <RequestCard origin={payload.origin} />
          </>
        ) : payload.type === 'loginSign' ? (
          <LoginBody payload={payload} />
        ) : payload.type === 'guardianAuth' ? (
          <GuardianAuthBody payload={payload} />
        ) : payload.type === 'multisigProposalApproval' ? (
          <MultisigProposalBody payload={payload} />
        ) : (
          <SignBody payload={payload} />
        )}
      </div>
    </div>
  );
};

function downloadBytes(filename: string, data: Uint8Array, mimeType = 'application/octet-stream') {
  const blob = new Blob([data as BlobPart], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  try {
    a.click();
  } finally {
    a.remove();
    // Give the browser a microtask to start the download before revoking
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}
