import React from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { HomeGroupPaneBody } from 'app/layouts/HomeGroupPane';
import { Button, ButtonVariant } from 'components/Button';
import { TokenLogo } from 'components/TokenLogo';
import { AnimatedCopyIcon } from 'components/ui/AnimatedCopyIcon';
import { CopyLabel } from 'components/ui/CopyLabel';
import { hapticLight } from 'lib/mobile/haptics';
import type { UiEvidenceInput } from 'lib/telemetry/ui-producer-diagnostics';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import type { UserErrorId } from 'lib/telemetry/user-visible-error-contract';
import { useClipboardCopy } from 'lib/ui/useClipboardCopy';
import { cn } from 'lib/ui/util';

import { formatCountdown, useCountdown } from './expiry-countdown';
import {
  DepositAmount,
  depositAmountText,
  depositExactText,
  DepositFactCard,
  DepositFactRow,
  DepositFeeValue,
  DepositNotice
} from './parts';
import * as s from './styles';
import type {
  DepositAmountValue,
  DepositFee,
  DepositLayout,
  DepositNetworkDisplay,
  DepositTokenDisplay
} from './types';

/** The mock-up's `lines7`: an address breaks into lines of about this many characters. */
const ADDRESS_LINE_CHARS = 22;
/**
 * The memo value of the details card, a tap-to-copy button in the `.dcard b` type. The mock-up has no memo: the row
 * takes the card's row style, and the copy glyph follows the value.
 */
const MEMO_VALUE =
  'inline-flex min-w-0 items-center justify-end gap-1.5 text-right disabled:cursor-default focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-primary';

/**
 * Where the deposit stands:
 * - `waiting`: nothing has arrived yet.
 * - `partial`: less than the reviewed amount arrived. `received` is that amount, when it is known. With
 *   `onDepositReceived`, the screen offers to deposit what arrived; without it, the screen asks for the rest.
 * - `failed`: the deposit cannot be used, or the bridge did not start. `title` and `reason` replace the default texts.
 *   `errorId` reports the failure (default `raw_bridge_deposit_failed`; null reports nothing). `hideAddress`: the
 *   address takes no deposit any more (it expired), so the screen does not show it, its QR code or its actions.
 * - `starting`: the funds are at the address and the bridge is starting. The actions are disabled.
 */
export type DepositAddressStatus =
  | { kind: 'waiting' }
  | { kind: 'partial'; received?: DepositAmountValue }
  | {
      kind: 'failed';
      title?: string;
      reason?: string;
      errorId?: UserErrorId | null;
      errorDiagnostics?: UiEvidenceInput;
      hideAddress?: boolean;
    }
  | { kind: 'starting' };

export interface DepositAddressViewProps {
  /** Both layouts draw the mock-up's `viewAddressH`, with the same spaces. */
  layout: DepositLayout;
  /** The deposit address, in full. */
  address: string;
  /** The reviewed amount the user must send, in `sourceToken` units. */
  amount: DepositAmountValue;
  sourceToken: DepositTokenDisplay;
  network: DepositNetworkDisplay;
  /** What arrives in the wallet, in `receivedToken` units. */
  received: DepositAmountValue;
  receivedToken: DepositTokenDisplay;
  bridgeFee: DepositFee;
  routeName: string;
  /** The route's arrival time, already translated. */
  arrivesIn: string;
  status: DepositAddressStatus;
  /**
   * The time (Unix milliseconds) after which the address takes no deposit. With it, the waiting strip says when the
   * address expires, with a countdown. Omit it for an address that does not expire (the relay address): the screen
   * then shows no countdown.
   */
  expiresAt?: number;
  /** A memo that the deposit must carry. The details card shows it with a copy action, and a warning follows. */
  memo?: string;
  /** Opens the QR sheet. */
  onShowQr: () => void;
  /** Opens the wallet sheet. Omit when no wallet link exists: the action is not shown. */
  onOpenWallet?: () => void;
  /** `partial`: goes back to review with the amount that arrived. Omit it when the route cannot do that. */
  onDepositReceived?: () => void;
}

