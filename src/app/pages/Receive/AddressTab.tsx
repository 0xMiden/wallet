import React, { useCallback, useEffect, useRef, useState } from 'react';

import { Directory, Filesystem } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { motion, useReducedMotion } from 'framer-motion';
import { useTranslation } from 'react-i18next';

import { useFeatureDiscovery } from 'app/hooks/useFeatureDiscovery';
import { Icon, IconName } from 'app/icons/v2';
import { HomeGroupPaneBody } from 'app/layouts/HomeGroupPane';
import { usePageActive, usePageOnScreen } from 'app/layouts/page-active';
import { FeatureUnavailableNotice, isFeatureBlocked } from 'components/FeatureUnavailable';
import { ACCENT_CLASSES } from 'components/flow/accent';
import type { FlowPresentation } from 'components/flow/FlowPresentation';
import { NetworkChip } from 'components/NetworkChip';
import { QRCode, type QRCodeHandle, type QRPalette } from 'components/QRCode';
import { Card } from 'components/ui/Card';
import { CopyButton } from 'components/ui/CopyButton';
import { IconCircle } from 'components/ui/FactRow';
import { Notice } from 'components/ui/Notice';
import { Pill } from 'components/ui/Pill';
import { TextField } from 'components/ui/TextField';
import { resolveTransition, tabBarMotion } from 'lib/animation';
import { formatMidenName } from 'lib/miden/name/encoding';
import { useOwnedMidenName } from 'lib/miden/name/registrations';
import { useMidenNameResolvesHere } from 'lib/miden/name/useMidenNameResolvesHere';
import { getTestNetworkNameKey } from 'lib/miden-chain/effective-endpoints';
import { hapticLight } from 'lib/mobile/haptics';
import { isMobile } from 'lib/platform';
import type { FeatureAvailability } from 'lib/remote-config/availability';
import { useClipboardCopy } from 'lib/ui/useClipboardCopy';
import { usePrimaryPress } from 'lib/ui/usePrimaryPress';
import { cn } from 'lib/ui/util';
import { truncateAddress } from 'utils/string';

import { MidenNameReceiveRow } from './MidenNameReceiveRow';

interface AddressTabProps {
  address: string;
  onBridgeDeposit: () => void;
  /** The Receive tabs, drawn as the first line of the body. Absent when Receive has one tab. */
  tabs?: React.ReactNode;
  bridgeAvailability: FeatureAvailability;
  bridgeOffered: boolean;
  presentation?: FlowPresentation;
}

const QR_FILE_NAME = 'miden-address.png';

/**
 * Tapping the Bread logo in the middle of the QR walks this cycle. It opens on the brand orange,
 * the wallet's own colour, and then runs the other four account card colours. Every one is a
 * palette colour, so the modules never lighten past a scannable QR.
 */
const QR_PALETTE_CYCLE: readonly QRPalette[] = ['orange', 'green', 'slate', 'blue', 'purple'];

/** Resolution of the shared QR image; on screen the QR scales to the room the layout leaves. */
const QR_EXPORT_SIZE = 300;

/** Reads a Blob as raw base64 (without the `data:*;base64,` prefix) for Capacitor Filesystem. */
const blobToBase64 = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = reader.result;
      if (typeof result === 'string') {
        resolve(result.slice(result.indexOf(',') + 1));
      } else {
        reject(new Error('Unexpected FileReader result'));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read QR image'));
    reader.readAsDataURL(blob);
  });

interface ReceiveActionTileProps {
  buttonRef?: React.Ref<HTMLButtonElement>;
  icon: IconName;
  /** The glyph's size in the circle; a glyph that reads small at `xs` can take a step up. */
  iconSize?: 'xs' | 'sm';
  title: string;
  /** A second line under the title; a tile with none draws only its title. */
  caption?: string;
  onClick: () => void;
  /** Greyed out, and takes no tap, while what it opens cannot start. */
  disabled?: boolean;
  'data-testid'?: string;
}

/** One of the Receive actions: a chunky tile on its edge, the glyph in the Receive tint centred over the label and its caption. */
const ReceiveActionTile: React.FC<ReceiveActionTileProps> = ({
  buttonRef,
  icon,
  iconSize = 'xs',
  title,
  caption,
  onClick,
  disabled,
  'data-testid': dataTestId
}) => {
  const tone = ACCENT_CLASSES.receive;
  return (
    <Card
      asChild
      surface="chunky"
      pressable
      className="flex min-w-0 flex-1 flex-col items-center gap-2.5 text-center disabled:cursor-default disabled:opacity-50"
    >
      <button
        ref={buttonRef}
        type="button"
        disabled={disabled}
        onClick={() => {
          hapticLight();
          onClick();
        }}
        data-testid={dataTestId}
      >
        <IconCircle size="lg" className={cn(tone.tint, tone.text)}>
          <Icon name={icon} size={iconSize} />
        </IconCircle>
        <span className="flex min-w-0 max-w-full flex-col items-center gap-0.5">
          <span data-slot="title" className="truncate text-row-title text-ink">
            {title}
          </span>
          {caption !== undefined && (
            <span data-slot="caption" className="truncate text-caption font-semibold text-muted">
              {caption}
            </span>
          )}
        </span>
      </button>
    </Card>
  );
};

