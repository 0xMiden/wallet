import React, { FC, useCallback, useEffect, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';

import useNativeFeeFaucetId from 'app/hooks/useNativeFeeFaucetId';
import { Icon, IconName } from 'app/icons/v2';
import { Button, ButtonVariant } from 'components/ui/Button';
import { Card } from 'components/ui/Card';
import { Notice } from 'components/ui/Notice';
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
import { syncClaimPacketStatuses } from 'lib/miden/claim-links/recovery';
import { unstageIMessagePacket } from 'lib/miden/claim-links/share';
import { withClaimRpcClient } from 'lib/miden/claim-links/transport';
import type { IClaimPacketRecord } from 'lib/miden/claim-links/types';
import { useAllTokensBaseMetadata } from 'lib/miden/front';
import { WalletMessageType } from 'lib/shared/types';
import { getIntercom } from 'lib/store';
import type { UserErrorId } from 'lib/telemetry/user-visible-error';
import { navigate } from 'lib/woozie';

import { formatBlocksDuration, resolvePacketRecordAmountDisplay, summarizePacketProgress } from './format';
import { ShareRedPacketSheet } from './ShareRedPacketSheet';

type PacketTab = 'sent' | 'received';
const PACKET_TABS: readonly PacketTab[] = ['sent', 'received'];

export const RedPacketsScreen: FC = () => {
  const { t } = useTranslation();
  const tRef = useRef(t);
  tRef.current = t;
  const [tab, setTab] = useState<PacketTab>('sent');
  const allTokensMetadata = useAllTokensBaseMetadata();
  const nativeFeeFaucetId = useNativeFeeFaucetId() ?? null;
  const [packets, setPackets] = useState<IClaimPacketRecord[]>([]);
  const [currentBlock, setCurrentBlock] = useState(0);
  const [loading, setLoading] = useState(true);
  const [errorState, setErrorState] = useState<{ id: UserErrorId; message: string } | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [reclaimingId, setReclaimingId] = useState<string | null>(null);
  const [pendingReclaimIds, setPendingReclaimIds] = useState(() => new Set<string>());
  const [shareModal, setShareModal] = useState<{
    open: boolean;
    urls: string[];
    packet: IClaimPacketRecord | null;
    slotAmounts?: readonly bigint[];
  }>({ open: false, urls: [], packet: null });

  const refreshPackets = useCallback(async () => {
    setLoading(true);
    try {
      const blockHeight = await getClaimPacketSyncHeight();
      if (blockHeight > 0) {
        setCurrentBlock(blockHeight);
      }

      const list = await withClaimRpcClient(rpcClient =>
        syncClaimPacketStatuses({ currentBlockHeight: blockHeight, rpcClient })
      );
      setPackets(list);

      for (const packet of list) {
        if (
          packet.role === 'sent' &&
          packet.slots.length > 0 &&
          packet.slots.every(s => s.status === 'claimed' || s.status === 'expired' || s.status === 'reclaimed')
        ) {
          void unstageIMessagePacket(packet.packId).catch(() => {});
        }
      }
    } catch (error) {
      setErrorState({
        id: 'redPacketsLoadError',
        message: redactClaimUrl(error instanceof Error ? error.message : tRef.current('redPacketsLoadError'))
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshPackets();
  }, [refreshPackets]);

  useEffect(
    () =>
      subscribeToLiveQuery(listPendingRedPacketReclaimPackIds, {
        next: setPendingReclaimIds,
        error: () => console.warn('[RedPacketsScreen] Could not read pending reclaims')
      }),
    []
  );

  const handleSharePacket = async (packet: IClaimPacketRecord) => {
    setErrorState(null);
    setStatusMsg(null);
    try {
      const response = await getIntercom().request({
        type: WalletMessageType.GetClaimPacketSecretRequest,
        packId: packet.packId
      });
      if (response.type !== WalletMessageType.GetClaimPacketSecretResponse || !response.bundle) {
        setErrorState({ id: 'redPacketsSecretUnavailable', message: t('redPacketsSecretUnavailable') });
        return;
      }
      const urls = buildShareUrlsForSecretBundle(response.bundle);
      const slotAmounts =
        response.bundle.mode === 'individual'
          ? response.bundle.amounts.map((amount: string) => BigInt(amount))
          : undefined;
      setShareModal({ open: true, urls, packet, slotAmounts });
    } catch (error) {
      setErrorState({
        id: 'redPacketsSecretUnavailable',
        message: redactClaimUrl(error instanceof Error ? error.message : t('redPacketsSecretUnavailable'))
      });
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
  const shareSheetData = shareModal.packet
    ? {
        packet: shareModal.packet,
        ...resolvePacketRecordAmountDisplay(shareModal.packet, allTokensMetadata, nativeFeeFaucetId)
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
          <Icon name={IconName.Add} size="xs" />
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
          <Icon name={IconName.Download} size="xs" />
          <span>{t('redPacketsClaimCta')}</span>
        </Button>
      </div>

      <div role="tablist" className="grid grid-cols-2 gap-1 rounded-2xl bg-fill p-1">
        {PACKET_TABS.map(item => (
          <button
            key={item}
            type="button"
            role="tab"
            aria-selected={tab === item}
            data-testid={`red-packets-tab-${item}`}
            onClick={() => setTab(item)}
            className={`rounded-xl py-2 text-body-sm font-semibold transition-colors ${
              tab === item ? 'bg-page text-ink shadow-xs' : 'text-muted hover:text-ink'
            }`}
          >
            {t(item === 'sent' ? 'redPacketsTabSent' : 'redPacketsTabReceived')}
          </button>
        ))}
      </div>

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

      {loading ? (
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
            const canReclaim =
              packet.role === 'sent' &&
              hasRemaining &&
              packet.reclaimHeight > 0 &&
              currentBlock >= packet.reclaimHeight;
            const isReclaimLocked =
              packet.role === 'sent' && hasRemaining && packet.reclaimHeight > 0 && currentBlock < packet.reclaimHeight;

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
                      {resolvedDisplay.decimals !== undefined ? (
                        <TokenAmount
                          amount={resolvedDisplay.amount}
                          decimals={resolvedDisplay.decimals}
                          symbol={symbol}
                        />
                      ) : (
                        symbol
                      )}
                    </div>
                    <div className="text-caption text-muted">
                      {t('redPacketsProgressSummary', { claimed: summary.claimed, total: summary.total })}
                    </div>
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

                {packet.role === 'sent' && (
                  <div className="flex gap-2 pt-1">
                    <Button
                      type="button"
                      size="sm"
                      variant={ButtonVariant.Secondary}
                      className="flex-1"
                      data-testid={`share-packet-${packet.packId}`}
                      onClick={() => void handleSharePacket(packet)}
                    >
                      {t('redPacketsShareButton')}
                    </Button>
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