/** The mock-up's `lines7`: the address in lines of at most about 22 characters, all lines the same length. */
export function addressLines(address: string): string[] {
  if (!address) return [];
  const count = Math.ceil(address.length / ADDRESS_LINE_CHARS);
  const per = Math.ceil(address.length / count);
  const lines: string[] = [];
  for (let index = 0; index < address.length; index += per) lines.push(address.slice(index, index + per));
  return lines;
}

/** The mock-up's amount size: 72px up to 5 characters, 56px up to 8, else 40px. */
export function amountFontClass(text: string): string {
  if (text.length <= 5) return 'text-[72px]';
  if (text.length <= 8) return 'text-[56px]';
  return 'text-[40px]';
}

/** True when the status says that the address takes no deposit any more. */
function addressHidden(status: DepositAddressStatus): boolean {
  return status.kind === 'failed' && status.hideAddress === true;
}

/**
 * The deposit address screen (`viewAddressH`), the same on mobile and in the extension: the amount and the address
 * as tap-to-copy blocks, three actions, the details card and the waiting strip. The body scrolls and the strip stays
 * pinned under it. The caller draws the page header above it and the QR and wallet sheets beside it.
 */
export const DepositAddressView: React.FC<DepositAddressViewProps> = ({
  layout,
  address,
  amount,
  sourceToken,
  network,
  received,
  receivedToken,
  bridgeFee,
  routeName,
  arrivesIn,
  status,
  expiresAt,
  memo,
  onShowQr,
  onOpenWallet,
  onDepositReceived
}) => {
  const { t } = useTranslation();
  const amountText = depositExactText(amount);
  const amountCopy = useClipboardCopy(amountText);
  const addressCopy = useClipboardCopy(address);
  const hidden = addressHidden(status);
  const locked = status.kind === 'starting' || hidden;

  const copyAmount = () => {
    hapticLight();
    amountCopy.copy();
  };
  const copyAddress = () => {
    hapticLight();
    addressCopy.copy();
  };

  return (
    <HomeGroupPaneBody
      top="header"
      footer={status.kind === 'failed' ? undefined : <WaitingStrip status={status} expiresAt={expiresAt} />}
    >
      <div className={cn(s.BASE, s.H8, s.TOP_AFTER_HEADER.address[layout])} data-testid="deposit-address-details">
        <span className={s.LAB8} aria-live="polite" data-testid="deposit-address-amount-label">
          {amountCopy.copied ? t('depositFlowAmountCopied') : t('depositFlowDepositAmount')}
        </span>
        <button
          type="button"
          onClick={copyAmount}
          disabled={locked}
          aria-label={t('depositFlowCopyAmount')}
          className={cn(s.AMT8, amountFontClass(amountText), s.AMT8_LEADING)}
          data-testid="deposit-address-amount"
        >
          {amountText}
        </button>
        <span className={s.TOK8}>
          <TokenLogo faucetId={sourceToken.logoFaucetId} size="sm" />
          {t('depositFlowTokenOnNetwork', { token: sourceToken.symbol, network: network.name })}
        </span>
        <span className={s.RCV8} data-testid="deposit-address-receive">
          {t('depositFlowYouReceive')}
          <b className={s.RCV8_STRONG}>
            <TokenLogo faucetId={receivedToken.logoFaucetId} size="sm" />
            <DepositAmount value={received} symbol={receivedToken.symbol} rounding="down" />
          </b>
        </span>
        <div aria-hidden="true" className={s.RULE8} />
        {!hidden && (
          <>
            <span className={cn(s.LAB8, s.LAB8_S)}>{t('depositFlowToThisAddress')}</span>
            <button
              type="button"
              onClick={copyAddress}
              disabled={locked}
              aria-label={t('depositFlowCopyAddress')}
              className={s.ADC8}
              data-testid="deposit-address-block"
            >
              <span className={s.AD7} data-testid="deposit-address-lines">
                {addressLines(address).map(line => (
                  <span key={line}>{line}</span>
                ))}
              </span>
            </button>
            <div className={s.ACT8}>
              <button
                type="button"
                onClick={copyAddress}
                disabled={locked}
                className={s.A8}
                data-testid="deposit-address-copy"
              >
                <i className={cn(s.A8_CIRCLE, s.A8_CIRCLE_LEAD)}>
                  <AnimatedCopyIcon copied={addressCopy.copied} size="sm" />
                </i>
                <span aria-live="polite">
                  <CopyLabel copied={addressCopy.copied} copiedLabel={t('copied')}>
                    {t('copy')}
                  </CopyLabel>
                </span>
              </button>
              <button
                type="button"
                onClick={() => {
                  hapticLight();
                  onShowQr();
                }}
                disabled={locked}
                aria-haspopup="dialog"
                className={s.A8}
                data-testid="deposit-address-qr"
              >
                <i className={s.A8_CIRCLE}>
                  <Icon name={IconName.QrScan} fill="currentColor" aria-hidden="true" className={s.ICON_20} />
                </i>
                {t('depositFlowQrCode')}
              </button>
              {onOpenWallet && (
                <button
                  type="button"
                  onClick={() => {
                    hapticLight();
                    onOpenWallet();
                  }}
                  disabled={locked}
                  aria-haspopup="dialog"
                  className={s.A8}
                  data-testid="deposit-address-open-wallet"
                >
                  <i className={s.A8_CIRCLE}>
                    <Icon name={IconName.Wallet} aria-hidden="true" className={s.ICON_20} />
                  </i>
                  {t('openWallet')}
                </button>
              )}
            </div>
          </>
        )}
        {/* `.h8 .dcard` is not the popup's `.dcard.f`: its rows keep the 12px of `.dcard div` in the two layouts. */}
        <DepositFactCard className={s.H8_DCARD} rule={!hidden} data-testid="deposit-address-facts">
          <DepositFactRow
            label={t('depositFlowBridgeFee')}
            token={bridgeFee.kind === 'amount' ? { faucetId: sourceToken.logoFaucetId } : undefined}
          >
            <DepositFeeValue fee={bridgeFee} symbol={sourceToken.symbol} />
          </DepositFactRow>
          <DepositFactRow label={t('route')}>{routeName}</DepositFactRow>
          <DepositFactRow label={t('depositFlowArrivesIn')}>{arrivesIn}</DepositFactRow>
          {memo && !hidden && <MemoRow memo={memo} disabled={locked} />}
        </DepositFactCard>
        {memo && !hidden && <MemoWarning className={s.H8_NOTICE} />}
        <StatusNotice
          status={status}
          amount={amount}
          sourceToken={sourceToken}
          onDepositReceived={onDepositReceived}
          className={s.H8_NOTICE}
        />
      </div>
    </HomeGroupPaneBody>
  );
};