// One bridge action in both presentations; only its placement changes.
export function ReceiveBridgeTile({
  onBridgeDeposit,
  availability
}: {
  onBridgeDeposit: () => void;
  availability: FeatureAvailability;
}) {
  const { t } = useTranslation();
  const disabled = isFeatureBlocked(availability);
  const pageActive = usePageActive();
  const pageOnScreen = usePageOnScreen();
  const discovery = useFeatureDiscovery<HTMLButtonElement>('receive_tile', pageActive && pageOnScreen && !disabled);
  return (
    <ReceiveActionTile
      icon={IconName.CrossChain}
      iconSize="sm"
      title={t('crossChain')}
      caption={t('receiveCrossChainCaption')}
      buttonRef={discovery.ref}
      onClick={() => {
        discovery.select('funding');
        onBridgeDeposit();
      }}
      disabled={disabled}
      data-testid="receive-cross-chain"
    />
  );
}

export const AddressTab: React.FC<AddressTabProps> = ({
  address,
  onBridgeDeposit,
  bridgeAvailability,
  bridgeOffered,
  presentation = 'compact',
  tabs
}) => {
  const { t } = useTranslation();
  const networkKey = getTestNetworkNameKey();
  const network = networkKey ? t(networkKey) : null;
  // The share fallback copies through the same hook as the page's copy control: one clipboard
  // path, and it catches a rejected write.
  const { copy: copyAddress, status: shareCopyStatus } = useClipboardCopy(address);
  const [failedShareAddress, setFailedShareAddress] = useState<string | null>(null);
  const shareAttemptRef = useRef(0);
  useEffect(() => {
    if (shareCopyStatus === 'failure') setFailedShareAddress(address);
    if (shareCopyStatus === 'success') setFailedShareAddress(null);
  }, [address, shareCopyStatus]);
  useEffect(() => {
    shareAttemptRef.current += 1;
    setFailedShareAddress(null);
  }, [address]);
  const qrRef = useRef<QRCodeHandle>(null);
  // Undefined on a network with no Miden Name deployment.
  const ownedLabel = useOwnedMidenName(address);
  // Always false in v1: the registry has no records yet.
  const nameResolvesHere = useMidenNameResolvesHere(address, ownedLabel);

  // The logo easter egg. Receive stays mounted when it is left for another Home page or another tab,
  // so leaving it is a change of `usePageActive`, not an unmount: reset the cycle there or the QR
  // keeps a stray colour.
  const pageActive = usePageActive();
  const [paletteStep, setPaletteStep] = useState(0);
  // Bumped on every tap, including a retry of the same step: a failed draw never changes
  // `paletteStep`'s target, and QRCode's own redraw effect keys on its prop values, so asking for
  // the same colour twice needs this to tell it a fresh attempt is wanted.
  const [paletteAttempt, setPaletteAttempt] = useState(0);
  // Mirrors the step QRCode last actually painted (via onPaletteCommitted), read when a tap asks
  // for the next colour: a request whose draw fails never lands here, so the next tap asks for the
  // same one again instead of skipping past a colour nobody saw.
  const committedPaletteStepRef = useRef(0);
  // The logo's press dips the code; only the primary pointer starts or ends it.
  const { pressed: logoPressed, release: releaseLogo, handlers: logoPressHandlers } = usePrimaryPress();
  const reduceMotion = useReducedMotion();

  useEffect(() => {
    if (pageActive) return;
    setPaletteStep(0);
    committedPaletteStepRef.current = 0;
    releaseLogo();
  }, [pageActive, releaseLogo]);

  const cyclePalette = useCallback(() => {
    hapticLight();
    setPaletteStep((committedPaletteStepRef.current + 1) % QR_PALETTE_CYCLE.length);
    setPaletteAttempt(attempt => attempt + 1);
  }, []);

  const handlePaletteCommitted = useCallback((committedPalette: QRPalette) => {
    const index = QR_PALETTE_CYCLE.indexOf(committedPalette);
    if (index !== -1) committedPaletteStepRef.current = index;
  }, []);

  // The shared text names the network (#875) so a pasted address never loses
  // its context. The QR image carries the same caption (see `caption` below).
  // Mainnet has no test network to name, so it shares the bare address.
  const shareText = network ? t('shareAddressText', { network, address }) : address;

  const handleShare = useCallback(async () => {
    const attempt = ++shareAttemptRef.current;
    let qrBlob: Blob | null = null;
    try {
      qrBlob = (await qrRef.current?.getImageBlob()) ?? null;
    } catch (e) {
      console.warn('[Receive] failed to render QR image for share:', e);
    }
    if (shareAttemptRef.current !== attempt) return;

    try {
      if (isMobile()) {
        if (qrBlob) {
          const data = await blobToBase64(qrBlob);
          if (shareAttemptRef.current !== attempt) return;
          const { uri } = await Filesystem.writeFile({ path: QR_FILE_NAME, data, directory: Directory.Cache });
          if (shareAttemptRef.current !== attempt) return;
          await Share.share({ text: shareText, files: [uri], dialogTitle: t('receive') });
        } else {
          await Share.share({ text: shareText, dialogTitle: t('receive') });
        }
        if (shareAttemptRef.current === attempt) setFailedShareAddress(null);
        return;
      }
      if (typeof navigator !== 'undefined' && navigator.share) {
        if (qrBlob && typeof navigator.canShare === 'function') {
          const file = new File([qrBlob], QR_FILE_NAME, { type: 'image/png' });
          if (navigator.canShare({ files: [file] })) {
            await navigator.share({ files: [file], text: shareText });
            if (shareAttemptRef.current === attempt) setFailedShareAddress(null);
            return;
          }
        }
        await navigator.share({ text: shareText });
        if (shareAttemptRef.current === attempt) setFailedShareAddress(null);
        return;
      }
    } catch (e) {
      console.warn('[Receive] share dismissed:', e);
    }
    // Stays OUTSIDE the try above, and the primary path here is NOT an error: wherever the Web
    // Share API is absent the guard above is falsy - typically extension and desktop builds - so
    // the try runs out, nothing throws, no branch returns, and control reaches this line having
    // entered no catch. A share rejection also lands here via the catch; every success branch
    // returns first. Moved into the catch, the Share button would do nothing at all on those builds;
    // Receive.test.tsx's 'the web has no navigator.share' row is what fails if anyone does.
    if (shareAttemptRef.current === attempt) await copyAddress();
  }, [copyAddress, shareText, t]);

  const content = (
    <>
      {tabs !== undefined && presentation !== 'command' && <div className="pb-4">{tabs}</div>}
      {/* Every line of the page is Nunito: the body styles that read `--font-sans` (the tiles'
          captions, the warning) resolve to the heading face here. `contents` adds no box, so the
          pane's layout is untouched. */}
      <div className="contents face-heading">
        {/* No visible title: the action bar already says Receive and the code leads the page. The
          heading stays for assistive tech. */}
        <h1 data-testid="receive-title" className="sr-only">
          {t('receiveAt')}
        </h1>
        {/* Hidden, untruncated address for E2E DOM fallback (visible address below is truncated). */}
        <span data-testid="receive-address-full" className="sr-only">
          {address}
        </span>

        {/* The code, its network and the address: one centred block on the page itself, no card
            around it — the card only added an edge between the code and the actions below. */}
        <div data-testid="receive-qr-block" className="flex flex-col items-center gap-2">
          <div data-testid="receive-qr-card" className="flex w-full flex-col items-center gap-2">
            {/* Keep the shared QR square bounded and its quiet zone clear in both layouts. */}
            <div
              data-testid="receive-qr-slot"
              className={cn('relative w-full bg-page', presentation === 'command' ? 'max-w-56 p-2' : 'max-w-68')}
            >
              <motion.div
                data-testid="receive-qr-frame"
                className="aspect-square w-full"
                // The dip of the logo press. The card is what moves: the logo is drawn inside the
                // QR's own SVG, so it cannot be scaled on its own.
                animate={{ scale: logoPressed && !reduceMotion ? tabBarMotion.pressScale : 1 }}
                transition={resolveTransition(reduceMotion, tabBarMotion.press)}
              >
                <QRCode
                  ref={qrRef}
                  address={address}
                  size={QR_EXPORT_SIZE}
                  palette={QR_PALETTE_CYCLE[paletteStep] ?? 'green'}
                  recolourAttempt={paletteAttempt}
                  onPaletteCommitted={handlePaletteCommitted}
                  // The page names the network in the chip below; the shared image still carries it.
                  caption={network ? t('qrNetworkCaption', { network }) : undefined}
                />
              </motion.div>
              {/* The Bread logo in the middle of the code, as a target: each tap repaints the
                  modules in the next colour of the cycle. The logo itself is left alone. */}
              <button
                type="button"
                onClick={cyclePalette}
                {...logoPressHandlers}
                onBlur={releaseLogo}
                aria-label={t('receiveQrColorAction')}
                data-testid="receive-qr-logo"
                data-qr-palette={QR_PALETTE_CYCLE[paletteStep]}
                className="absolute left-1/2 top-1/2 h-[28%] w-[28%] -translate-x-1/2 -translate-y-1/2 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-receive"
              />
            </div>
            {network && (
              <NetworkChip kind="miden" label={t('qrNetworkCaption', { network })} data-testid="receive-network" />
            )}
            {/* The owned name is the headline. The address stays under it as the copy control. */}
            {ownedLabel !== undefined && (
              <div className="flex w-full min-w-0 flex-col items-center gap-2">
                <span
                  data-testid="receive-miden-name-headline"
                  className="max-w-full truncate text-center text-hero-value text-ink"
                >
                  {formatMidenName(ownedLabel)}
                </span>
                {nameResolvesHere ? (
                  <Pill
                    size="sm"
                    tone="positive"
                    icon={<Icon name={IconName.Checkmark} size="xs" />}
                    className="uppercase"
                    data-testid="receive-miden-name-resolves"
                  >
                    {t('midenNameResolvesHere')}
                  </Pill>
                ) : (
                  <Pill size="sm" tone="neutral" className="text-muted" data-testid="receive-miden-name-unresolved">
                    {t('midenNameNotYetResolvable')}
                  </Pill>
                )}
              </div>
            )}
            <CopyButton
              text={address}
              data-testid="receive-copy-address"
              label={truncateAddress(address, false, 16, 8)}
              icon="leading"
              iconClassName="text-accent-receive"
              checkClassName="text-positive-ink"
              className={cn(
                'flex items-center justify-center rounded-full bg-fill px-4 text-ink transition-colors hover:bg-fill-pressed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-receive',
                // Under a name headline the address is a small pill.
                ownedLabel === undefined ? 'h-11 w-full' : 'h-9 max-w-full'
              )}
              contentClassName={
                ownedLabel === undefined ? 'gap-2 font-heading text-base leading-5 font-bold' : 'gap-2 text-body-sm'
              }
            />
          </div>
        </div>

        <div className="mt-2 flex shrink-0 flex-col gap-2">
          <div className="flex gap-3 pb-1.5" data-testid="receive-actions">
            <ReceiveActionTile
              icon={IconName.Share}
              title={t('share')}
              caption={t('receiveShareCaption')}
              onClick={() => void handleShare()}
              data-testid="receive-share"
            />
            {presentation !== 'command' && bridgeOffered && (
              <ReceiveBridgeTile onBridgeDeposit={onBridgeDeposit} availability={bridgeAvailability} />
            )}
          </div>
          {/* The owned name, the claim in progress or the offer to claim one. Renders nothing on a
              network with no Miden Name deployment. */}
          <MidenNameReceiveRow address={address} />
          {presentation !== 'command' && bridgeOffered && (
            <FeatureUnavailableNotice availability={bridgeAvailability} variant="inline" />
          )}
          {failedShareAddress === address && (
            <>
              <Notice
                errorId="smthWentWrong"
                tone="negative"
                variant="inline"
                role="alert"
                data-testid="receive-share-copy-failed"
                title={t('receiveShareCopyFailed')}
              />
              <TextField
                multiline
                readOnly
                label={t('address')}
                value={address}
                onFocus={event => event.currentTarget.select()}
                data-testid="receive-share-manual-address"
              />
            </>
          )}
          {/* The funds-safety warning (#875), last: the page reads code → address → actions, and
              this qualifies all of it. A caption with the warning glyph, not a tinted block —
              between the address and the actions it split the page in two. */}
          {network && (
            <Notice
              tone="warning"
              variant="inline"
              icon={<Icon name={IconName.WarningFill} size="xs" fill="currentColor" />}
              data-testid="receive-test-funds-warning"
            >
              {t('receiveTestFundsBody', { network })}
            </Notice>
          )}
        </div>
      </div>
    </>
  );

  return presentation === 'command' ? (
    <div data-testid="receive-page" className="min-w-0">
      {content}
    </div>
  ) : (
    <HomeGroupPaneBody testId="receive-page" top="visual">
      {content}
    </HomeGroupPaneBody>
  );
};
