import React, { FC, useCallback, useEffect, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import useNativeFeeFaucetId from 'app/hooks/useNativeFeeFaucetId';
import { Icon, IconName } from 'app/icons/v2';
import { usePageActive } from 'app/layouts/page-active';
import { TokenLogo } from 'components/TokenLogo';
import { Button, ButtonVariant } from 'components/ui/Button';
import { Card } from 'components/ui/Card';
import { EmptyState } from 'components/ui/EmptyState';
import { Notice } from 'components/ui/Notice';
import { Pill, type PillTone } from 'components/ui/Pill';
import { ProgressMeter } from 'components/ui/ProgressMeter';
import { SegmentedControl } from 'components/ui/SegmentedControl';
import { Skeleton } from 'components/ui/Skeleton';
import { SubPageLayout } from 'components/ui/SubPageLayout';
import { TokenAmount } from 'components/ui/TokenAmount';
import { subscribeToLiveQuery } from 'lib/dexie-live-query';
import { buildShareUrlsForSecretBundle } from 'lib/miden/claim-links/lifecycle';
import { redactClaimUrl, sanitizeClaimMemo } from 'lib/miden/claim-links/payload';
import {
  getClaimPacketSyncHeight,
  listPendingRedPacketReclaimPackIds,
  queueReclaimRedPacketTransaction
} from 'lib/miden/claim-links/queue';
import { reconcileStoredClaimPackets, syncClaimPacketStatuses } from 'lib/miden/claim-links/recovery';
import { unstageIMessagePacket } from 'lib/miden/claim-links/share';
import { createClaimHistorySpentLookup, listClaimablePacketSlotIndices } from 'lib/miden/claim-links/transport';
import {
  type ClaimPacketNetwork,
  type IClaimPacketRecord,
  type IClaimPacketSlotRecord,
  isReclaimablePacketSlot
} from 'lib/miden/claim-links/types';
import { useAllTokensBaseMetadata, useNetwork } from 'lib/miden/front';
import * as Repo from 'lib/miden/repo';
import { WalletMessageType } from 'lib/shared/types';
import { getIntercom } from 'lib/store';
import type { UserErrorId } from 'lib/telemetry/user-visible-error';
import { navigate, useLocation } from 'lib/woozie';

import {
  formatBlocksDuration,
  normalizeClaimPacketNetwork,
  resolvePacketRecordAmountDisplay,
  summarizePacketProgress
} from './format';
import { RedPacketOpening } from './RedPacketOpening';
import { ShareRedPacketSheet } from './ShareRedPacketSheet';

function packetActionRank(
  packet: IClaimPacketRecord,
  network: ClaimPacketNetwork | undefined,
  currentBlock: number
): number {
  const summary = summarizePacketProgress(packet.slots);
  const hasRemaining = summary.unclaimed + summary.pending + summary.expired > 0;
  if (packet.role === 'sent') {
    const matchesNet = packet.network === network;
    if (
      matchesNet &&
      packet.slots.some(isReclaimablePacketSlot) &&
      packet.reclaimHeight > 0 &&
      currentBlock >= packet.reclaimHeight
    ) {
      return 0;
    }
    if (matchesNet && packet.slots.some(isShareableSlot)) return 1;
    if (hasRemaining) return 2;
    return 3;
  }
  return summary.claimed === 0 ? 0 : 1;
}

function packetStatusTone(canReclaim: boolean, isPending: boolean, isCompleted: boolean): PillTone {
  if (canReclaim || isPending) return 'warning';
  return isCompleted ? 'positive' : 'inactive';
}

type PacketTab = 'sent' | 'received';
const PACKET_TABS: readonly PacketTab[] = ['sent', 'received'];
const PACKET_REFRESH_MS = 30_000;

function isShareableSlot(slot: IClaimPacketSlotRecord): boolean {
  return slot.status === 'unclaimed' || slot.status === 'expired';
}

export const RedPacketsScreen: FC = () => {
  const { t } = useTranslation();
  const pageActive = usePageActive();
  const tRef = useRef(t);
  tRef.current = t;
  const { search } = useLocation();
  const requestedTab = new URLSearchParams(search).get('tab') === 'received' ? 'received' : 'sent';
  const [tab, setTab] = useState<PacketTab>(requestedTab);
  useEffect(() => setTab(requestedTab), [requestedTab]);
  const allTokensMetadata = useAllTokensBaseMetadata();
  const nativeFeeFaucetId = useNativeFeeFaucetId() ?? null;
  const network = normalizeClaimPacketNetwork(useNetwork().id) ?? undefined;
  const activeNetwork = useRef(network);
  activeNetwork.current = network;
  const refreshActive = useRef(false);
  const refreshQueued = useRef(false);
  const liveQueryVersion = useRef(0);
  const refreshInFlight = useRef<{ id: symbol; network?: ClaimPacketNetwork; request: Promise<void> }>();
  const unstagedPacketIds = useRef(new Set<string>());
  const prevPendingReclaimIds = useRef(new Set<string>());
  const [packets, setPackets] = useState<IClaimPacketRecord[]>([]);
  const [knownHeight, setKnownHeight] = useState<{ network: ClaimPacketNetwork; block: number }>();
  const currentBlock = knownHeight?.network === network ? (knownHeight?.block ?? 0) : 0;
  const [loading, setLoading] = useState(true);
  const [errorState, setErrorState] = useState<{ id?: UserErrorId; message: string } | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const reclaimingPacket = useRef<string>();
  const [reclaimingId, setReclaimingId] = useState<string | null>(null);
  const [pendingReclaimIds, setPendingReclaimIds] = useState(() => new Set<string>());
  const sharingPacket = useRef<string>();
  const [sharingId, setSharingId] = useState<string>();
  const [shareModal, setShareModal] = useState<{
    open: boolean;
    urls: string[];
    packId: string | null;
    slotAmounts?: readonly bigint[];
    availableSlotIndices?: readonly number[];
  }>({ open: false, urls: [], packId: null });

  const refreshPackets = useCallback(
    (options?: { passive?: boolean }) => {
      if (!refreshActive.current || activeNetwork.current !== network) return Promise.resolve();
      const current = refreshInFlight.current;
      if (current && current.network === network) {
        if (!options?.passive) refreshQueued.current = true;
        return current.request;
      }

      const id = Symbol();
      const startedLiveVersion = liveQueryVersion.current;
      const isCurrent = () => refreshInFlight.current?.id === id && activeNetwork.current === network;
      const isLiveCurrent = () => isCurrent() && liveQueryVersion.current === startedLiveVersion;
      const clearLoadError = () => setErrorState(error => (error?.id === 'redPacketsLoadError' ? null : error));
      const request = (async () => {
        try {
          const storedPackets = await reconcileStoredClaimPackets();
          if (!isCurrent()) return;
          if (isLiveCurrent()) setPackets(storedPackets);
          setLoading(false);
          if (network === undefined) {
            clearLoadError();
            return;
          }

          const blockHeight = await getClaimPacketSyncHeight();
          if (!isCurrent()) return;
          if (blockHeight > 0) setKnownHeight({ network, block: blockHeight });

          const list = await syncClaimPacketStatuses({
            network,
            currentBlockHeight: blockHeight,
            storedPackets,
            lookupSpentNullifiers: createClaimHistorySpentLookup(network)
          });
          if (!isCurrent()) return;
          if (isLiveCurrent()) setPackets(list);
          clearLoadError();

          for (const packet of list) {
            if (
              packet.network === network &&
              packet.role === 'sent' &&
              !unstagedPacketIds.current.has(packet.packId) &&
              packet.slots.length > 0 &&
              packet.slots.every(s => s.status === 'claimed' || s.status === 'reclaimed')
            ) {
              unstagedPacketIds.current.add(packet.packId);
              void unstageIMessagePacket(packet.packId).then(unstaged => {
                if (!unstaged) unstagedPacketIds.current.delete(packet.packId);
              });
            }
          }
        } catch (error) {
          if (isCurrent()) {
            setErrorState({
              id: 'redPacketsLoadError',
              message: redactClaimUrl(error instanceof Error ? error.message : tRef.current('redPacketsLoadError'))
            });
          }
        } finally {
          if (isCurrent()) setLoading(false);
          if (refreshInFlight.current?.id === id) {
            refreshInFlight.current = undefined;
            if (refreshQueued.current) {
              refreshQueued.current = false;
              if (refreshActive.current && activeNetwork.current === network) {
                void refreshPackets();
              }
            }
          }
        }
      })();
      refreshInFlight.current = { id, network, request };
      return request;
    },
    [network]
  );

  useEffect(() => {
    if (!pageActive) return;
    refreshActive.current = true;
    setLoading(true);
    void refreshPackets();
    const refreshVisible = () => {
      if (!document.hidden) void refreshPackets({ passive: true });
    };
    const timer = window.setInterval(refreshVisible, PACKET_REFRESH_MS);
    document.addEventListener('visibilitychange', refreshVisible);
    return () => {
      refreshActive.current = false;
      refreshQueued.current = false;
      if (refreshInFlight.current?.network === network) refreshInFlight.current = undefined;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshVisible);
    };
  }, [network, pageActive, refreshPackets]);

  useEffect(
    () =>
      subscribeToLiveQuery(listPendingRedPacketReclaimPackIds, {
        next: setPendingReclaimIds,
        error: () => console.warn('[RedPacketsScreen] Could not read pending reclaims')
      }),
    []
  );

  useEffect(
    () =>
      subscribeToLiveQuery(() => Repo.claimPackets.orderBy('createdAt').reverse().toArray(), {
        next: stored => {
          liveQueryVersion.current += 1;
          setPackets(stored);
          if (stored.length > 0) setLoading(false);
        },
        error: () => console.warn('[RedPacketsScreen] Could not read stored Red Packets')
      }),
    []
  );

  useEffect(() => {
    const prev = prevPendingReclaimIds.current;
    prevPendingReclaimIds.current = pendingReclaimIds;
    for (const packId of prev) {
      if (!pendingReclaimIds.has(packId)) {
        void refreshPackets();
        break;
      }
    }
  }, [pendingReclaimIds, refreshPackets]);

  const handleSharePacket = async (packet: IClaimPacketRecord) => {
    if (sharingPacket.current || packet.network !== activeNetwork.current) return;
    sharingPacket.current = packet.packId;
    setSharingId(packet.packId);
    const stillCurrent = () => refreshActive.current && activeNetwork.current === packet.network;
    setErrorState(null);
    setStatusMsg(null);
    try {
      const availableSlotIndices = await listClaimablePacketSlotIndices({
        ...packet,
        slots: packet.slots.filter(isShareableSlot)
      });
      if (!stillCurrent()) return;
      if (!availableSlotIndices?.length) {
        setErrorState({ message: t('redPacketsShareUnavailable') });
        return;
      }

      const response = await getIntercom().request({
        type: WalletMessageType.GetClaimPacketSecretRequest,
        packId: packet.packId
      });
      if (!stillCurrent()) return;
      if (response.type !== WalletMessageType.GetClaimPacketSecretResponse || !response.bundle) {
        setErrorState({ id: 'redPacketsSecretUnavailable', message: t('redPacketsSecretUnavailable') });
        return;
      }
      const urls = buildShareUrlsForSecretBundle(response.bundle);
      const slotAmounts =
        response.bundle.mode === 'individual'
          ? response.bundle.amounts.map((amount: string) => BigInt(amount))
          : undefined;
      setShareModal({ open: true, urls, packId: packet.packId, slotAmounts, availableSlotIndices });
    } catch (error) {
      if (stillCurrent()) {
        setErrorState({
          id: 'redPacketsSecretUnavailable',
          message: redactClaimUrl(error instanceof Error ? error.message : t('redPacketsSecretUnavailable'))
        });
      }
    } finally {
      sharingPacket.current = undefined;
      setSharingId(undefined);
    }
  };

  const handleReclaim = async (packet: IClaimPacketRecord) => {
    if (reclaimingPacket.current || packet.network !== activeNetwork.current) return;
    reclaimingPacket.current = packet.packId;
    setErrorState(null);
    setStatusMsg(null);
    setReclaimingId(packet.packId);
    const stillCurrent = () => refreshActive.current && activeNetwork.current === packet.network;
    try {
      await queueReclaimRedPacketTransaction({
        accountId: packet.senderAccountId,
        packet,
        currentBlockHeight: currentBlock
      });
      if (!stillCurrent()) return;
      setStatusMsg(t('redPacketsReclaimSubmitted'));
      await refreshPackets();
    } catch (error) {
      if (stillCurrent()) {
        setErrorState({
          id: 'redPacketsReclaimFailed',
          message: redactClaimUrl(error instanceof Error ? error.message : t('redPacketsReclaimFailed'))
        });
        void refreshPackets();
      }
    } finally {
      if (reclaimingPacket.current === packet.packId) {
        reclaimingPacket.current = undefined;
        setReclaimingId(null);
      }
    }
  };

  const sentCount = packets.filter(p => p.role === 'sent').length;
  const receivedCount = packets.filter(p => p.role === 'claimed').length;
  const visiblePackets = [...packets]
    .filter(p => p.role === (tab === 'sent' ? 'sent' : 'claimed'))
    .sort((a, b) => packetActionRank(a, network, currentBlock) - packetActionRank(b, network, currentBlock));
  const sharePacket = packets.find(packet => packet.packId === shareModal.packId && packet.slots.some(isShareableSlot));
  const shareSheetData = sharePacket
    ? {
        packet: sharePacket,
        ...resolvePacketRecordAmountDisplay(sharePacket, allTokensMetadata, nativeFeeFaucetId)
      }
    : null;

  return (
    <SubPageLayout
      title={t('redPacketsTitle')}
      commandTitle={t('redPacketsTitle')}
      onBack={() => navigate('/')}
      data-testid="red-packets-screen"
    >
      <section className="red-packet-paper relative overflow-hidden rounded-2xl border border-pure-white/25 p-4 text-pure-white shadow-sm">
        <div className="flex items-center gap-3">
          <RedPacketOpening open={false} busy={false} compact />
          <div className="min-w-0 flex-1">
            <div className="text-title-section font-extrabold text-pure-white">{t('redPacketsTitle')}</div>
            <p className="mt-0.5 text-caption text-pure-white/85">{t('redPacketsHomeHint')}</p>
          </div>
        </div>
        <div className="mt-3.5 grid grid-cols-2 gap-2">
          <Button
            type="button"
            size="sm"
            multiline
            variant={ButtonVariant.Ghost}
            className="min-h-11 border-transparent bg-pure-white text-packet-paper-ink hover:bg-pure-white/90 focus-visible:ring-pure-white"
            data-testid="create-red-packet-btn"
            onClick={() => navigate('/red-packets/create')}
          >
            <Icon name={IconName.Add} size="xs" fill="currentColor" aria-hidden="true" />
            <span>{t('redPacketsCreateCta')}</span>
          </Button>
          <Button
            type="button"
            size="sm"
            multiline
            variant={ButtonVariant.Ghost}
            className="min-h-11 border-pure-white/25 bg-pure-black/25 text-pure-white hover:bg-pure-white/15 focus-visible:ring-pure-white"
            data-testid="claim-red-packet-btn"
            onClick={() => navigate('/red-packets/claim')}
          >
            <Icon name={IconName.Download} size="xs" fill="currentColor" aria-hidden="true" />
            <span>{t('redPacketsClaimCta')}</span>
          </Button>
        </div>
      </section>

      <SegmentedControl
        aria-label={t('redPacketsTitle')}
        value={tab}
        onChange={setTab}
        accent="packet"
        bubble="tint"
        layout="fill"
        size="lg"
        items={PACKET_TABS.map(item => {
          const count = item === 'sent' ? sentCount : receivedCount;
          return {
            id: item,
            label: t(item === 'sent' ? 'redPacketsTabSent' : 'redPacketsTabReceived'),
            badge: count > 0 ? String(count) : undefined,
            'data-testid': `red-packets-tab-${item}`
          };
        })}
      />

      {errorState && (
        <Notice errorId={errorState.id} tone="negative" role="alert" data-testid="red-packets-error">
          {errorState.message}
        </Notice>
      )}
      {statusMsg && (
        <Notice tone="positive" role="status" data-testid="red-packets-status">
          {statusMsg}
        </Notice>
      )}

      {loading && packets.length === 0 ? (
        <div className="flex flex-col gap-3" aria-busy="true">
          <span className="sr-only">{t('loading')}</span>
          {[0, 1].map(idx => (
            <Card key={idx} surface="fill" padding="tile" className="flex items-center gap-3 border border-hairline">
              <Skeleton tone="onFill" className="size-9 shrink-0 rounded-full" />
              <div className="flex min-w-0 flex-1 flex-col gap-2">
                <Skeleton tone="onFill" className="h-4 w-28 rounded-md" />
                <Skeleton tone="onFill" className="h-3 w-40 rounded-md" />
              </div>
            </Card>
          ))}
        </div>
      ) : visiblePackets.length === 0 ? (
        <EmptyState
          data-testid="red-packets-empty"
          icon={tab === 'sent' ? IconName.Add : IconName.Download}
          title={t(tab === 'sent' ? 'redPacketsEmptySent' : 'redPacketsEmptyReceived')}
          description={t('redPacketsHomeHint')}
          secondaryAction={{
            label: t(tab === 'sent' ? 'redPacketsCreateCta' : 'redPacketsClaimCta'),
            onClick: () => navigate(tab === 'sent' ? '/red-packets/create' : '/red-packets/claim')
          }}
        />
      ) : (
        <div className="flex flex-col gap-3">
          {visiblePackets.map(packet => {
            const summary = summarizePacketProgress(packet.slots);
            const resolvedDisplay = resolvePacketRecordAmountDisplay(packet, allTokensMetadata, nativeFeeFaucetId);
            const symbol = resolvedDisplay.symbol ?? t('redPacketsUnknownToken');
            const safeMemo = sanitizeClaimMemo(packet.memo);
            const hasRemaining = summary.unclaimed + summary.pending + summary.expired > 0;
            const hasReclaimable = packet.slots.some(isReclaimablePacketSlot);
            const claimPending = packet.role === 'claimed' && summary.claimed === 0;
            const canShare = packet.role === 'sent' && packet.network === network && packet.slots.some(isShareableSlot);
            const reclaimMatchesNetwork = packet.role === 'sent' && packet.network === network;
            const canReclaim =
              reclaimMatchesNetwork &&
              hasReclaimable &&
              packet.reclaimHeight > 0 &&
              currentBlock >= packet.reclaimHeight;
            const isReclaimLocked =
              reclaimMatchesNetwork && hasRemaining && packet.reclaimHeight > 0 && currentBlock < packet.reclaimHeight;
            const allReclaimed = packet.role === 'sent' && summary.total > 0 && summary.reclaimed === summary.total;
            const subtitle = claimPending
              ? t('pending')
              : packet.role === 'claimed'
                ? t('received')
                : summary.pending > 0
                  ? t('pending')
                  : allReclaimed
                    ? t('reclaimed')
                    : summary.reclaimed > 0
                      ? t('redPacketsProgressWithReclaimed', {
                          claimed: summary.claimed,
                          total: summary.total,
                          reclaimed: summary.reclaimed
                        })
                      : t('redPacketsProgressSummary', { claimed: summary.claimed, total: summary.total });
            const statusTone = packetStatusTone(
              canReclaim,
              claimPending || summary.pending > 0,
              summary.claimed === summary.total
            );

            return (
              <Card
                key={packet.packId}
                surface="fill"
                padding="tile"
                data-testid={`packet-card-${packet.packId}`}
                className="flex flex-col gap-3 border border-hairline"
              >
                <div className="flex items-start justify-between gap-2.5">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <TokenLogo faucetId={packet.faucetId} size="md" />
                    <div className="min-w-0">
                      <div className="truncate text-title-section font-extrabold text-ink tabular-nums">
                        {claimPending ? (
                          t('pending')
                        ) : resolvedDisplay.decimals !== undefined ? (
                          <TokenAmount
                            amount={resolvedDisplay.amount}
                            decimals={resolvedDisplay.decimals}
                            symbol={symbol}
                          />
                        ) : (
                          symbol
                        )}
                      </div>
                      <div className="text-caption text-muted tabular-nums">{subtitle}</div>
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
                    <Pill size="xs" tone={statusTone}>
                      {t(packet.mode === 'individual' ? 'redPacketsModeIndividual' : 'redPacketsModeGroup')}
                    </Pill>
                  </div>
                </div>

                {packet.role === 'sent' && !claimPending && summary.total > 0 && !allReclaimed && (
                  <ProgressMeter
                    value={summary.claimed}
                    max={summary.total}
                    aria-label={subtitle}
                    barClassName="bg-accent-packet"
                  />
                )}

                {safeMemo && (
                  <div className="border-l-2 border-accent-packet/40 pl-2.5 text-caption italic text-ink">
                    {`"${safeMemo}"`}
                  </div>
                )}

                {isReclaimLocked && (
                  <div
                    data-testid={`reclaim-locked-${packet.packId}`}
                    className="flex items-center gap-1.5 rounded-xl bg-page px-2.5 py-2 text-caption font-medium text-muted tabular-nums"
                  >
                    <Icon name={IconName.Lock} size="xs" fill="currentColor" aria-hidden="true" />
                    <span>
                      {t('redPacketsReclaimLockedUntil', {
                        block: packet.reclaimHeight,
                        duration: formatBlocksDuration(Math.max(1, packet.reclaimHeight - currentBlock))
                      })}
                    </span>
                  </div>
                )}

                {(canShare || canReclaim) && (
                  <div className="flex flex-wrap gap-2 pt-0.5">
                    {canShare && (
                      <Button
                        type="button"
                        size="sm"
                        accent="packet"
                        variant={ButtonVariant.Primary}
                        className="min-h-11 flex-1"
                        isLoading={sharingId === packet.packId}
                        data-testid={`share-packet-${packet.packId}`}
                        onClick={() => void handleSharePacket(packet)}
                      >
                        <Icon name={IconName.Share} size="xs" fill="currentColor" aria-hidden="true" />
                        <span>{t('redPacketsShareButton')}</span>
                      </Button>
                    )}
                    {canReclaim && (
                      <Button
                        type="button"
                        size="sm"
                        accent={canShare ? undefined : 'packet'}
                        variant={canShare ? ButtonVariant.Secondary : ButtonVariant.Primary}
                        className="min-h-11 flex-1"
                        disabled={reclaimingId === packet.packId || pendingReclaimIds.has(packet.packId)}
                        data-testid={`reclaim-packet-${packet.packId}`}
                        onClick={() => void handleReclaim(packet)}
                      >
                        <span>{t('redPacketsReclaimButton')}</span>
                      </Button>
                    )}
                  </div>
                )}
              </Card>
            );
          })}
        </div>
      )}

      {shareSheetData && (
        <ShareRedPacketSheet
          open={shareModal.open}
          onOpenChange={open => setShareModal(prev => ({ ...prev, open }))}
          packId={shareSheetData.packet.packId}
          shareUrls={shareModal.urls}
          availableSlotIndices={
            shareSheetData.packet.mode === 'individual'
              ? shareModal.availableSlotIndices?.filter(index =>
                  shareSheetData.packet.slots.some(slot => slot.index === index && isShareableSlot(slot))
                )
              : undefined
          }
          mode={shareSheetData.packet.mode}
          amount={shareSheetData.decimals !== undefined ? shareSheetData.amount : undefined}
          slotAmounts={shareModal.slotAmounts}
          decimals={shareSheetData.decimals}
          symbol={shareSheetData.symbol}
          memo={sanitizeClaimMemo(shareSheetData.packet.memo)}
          slotCount={shareSheetData.packet.slotCount}
        />
      )}
    </SubPageLayout>
  );
};