/**
 * The second line of the waiting strip of an address that expires: "Address expires in <m:ss>. You can leave Bread.
 * We'll notify you." Only this line renders again each second.
 */
const ExpiringWaitingBody: React.FC<{ expiresAt: number }> = ({ expiresAt }) => {
  const { t } = useTranslation();
  const left = useCountdown(expiresAt);
  return <>{t('depositFlowExpiringBody', { countdown: formatCountdown(left) })}</>;
};

/** The footer strip (`.wait4`): a turning ring and two lines. */
const WaitingStrip: React.FC<{ status: DepositAddressStatus; expiresAt?: number }> = ({ status, expiresAt }) => {
  const { t } = useTranslation();
  const starting = status.kind === 'starting';
  const body = (() => {
    if (starting) return t('depositFlowStartingBody');
    if (expiresAt === undefined) return t('depositFlowWaitingBody');
    return <ExpiringWaitingBody expiresAt={expiresAt} />;
  })();
  return (
    // The strip runs edge to edge over the footer's own gutter and top space, as the mock-up's does.
    <div role="status" className={cn(s.BASE, s.WAIT4, '-mx-4 -mt-3')} data-testid="deposit-address-waiting">
      <span aria-hidden="true" className={s.DOT4} />
      <span>
        <b className={s.WAIT4_TITLE}>{starting ? t('depositFlowStartingTitle') : t('depositFlowWaitingTitle')}</b>
        <small className={s.WAIT4_SMALL} data-testid="deposit-address-waiting-body">
          {body}
        </small>
      </span>
    </div>
  );
};

