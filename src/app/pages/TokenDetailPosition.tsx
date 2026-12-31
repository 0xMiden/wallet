import React, { FC } from 'react';

import { useTranslation } from 'react-i18next';

import { UsdAmount } from 'components/ui/TokenAmount';
import { useTrackedPosition } from 'lib/miden/front/use-tracked-position';
import { provenBadgeNetwork } from 'lib/miden-chain/effective-endpoints';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import type { TokenPriceInfo } from 'lib/prices';
import { valuePosition } from 'lib/prices/position-pnl';
import { cn } from 'lib/ui/util';

import { TokenDetailCell } from './TokenDetailParts';

// Micro-dollars.
const MICRO_DECIMALS = 6;

type TokenDetailPositionProps = {
  accountId: string;
  network: string;
  /** Canonical faucet id. */
  faucetId: string;
  /** The vault balance in base units. */
  held: bigint;
  decimals: number;
  quote: TokenPriceInfo | undefined;
  /** Cells the page draws before these, so a last cell alone in its row can take all of it. */
  cellsBefore: number;
  /** Optional pre-read position state when the parent also gates its holdings grid on visibility. */
  tracked?: ReturnType<typeof useTrackedPosition>;
  hasTrackedProp?: boolean;
};

/** Renders the holdings grid only when it has base cells or a visible tracked position. */
export const TokenDetailHoldingsGate: FC<{
  accountId: string;
  network: string;
  faucetId: string;
  held: bigint;
  decimals: number;
  quote: TokenPriceInfo | undefined;
  cellsBefore: number;
  hasBaseCells: boolean;
  className: string;
  children: React.ReactNode;
}> = ({ accountId, network, faucetId, held, decimals, quote, cellsBefore, hasBaseCells, className, children }) => {
  const tracked = useTrackedPosition(accountId, network, faucetId, true);
  if (!hasBaseCells && tracked === undefined) return null;
  return (
    <div className={className} data-testid="token-detail-holdings">
      {children}
      <TokenDetailPosition
        accountId={accountId}
        network={network}
        faucetId={faucetId}
        held={held}
        decimals={decimals}
        quote={quote}
        cellsBefore={cellsBefore}
        tracked={tracked}
        hasTrackedProp
      />
    </div>
  );
};

/** Cells of the holdings grid: since-arrival profit and loss of the held amount, shown as a number only when this device's records explain it. */
export const TokenDetailPosition: FC<TokenDetailPositionProps> = ({
  accountId,
  network,
  faucetId,
  held,
  decimals,
  quote,
  cellsBefore,
  tracked: trackedProp,
  hasTrackedProp = false
}) => {
  const { t } = useTranslation();
  const isBasket = quote?.kind === 'basket';
  const canTrackPosition = !isBasket && provenBadgeNetwork() === MIDEN_NETWORK_NAME.MAINNET;
  const ownTracked = useTrackedPosition(accountId, network, faucetId, canTrackPosition && !hasTrackedProp);
  const tracked = hasTrackedProp ? trackedProp : ownTracked;
  // A basket is valued from its vault, which has no price at the time each token arrived.
  if (!isBasket && (!canTrackPosition || tracked === undefined)) return null;

  const pnl =
    tracked && !isBasket ? valuePosition(tracked.position, { held, now: Date.now(), quote, decimals }) : undefined;
  const unknownBody =
    pnl === undefined
      ? t('tokenDetailPnlBasketBody')
      : pnl.status === 'unknown'
        ? t(pnl.reason === 'no-value' ? 'tokenDetailPnlNoPriceBody' : 'tokenDetailPnlIncompleteBody')
        : undefined;

  const cellsAbovePnl = cellsBefore + (pnl?.status !== 'known' ? 0 : pnl.averageCostMicro === undefined ? 1 : 2);
  const since =
    tracked?.trackingSince !== undefined
      ? t('tokenDetailPnlSince', { date: new Date(tracked.trackingSince).toLocaleDateString() })
      : undefined;
  const hint = [unknownBody, since].filter(Boolean).join(' ') || undefined;

  return (
    // No box of its own: the cells take their places in the page's holdings grid.
    <div className="contents" data-testid="token-detail-position">
      {pnl?.status === 'known' && (
        <>
          {pnl.averageCostMicro !== undefined && (
            <TokenDetailCell label={t('tokenDetailPnlAverageCost')} data-testid="token-detail-pnl-average">
              <UsdAmount amount={pnl.averageCostMicro} decimals={MICRO_DECIMALS} />
            </TokenDetailCell>
          )}
          <TokenDetailCell label={t('tokenDetailPnlCost')} data-testid="token-detail-pnl-cost">
            <UsdAmount amount={pnl.costMicro} decimals={MICRO_DECIMALS} />
          </TokenDetailCell>
        </>
      )}
      <TokenDetailCell
        label={t('tokenDetailPnlTitle')}
        hint={hint}
        hintTestId="token-detail-pnl-hint"
        wide={cellsAbovePnl % 2 === 0}
        data-testid={pnl?.status === 'known' ? 'token-detail-pnl' : 'token-detail-pnl-unknown'}
      >
        {pnl?.status === 'known' ? (
          <span
            data-testid="token-detail-pnl-value"
            className={cn(
              pnl.pnlMicro > 0n ? 'text-positive-ink' : pnl.pnlMicro < 0n ? 'text-negative-tint-ink' : undefined
            )}
          >
            <UsdAmount
              amount={pnl.pnlMicro}
              decimals={MICRO_DECIMALS}
              renderText={text => (pnl.pnlMicro > 0n ? `+${text}` : text)}
            />
            {pnl.pnlBps !== undefined && (
              <>
                {' '}
                <span className="whitespace-nowrap">
                  {`(${t('tokenDetailPnlPercent', { percent: signedPercent(pnl.pnlBps) })})`}
                </span>
              </>
            )}
          </span>
        ) : (
          t('tokenDetailPnlUnknown')
        )}
      </TokenDetailCell>
    </div>
  );
};

/** Hundredths of a percent as a signed percent with two decimals, e.g. 521n -> "+5.21". */
export function signedPercent(bps: bigint): string {
  const negative = bps < 0n;
  const magnitude = negative ? -bps : bps;
  const text = `${magnitude / 100n}.${(magnitude % 100n).toString().padStart(2, '0')}`;
  return bps === 0n ? text : `${negative ? '-' : '+'}${text}`;
}
