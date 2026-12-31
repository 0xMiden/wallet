import React, { useCallback, useEffect, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';
import { type Address, isAddress } from 'viem';

import { HomeGroupPaneBody } from 'app/layouts/HomeGroupPane';
import { Button, ButtonVariant } from 'components/Button';
import { ErrorLine } from 'components/ui/ErrorLine';
import { Notice } from 'components/ui/Notice';
import { SectionHeader } from 'components/ui/SectionHeader';
import { compactLockId, readCompactLockConfig, readCompactLockState } from 'lib/epoch/bridge-in-lock-scan';
import { cancelLockWithdrawal, type CompactLockRef, isRelaySponsor } from 'lib/epoch/bridge-in-recovery';
import { requestLockRescan } from 'lib/epoch/lock-scan-refresh';
import { useRelayRecoverySponsored } from 'lib/evm-relay/use-relay-account';
import { getChain } from 'lib/walletconnect/config';

import { lockedDepositErrorDisplay, type LockedDepositErrorDisplay } from './locked-deposit-error-text';
import { shortenAddress } from './shared';

interface EpochWithdrawalGateProps {
  chainId: number;
  tokenAddress: string;
  tokenLabel: string;
  sponsorAddress: string;
  allocatorUrl: string;
  onDisabled: () => Promise<void> | undefined;
  alternative?: { label: string; onSelect: () => void };
  children: React.ReactNode;
}

type WithdrawalCheck =
  | { status: 'checking' }
  | { status: 'failed' }
  | { status: 'ready'; lock: CompactLockRef; compact: Address; active: boolean };

/** Whether The Compact now reports no forced withdrawal for `lock`. A failed read gives false: keep the active state. */
async function chainShowsWithdrawalOff(lock: CompactLockRef, compact: Address): Promise<boolean> {
  if (!isAddress(lock.sponsorAddress)) return false;
  try {
    const state = await readCompactLockState(lock.chainId, lock.sponsorAddress, BigInt(lock.lockId), compact);
    return state.withdrawal?.status === 'Disabled';
  } catch {
    return false;
  }
}

/** Check the selected lock before the bridge can submit. Mount a new gate when the lock or sponsor changes. */
export const EpochWithdrawalGate: React.FC<EpochWithdrawalGateProps> = ({
  chainId,
  tokenAddress,
  tokenLabel,
  sponsorAddress,
  allocatorUrl,
  onDisabled,
  alternative,
  children
}) => {
  const { t } = useTranslation();
  const [check, setCheck] = useState<WithdrawalCheck>({ status: 'checking' });
  const [generation, setGeneration] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<LockedDepositErrorDisplay>();
  const running = useRef(false);
  const mounted = useRef(false);
  const network = getChain(chainId)?.name ?? String(chainId);
  // The relay sends the transaction of a deposit address; promise free gas only when the chain confirms it.
  const relaySponsor = isRelaySponsor(sponsorAddress);
  const relaySponsored = useRelayRecoverySponsored(
    relaySponsor && check.status === 'ready' && check.active ? sponsorAddress : null,
    chainId
  );

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setCheck({ status: 'checking' });
    const load = async () => {
      if (!isAddress(sponsorAddress)) throw new Error('Invalid bridge sponsor address.');
      const config = await readCompactLockConfig(allocatorUrl, chainId);
      const lockId = compactLockId(config.allocator, config.resetPeriod, config.scope, tokenAddress);
      const state = await readCompactLockState(chainId, sponsorAddress, lockId, config.compact);
      if (state.withdrawal === undefined) throw new Error('Could not read the forced withdrawal status.');
      if (cancelled) return;
      setCheck({
        status: 'ready',
        lock: { chainId, lockId: lockId.toString(), sponsorAddress },
        compact: config.compact,
        active: state.withdrawal.status !== 'Disabled'
      });
    };
    load().catch(() => {
      if (!cancelled) setCheck({ status: 'failed' });
    });
    return () => {
      cancelled = true;
    };
  }, [allocatorUrl, chainId, tokenAddress, sponsorAddress, generation]);

  const disable = useCallback(async () => {
    if (running.current || check.status !== 'ready' || !check.active) return;
    running.current = true;
    setBusy(true);
    setError(undefined);
    try {
      try {
        await cancelLockWithdrawal(check.lock);
      } catch (cause) {
        // The write can fail after the chain already turned the withdrawal off. Read the status again.
        if (!(await chainShowsWithdrawalOff(check.lock, check.compact))) throw cause;
      }
      requestLockRescan();
      if (!mounted.current) return;
      // A fresh quote must replace any quote refused while withdrawal was active.
      await onDisabled();
      if (mounted.current) setCheck({ ...check, active: false });
    } catch (cause) {
      if (mounted.current) {
        setError(
          lockedDepositErrorDisplay(cause, t, { network, address: shortenAddress(sponsorAddress), disabling: true })
        );
      }
    } finally {
      running.current = false;
      if (mounted.current) setBusy(false);
    }
  }, [check, network, onDisabled, sponsorAddress, t]);

  if (check.status === 'ready' && !check.active) return <>{children}</>;

  const checking = check.status === 'checking';
  const failed = check.status === 'failed';
  const copy = (() => {
    switch (check.status) {
      case 'checking':
        return {
          action: t('recoverFundsChecking'),
          body: t(relaySponsor ? 'bridgeWithdrawalRelayChecking' : 'bridgeWithdrawalChecking')
        };
      case 'failed':
        return { action: t('retry'), body: t('bridgeWithdrawalCheckFailed') };
      case 'ready':
        return {
          action: t('bridgeWithdrawalDisable'),
          body: t('bridgeWithdrawalBody', { token: tokenLabel, network })
        };
    }
  })();
  const actionNote = (() => {
    if (relaySponsor) {
      if (busy) return t('epochDepositRelaySending');
      return t(relaySponsored ? 'bridgeWithdrawalRelayEffect' : 'bridgeWithdrawalRelayEffectNoFee');
    }
    return t(busy ? 'bridgeWithdrawalWalletPrompt' : 'bridgeWithdrawalEffect', { network });
  })();

  return (
    <HomeGroupPaneBody
      top="header"
      footer={
        <div className="flex w-full flex-col gap-3">
          <Button
            title={busy ? t('bridgeWithdrawalDisabling') : copy.action}
            accent="receive"
            disabled={checking || busy}
            aria-busy={checking || busy}
            onClick={failed ? () => setGeneration(value => value + 1) : disable}
            className="w-full max-w-none"
            data-testid="bridge-withdrawal-disable"
          />
          {alternative && (
            <Button
              title={alternative.label}
              variant={ButtonVariant.Secondary}
              onClick={alternative.onSelect}
              disabled={busy}
              className="w-full max-w-none"
              data-testid="bridge-withdrawal-alternative"
            />
          )}
        </div>
      }
    >
      <SectionHeader size="lg">{t('bridgeWithdrawalTitle')}</SectionHeader>
      {/* This notice is never an error display: its tone is warning or neutral, so it has no error id. */}
      <Notice tone={failed ? 'warning' : 'neutral'} errorId={null} role="status" data-testid="bridge-withdrawal-notice">
        {copy.body}
      </Notice>
      {check.status === 'ready' && (
        <Notice variant="inline" className="mt-4" role="status">
          {actionNote}
        </Notice>
      )}
      <ErrorLine className="mt-4" errorId={error?.id ?? null} data-testid="bridge-withdrawal-error">
        {error?.text}
      </ErrorLine>
    </HomeGroupPaneBody>
  );
};
