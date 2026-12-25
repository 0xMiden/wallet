import React, { useId, useLayoutEffect, useRef } from 'react';

import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import useMidenFaucetId from 'app/hooks/useMidenFaucetId';
import { BreadLoaf } from 'components/BreadLoaf';
import { type BreadWaitLayer, playBreadWait, playSpring, springs, usePreset } from 'lib/animation';
import { formatAmountDisplay } from 'lib/i18n/amount-display';
import type { ITransaction } from 'lib/miden/db/types';
import type { AssetMetadata } from 'lib/miden/metadata/types';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { midenTokenLabel } from 'lib/remote-config/token-labels';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { useWalletStore } from 'lib/store';
import { cn } from 'lib/ui/util';

import type { TransactionWait } from './transaction-ahead';
import { formatConsumeAssetParts, resolveSwapAsset } from './TransactionSummaryBadge';

interface AssetSources {
  assetsMetadata: Record<string, AssetMetadata> | undefined;
  bridgeConfig: BridgeConfigSnapshot;
  nativeFaucetId: string | null;
}

/** What leaves the account in `tx`, e.g. "5 USDCx". The symbol alone when the wallet does not know the scale. */
const outgoingAmount = (tx: ITransaction, { assetsMetadata, bridgeConfig, nativeFaucetId }: AssetSources) => {
  if (tx.amount === undefined || !tx.faucetId) return undefined;
  const asset = resolveSwapAsset(tx.faucetId, assetsMetadata, nativeFaucetId);
  const symbol = midenTokenLabel(bridgeConfig, tx.faucetId, asset.symbol);
  if (asset.decimals === undefined) return symbol;
  return `${formatAmountDisplay(BigInt(tx.amount), { decimals: asset.decimals, symbol: asset.symbol, rounding: 'up' })} ${symbol}`;
};

/** One line that says what the transaction ahead does. */
const aheadText = (tx: ITransaction | undefined, sources: AssetSources, t: TFunction): string => {
  switch (tx?.type) {
    case 'consume': {
      const { assetsMetadata, bridgeConfig, nativeFaucetId } = sources;
      const amount = formatConsumeAssetParts(bridgeConfig, tx, assetsMetadata, nativeFaucetId).join(', ');
      const count = tx.noteIds?.length ?? 1;
      if (!amount) return t('aheadClaimStep');
      return count > 1 ? t('aheadClaimingNotes', { amount, count }) : t('aheadClaimingNote', { amount });
    }
    case 'send': {
      const amount = outgoingAmount(tx, sources);
      return amount ? t('aheadSending', { amount }) : t('aheadOther');
    }
    case 'swap': {
      const amount = outgoingAmount(tx, sources);
      return amount ? t('aheadSwapping', { amount }) : t('aheadOther');
    }
    default:
      return t('aheadOther');
  }
};

/** An HTML box over the loaf, so the compositor can move it: WebKit repaints an animated child of an `<svg>`. */
const Layer: React.FC<{ name: BreadWaitLayer; className: string; children?: React.ReactNode }> = ({
  name,
  className,
  children
}) => (
  <div data-bread-layer={name} className={cn('absolute', className)}>
    {children}
  </div>
);

const STEAM: readonly { name: BreadWaitLayer; left: string }[] = [
  { name: 'steam-1', left: 'left-[37%]' },
  { name: 'steam-2', left: 'left-1/2' },
  { name: 'steam-3', left: 'left-[63%]' }
];

