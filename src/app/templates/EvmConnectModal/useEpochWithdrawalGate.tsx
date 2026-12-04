import React, { useCallback } from 'react';

import type { TFunction } from 'i18next';

import type { FeatureAvailability } from 'lib/remote-config/availability';
import type { EvmUsdc } from 'lib/remote-config/values';
import { BridgeRoute } from 'screens/send-flow/types';

import type { DepositToken } from './deposit-token';
import { EpochWithdrawalGate } from './EpochWithdrawalGate';
import type { useEpochDeposit } from './useEpochDeposit';

interface EpochWithdrawalGateInput {
  t: TFunction;
  route: BridgeRoute;
  token: DepositToken;
  tokenLabel: string;
  evmAddress: string;
  evmUsdc: EvmUsdc | null;
  allocatorUrl: string | undefined;
  usdcxAvailable: boolean;
  fastAvailability: FeatureAvailability;
  slowAvailability: FeatureAvailability;
  handleRouteChange: (next: BridgeRoute) => void;
  requote: ReturnType<typeof useEpochDeposit>['requote'];
}

/**
 * The gate of an Epoch deposit step: the step waits behind the forced-withdrawal check of the sponsor's lock. The
 * route and review steps of the connect-wallet screen and the review step of the deposit-address screen use it.
 */
export function useEpochWithdrawalGate({
  t,
  route,
  token,
  tokenLabel,
  evmAddress,
  evmUsdc,
  allocatorUrl,
  usdcxAvailable,
  fastAvailability,
  slowAvailability,
  handleRouteChange,
  requote
}: EpochWithdrawalGateInput) {
  // A route or review step of an Epoch deposit waits behind the forced-withdrawal check of the sponsor's lock.
  return useCallback(
    (content: React.ReactNode) => {
      if (route !== 'epoch' || fastAvailability.state !== 'available' || !evmUsdc || !allocatorUrl) {
        return content;
      }
      const alternative = (() => {
        if (token === 'CIRCLE_USDC' && usdcxAvailable) {
          return { label: t('bridgeWithdrawalUseCircle'), onSelect: () => handleRouteChange('usdcx') };
        }
        if (slowAvailability.state === 'available') {
          return { label: t('bridgeWithdrawalUseSlow'), onSelect: () => handleRouteChange('agglayer') };
        }
        return undefined;
      })();
      return (
        <EpochWithdrawalGate
          key={`${allocatorUrl}:${evmUsdc.chainId}:${evmUsdc.address}:${evmAddress}`}
          chainId={evmUsdc.chainId}
          tokenAddress={evmUsdc.address}
          tokenLabel={tokenLabel}
          sponsorAddress={evmAddress}
          allocatorUrl={allocatorUrl}
          onDisabled={requote}
          alternative={alternative}
        >
          {content}
        </EpochWithdrawalGate>
      );
    },
    [
      allocatorUrl,
      evmAddress,
      evmUsdc,
      fastAvailability.state,
      handleRouteChange,
      requote,
      route,
      slowAvailability.state,
      t,
      token,
      tokenLabel,
      usdcxAvailable
    ]
  );
}
