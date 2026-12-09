import React, { FC, useMemo } from 'react';

import { useTranslation } from 'react-i18next';

import { TokenLogo } from 'components/TokenLogo';
import { AnimatedNumber, AssetListItem, Pill, Sparkline } from 'components/ui';
import { TokenAmount, UsdAmount } from 'components/ui/TokenAmount';
import { formatPrivateAmount } from 'lib/markets/hooks';
import type { TokenBalanceData } from 'lib/miden/front';
import { hasKnownScale } from 'lib/miden/metadata/scale';
import { priceSymbolFor } from 'lib/miden/swap/tokens';
import { quotedPrice, useBasketSparkline, useTokenSparkline } from 'lib/prices';
import type { TokenPrices } from 'lib/prices';
import { basketChange24h } from 'lib/prices/basket';
import { listedFiatValue } from 'lib/prices/binance';
import { midenTokenLabel } from 'lib/remote-config/token-labels';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { useWalletStore } from 'lib/store';
import { useTokenVerification } from 'lib/token-list/useTokenVerification';

export interface AssetRowProps {
  asset: TokenBalanceData;
  tokenPrices: TokenPrices;
  liveTokenPrices?: TokenPrices;
  onClick?: () => void;
  /** Draws the 1D sparkline (the default). Off, the row fetches none and gives its width to the name. */
  sparkline?: boolean;
  /** Masks wallet-held quantities and fiat value under shared privacy mode while leaving market delta visible. */
  hideBalances?: boolean;
  'data-testid'?: string;
}

const FLAT_SPARKLINE_POINTS = [1, 1];

/** The 24h move, signed. The sign follows the figure shown, so it is right on every frame. */
const formatPercent = (value: number) => `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`;

/** A 24h move smaller than this either way reads as flat: grey, not green or red. A stablecoin's
 *  ±0.02% is noise, and colouring it made a steady token look like it was falling. */
const FLAT_MOVE_PERCENT = 0.1;

/** How many points the row's sparkline is drawn from. The 1D feed is far denser than a 64px line
 *  can show; averaging it into buckets keeps its shape and drops the tick-level jitter. */
const SPARKLINE_BUCKETS = 10;

/** The line's box always spans at least this share of the price (0.2%), so a token that barely
 *  moved draws a gentle wave through the middle instead of a swing stretched to the full height.
 *  Anything that moves more than that (any non-stable token on most days) fills the box as before. */
const SPARKLINE_MIN_RANGE_SHARE = 0.002;

const downsample = (values: number[], buckets: number): number[] => {
  if (values.length <= buckets) return values;
  const size = values.length / buckets;
  return Array.from({ length: buckets }, (_, b) => {
    const slice = values.slice(Math.floor(b * size), Math.floor((b + 1) * size));
    return slice.reduce((sum, v) => sum + v, 0) / slice.length;
  });
};

/**
 * Wallet-aware row used in Explore + SelectToken — wraps AssetListItem with
 * the standard data plumbing: TokenLogo for the icon, 1D sparkline from
 * Binance (flat-grey fallback for unindexed symbols), fiat price, and
 * coloured 24h delta.
 */
