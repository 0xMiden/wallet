import React, { FC, useCallback, useEffect, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import useNativeFeeFaucetId from 'app/hooks/useNativeFeeFaucetId';
import { Icon, IconName } from 'app/icons/v2';
import { usePageActive } from 'app/layouts/page-active';
import { Button, ButtonVariant } from 'components/ui/Button';
import { Card } from 'components/ui/Card';
import { Notice } from 'components/ui/Notice';
import { SegmentedControl } from 'components/ui/SegmentedControl';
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
import type { ClaimPacketNetwork, IClaimPacketRecord, IClaimPacketSlotRecord } from 'lib/miden/claim-links/types';
import { useAllTokensBaseMetadata, useNetwork } from 'lib/miden/front';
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
import { ShareRedPacketSheet } from './ShareRedPacketSheet';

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
  const refreshInFlight = useRef<{ id: symbol; network?: ClaimPacketNetwork; request: Promise<void> }>();
  const unstagedPacketIds = useRef(new Set<string>());
  const [packets, setPackets] = useState<IClaimPacketRecord[]>([]);
  const [knownHeight, setKnownHeight] = useState<{ network: ClaimPacketNetwork; block: number }>();
  const currentBlock = knownHeight?.network === network ? (knownHeight?.block ?? 0) : 0;
  const [loading, setLoading] = useState(true);
  const [errorState, setErrorState] = useState<{ id?: UserErrorId; message: string } | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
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

  const refreshPackets = useCallback(() => {
    if (!refreshActive.current || activeNetwork.current !== network) return Promise.resolve();
    const current = refreshInFlight.current;
    if (current && current.network === network) return current.request;

    const id = Symbol();
    const isCurrent = () => refreshInFlight.current?.id === id && activeNetwork.current === network;
    const clearLoadError = () => setErrorState(error => (error?.id === 'redPacketsLoadError' ? null : error));
    const request = (async () => {
      try {
        const storedPackets = await reconcileStoredClaimPackets();
        if (!isCurrent()) return;
        setPackets(storedPackets);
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
        setPackets(list);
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
        if (refreshInFlight.current?.id === id) refreshInFlight.current = undefined;
      }
    })();
    refreshInFlight.current = { id, network, request };
    return request;
  }, [network]);

  useEffect(() => {
    if (!pageActive) return;
    refreshActive.current = true;
    setLoading(true);
    void refreshPackets();
    const refreshVisible = () => {
      if (!document.hidden) void refreshPackets();
    };
    const timer = window.setInterval(refreshVisible, PACKET_REFRESH_MS);
    document.addEventListener('visibilitychange', refreshVisible);
    return () => {
      refreshActive.current = false;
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
    setErrorState(null);
    setStatusMsg(null);
    setReclaimingId(packet.packId);
    try {
      await queueReclaimRedPacketTransaction({
        accountId: packet.senderAccountId,
        packet,
        currentBlockHeight: currentBlock
      });
      setStatusMsg(t('redPacketsReclaimSubmitted'));
      await refreshPackets();
    } catch (error) {
      setErrorState({
        id: 'redPacketsReclaimFailed',
        message: redactClaimUrl(error instanceof Error ? error.message : t('redPacketsReclaimFailed'))
      });
    } finally {
      setReclaimingId(null);
    }
  };

  const visiblePackets = packets.filter(p => p.role === (tab === 'sent' ? 'sent' : 'claimed'));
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
      <div className="flex gap-2">
        <Button
          type="button"
          size="lg"
          variant={ButtonVariant.Primary}
          className="flex-1"
          data-testid="create-red-packet-btn"
          onClick={() => navigate('/red-packets/create')}
        >
          <Icon name={IconName.Add} size="xs" fill="currentColor" aria-hidden="true" />
          <span>{t('redPacketsCreateCta')}</span>
        </Button>
        <Button
          type="button"
          size="lg"
          variant={ButtonVariant.Secondary}
          className="flex-1"
          data-testid="claim-red-packet-btn"
          onClick={() => navigate('/red-packets/claim')}
        >
          <Icon name={IconName.Download} size="xs" fill="currentColor" aria-hidden="true" />
          <span>{t('redPacketsClaimCta')}</span>
        </Button>
      </div>

      <SegmentedControl
        aria-label={t('redPacketsTitle')}
        layout="fill"
        value={tab}
        onChange={setTab}
        items={PACKET_TABS.map(item => ({
          id: item,
          label: t(item === 'sent' ? 'redPacketsTabSent' : 'redPacketsTabReceived'),
          'data-testid': `red-packets-tab-${item}`
        }))}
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
        <div className="py-8 text-center text-body-sm text-muted">{t('loading')}</div>
      ) : visiblePackets.length === 0 ? (
        <Card surface="outline" padding="tile" className="text-center" data-testid="red-packets-empty">
          <div className="text-body-sm font-semibold text-ink">
            {t(tab === 'sent' ? 'redPacketsEmptySent' : 'redPacketsEmptyReceived')}
          </div>
          <div className="mt-1 text-caption text-muted">{t('redPacketsHomeHint')}</div>
        </Card>
      ) : (
        <div className="flex flex-col gap-3">
          {visiblePackets.map(packet => {
            const summary = summarizePacketProgress(packet.slots);
            const resolvedDisplay = resolvePacketRecordAmountDisplay(packet, allTokensMetadata, nativeFeeFaucetId);
            const symbol = resolvedDisplay.symbol ?? t('redPacketsUnknownToken');
            const safeMemo = sanitizeClaimMemo(packet.memo);
            const hasRemaining = summary.unclaimed + summary.pending + summary.expired > 0;
            const claimPending = packet.role === 'claimed' && summary.claimed === 0;
            const canShare = packet.role === 'sent' && packet.network === network && packet.slots.some(isShareableSlot);
            const reclaimMatchesNetwork = packet.role === 'sent' && packet.network === network;
            const canReclaim =
              reclaimMatchesNetwork && hasRemaining && packet.reclaimHeight > 0 && currentBlock >= packet.reclaimHeight;
            const isReclaimLocked =
              reclaimMatchesNetwork && hasRemaining && packet.reclaimHeight > 0 && currentBlock < packet.reclaimHeight;

            return (
              <Card
                key={packet.packId}
                surface="outline"
                padding="tile"
                data-testid={`packet-card-${packet.packId}`}
                className="flex flex-col gap-2.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="font-heading text-lg font-extrabold text-ink">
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
                    {!claimPending && (
                      <div className="text-caption text-muted">
                        {packet.role === 'claimed'
                          ? t('received')
                          : summary.pending > 0
                            ? t('pending')
                            : t('redPacketsProgressSummary', { claimed: summary.claimed, total: summary.total })}
                      </div>
                    )}
                  </div>
                  <span className="rounded-full bg-fill px-2.5 py-0.5 text-caption font-medium text-muted">
                    {t(packet.mode === 'individual' ? 'redPacketsModeIndividual' : 'redPacketsModeGroup')}
                  </span>
                </div>

                {safeMemo && <div className="text-caption italic text-ink">{`"${safeMemo}"`}</div>}

                {isReclaimLocked && (
                  <div
                    data-testid={`reclaim-locked-${packet.packId}`}
                    className="rounded-xl bg-fill px-2.5 py-1.5 text-caption font-medium text-muted"
                  >
                    {t('redPacketsReclaimLockedUntil', {
                      block: packet.reclaimHeight,
                      duration: formatBlocksDuration(Math.max(1, packet.reclaimHeight - currentBlock))
                    })}
                  </div>
                )}

                {(canShare || canReclaim) && (
                  <div className="flex flex-wrap gap-2 pt-1">
                    {canShare && (
                      <Button
                        type="button"
                        size="sm"
                        variant={ButtonVariant.Secondary}
                        className="flex-1"
                        isLoading={sharingId === packet.packId}
                        data-testid={`share-packet-${packet.packId}`}
                        onClick={() => void handleSharePacket(packet)}
                      >
                        {t('redPacketsShareButton')}
                      </Button>
                    )}
                    {canReclaim && (
                      <Button
                        type="button"
                        size="sm"
                        variant={ButtonVariant.Primary}
                        className="flex-1"
                        disabled={reclaimingId === packet.packId || pendingReclaimIds.has(packet.packId)}
                        data-testid={`reclaim-packet-${packet.packId}`}
                        onClick={() => void handleReclaim(packet)}
                      >
                        {t('redPacketsReclaimButton')}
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
