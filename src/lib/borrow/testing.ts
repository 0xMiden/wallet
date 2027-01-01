/** The markets and the Circle route of the Borrow tests. */
import { arc, base, mainnet } from 'viem/chains';

import type { BorrowMarketConfig } from 'lib/remote-config/schema';
import type { UsdcxExecutorSource } from 'lib/usdcx/constant';

export const TEST_BASE_MARKET: BorrowMarketConfig = {
  id: 'aave-base',
  name: 'Aave on Base',
  protocol: 'aave-v3',
  chainId: base.id,
  pool: '0xa238dd80c259a72e81d7e4664a9801593f98d1c5',
  collateral: { symbol: 'ETH', contractAddress: '0x4200000000000000000000000000000000000006' },
  loan: { symbol: 'USDC', contractAddress: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' },
  swapRouter: '0x2626664c2603336e57b271c5c0b26f421741e481',
  borrowEnabled: true
};

export const TEST_ETHEREUM_MARKET: BorrowMarketConfig = {
  id: 'aave-ethereum',
  name: 'Aave on Ethereum',
  protocol: 'aave-v3',
  chainId: mainnet.id,
  pool: '0x87870bca3f3fd6335c3f4ce8392d69350b4fa4e2',
  collateral: { symbol: 'ETH', contractAddress: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2' },
  loan: { symbol: 'USDC', contractAddress: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' },
  swapRouter: '0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45',
  borrowEnabled: true
};

/** Circle's executor route for the USDC of `market`. Its services are made-up hosts. */
export const testExecutorSource = (market: BorrowMarketConfig): UsdcxExecutorSource => ({
  route: 'cctp-executor',
  midenDomain: 10007,
  chain: market.chainId === mainnet.id ? mainnet : base,
  domain: market.chainId === mainnet.id ? 0 : 6,
  usdc: market.loan.contractAddress,
  irisApi: 'https://iris.test',
  tokenMessengerWithFees: '0x71f54F818671cD0D7ea140Da213e5C8b5C92a408',
  target: {
    midenDomain: 10007,
    chain: arc,
    domain: 26,
    executor: '0xFa7be2f04F3Ad4ca969260729c6d45B5625984A7',
    handler: '0x16529813203f77e036576666336554a1210dce4d',
    xReserve: '0x8888888199b2Df864bf678259607d6D5EBb4e3Ce',
    usdc: '0x3600000000000000000000000000000000000000',
    attestationApi: 'https://attestation.test',
    irisApi: 'https://iris.test'
  }
});
