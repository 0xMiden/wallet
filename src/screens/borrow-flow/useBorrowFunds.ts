import { useMemo } from 'react';

import { zeroAddress } from 'viem';

import useNativeFeeFaucetId from 'app/hooks/useNativeFeeFaucetId';
import useVerificationBaseFee from 'app/hooks/useVerificationBaseFee';
import { BORROW_ETH_DECIMALS } from 'lib/borrow/types';
import { hasNoFeeAsset, maxSendableNativeBaseUnits } from 'lib/miden/fees/spendable';
import { useAccount, useAllBalances, useAllTokensBaseMetadata } from 'lib/miden/front';
import { normalizedFaucetId } from 'lib/miden/swap/faucet-ids';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectEpochTokens } from 'lib/remote-config/values';
import { useEarnCollateralState } from 'screens/earn-flow/useEarnCollateral';

/** The Miden faucets of a market's two coins: they key the logos and the balances. */
export interface BorrowFaucets {
  eth: string | undefined;
  /** The scale of ETH on Miden. It can have fewer decimals than ETH on an EVM chain. */
  ethDecimals: number | undefined;
  usdc: string | undefined;
}

export function useBorrowFaucets(chainId: number | undefined): BorrowFaucets {
  const snapshot = useBridgeConfigSnapshot({ load: false });
  const { collateral } = useEarnCollateralState();
  const usdc = collateral?.faucetId;
  return useMemo(() => {
    const tokens = chainId === undefined ? [] : selectEpochTokens(snapshot, chainId);
    const eth = tokens.find(token => token.address === zeroAddress);
    return { eth: eth?.midenFaucetId, ethDecimals: eth?.midenDecimals, usdc };
  }, [snapshot, chainId, usdc]);
}

/** What the account holds on Miden. An amount is undefined until the balances are read. */
export interface BorrowFunds {
  faucets: BorrowFaucets;
  /** ETH with its 18 EVM decimals. */
  ethWei: bigint | undefined;
  /** USDCx that the user can send. The reserve for Miden fees is not in it. */
  usdcUnits: bigint | undefined;
  /** The account cannot pay a Miden network fee, so no Miden transaction can start. */
  feeMissing: boolean;
}

export function useBorrowFunds(chainId: number | undefined): BorrowFunds {
  const faucets = useBorrowFaucets(chainId);
  const { publicKey } = useAccount();
  const { data: balances } = useAllBalances(publicKey, useAllTokensBaseMetadata());
  const nativeFaucetId = useNativeFeeFaucetId();
  const baseFee = useVerificationBaseFee();
  return useMemo(() => {
    const held = (faucetId: string | undefined): bigint | undefined => {
      if (!balances || !faucetId) return undefined;
      const wanted = normalizedFaucetId(faucetId);
      const row = balances.find(item => normalizedFaucetId(item.tokenId) === wanted);
      return BigInt(row?.balanceBaseUnits ?? '0');
    };
    const eth = held(faucets.eth);
    const usdc = held(faucets.usdc);
    const { ethDecimals } = faucets;
    return {
      faucets,
      ethWei:
        eth === undefined || ethDecimals === undefined
          ? undefined
          : eth * 10n ** BigInt(BORROW_ETH_DECIMALS - ethDecimals),
      // USDCx is the fee asset of Miden.
      usdcUnits: usdc === undefined ? undefined : maxSendableNativeBaseUnits(usdc, baseFee),
      feeMissing: balances !== undefined && hasNoFeeAsset(balances, nativeFaucetId, baseFee)
    };
  }, [balances, faucets, nativeFaucetId, baseFee]);
}