/** The Memo row of the details card: the memo as a tap-to-copy value. */
const MemoRow: React.FC<{ memo: string; disabled: boolean }> = ({ memo, disabled }) => {
  const { t } = useTranslation();
  const memoCopy = useClipboardCopy(memo);
  return (
    <DepositFactRow label={t('nearIntentsDepositMemo')} data-testid="deposit-address-memo">
      <button
        type="button"
        onClick={() => {
          hapticLight();
          memoCopy.copy();
        }}
        disabled={disabled}
        aria-label={t('nearIntentsCopyMemo')}
        className={MEMO_VALUE}
        data-testid="deposit-address-memo-copy"
      >
        <span className="select-text [overflow-wrap:anywhere]">{memo}</span>
        <AnimatedCopyIcon copied={memoCopy.copied} size="sm" />
      </button>
    </DepositFactRow>
  );
};

/** The warning under a details card with a memo: a deposit without the memo can be lost. */
const MemoWarning: React.FC<{ className?: string }> = ({ className }) => {
  const { t } = useTranslation();
  return (
    <DepositNotice kind="inline" className={className} data-testid="deposit-address-memo-warning">
      {t('nearIntentsMemoWarning')}
    </DepositNotice>
  );
};

/** The notice of a partial or failed deposit; nothing for the other states. */
const StatusNotice: React.FC<{
  status: DepositAddressStatus;
  amount: DepositAmountValue;
  sourceToken: DepositTokenDisplay;
  onDepositReceived?: () => void;
  className?: string;
}> = ({ status, amount, sourceToken, onDepositReceived, className }) => {
  const { t } = useTranslation();
  const errorId = status.kind === 'failed' ? status.errorId : null;
  const resolvedErrorId = errorId === undefined ? 'raw_bridge_deposit_failed' : errorId;
  const errorDiagnostics = status.kind === 'failed' && resolvedErrorId !== null ? status.errorDiagnostics : undefined;
  useUserVisibleError(resolvedErrorId, 'notice', undefined, errorDiagnostics);
  switch (status.kind) {
    case 'failed':
      return (
        <DepositNotice
          kind="negative"
          role="alert"
          title={status.title ?? t('depositFlowFailedTitle')}
          className={className}
          data-testid="deposit-address-failed"
        >
          {status.reason ?? t('depositFlowFailedBody')}
        </DepositNotice>
      );
    case 'partial': {
      const expected = `${depositAmountText(amount, 'exact')} ${sourceToken.symbol}`;
      const arrived =
        status.received === undefined
          ? undefined
          : `${depositAmountText(status.received, 'exact')} ${sourceToken.symbol}`;
      // The action deposits what arrived: only a route that can do that offers it.
      const offersArrived = arrived !== undefined && onDepositReceived !== undefined;
      return (
        <DepositNotice
          kind="big"
          role="status"
          title={
            arrived === undefined
              ? t('depositFlowPartialUnknownTitle', { expected })
              : t('depositFlowPartialTitle', { received: arrived, expected })
          }
          className={className}
          data-testid="deposit-address-partial"
          action={
            offersArrived ? (
              // The notice is on `fill`, so a `fill` button has no visible edge there: the outlined, compact button.
              <Button
                variant={ButtonVariant.Ghost}
                size="sm"
                title={t('depositFlowPartialAction', { amount: arrived })}
                onClick={onDepositReceived}
                className="mt-3 h-auto min-h-9 w-full py-2"
                data-testid="deposit-address-partial-action"
              />
            ) : undefined
          }
        >
          {offersArrived ? t('depositFlowPartialBody') : t('depositFlowPartialRestBody')}
        </DepositNotice>
      );
    }
    case 'waiting':
    case 'starting':
      return null;
  }
};