export const AssetRow: FC<AssetRowProps> = ({
  asset,
  tokenPrices,
  liveTokenPrices,
  onClick,
  sparkline = true,
  hideBalances = false,
  'data-testid': dataTestId
}) => {
  const { t } = useTranslation();
  const pricesStatus = useWalletStore(s => s.tokenPricesStatus);
  const verification = useTokenVerification(asset.tokenId);
  const bridgeConfig = useBridgeConfigSnapshot({ load: false });
  const { metadata, balance } = asset;
  const name = midenTokenLabel(bridgeConfig, asset.tokenId, metadata.name || metadata.symbol);
  const unit = midenTokenLabel(bridgeConfig, asset.tokenId, metadata.symbol);
  // `balance` was divided by `metadata.decimals` upstream, so when those
  // decimals are the unknown-token placeholder's guess the number is not the
  // user's balance — an 18-decimal token reads a trillion times too high. Name
  // the token and show no quantity, and drop the fiat line with it: a dollar
  // figure derived from that balance is the same fiction, one step further on.
  const scaleIsKnown = hasKnownScale(metadata);
  // The quote of the symbol the feed prices this token under (IETH at ETH), or the nominal $1 a
  // unit `quotedPrice` gives a token the feed does not quote while the switch is on. Without one
  // there is no dollar figure and no 24h move to show.
  const priceSymbol = priceSymbolFor(asset.tokenId, metadata.symbol);
  const quote = quotedPrice(tokenPrices, priceSymbol);
  // Only a feed quote has a 24h move. The nominal rate is a dollar figure with no market behind it,
  // so it has no direction to colour anything by, like no quote at all.
  // A fixed quote (USDCX at $1) keeps its row's line and pill: a flat grey line and a grey
  // +0.00%, since its move is always zero. A basket moves with its tokens: its pill is their 24h moves weighted by
  // the vault's mix, and its line their candles (useBasketSparkline), as on its token page.
  const basket = quote?.kind === 'basket';
  const feedQuote = quote && quote.kind !== 'nominal' && !basket ? quote : undefined;
  const cachedBasket = basket && liveTokenPrices && priceSymbol && liveTokenPrices[priceSymbol] !== quote;
  const move = basket
    ? cachedBasket
      ? quote.percentageChange24h
      : quote?.composition
        ? basketChange24h(quote.composition, tokenPrices)
        : undefined
    : feedQuote?.percentageChange24h;
  const direction: 'positive' | 'negative' | 'neutral' | null =
    move !== undefined && Number.isFinite(move)
      ? Math.abs(move) < FLAT_MOVE_PERCENT
        ? 'neutral'
        : move >= 0
          ? 'positive'
          : 'negative'
      : null;
  // TokenAmount keeps the final precision during each animation.
  const fiatValue = quote ? listedFiatValue(tokenPrices, priceSymbol, balance, scaleIsKnown) : undefined;
  const priceStatus = !scaleIsKnown
    ? t('assetValueUnknownScale')
    : !quote
      ? priceSymbol
        ? pricesStatus === 'loading'
          ? t('loading')
          : t('unavailable')
        : t('assetPriceUnsupported')
      : fiatValue === undefined
        ? t('unavailable')
        : undefined;

  // An empty symbol is the hook's "fetch nothing".
  const sparklineSymbol = sparkline && quote?.kind !== 'fixed' && !basket ? priceSymbol : '';
  const tokenPoints = useTokenSparkline(sparklineSymbol, '1D', sparklineSymbol ? feedQuote : undefined);
  const basketPoints = useBasketSparkline(sparkline && basket ? quote : undefined, tokenPrices);
  const points = basket ? basketPoints : tokenPoints;
  const hasRealPoints = points.length > 1;
  // Keyed on the hook's array so a re-render with the same series keeps Sparkline's path memo.
  const sparkPoints = useMemo(
    () => (hasRealPoints ? downsample(points, SPARKLINE_BUCKETS) : FLAT_SPARKLINE_POINTS),
    [hasRealPoints, points]
  );
  const sparkMinRange = useMemo(
    () => (sparkPoints.reduce((sum, v) => sum + v, 0) / sparkPoints.length) * SPARKLINE_MIN_RANGE_SHARE,
    [sparkPoints]
  );
  // The line takes the move's colour, grey when the move is flat, so it never argues with the pill.
  const sparkColor =
    hasRealPoints && (direction === 'positive' || direction === 'negative')
      ? direction === 'positive'
        ? 'var(--status-positive)'
        : 'var(--status-negative)'
      : 'var(--color-text-tertiary)';

  return (
    <AssetListItem
      icon={<TokenLogo faucetId={asset.tokenId} />}
      name={name}
      amount={
        scaleIsKnown ? (
          hideBalances ? (
            formatPrivateAmount('', true)
          ) : (
            <TokenAmount
              amount={balance}
              symbol={unit}
              animated
              rounding="down"
              trimTrailingZeros={false}
              minimumFractionDigits={2}
            />
          )
        ) : (
          unit
        )
      }
      chart={
        sparkline ? (
          <Sparkline
            points={sparkPoints}
            color={sparkColor}
            width={64}
            height={28}
            strokeWidth={1.8}
            smooth
            // Breathing room before the price column, so the line never runs into the pill.
            className="mr-5"
            minRange={sparkMinRange}
          />
        ) : undefined
      }
      price={
        fiatValue !== undefined ? (
          hideBalances ? (
            formatPrivateAmount('', true)
          ) : (
            <UsdAmount amount={fiatValue} animated grouping={false} />
          )
        ) : undefined
      }
      priceStatus={priceStatus}
      delta={
        move !== undefined && direction
          ? { value: <AnimatedNumber value={move} format={formatPercent} />, direction }
          : undefined
      }
      // A soft grey tag rather than the warning tint, which read like a button.
      badge={
        verification === 'unverified' ? (
          // Nunito draws the name's capitals low in its line, so the tag rises 3px to centre on them.
          <Pill size="tag" tone="muted" className="-translate-y-[3px]">
            {t('unverifiedToken')}
          </Pill>
        ) : undefined
      }
      onClick={onClick}
      data-testid={dataTestId}
    />
  );
};

export default AssetRow;