/** A slice of warm bread that waits. The same loop for every transaction; it stands still under reduced motion. */
const WaitingBread: React.FC = () => {
  const ref = useRef<HTMLDivElement>(null);
  const reduceMotion = useReducedMotion();
  const uid = useId().replace(/:/g, '');

  // Before the first paint, so the bread never shows at rest for a frame.
  useLayoutEffect(() => {
    if (!ref.current || reduceMotion) return;
    return playBreadWait(ref.current);
  }, [reduceMotion]);

  return (
    <div ref={ref} aria-hidden="true" data-testid="waiting-bread" className="relative size-28 shrink-0 select-none">
      <Layer name="shadow" className="bottom-0 left-1/5 h-2 w-3/5 rounded-[50%] bg-fill-pressed" />
      {STEAM.map(({ name, left }) => (
        <Layer key={name} name={name} className={cn('-top-1 -ml-1.5 h-6 w-3 opacity-0', left)}>
          <svg viewBox="0 0 8 16" fill="none" className="size-full">
            <path d="M4 15C1 12 7 9 4 6C2.5 4.4 3 2.5 4 1" stroke="#E0A366" strokeWidth="2" strokeLinecap="round" />
          </svg>
        </Layer>
      ))}
      <Layer name="body" className="inset-x-0 bottom-1.5 top-3 origin-bottom">
        <svg viewBox="8 9 48 48" className="absolute inset-0 size-full">
          <BreadLoaf uid={uid} />
          <ellipse cx="22.5" cy="37.2" rx="2.8" ry="1.6" fill="#FB7185" opacity="0.45" />
          <ellipse cx="41.5" cy="37.2" rx="2.8" ry="1.6" fill="#FB7185" opacity="0.45" />
          <path d="M28 38.8 Q32 43.2 36 38.8" fill="none" stroke="#4A2308" strokeWidth="2.1" strokeLinecap="round" />
        </svg>
        <Layer name="eyes" className="inset-0">
          <svg viewBox="8 9 48 48" className="size-full">
            <circle cx="26" cy="33.2" r="2.5" fill="#2D1606" />
            <circle cx="38" cy="33.2" r="2.5" fill="#2D1606" />
            <circle cx="25.2" cy="32.2" r="0.9" fill="#FFFDF7" />
            <circle cx="37.2" cy="32.2" r="0.9" fill="#FFFDF7" />
          </svg>
        </Layer>
      </Layer>
    </div>
  );
};

/** What the progress screen shows while its transaction waits its turn: the bread, and what runs first. */
const TransactionWaitScene: React.FC<{ ahead?: ITransaction }> = ({ ahead }) => {
  const { t } = useTranslation();
  const assetsMetadata = useWalletStore(state => state.assetsMetadata);
  const nativeFaucetId = useMidenFaucetId();
  const bridgeConfig = useBridgeConfigSnapshot({ load: false });

  return (
    <div data-testid="transaction-wait" className="flex w-full flex-col items-center gap-2">
      <WaitingBread />
      <div className="max-w-full rounded-full bg-accent-tint px-4 py-2 text-center font-heading text-sm font-bold text-accent-tint-ink [overflow-wrap:anywhere]">
        {aheadText(ahead, { assetsMetadata, bridgeConfig, nativeFaucetId }, t)}
      </div>
    </div>
  );
};

export interface TransactionHeroSlotProps {
  /** Set while the transaction waits its turn: the slot shows the wait instead of its children. */
  wait?: TransactionWait;
  /** The hero of a transaction that runs. A swap has its own hero above the slot, so it passes nothing. */
  children?: React.ReactNode;
}

/**
 * The place of the progress screen's hero. The wait and the hero have different heights, so when one replaces the
 * other, the content under the slot slides to its new place on the compositor and does not jump.
 */
export const TransactionHeroSlot: React.FC<TransactionHeroSlotProps> = ({ wait, children }) => {
  const ref = useRef<HTMLDivElement>(null);
  const height = useRef<number>();
  const reduceMotion = useReducedMotion();
  const pop = usePreset('pop');
  const waiting = wait !== undefined;

  useLayoutEffect(() => {
    const slot = ref.current;
    if (!slot) return;
    const from = height.current;
    height.current = slot.offsetHeight;
    const moved = from === undefined ? 0 : from - height.current;
    if (moved === 0 || reduceMotion) return;
    for (let el = slot.nextElementSibling; el; el = el.nextElementSibling) {
      if (el instanceof HTMLElement) {
        playSpring(el, springs.standard, moved, 0, y => ({ transform: `translateY(${y}px)` }), 'px');
      }
    }
  }, [waiting, reduceMotion]);

  return (
    <div ref={ref} className="relative flex w-full justify-center">
      <AnimatePresence initial={false} mode="popLayout">
        {wait ? (
          <motion.div key="wait" className="w-full" {...pop}>
            <TransactionWaitScene ahead={wait.ahead} />
          </motion.div>
        ) : (
          children && (
            <motion.div key="hero" {...pop}>
              {children}
            </motion.div>
          )
        )}
      </AnimatePresence>
    </div>
  );
};
