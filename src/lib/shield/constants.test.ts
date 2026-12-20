/**
 * @jest-environment node
 */
import type { Address } from 'viem';

import type { NearIntentsConfig } from 'lib/one-click/types';

import { SHIELD_CHAIN_METADATA, resolveOneClickUsdcPair } from './constants';

const BASE_CONFIG = (tokens: NearIntentsConfig['chains'][number]['tokens'], chainId = 'pol'): NearIntentsConfig => ({
  serviceUrl: 'https://1click.example',
  midenAssets: [{ id: 'usdcx', assetId: 'miden:usdcx', decimals: 6, faucetId: 'usdcx-faucet' }],
  chains: [
    {
      id: chainId,
      name: 'Chain',
      addressKind: 'evm',
      tokens
    }
  ]
});

describe('resolveOneClickUsdcPair', () => {
  it('rejects symbol fallback when token contractAddress disagrees with expectedUsdc', () => {
    const bridgedUsdc: Address = '0x2791bca1f2de4661ed88a30c99a7a9449aa84174';
    const cfg = BASE_CONFIG(
      [
        {
          assetId: 'pol:usdc-bridged',
          symbol: 'USDC',
          decimals: 6,
          contractAddress: bridgedUsdc,
          miden: ['usdcx']
        }
      ],
      'pol'
    );

    expect(resolveOneClickUsdcPair(cfg, 137)).toBeNull();
  });

  it('allows symbol fallback when contractAddress is omitted or expectedUsdc is unknown', () => {
    const omittedAddrCfg = BASE_CONFIG(
      [
        {
          assetId: 'base:usdc',
          symbol: 'USDC',
          decimals: 6,
          miden: ['usdcx']
        }
      ],
      'base'
    );
    expect(resolveOneClickUsdcPair(omittedAddrCfg, 8453)?.evmUsdcAsset.assetId).toBe('base:usdc');

    const unknownChainCfg = BASE_CONFIG(
      [
        {
          assetId: 'bsc:usdc',
          symbol: 'USDC',
          decimals: 18,
          contractAddress: '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d',
          miden: ['usdcx']
        }
      ],
      'bsc'
    );
    expect(resolveOneClickUsdcPair(unknownChainCfg, 56)?.evmUsdcAsset.contractAddress).toBe(
      '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d'
    );
    expect(resolveOneClickUsdcPair(BASE_CONFIG([], 'base'), 8453)).toBeNull();
    expect(
      resolveOneClickUsdcPair(
        BASE_CONFIG(
          [
            {
              assetId: 'base:usdc',
              symbol: 'USDC',
              decimals: 6,
              contractAddress: SHIELD_CHAIN_METADATA[8453]!.usdc.toUpperCase(),
              miden: ['usdcx']
            }
          ],
          'base'
        ),
        8453
      )?.evmUsdcAsset.assetId
    ).toBe('base:usdc');
  });
});
