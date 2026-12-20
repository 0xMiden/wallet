import type { Address } from 'viem';

import type { IPerpsTransfer } from 'lib/miden/db/types';
import { OneClickHttpError } from 'lib/one-click/client';
import type { OneClickQuoteResponse, OneClickStatusResponse } from 'lib/one-click/types';
import { PerpsError } from 'lib/perps/errors';
import type { PerpsExchangeClient } from 'lib/perps/exchange-client';
import type { PerpsInfoClient } from 'lib/perps/info-client';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { PerpsNearIntentsFundingConfig } from 'lib/remote-config/schema';

import { buildNearIntentsPerpsFundingAdapter } from './near-intents-adapter';
import { buildNearIntentsAdapterCore } from './near-intents-core';

const BURNER: Address = '0x1111111111111111111111111111111111111111';
const DEPOSIT_ADDR = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const MIDEN_ACC = 'mm1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqz8z9c';
const FAUCET_ID = 'mm1usdcxfaucet';

const perpsNearConfig: PerpsNearIntentsFundingConfig = {
  serviceUrl: 'https://one-click.example',
  spotUsdcTokenId: '0x6d1e7cde53ba9467b783cb7c530ce054',
  midenAssets: [{ id: 'usdcx', assetId: 'nep141:miden-usdc.omft.near', faucetId: FAUCET_ID, decimals: 6 }],
  chains: [
    {
      id: 'hypercore',
      name: 'HyperCore',
      addressKind: 'evm',
      tokens: [{ symbol: 'USDC', assetId: 'nep141:hl-usdc.omft.near', decimals: 6, miden: ['usdcx'] }]
    }
  ]
};

function makeSnapshot(): BridgeConfigSnapshot {
  return {
    status: 'ready',
    network: 'mainnet',
    derived: null,
    lastFetch: null,
    geo: {
      state: 'ready',
      network: 'mainnet',
      version: 1,
      allowed: { wallet: true, earn: true, swap: true, perps: true, predictions: false }
    },
    config: {
      network: 'mainnet',
      version: 1,
      features: { earn: true, nearIntents: false, swap: true, perps: true },
      perps: {
        apiUrl: 'https://api.hyperliquid.xyz',
        wsBaseUrl: 'wss://api.hyperliquid.xyz/ws',
        isTestnet: false,
        platforms: { ios: true, android: true, extension: true, desktop: true },
        maxBuilderFeeBps: 0,
        maxLeverage: 50,
        termsVersion: '2026-12-01',
        funding: { nearIntents: perpsNearConfig }
      }
    } as unknown as BridgeConfigSnapshot['config']
  };
}

describe('near-intents perps funding adapter', () => {
  it.each([
    { label: 'unavailable configuration', config: null, amountUsd: '20', message: /funding is unavailable/ },
    {
      label: 'missing HyperCore token',
      config: { ...perpsNearConfig, chains: [] },
      amountUsd: '20',
      message: /missing Miden or HyperCore USDC pair/
    },
    { label: 'zero deposit', config: perpsNearConfig, amountUsd: '0', message: /Invalid USD amount/ }
  ])('rejects $label before requesting a deposit quote', async ({ config, amountUsd, message }) => {
    const requestQuote = jest.fn();
    const adapter = buildNearIntentsPerpsFundingAdapter({
      getConfig: () => config,
      requestQuote,
      exchangeClient: {} as PerpsExchangeClient,
      infoClient: {} as PerpsInfoClient,
      transferStore: { add: jest.fn(), update: jest.fn() }
    });

    await expect(
      adapter.quoteDeposit({
        snapshot: makeSnapshot(),
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        burnerActivated: true,
        amountUsd,
        slippageBps: 50
      })
    ).rejects.toThrow(message);
    expect(requestQuote).not.toHaveBeenCalled();
  });

  it('forwards the configured destination token contract in the dry deposit quote', async () => {
    const chain = perpsNearConfig.chains[0]!;
    const config = {
      ...perpsNearConfig,
      chains: [{ ...chain, tokens: [{ ...chain.tokens[0]!, contractAddress: DEPOSIT_ADDR }] }]
    };
    const requestQuote = jest.fn().mockResolvedValue({ quote: { amountOutFormatted: '19.5' } });
    const adapter = buildNearIntentsPerpsFundingAdapter({
      getConfig: () => config,
      requestQuote,
      exchangeClient: {} as PerpsExchangeClient,
      infoClient: {} as PerpsInfoClient,
      transferStore: { add: jest.fn(), update: jest.fn() }
    });

    await expect(
      adapter.quoteDeposit({
        snapshot: makeSnapshot(),
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        burnerActivated: true,
        amountUsd: '20',
        slippageBps: 50
      })
    ).resolves.toMatchObject({ estimatedNetUsd: '19.5' });
    expect(requestQuote).toHaveBeenCalledWith(
      config,
      expect.objectContaining({ destinationAsset: expect.objectContaining({ contractAddress: DEPOSIT_ADDR }) }),
      true
    );
  });

  it('executes delegated Miden USDCx deposits and Close-Only spotSend withdrawals without /v0/deposit/submit', async () => {
    const savedRows: IPerpsTransfer[] = [];
    const mockQuote = jest.fn<Promise<OneClickQuoteResponse>, unknown[]>(async () => ({
      correlationId: 'corr-1',
      timestamp: '2026-12-07T00:00:00Z',
      signature: 'ed25519:sig',
      quoteRequest: {
        dry: false,
        swapType: 'EXACT_INPUT',
        slippageTolerance: 50,
        originAsset: 'nep141:miden-usdc.omft.near',
        depositType: 'ORIGIN_CHAIN',
        destinationAsset: 'nep141:hl-usdc.omft.near',
        amount: '50000000',
        refundTo: MIDEN_ACC,
        refundType: 'ORIGIN_CHAIN',
        recipient: BURNER,
        recipientType: 'DESTINATION_CHAIN',
        deadline: '2026-12-08T00:00:00Z'
      },
      quote: {
        amountIn: '50000000',
        amountInFormatted: '50',
        amountInUsd: '50',
        minAmountIn: '50000000',
        amountOut: '49900000',
        amountOutFormatted: '49.9',
        amountOutUsd: '49.9',
        minAmountOut: '49500000',
        depositAddress: DEPOSIT_ADDR,
        deadline: '2026-12-08T00:00:00Z',
        timeEstimate: 15
      }
    }));
    const mockSubmitDeposit = jest.fn();
    const mockInitiateMiden = jest.fn(async () => 'miden-tx-1');
    const mockSpotSend = jest.fn(async () => ({ status: 'ok' }));
    const mockUsdClassTransfer = jest.fn(async () => ({ status: 'ok' }));

    const adapter = buildNearIntentsPerpsFundingAdapter({
      getConfig: (_snap, _opts) => perpsNearConfig,
      requestQuote: mockQuote as unknown as typeof import('lib/one-click/client').requestOneClickQuote,
      fetchStatus: jest.fn(async () => ({ status: 'PENDING_DEPOSIT' }) as unknown as OneClickStatusResponse),
      initiateMidenDeposit:
        mockInitiateMiden as unknown as typeof import('lib/one-click/tracking').initiateOneClickMidenDeposit,
      exchangeClient: {
        spotSend: mockSpotSend,
        usdClassTransfer: mockUsdClassTransfer
      } as unknown as PerpsExchangeClient,
      infoClient: {
        fetchSpotClearinghouseState: jest.fn(async () => ({
          balances: [{ coin: 'USDC', token: 0, total: '5', hold: '0' }]
        })),
        fetchClearinghouseState: jest.fn(async () => ({ withdrawable: '30' }))
      } as unknown as PerpsInfoClient,
      transferStore: {
        add: async row => {
          savedRows.push(row);
        },
        update: async (id, patch) => {
          const idx = savedRows.findIndex(r => r.id === id);
          if (idx >= 0) savedRows[idx] = { ...savedRows[idx]!, ...patch };
        }
      }
    });

    const snap = makeSnapshot();
    expect(adapter.isAvailable(snap, 'deposit')).toBe(true);

    const dep = await adapter.executeDeposit({
      snapshot: snap,
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      burnerActivated: false,
      amountUsd: '50',
      slippageBps: 50
    });
    expect(dep.transfer.midenTxId).toBe('miden-tx-1');
    expect(dep.transfer.rail).toBe('near-intents');
    expect(mockInitiateMiden).toHaveBeenCalledWith(expect.anything(), undefined, true); // delegateTransaction = true
    expect(mockSubmitDeposit).not.toHaveBeenCalled();

    // Withdrawal of 20 USDC when Spot only has 5 -> moves 15 from Perp -> Spot first, then spotSend("USDC:0x6d1e...") without /v0/deposit/submit!
    const wd = await adapter.executeWithdraw({
      snapshot: {
        ...snap,
        geo: {
          state: 'ready',
          network: 'mainnet',
          version: 1,
          allowed: { wallet: true, earn: true, swap: false, perps: false, predictions: false }
        }
      },
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      amountUsd: '20',
      slippageBps: 50
    });
    expect(mockUsdClassTransfer).toHaveBeenCalledWith(
      'mainnet',
      MIDEN_ACC,
      0,
      BURNER,
      '15',
      false,
      expect.any(AbortSignal)
    );
    expect(mockSpotSend).toHaveBeenCalledWith(
      'mainnet',
      MIDEN_ACC,
      0,
      BURNER,
      DEPOSIT_ADDR,
      'USDC:0x6d1e7cde53ba9467b783cb7c530ce054',
      '19',
      undefined,
      expect.any(AbortSignal)
    );
    expect(wd.transfer.direction).toBe('withdraw');
    expect(mockSubmitDeposit).not.toHaveBeenCalled();
    expect(savedRows).toHaveLength(2);
  });

  it('matches Spot USDC case-insensitively minus hold and rolls back moved margin if spotSend fails', async () => {
    const savedRows: IPerpsTransfer[] = [];
    const mockQuote = jest.fn<Promise<OneClickQuoteResponse>, unknown[]>(async () => ({
      correlationId: 'corr-hold',
      timestamp: '2026-12-07T00:00:00Z',
      signature: 'ed25519:sig',
      quoteRequest: {
        dry: false,
        swapType: 'EXACT_INPUT',
        slippageTolerance: 50,
        originAsset: 'nep141:hl-usdc.omft.near',
        depositType: 'ORIGIN_CHAIN',
        destinationAsset: 'nep141:miden-usdc.omft.near',
        amount: '25000000',
        refundTo: BURNER,
        refundType: 'ORIGIN_CHAIN',
        recipient: MIDEN_ACC,
        recipientType: 'DESTINATION_CHAIN',
        deadline: '2026-12-08T00:00:00Z'
      },
      quote: {
        amountIn: '25000000',
        amountInFormatted: '25',
        amountInUsd: '25',
        minAmountIn: '25000000',
        amountOut: '24900000',
        amountOutFormatted: '24.9',
        amountOutUsd: '24.9',
        minAmountOut: '24500000',
        depositAddress: DEPOSIT_ADDR,
        deadline: '2026-12-08T00:00:00Z',
        timeEstimate: 15
      }
    }));

    const mockUsdClassTransfer = jest.fn(async () => ({ status: 'ok' }));
    const mockSpotSend = jest.fn().mockRejectedValueOnce(new Error('Auth canceled'));

    const adapter = buildNearIntentsPerpsFundingAdapter({
      getConfig: () => perpsNearConfig,
      requestQuote: mockQuote as unknown as typeof import('lib/one-click/client').requestOneClickQuote,
      exchangeClient: {
        spotSend: mockSpotSend,
        usdClassTransfer: mockUsdClassTransfer
      } as unknown as PerpsExchangeClient,
      infoClient: {
        fetchSpotClearinghouseState: jest.fn(async () => ({
          balances: [{ coin: 'usdc', token: 0, total: '20', hold: '15' }]
        })),
        fetchClearinghouseState: jest.fn(async () => ({ withdrawable: '30' }))
      } as unknown as PerpsInfoClient,
      transferStore: {
        add: async row => {
          savedRows.push(row);
        },
        update: async (id, patch) => {
          const idx = savedRows.findIndex(r => r.id === id);
          if (idx >= 0) savedRows[idx] = { ...savedRows[idx]!, ...patch };
        }
      }
    });

    await expect(
      adapter.executeWithdraw({
        snapshot: makeSnapshot(),
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '25',
        slippageBps: 50
      })
    ).rejects.toThrow('Auth canceled');

    // Available Spot is 20 - 15 = 5, so deficit must be 20 (NOT 25 or 5), rolled back and failed when spotSend fails definitely.
    expect(mockUsdClassTransfer).toHaveBeenNthCalledWith(
      1,
      'mainnet',
      MIDEN_ACC,
      0,
      BURNER,
      '20',
      false,
      expect.any(AbortSignal)
    );
    expect(mockUsdClassTransfer).toHaveBeenNthCalledWith(2, 'mainnet', MIDEN_ACC, 0, BURNER, '20', true);
    expect(savedRows).toHaveLength(1);
    expect(savedRows[0]!.status).toBe('failed');

    // Even if rollback itself throws (e.g., Close-Only mode), preserve original spotSend error.
    mockUsdClassTransfer.mockClear();
    mockUsdClassTransfer
      .mockResolvedValueOnce({ status: 'ok' })
      .mockRejectedValueOnce(new Error('Close-Only blocks toPerp'));
    mockSpotSend.mockRejectedValueOnce(new Error('Wrong credential'));

    await expect(
      adapter.executeWithdraw({
        snapshot: makeSnapshot(),
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '25',
        slippageBps: 50
      })
    ).rejects.toThrow('Wrong credential');
    expect(mockUsdClassTransfer).toHaveBeenCalledTimes(2);
    expect(adapter.getMinWithdrawUsd?.(makeSnapshot())).toBe(2);
  });

  it('persists pending row before deposit/withdraw dispatch and leaves NETWORK/RATE_LIMITED failures pending', async () => {
    const savedRows: IPerpsTransfer[] = [];
    const events: string[] = [];
    let statusDuringMidenDispatch: string | undefined;
    let statusDuringSpotSend: string | undefined;
    let corr = 0;

    const mockQuote = jest.fn<Promise<OneClickQuoteResponse>, unknown[]>(async () => ({
      correlationId: `corr-${++corr}`,
      timestamp: '2026-12-07T00:00:00Z',
      signature: 'ed25519:sig',
      quoteRequest: {
        dry: false,
        swapType: 'EXACT_INPUT',
        slippageTolerance: 50,
        originAsset: 'nep141:miden-usdc.omft.near',
        depositType: 'ORIGIN_CHAIN',
        destinationAsset: 'nep141:hl-usdc.omft.near',
        amount: '25000000',
        refundTo: MIDEN_ACC,
        refundType: 'ORIGIN_CHAIN',
        recipient: BURNER,
        recipientType: 'DESTINATION_CHAIN',
        deadline: '2026-12-08T00:00:00Z'
      },
      quote: {
        amountIn: '25000000',
        amountInFormatted: '25',
        amountInUsd: '25',
        minAmountIn: '25000000',
        amountOut: '24900000',
        amountOutFormatted: '24.9',
        amountOutUsd: '24.9',
        minAmountOut: '24500000',
        depositAddress: DEPOSIT_ADDR,
        deadline: '2026-12-08T00:00:00Z',
        timeEstimate: 15
      }
    }));

    const initiateMidenDeposit = jest.fn(async () => {
      events.push('initiateMidenDeposit');
      statusDuringMidenDispatch = savedRows[savedRows.length - 1]?.status;
      return 'miden-tx-pending-test';
    });
    const mockUsdClassTransfer = jest.fn(async () => ({ status: 'ok' }));
    const mockSpotSend = jest.fn(async () => {
      events.push('spotSend');
      statusDuringSpotSend = savedRows[savedRows.length - 1]?.status;
      return { status: 'ok' };
    });

    const updateStore = jest.fn(async (id: string, patch: Partial<IPerpsTransfer>) => {
      events.push(`update:${patch.status ?? 'patch'}`);
      const idx = savedRows.findIndex(r => r.id === id);
      if (idx >= 0) savedRows[idx] = { ...savedRows[idx]!, ...patch };
    });
    const fetchSpotClearinghouseState = jest.fn(async () => ({
      balances: [{ coin: 'USDC', token: 0, total: '25', hold: '0' }]
    }));

    const adapter = buildNearIntentsPerpsFundingAdapter({
      getConfig: () => perpsNearConfig,
      requestQuote: mockQuote as unknown as typeof import('lib/one-click/client').requestOneClickQuote,
      initiateMidenDeposit:
        initiateMidenDeposit as unknown as typeof import('lib/one-click/tracking').initiateOneClickMidenDeposit,
      exchangeClient: {
        spotSend: mockSpotSend,
        usdClassTransfer: mockUsdClassTransfer
      } as unknown as PerpsExchangeClient,
      infoClient: {
        fetchSpotClearinghouseState
      } as unknown as PerpsInfoClient,
      transferStore: {
        add: async row => {
          events.push(`add:${row.status}`);
          savedRows.push({ ...row });
        },
        update: updateStore
      }
    });

    await adapter.executeDeposit({
      snapshot: makeSnapshot(),
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      burnerActivated: true,
      amountUsd: '25',
      slippageBps: 50
    });
    expect(statusDuringMidenDispatch).toBe('pending');
    expect(events.slice(0, 3)).toEqual(['add:pending', 'initiateMidenDeposit', 'update:submitted']);
    expect(savedRows[0]!.externalId).toBe('corr-1');
    expect(savedRows[0]!.depositAddress).toBe(DEPOSIT_ADDR);

    // Definite failure transitions pre-persisted pending deposit to failed.
    initiateMidenDeposit.mockRejectedValueOnce(new Error('Popup closed'));
    await expect(
      adapter.executeDeposit({
        snapshot: makeSnapshot(),
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        burnerActivated: true,
        amountUsd: '25',
        slippageBps: 50
      })
    ).rejects.toThrow('Popup closed');
    expect(savedRows[1]!.status).toBe('failed');

    // Withdraw: pending saved before spotSend; HTTP 429 RATE_LIMITED marks failed and rolls back deficit, while NETWORK preserves pending.
    await adapter.executeWithdraw({
      snapshot: makeSnapshot(),
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      amountUsd: '25',
      slippageBps: 50
    });
    expect(statusDuringSpotSend).toBe('pending');

    mockSpotSend.mockRejectedValueOnce(new PerpsError('RATE_LIMITED', 'perpsErrorRateLimited', '429', true));
    await expect(
      adapter.executeWithdraw({
        snapshot: makeSnapshot(),
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '25',
        slippageBps: 50
      })
    ).rejects.toThrow('429');
    expect(savedRows[3]!.status).toBe('failed');

    mockSpotSend.mockRejectedValueOnce(new PerpsError('NETWORK', 'perpsErrorNetwork', 'timeout', true));
    await expect(
      adapter.executeWithdraw({
        snapshot: makeSnapshot(),
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '25',
        slippageBps: 50
      })
    ).rejects.toThrow('timeout');
    expect(savedRows[4]!.status).toBe('pending');

    // Post-dispatch store.update failure leaves the pre-persisted pending row intact.
    updateStore.mockRejectedValueOnce(new Error('IndexedDB update failed'));
    await expect(
      adapter.executeDeposit({
        snapshot: makeSnapshot(),
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        burnerActivated: true,
        amountUsd: '25',
        slippageBps: 50
      })
    ).rejects.toThrow('IndexedDB update failed');
    expect(savedRows[5]!.status).toBe('pending');

    // Failure in deficit usdClassTransfer marks pre-persisted pending row failed without calling spotSend or rollback.
    fetchSpotClearinghouseState.mockResolvedValueOnce({
      balances: [{ coin: 'USDC', token: 0, total: '0', hold: '0' }]
    });
    mockUsdClassTransfer.mockRejectedValueOnce(new Error('Insufficient perp margin'));
    const spotSendCountBefore = mockSpotSend.mock.calls.length;
    await expect(
      adapter.executeWithdraw({
        snapshot: makeSnapshot(),
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '25',
        slippageBps: 50
      })
    ).rejects.toThrow('Insufficient perp margin');
    expect(savedRows[6]!.status).toBe('failed');
    expect(mockSpotSend).toHaveBeenCalledTimes(spotSendCountBefore);
  });

  it('aborts stalled NEAR Intents executeWithdraw on timeout before mutating store or calling spotSend and recovers pre-dispatch aborts', async () => {
    jest.useFakeTimers();
    try {
      let releaseSpotFetch!: () => void;
      const spotSignals: Array<AbortSignal | undefined> = [];
      const fetchSpotClearinghouseState = jest.fn((_addr: string, signal?: AbortSignal) => {
        spotSignals.push(signal);
        return new Promise<{ balances: Array<{ coin: string; token: number; total: string; hold: string }> }>(
          resolve => {
            releaseSpotFetch = () => resolve({ balances: [{ coin: 'USDC', token: 0, total: '50', hold: '0' }] });
          }
        );
      });
      const usdClassTransfer = jest.fn(async () => ({ status: 'ok' }));
      const spotSend = jest.fn(async () => ({ status: 'ok' }));
      const addStore = jest.fn(async () => {});
      const updateStore = jest.fn(async () => {});

      const adapter = buildNearIntentsPerpsFundingAdapter({
        getConfig: () => perpsNearConfig,
        requestQuote: jest.fn(async () => ({
          correlationId: 'corr-timeout',
          quote: { amountOutFormatted: '20', depositAddress: DEPOSIT_ADDR, timeEstimate: 10 }
        })) as never,
        fetchStatus: jest.fn(async () => ({ status: 'SUCCESS' })) as never,
        exchangeClient: { usdClassTransfer, spotSend } as unknown as PerpsExchangeClient,
        infoClient: { fetchSpotClearinghouseState } as unknown as PerpsInfoClient,
        transferStore: { add: addStore, update: updateStore }
      });

      const wdPromise = adapter.executeWithdraw({
        snapshot: makeSnapshot(),
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '20',
        slippageBps: 50,
        credential: 'pw'
      });
      await Promise.all([expect(wdPromise).rejects.toThrow(/timed out/i), jest.advanceTimersByTimeAsync(15_050)]);
      expect(spotSignals[0]?.aborted).toBe(true);
      releaseSpotFetch();
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(addStore).not.toHaveBeenCalled();
      expect(usdClassTransfer).not.toHaveBeenCalled();
      expect(spotSend).not.toHaveBeenCalled();

      // Interactive credential === undefined withdrawal gives 90s lock window for biometric verifyProtector.
      let releaseInteractiveSpotSend!: () => void;
      const interactiveRows: IPerpsTransfer[] = [];
      const interactiveAdapter = buildNearIntentsPerpsFundingAdapter({
        getConfig: () => perpsNearConfig,
        requestQuote: jest.fn(async () => ({
          correlationId: 'corr-bio',
          quote: { amountOutFormatted: '20', depositAddress: DEPOSIT_ADDR, timeEstimate: 10 }
        })) as never,
        fetchStatus: jest.fn(async () => ({ status: 'SUCCESS' })) as never,
        exchangeClient: {
          usdClassTransfer: jest.fn(async () => ({ status: 'ok' })),
          spotSend: jest.fn(
            () =>
              new Promise(resolve => {
                releaseInteractiveSpotSend = () => resolve({ status: 'ok' });
              })
          )
        } as unknown as PerpsExchangeClient,
        infoClient: {
          fetchSpotClearinghouseState: jest.fn(async () => ({
            balances: [{ coin: 'USDC', token: 0, total: '50', hold: '0' }]
          }))
        } as unknown as PerpsInfoClient,
        transferStore: {
          add: jest.fn(async row => {
            interactiveRows.push({ ...row });
          }),
          update: jest.fn(async (id, patch) => {
            const r = interactiveRows.find(x => x.id === id);
            if (r) Object.assign(r, patch);
          })
        }
      });

      const bioWd = interactiveAdapter.executeWithdraw({
        snapshot: makeSnapshot(),
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '20',
        slippageBps: 50
      });
      let bioRejected = false;
      void bioWd.catch(() => {
        bioRejected = true;
      });
      await jest.advanceTimersByTimeAsync(20_000);
      expect(bioRejected).toBe(false);
      releaseInteractiveSpotSend();
      await expect(bioWd).resolves.toMatchObject({ transfer: { status: 'submitted' } });

      // Pre-dispatch abort inside spotSend throws non-ambiguous UNKNOWN PerpsError -> rolls back Spot deficit and marks row failed.
      const rollbackRows: IPerpsTransfer[] = [];
      const rollbackUsdTransfer = jest.fn(async () => ({ status: 'ok' }));
      const preDispatchAbortAdapter = buildNearIntentsPerpsFundingAdapter({
        getConfig: () => perpsNearConfig,
        requestQuote: jest.fn(async () => ({
          correlationId: 'corr-pre-abort',
          quote: { amountOutFormatted: '20', depositAddress: DEPOSIT_ADDR, timeEstimate: 10 }
        })) as never,
        fetchStatus: jest.fn(async () => ({ status: 'SUCCESS' })) as never,
        exchangeClient: {
          usdClassTransfer: rollbackUsdTransfer,
          spotSend: jest.fn(async () => {
            throw new PerpsError('UNKNOWN', 'perpsErrorUnknown', 'Mutex aborted before POST', false);
          })
        } as unknown as PerpsExchangeClient,
        infoClient: {
          fetchSpotClearinghouseState: jest.fn(async () => ({
            balances: [{ coin: 'USDC', token: 0, total: '0', hold: '0' }]
          }))
        } as unknown as PerpsInfoClient,
        transferStore: {
          add: jest.fn(async row => {
            rollbackRows.push({ ...row });
          }),
          update: jest.fn(async (id, patch) => {
            const r = rollbackRows.find(x => x.id === id);
            if (r) Object.assign(r, patch);
          })
        }
      });

      await expect(
        preDispatchAbortAdapter.executeWithdraw({
          snapshot: makeSnapshot(),
          accountPublicKey: MIDEN_ACC,
          burnerIndex: 0,
          burnerAddress: BURNER,
          amountUsd: '20',
          slippageBps: 50,
          credential: 'pw'
        })
      ).rejects.toThrow('Mutex aborted before POST');
      expect(rollbackUsdTransfer).toHaveBeenNthCalledWith(
        1,
        'mainnet',
        MIDEN_ACC,
        0,
        BURNER,
        '20',
        false,
        expect.any(AbortSignal)
      );
      expect(rollbackUsdTransfer).toHaveBeenNthCalledWith(2, 'mainnet', MIDEN_ACC, 0, BURNER, '20', true);
      expect(rollbackRows[0]!.status).toBe('failed');

      // pollTransferStatus respects opts.signal before and after fetchStatus.
      const pollRow: IPerpsTransfer = {
        id: 'ni-poll-abort',
        accountId: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'deposit',
        rail: 'near-intents',
        status: 'submitted',
        amountUsd: '25',
        depositAddress: DEPOSIT_ADDR,
        createdAt: 1,
        updatedAt: 1
      };
      const fetchStatusSpy = jest.fn(async () => {
        midFlightAbort.abort('mid-poll cancel');
        return { status: 'SUCCESS' };
      });
      const pollAbortAdapter = buildNearIntentsPerpsFundingAdapter({
        getConfig: () => perpsNearConfig,
        requestQuote: jest.fn() as never,
        fetchStatus: fetchStatusSpy as never,
        exchangeClient: {} as PerpsExchangeClient,
        infoClient: {} as PerpsInfoClient,
        transferStore: { add: jest.fn(), update: jest.fn() }
      });
      const prePollAbort = new AbortController();
      prePollAbort.abort('pre-poll cancel');
      await expect(
        pollAbortAdapter.pollTransferStatus(pollRow, makeSnapshot(), { signal: prePollAbort.signal })
      ).rejects.toThrow('pre-poll cancel');
      expect(fetchStatusSpy).not.toHaveBeenCalled();

      const midFlightAbort = new AbortController();
      await expect(
        pollAbortAdapter.pollTransferStatus(pollRow, makeSnapshot(), { signal: midFlightAbort.signal })
      ).rejects.toThrow('mid-poll cancel');
      expect(fetchStatusSpy).toHaveBeenCalledTimes(1);
      expect(fetchStatusSpy).toHaveBeenCalledWith(
        perpsNearConfig,
        DEPOSIT_ADDR,
        undefined,
        undefined,
        undefined,
        midFlightAbort.signal
      );

      // Malformed non-EVM withdrawal depositAddress fails closed before persisting a transfer row.
      const badAddrStore = { add: jest.fn(), update: jest.fn() };
      const badAddrAdapter = buildNearIntentsPerpsFundingAdapter({
        getConfig: () => perpsNearConfig,
        requestQuote: jest.fn(async () => ({
          correlationId: 'corr-bad-addr',
          quote: {
            depositAddress: 'not-an-evm-address',
            amountOutFormatted: '9.5'
          }
        })) as never,
        exchangeClient: {} as PerpsExchangeClient,
        infoClient: {} as PerpsInfoClient,
        transferStore: badAddrStore
      });
      await expect(
        badAddrAdapter.executeWithdraw({
          snapshot: makeSnapshot(),
          accountPublicKey: MIDEN_ACC,
          burnerIndex: 0,
          burnerAddress: BURNER,
          amountUsd: '10',
          slippageBps: 50,
          credential: 'pw'
        })
      ).rejects.toThrow('1Click quote missing HyperCore depositAddress');
      expect(badAddrStore.add).not.toHaveBeenCalled();

      // Expired poll treats numeric `{ status: 404 }` errors identically to expired 404 messages.
      let nowMs = 100_000;
      const expiredCore = buildNearIntentsAdapterCore<IPerpsTransfer>({
        label: 'Perps',
        idPrefix: 'perps-ni',
        mutexPrefix: 'perps-spot',
        activationFeeUsd: 1,
        minWithdrawUsd: 2,
        withdrawStrategy: 'perp-first',
        getConfig: () => perpsNearConfig,
        fetchStatus: jest.fn(async () => {
          throw Object.assign(new Error('Not present'), { status: 404 });
        }) as never,
        transferStore: { add: jest.fn(), update: jest.fn() },
        markFailedBestEffort: jest.fn(),
        getNow: () => nowMs,
        formatDecimal: v => String(v),
        getNetwork: () => 'mainnet',
        venue: {
          fetchSpotClearinghouseState: jest.fn(),
          usdClassTransfer: jest.fn(),
          spotSend: jest.fn()
        }
      });
      nowMs = 100_000 + 20 * 60_000 + 1;
      await expect(
        expiredCore.pollTransferStatus(
          {
            burnerAddress: BURNER,
            direction: 'deposit',
            depositAddress: DEPOSIT_ADDR,
            amountUsd: '25',
            status: 'submitted',
            createdAt: 100_000
          },
          makeSnapshot()
        )
      ).resolves.toEqual({
        status: 'failed',
        errorMessage: '1Click deposit quote was not found after expiry'
      });

      // Production Perps adapter expires PENDING_DEPOSIT and 404 past quote deadline + grace while keeping earlier status intact.
      let adapterNowMs = 100_000;
      const adapterFetchStatus = jest.fn(async () => ({ status: 'PENDING_DEPOSIT' }));
      const prodExpiryAdapter = buildNearIntentsPerpsFundingAdapter({
        getConfig: () => perpsNearConfig,
        fetchStatus: adapterFetchStatus as never,
        exchangeClient: {} as PerpsExchangeClient,
        infoClient: {} as PerpsInfoClient,
        transferStore: { add: jest.fn(), update: jest.fn() },
        getNow: () => adapterNowMs
      });
      const expiryRow: IPerpsTransfer = {
        id: 'ni-expiry-poll',
        accountId: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        direction: 'deposit',
        rail: 'near-intents',
        status: 'submitted',
        midenTxId: 'miden-tx-expiry',
        amountUsd: '25',
        depositAddress: DEPOSIT_ADDR,
        createdAt: 100_000,
        updatedAt: 100_000
      };
      await expect(prodExpiryAdapter.pollTransferStatus(expiryRow, makeSnapshot())).resolves.toEqual({
        status: 'submitted',
        txHash: undefined,
        errorMessage: undefined
      });

      adapterNowMs = 100_000 + 20 * 60_000 + 1;
      await expect(prodExpiryAdapter.pollTransferStatus(expiryRow, makeSnapshot())).resolves.toEqual({
        status: 'failed',
        txHash: undefined,
        errorMessage: '1Click deposit quote expired before deposit was received'
      });

      adapterFetchStatus.mockRejectedValueOnce(Object.assign(new Error('HTTP 404 Not Found'), { status: 404 }));
      await expect(prodExpiryAdapter.pollTransferStatus(expiryRow, makeSnapshot())).resolves.toEqual({
        status: 'failed',
        errorMessage: '1Click deposit quote was not found after expiry'
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not promote unconfirmed pending withdrawals on PENDING_DEPOSIT and settles via Hyperliquid spotTransfer or negative timeout', async () => {
    let nowMs = 1_700_000_000_000;
    const savedRows: IPerpsTransfer[] = [];
    const snap = makeSnapshot();
    const fetchStatus = jest.fn(
      async () =>
        ({
          status: 'PENDING_DEPOSIT',
          quoteResponse: {
            quoteRequest: { deadline: new Date(nowMs + 10 * 60_000).toISOString() },
            quote: { deadline: new Date(nowMs + 10 * 60_000).toISOString() }
          }
        }) as unknown as OneClickStatusResponse
    );
    const fetchUserNonFundingLedgerUpdates = jest.fn(async () => []);
    const adapter = buildNearIntentsPerpsFundingAdapter({
      getConfig: () => perpsNearConfig,
      requestQuote: jest.fn(async () => ({
        correlationId: 'corr-pending-wd',
        quote: {
          amountOutFormatted: '19.9',
          depositAddress: DEPOSIT_ADDR,
          deadline: new Date(nowMs + 10 * 60_000).toISOString(),
          timeEstimate: 15
        }
      })) as never,
      fetchStatus: fetchStatus as never,
      getNow: () => nowMs,
      exchangeClient: {
        usdClassTransfer: jest.fn(async () => ({ status: 'ok' })),
        spotSend: jest.fn(async () => {
          throw new PerpsError('NETWORK', 'perpsErrorNetwork', 'socket timeout', true);
        })
      } as unknown as PerpsExchangeClient,
      infoClient: {
        fetchSpotClearinghouseState: jest.fn(async () => ({
          balances: [{ coin: 'USDC', token: 0, total: '20', hold: '0' }]
        })),
        fetchUserNonFundingLedgerUpdates
      } as unknown as PerpsInfoClient,
      transferStore: {
        add: async row => {
          savedRows.push({ ...row });
        },
        update: async (id, patch) => {
          const idx = savedRows.findIndex(r => r.id === id);
          if (idx >= 0) savedRows[idx] = { ...savedRows[idx]!, ...patch };
        }
      }
    });

    await expect(
      adapter.executeWithdraw({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '20',
        slippageBps: 50
      })
    ).rejects.toThrow('socket timeout');

    const pendingRow = savedRows[0]!;
    expect(pendingRow.status).toBe('pending');

    nowMs = pendingRow.createdAt + 30_000;
    const earlyPoll = await adapter.pollTransferStatus(pendingRow, snap);
    expect(earlyPoll.status).toBe('pending');

    fetchUserNonFundingLedgerUpdates.mockResolvedValueOnce([
      {
        time: pendingRow.createdAt,
        hash: '0xspotconfirm',
        delta: {
          type: 'spotTransfer',
          user: BURNER,
          destination: DEPOSIT_ADDR,
          token: 'USDC',
          amount: '20.0'
        }
      } as never
    ]);
    const confirmedPoll = await adapter.pollTransferStatus(pendingRow, snap);
    expect(confirmedPoll.status).toBe('submitted');

    nowMs = pendingRow.createdAt + 125_000;
    const negativePoll = await adapter.pollTransferStatus(pendingRow, snap);
    expect(negativePoll.status).toBe('failed');
  });

  it('expires submitted NEAR Intents transfers stalled in PENDING_DEPOSIT, INCOMPLETE_DEPOSIT, or KNOWN_DEPOSIT_TX past deadline and grace', async () => {
    let nowMs = 1_700_000_000_000;
    const snap = makeSnapshot();
    const quoteIsoDeadline = new Date(nowMs + 10 * 60_000).toISOString();
    let providerStatus: 'PENDING_DEPOSIT' | 'INCOMPLETE_DEPOSIT' | 'KNOWN_DEPOSIT_TX' = 'PENDING_DEPOSIT';

    const adapter = buildNearIntentsPerpsFundingAdapter({
      getConfig: () => perpsNearConfig,
      requestQuote: jest.fn() as never,
      fetchStatus: jest.fn(
        async () =>
          ({
            status: providerStatus,
            quoteResponse: {
              quoteRequest: { deadline: quoteIsoDeadline },
              quote: { deadline: quoteIsoDeadline }
            }
          }) as unknown as OneClickStatusResponse
      ) as never,
      getNow: () => nowMs,
      exchangeClient: {} as PerpsExchangeClient,
      infoClient: {} as PerpsInfoClient,
      transferStore: { add: jest.fn(), update: jest.fn() }
    });

    const submittedRow: IPerpsTransfer = {
      id: 'ni-stale-submitted',
      accountId: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'near-intents',
      status: 'submitted',
      amountUsd: '25',
      depositAddress: DEPOSIT_ADDR,
      createdAt: nowMs,
      updatedAt: nowMs
    };

    nowMs = submittedRow.createdAt + 25 * 60_000;
    const expiredPending = await adapter.pollTransferStatus(submittedRow, snap);
    expect(expiredPending.status).toBe('failed');

    providerStatus = 'INCOMPLETE_DEPOSIT';
    const expiredIncomplete = await adapter.pollTransferStatus(submittedRow, snap);
    expect(expiredIncomplete.status).toBe('failed');

    providerStatus = 'KNOWN_DEPOSIT_TX';
    nowMs = submittedRow.createdAt + 75 * 60_000;
    const expiredKnown = await adapter.pollTransferStatus(submittedRow, snap);
    expect(expiredKnown.status).toBe('failed');
  });

  it('persists minimum finite quoteDeadline in executeDeposit and executeWithdraw with fallback', async () => {
    let nowMs = 1_700_000_000_000;
    const savedRows: IPerpsTransfer[] = [];
    const requestQuote = jest.fn<Promise<OneClickQuoteResponse>, unknown[]>();
    const adapter = buildNearIntentsPerpsFundingAdapter({
      getConfig: () => perpsNearConfig,
      requestQuote: requestQuote as never,
      initiateMidenDeposit: jest.fn(async () => 'miden-tx-dl') as never,
      getNow: () => nowMs,
      exchangeClient: {
        usdClassTransfer: jest.fn(async () => ({ status: 'ok' })),
        spotSend: jest.fn(async () => ({ status: 'ok' }))
      } as unknown as PerpsExchangeClient,
      infoClient: {
        fetchSpotClearinghouseState: jest.fn(async () => ({
          balances: [{ coin: 'USDC', token: 0, total: '50', hold: '0' }]
        }))
      } as unknown as PerpsInfoClient,
      transferStore: {
        add: async row => {
          savedRows.push({ ...row });
        },
        update: async (id, patch) => {
          const idx = savedRows.findIndex(r => r.id === id);
          if (idx >= 0) savedRows[idx] = { ...savedRows[idx]!, ...patch };
        }
      }
    });

    const earlierQuoteDeadlineMs = nowMs + 4 * 60_000;
    const laterReqDeadlineMs = nowMs + 8 * 60_000;
    requestQuote.mockResolvedValueOnce({
      correlationId: 'corr-dep-min',
      timestamp: '2026-12-07T00:00:00Z',
      signature: 'sig',
      quoteRequest: { deadline: new Date(laterReqDeadlineMs).toISOString() },
      quote: {
        amountOutFormatted: '24.9',
        depositAddress: DEPOSIT_ADDR,
        deadline: new Date(earlierQuoteDeadlineMs).toISOString(),
        timeEstimate: 10
      }
    } as unknown as OneClickQuoteResponse);

    const dep = await adapter.executeDeposit({
      snapshot: makeSnapshot(),
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      burnerActivated: true,
      amountUsd: '25',
      slippageBps: 50
    });
    expect(requestQuote).toHaveBeenCalledWith(
      perpsNearConfig,
      expect.objectContaining({ deadline: new Date(nowMs + 10 * 60_000).toISOString() }),
      false
    );
    expect(dep.transfer.quoteDeadline).toBe(earlierQuoteDeadlineMs);

    nowMs += 5_000;
    requestQuote.mockResolvedValueOnce({
      correlationId: 'corr-wd-fallback',
      timestamp: '2026-12-07T00:00:00Z',
      signature: 'sig',
      quoteRequest: { deadline: 'unavailable' },
      quote: {
        amountOutFormatted: '19.9',
        depositAddress: DEPOSIT_ADDR,
        timeEstimate: 10
      }
    } as unknown as OneClickQuoteResponse);

    const wd = await adapter.executeWithdraw({
      snapshot: makeSnapshot(),
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      amountUsd: '20',
      slippageBps: 50
    });
    expect(wd.transfer.quoteDeadline).toBe(nowMs + 10 * 60_000);
  });

  it('rejects a withdrawal quote with no deposit address before moving money or recording a transfer', async () => {
    const requestQuote = jest.fn<Promise<OneClickQuoteResponse>, unknown[]>().mockResolvedValue({
      correlationId: 'corr-missing-address',
      timestamp: '2026-12-07T00:00:00Z',
      signature: 'sig',
      quoteRequest: {},
      quote: { amountOutFormatted: '19' }
    } as unknown as OneClickQuoteResponse);
    const spotSend = jest.fn();
    const fetchSpotClearinghouseState = jest.fn();
    const add = jest.fn();
    const adapter = buildNearIntentsPerpsFundingAdapter({
      getConfig: () => perpsNearConfig,
      requestQuote,
      getNow: () => 1_700_000_000_000,
      exchangeClient: { spotSend } as unknown as PerpsExchangeClient,
      infoClient: { fetchSpotClearinghouseState } as unknown as PerpsInfoClient,
      transferStore: { add, update: jest.fn() }
    });

    await expect(
      adapter.executeWithdraw({
        snapshot: makeSnapshot(),
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '20',
        slippageBps: 50
      })
    ).rejects.toThrow('1Click quote missing HyperCore depositAddress');
    expect(fetchSpotClearinghouseState).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
    expect(spotSend).not.toHaveBeenCalled();
  });

  it('preserves submitted transfer status when its funding configuration is unavailable', async () => {
    const fetchStatus = jest.fn();
    const adapter = buildNearIntentsPerpsFundingAdapter({
      getConfig: () => null,
      fetchStatus,
      exchangeClient: {} as PerpsExchangeClient,
      infoClient: {} as PerpsInfoClient,
      transferStore: { add: jest.fn(), update: jest.fn() }
    });

    await expect(
      adapter.pollTransferStatus(
        {
          id: 'submitted-deposit',
          accountId: MIDEN_ACC,
          burnerIndex: 0,
          burnerAddress: BURNER,
          direction: 'deposit',
          rail: 'near-intents',
          status: 'submitted',
          amountUsd: '25',
          depositAddress: DEPOSIT_ADDR,
          createdAt: 1,
          updatedAt: 1
        },
        makeSnapshot()
      )
    ).resolves.toEqual({ status: 'submitted' });
    expect(fetchStatus).not.toHaveBeenCalled();
  });

  it('handles missing depositAddress, Hyperliquid spotTransfer matching, ledger fallback, and AbortError', async () => {
    let nowMs = 1_700_000_000_000;
    const snap = makeSnapshot();
    const fetchUserNonFundingLedgerUpdates = jest.fn(async () => []);
    const fetchStatus = jest.fn(async () => ({ status: 'PENDING_DEPOSIT' }) as unknown as OneClickStatusResponse);

    const adapter = buildNearIntentsPerpsFundingAdapter({
      getConfig: () => perpsNearConfig,
      requestQuote: jest.fn() as never,
      fetchStatus: fetchStatus as never,
      getNow: () => nowMs,
      exchangeClient: {} as PerpsExchangeClient,
      infoClient: { fetchUserNonFundingLedgerUpdates } as unknown as PerpsInfoClient,
      transferStore: { add: jest.fn(), update: jest.fn() }
    });

    const noAddrWd: IPerpsTransfer = {
      id: 'no-addr-wd',
      accountId: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'withdraw',
      rail: 'near-intents',
      status: 'pending',
      amountUsd: '20',
      createdAt: nowMs,
      updatedAt: nowMs
    };
    const noAddrDep: IPerpsTransfer = {
      ...noAddrWd,
      id: 'no-addr-dep',
      direction: 'deposit'
    };

    expect(await adapter.pollTransferStatus(noAddrWd, snap)).toEqual({ status: 'pending' });
    nowMs += 600_000;
    expect(await adapter.pollTransferStatus(noAddrWd, snap)).toEqual({
      status: 'failed',
      errorMessage: 'Pending withdrawal timed out without Hyperliquid confirmation'
    });
    expect(await adapter.pollTransferStatus(noAddrDep, snap)).toEqual({
      status: 'failed',
      errorMessage: 'Pending deposit timed out without Miden burn submission'
    });
    expect(await adapter.pollTransferStatus({ ...noAddrWd, status: 'restored' }, snap)).toEqual({ status: 'restored' });

    nowMs = 1_700_000_000_000;
    const pendingWd: IPerpsTransfer = {
      ...noAddrWd,
      id: 'pending-wd-ledger',
      depositAddress: DEPOSIT_ADDR,
      createdAt: nowMs,
      updatedAt: nowMs
    };

    // Non-matching ledger entries (wrong time, type, token, amount, destination, user) do not confirm.
    fetchUserNonFundingLedgerUpdates.mockResolvedValueOnce([
      {
        time: nowMs - 6_000,
        hash: '0x1',
        delta: { type: 'spotTransfer', user: BURNER, destination: DEPOSIT_ADDR, token: 'USDC', amount: '20' }
      },
      {
        time: nowMs,
        hash: '0x2',
        delta: { type: 'withdraw', user: BURNER, destination: DEPOSIT_ADDR, token: 'USDC', amount: '20' }
      },
      {
        time: nowMs,
        hash: '0x3',
        delta: { type: 'spotTransfer', user: BURNER, destination: DEPOSIT_ADDR, token: 'USDC2', amount: '20' }
      },
      {
        time: nowMs,
        hash: '0xmissing-amount',
        delta: { type: 'spotTransfer', user: BURNER, destination: DEPOSIT_ADDR, token: 'USDC' }
      },
      {
        time: nowMs,
        hash: '0x4',
        delta: { type: 'spotTransfer', user: BURNER, destination: DEPOSIT_ADDR, token: 'USDC', amount: 'NaN' }
      },
      {
        time: nowMs,
        hash: '0x5',
        delta: { type: 'spotTransfer', user: BURNER, destination: DEPOSIT_ADDR, token: 'USDC', amount: '18' }
      },
      {
        time: nowMs,
        hash: '0x6',
        delta: {
          type: 'spotTransfer',
          user: BURNER,
          destination: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          token: 'USDC',
          amount: '20'
        }
      },
      {
        time: nowMs,
        hash: '0x7',
        delta: {
          type: 'spotTransfer',
          user: '0x2222222222222222222222222222222222222222',
          destination: DEPOSIT_ADDR,
          token: 'USDC',
          amount: '20'
        }
      }
    ] as never);
    nowMs = pendingWd.createdAt + 10_000;
    expect(await adapter.pollTransferStatus(pendingWd, snap)).toEqual({ status: 'pending' });
    expect(fetchStatus).not.toHaveBeenCalled();

    // Token with USDC:<id>, negative/decimal string amount, and omitted user matches spotTransfer.
    fetchUserNonFundingLedgerUpdates.mockResolvedValueOnce([
      {
        time: pendingWd.createdAt - 1_000,
        hash: '0xmatch',
        delta: {
          type: 'spotTransfer',
          destination: DEPOSIT_ADDR.toUpperCase(),
          token: 'usdc:0x6d1e7cde53ba9467b783cb7c530ce054',
          amount: '-20.00'
        }
      } as never
    ]);
    expect(await adapter.pollTransferStatus(pendingWd, snap)).toEqual({ status: 'submitted' });
    expect(fetchStatus).not.toHaveBeenCalled();

    // AbortError from ledger lookup is rethrown rather than falling through to 1Click.
    fetchUserNonFundingLedgerUpdates.mockRejectedValueOnce(new DOMException('Aborted', 'AbortError'));
    await expect(adapter.pollTransferStatus(pendingWd, snap)).rejects.toThrow('Aborted');
    expect(fetchStatus).not.toHaveBeenCalled();

    // Transient ledger error falls through to 1Click: never promotes PENDING_DEPOSIT, recovers SUCCESS, fails past 600s TTL.
    fetchUserNonFundingLedgerUpdates.mockRejectedValueOnce(new Error('HL 502'));
    expect(await adapter.pollTransferStatus(pendingWd, snap)).toEqual({
      status: 'pending',
      txHash: undefined,
      errorMessage: undefined
    });
    expect(fetchStatus).toHaveBeenCalledTimes(1);

    fetchUserNonFundingLedgerUpdates.mockRejectedValueOnce(new Error('HL 502'));
    fetchStatus.mockResolvedValueOnce({
      status: 'SUCCESS',
      swapDetails: { destinationChainTxHashes: [{ hash: '0xmiden-done' }] }
    } as unknown as OneClickStatusResponse);
    expect(await adapter.pollTransferStatus(pendingWd, snap)).toEqual({
      status: 'completed',
      txHash: '0xmiden-done',
      errorMessage: undefined
    });

    nowMs = pendingWd.createdAt + 600_000;
    fetchUserNonFundingLedgerUpdates.mockRejectedValueOnce(new Error('HL 502'));
    expect(await adapter.pollTransferStatus(pendingWd, snap)).toEqual({
      status: 'failed',
      errorMessage: 'Pending withdrawal timed out without Hyperliquid confirmation'
    });
  });

  it('enforces bounded expiry, 404/non-404 error handling, pending deposit non-promotion, and status mappings', async () => {
    let nowMs = 1_700_000_000_000;
    const snap = makeSnapshot();
    const fetchStatus = jest.fn();
    const adapter = buildNearIntentsPerpsFundingAdapter({
      getConfig: () => perpsNearConfig,
      requestQuote: jest.fn() as never,
      fetchStatus: fetchStatus as never,
      getNow: () => nowMs,
      exchangeClient: {} as PerpsExchangeClient,
      infoClient: {} as PerpsInfoClient,
      transferStore: { add: jest.fn(), update: jest.fn() }
    });

    const pendingDepositNoTx: IPerpsTransfer = {
      id: 'pending-dep-no-tx',
      accountId: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'near-intents',
      status: 'pending',
      amountUsd: '25',
      depositAddress: DEPOSIT_ADDR,
      quoteDeadline: nowMs + 10 * 60_000,
      createdAt: nowMs,
      updatedAt: nowMs
    };

    // Pending deposit without midenTxId stays pending on PENDING_DEPOSIT/INCOMPLETE_DEPOSIT before TTL, then fails at 600s.
    fetchStatus.mockResolvedValueOnce({ status: 'PENDING_DEPOSIT' });
    expect(await adapter.pollTransferStatus(pendingDepositNoTx, snap)).toEqual({
      status: 'pending',
      txHash: undefined,
      errorMessage: undefined
    });
    nowMs = pendingDepositNoTx.createdAt + 600_000;
    fetchStatus.mockResolvedValueOnce({ status: 'INCOMPLETE_DEPOSIT' });
    expect(await adapter.pollTransferStatus(pendingDepositNoTx, snap)).toEqual({
      status: 'failed',
      errorMessage: 'Pending deposit timed out without Miden burn submission'
    });

    // Pending deposit WITH midenTxId waits until quoteDeadline + grace (not 600s unconfirmed TTL).
    const pendingDepositWithTx: IPerpsTransfer = {
      ...pendingDepositNoTx,
      id: 'pending-dep-with-tx',
      midenTxId: 'miden-tx-1'
    };
    fetchStatus.mockResolvedValueOnce({ status: 'PENDING_DEPOSIT' });
    expect(await adapter.pollTransferStatus(pendingDepositWithTx, snap)).toEqual({
      status: 'pending',
      txHash: undefined,
      errorMessage: undefined
    });
    nowMs = pendingDepositWithTx.quoteDeadline! + 10 * 60_000 + 1;
    fetchStatus.mockResolvedValueOnce({ status: 'PENDING_DEPOSIT' });
    expect(await adapter.pollTransferStatus(pendingDepositWithTx, snap)).toEqual({
      status: 'failed',
      txHash: undefined,
      errorMessage: '1Click deposit quote expired before deposit was received'
    });
    fetchStatus.mockResolvedValueOnce({ status: 'INCOMPLETE_DEPOSIT' });
    expect(await adapter.pollTransferStatus(pendingDepositWithTx, snap)).toEqual({
      status: 'failed',
      txHash: undefined,
      errorMessage: '1Click deposit remained incomplete past quote deadline'
    });

    // Restored rows are never promoted on KNOWN_DEPOSIT_TX before expiry.
    nowMs = pendingDepositNoTx.createdAt + 30_000;
    fetchStatus.mockResolvedValueOnce({ status: 'KNOWN_DEPOSIT_TX' });
    expect(await adapter.pollTransferStatus({ ...pendingDepositNoTx, status: 'restored' }, snap)).toEqual({
      status: 'restored',
      txHash: undefined,
      errorMessage: undefined
    });

    fetchStatus.mockResolvedValueOnce({ status: 'KNOWN_DEPOSIT_TX' });
    expect(await adapter.pollTransferStatus({ ...pendingDepositNoTx, quoteDeadline: Number.NaN }, snap)).toEqual({
      status: 'submitted',
      txHash: undefined,
      errorMessage: undefined
    });

    // Unrecognized status preserves row.status before expiry and fails past deadline + SUBMITTED_UNARRIVED_TTL_MS.
    const submittedRow: IPerpsTransfer = { ...pendingDepositWithTx, status: 'submitted' };
    fetchStatus.mockResolvedValueOnce({ status: 'UNKNOWN_FUTURE_STATUS' });
    expect(await adapter.pollTransferStatus(submittedRow, snap)).toEqual({
      status: 'submitted',
      txHash: undefined,
      errorMessage: undefined
    });
    nowMs = submittedRow.createdAt + 3_600_000;
    fetchStatus.mockResolvedValueOnce({ status: 'UNKNOWN_FUTURE_STATUS' });
    expect(await adapter.pollTransferStatus(submittedRow, snap)).toEqual({
      status: 'failed',
      txHash: undefined,
      errorMessage: '1Click transfer stalled with unrecognized status past expiry'
    });

    // OneClickHttpError(404): stays non-terminal early, fails after expiry or unconfirmed TTL.
    nowMs = pendingDepositNoTx.createdAt + 30_000;
    fetchStatus.mockRejectedValueOnce(new OneClickHttpError(404));
    expect(await adapter.pollTransferStatus(pendingDepositNoTx, snap)).toEqual({ status: 'pending' });

    nowMs = pendingDepositNoTx.createdAt + 600_000;
    fetchStatus.mockRejectedValueOnce(new OneClickHttpError(404));
    expect(await adapter.pollTransferStatus(pendingDepositNoTx, snap)).toEqual({
      status: 'failed',
      errorMessage: '1Click deposit quote was not found after expiry'
    });

    nowMs = submittedRow.quoteDeadline! + 10 * 60_000 + 1;
    fetchStatus.mockRejectedValueOnce(new OneClickHttpError(404));
    expect(await adapter.pollTransferStatus(submittedRow, snap)).toEqual({
      status: 'failed',
      errorMessage: '1Click deposit quote was not found after expiry'
    });

    // Non-404 errors: pending withdraw past 600s TTL fails, otherwise rethrows; AbortError always rethrows.
    const pendingWd: IPerpsTransfer = { ...pendingDepositNoTx, id: 'pending-wd-err', direction: 'withdraw' };
    nowMs = pendingWd.createdAt + 30_000;
    fetchStatus.mockRejectedValueOnce(new OneClickHttpError(500));
    await expect(adapter.pollTransferStatus(pendingWd, snap)).rejects.toThrow('1Click request failed (500)');

    nowMs = pendingWd.createdAt + 600_000;
    fetchStatus.mockRejectedValueOnce(new OneClickHttpError(500));
    expect(await adapter.pollTransferStatus(pendingWd, snap)).toEqual({
      status: 'failed',
      errorMessage: 'Pending withdrawal timed out without Hyperliquid confirmation'
    });

    fetchStatus.mockRejectedValueOnce(new DOMException('Aborted', 'AbortError'));
    await expect(adapter.pollTransferStatus(pendingWd, snap)).rejects.toThrow('Aborted');

    // Explicit terminal & settling mappings.
    fetchStatus.mockResolvedValueOnce({
      status: 'PROCESSING',
      swapDetails: { destinationChainTxHashes: [{ hash: '0xproc' }] }
    });
    expect(await adapter.pollTransferStatus(submittedRow, snap)).toEqual({
      status: 'settling',
      txHash: '0xproc',
      errorMessage: undefined
    });
    fetchStatus.mockResolvedValueOnce({
      status: 'REFUNDED',
      swapDetails: { destinationChainTxHashes: [], refundReason: 'Slippage exceeded' }
    });
    expect(await adapter.pollTransferStatus(submittedRow, snap)).toEqual({
      status: 'refunded',
      txHash: undefined,
      errorMessage: 'Slippage exceeded'
    });
    fetchStatus.mockResolvedValueOnce({ status: 'FAILED', swapDetails: {} });
    expect(await adapter.pollTransferStatus(submittedRow, snap)).toEqual({
      status: 'failed',
      txHash: undefined,
      errorMessage: '1Click transfer failed'
    });
  });

  it('fails a NaN deposit quote deadline at the created-at window plus grace', async () => {
    const createdAt = 1_700_000_000_000;
    let nowMs = createdAt + 20 * 60_000;
    const adapter = buildNearIntentsPerpsFundingAdapter({
      getConfig: () => perpsNearConfig,
      requestQuote: jest.fn(),
      fetchStatus: jest.fn(async () => ({ status: 'PENDING_DEPOSIT' }) as OneClickStatusResponse),
      getNow: () => nowMs,
      exchangeClient: {} as PerpsExchangeClient,
      infoClient: {} as PerpsInfoClient,
      transferStore: { add: jest.fn(), update: jest.fn() }
    });
    const row: IPerpsTransfer = {
      id: 'nan-deadline-dep',
      accountId: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      direction: 'deposit',
      rail: 'near-intents',
      status: 'pending',
      amountUsd: '25',
      midenTxId: 'miden-tx-nan',
      depositAddress: DEPOSIT_ADDR,
      quoteDeadline: Number.NaN,
      createdAt,
      updatedAt: createdAt + 30_000
    };
    const snap = makeSnapshot();

    expect(await adapter.pollTransferStatus(row, snap)).toEqual({
      status: 'pending',
      txHash: undefined,
      errorMessage: undefined
    });

    nowMs += 1;
    expect(await adapter.pollTransferStatus(row, snap)).toEqual({
      status: 'failed',
      txHash: undefined,
      errorMessage: '1Click deposit quote expired before deposit was received'
    });
  });

  it('wakes Miden transaction processor only after deposit is marked submitted and swallows wake failures', async () => {
    const events: string[] = [];
    const wakeTransactionProcessor = jest.fn(async () => {
      events.push('wakeTransactionProcessor');
    });
    const initiateMidenDeposit = jest.fn(async () => {
      events.push('initiateMidenDeposit');
      return 'miden-tx-wake-1';
    });
    const savedRows: IPerpsTransfer[] = [];

    const makeQuote = () =>
      ({
        correlationId: 'corr-wake',
        timestamp: '2026-12-07T00:00:00Z',
        signature: 'ed25519:sig',
        quoteRequest: {
          dry: false,
          swapType: 'EXACT_INPUT',
          slippageTolerance: 50,
          originAsset: 'nep141:miden-usdc.omft.near',
          depositType: 'ORIGIN_CHAIN',
          destinationAsset: 'nep141:hl-usdc.omft.near',
          amount: '25000000',
          refundTo: MIDEN_ACC,
          refundType: 'ORIGIN_CHAIN',
          recipient: BURNER,
          recipientType: 'DESTINATION_CHAIN',
          deadline: '2026-12-08T00:00:00Z'
        },
        quote: {
          amountIn: '25000000',
          amountInFormatted: '25',
          amountInUsd: '25',
          minAmountIn: '25000000',
          amountOut: '24900000',
          amountOutFormatted: '24.9',
          amountOutUsd: '24.9',
          minAmountOut: '24500000',
          depositAddress: DEPOSIT_ADDR,
          deadline: '2026-12-08T00:00:00Z',
          timeEstimate: 15
        }
      }) as OneClickQuoteResponse;

    const requestQuote = jest.fn(async () => makeQuote());
    const adapter = buildNearIntentsPerpsFundingAdapter({
      getConfig: () => perpsNearConfig,
      requestQuote: requestQuote as unknown as typeof import('lib/one-click/client').requestOneClickQuote,
      initiateMidenDeposit:
        initiateMidenDeposit as unknown as typeof import('lib/one-click/tracking').initiateOneClickMidenDeposit,
      wakeTransactionProcessor,
      exchangeClient: {} as PerpsExchangeClient,
      infoClient: {} as PerpsInfoClient,
      transferStore: {
        add: async row => {
          events.push(`add:${row.status}`);
          savedRows.push({ ...row });
        },
        update: async (id, patch) => {
          events.push(`update:${patch.status ?? 'patch'}:${patch.midenTxId ?? ''}`);
          const idx = savedRows.findIndex(r => r.id === id);
          if (idx >= 0) savedRows[idx] = { ...savedRows[idx]!, ...patch };
        }
      }
    });

    const ok = await adapter.executeDeposit({
      snapshot: makeSnapshot(),
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      burnerActivated: true,
      amountUsd: '25',
      slippageBps: 50
    });
    expect(ok.transfer.status).toBe('submitted');
    expect(events).toEqual([
      'add:pending',
      'initiateMidenDeposit',
      'update:submitted:miden-tx-wake-1',
      'wakeTransactionProcessor'
    ]);

    // Failure in initiateMidenDeposit must NOT wake the processor.
    wakeTransactionProcessor.mockClear();
    initiateMidenDeposit.mockRejectedValueOnce(new Error('queue failed'));
    await expect(
      adapter.executeDeposit({
        snapshot: makeSnapshot(),
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        burnerActivated: true,
        amountUsd: '25',
        slippageBps: 50
      })
    ).rejects.toThrow('queue failed');
    expect(wakeTransactionProcessor).not.toHaveBeenCalled();

    // Rejection in wakeTransactionProcessor must still resolve the submitted transfer.
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      wakeTransactionProcessor.mockRejectedValueOnce(new Error('wake failed'));
      const res = await adapter.executeDeposit({
        snapshot: makeSnapshot(),
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        burnerActivated: true,
        amountUsd: '25',
        slippageBps: 50
      });
      expect(res.transfer.status).toBe('submitted');
      expect(res.transfer.midenTxId).toBe('miden-tx-wake-1');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('reserves $1 HyperCore activation gas on unactivated NEAR Intents spotSend withdrawals and skips reserve for activated destinations', async () => {
    const savedRows: IPerpsTransfer[] = [];
    const fetchUserRole = jest.fn(async () => 'missing' as const);
    const usdClassTransfer = jest.fn(async () => ({ status: 'ok' }));
    const spotSend = jest.fn(async () => ({ status: 'ok' }));
    const fetchUserNonFundingLedgerUpdates = jest.fn(async () => []);
    const requestQuote = jest.fn(async (_cfg: unknown, req: { amount: string }, dry: boolean) => ({
      correlationId: dry ? 'corr-dry' : 'corr-live',
      timestamp: '2026-12-07T00:00:00Z',
      signature: 'sig',
      quoteRequest: { amount: req.amount, deadline: '2026-12-08T00:00:00Z' },
      quote: {
        amountOutFormatted: dry ? '5.374624' : '5.374624',
        depositAddress: DEPOSIT_ADDR,
        deadline: '2026-12-08T00:00:00Z',
        timeEstimate: 20
      }
    }));

    let config = perpsNearConfig;
    const adapter = buildNearIntentsPerpsFundingAdapter({
      getConfig: () => config,
      requestQuote: requestQuote as never,
      fetchStatus: jest.fn(async () => ({ status: 'PENDING_DEPOSIT' })) as never,
      getNow: () => 1_700_000_000_000,
      exchangeClient: { usdClassTransfer, spotSend } as unknown as PerpsExchangeClient,
      infoClient: {
        fetchSpotClearinghouseState: jest.fn(async () => ({ balances: [] })),
        fetchUserRole,
        fetchUserNonFundingLedgerUpdates
      } as unknown as PerpsInfoClient,
      transferStore: {
        add: async row => {
          savedRows.push({ ...row });
        },
        update: async (id, patch) => {
          const idx = savedRows.findIndex(r => r.id === id);
          if (idx >= 0) savedRows[idx] = { ...savedRows[idx]!, ...patch };
        }
      }
    });

    const snap = makeSnapshot();

    // 1. quoteWithdraw('6.60') quotes 1Click for 5.60 USDC (5600000 base units for 6-dec hyperAsset here) with $1 activationFeeUsd.
    const q = await adapter.quoteWithdraw({
      snapshot: snap,
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      amountUsd: '6.60',
      slippageBps: 50
    });
    expect(requestQuote).toHaveBeenNthCalledWith(
      1,
      perpsNearConfig,
      expect.objectContaining({ amount: '5600000' }),
      true
    );
    expect(q).toMatchObject({
      inputAmountUsd: '6.6',
      activationFeeUsd: '1',
      feeUsd: '1.225376',
      estimatedNetUsd: '5.374624'
    });

    // 2. Unactivated destination ('missing'): $0 Spot moves '6.6' Perp -> Spot and calls spotSend('5.6').
    const wdMissing = await adapter.executeWithdraw({
      snapshot: snap,
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      amountUsd: '6.60',
      slippageBps: 50
    });
    expect(fetchUserRole).toHaveBeenCalledWith(DEPOSIT_ADDR, expect.any(AbortSignal));
    expect(usdClassTransfer).toHaveBeenLastCalledWith(
      'mainnet',
      MIDEN_ACC,
      0,
      BURNER,
      '6.6',
      false,
      expect.any(AbortSignal)
    );
    expect(spotSend).toHaveBeenLastCalledWith(
      'mainnet',
      MIDEN_ACC,
      0,
      BURNER,
      DEPOSIT_ADDR,
      'USDC:0x6d1e7cde53ba9467b783cb7c530ce054',
      '5.6',
      undefined,
      expect.any(AbortSignal)
    );
    expect(wdMissing.transfer.amountUsd).toBe('6.6');

    // Rolls back '6.6' cleanly if spotSend rejects definitively.
    spotSend.mockRejectedValueOnce(new Error('HL rejected'));
    await expect(
      adapter.executeWithdraw({
        snapshot: snap,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '6.60',
        slippageBps: 50
      })
    ).rejects.toThrow('HL rejected');
    expect(usdClassTransfer).toHaveBeenLastCalledWith('mainnet', MIDEN_ACC, 0, BURNER, '6.6', true);

    // 3. Activated destination ('user'): $0 Spot moves only '5.6' Perp -> Spot and calls spotSend('5.6').
    (fetchUserRole as jest.Mock).mockResolvedValueOnce('user');
    const wdUser = await adapter.executeWithdraw({
      snapshot: snap,
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      amountUsd: '6.60',
      slippageBps: 50
    });
    expect(usdClassTransfer).toHaveBeenLastCalledWith(
      'mainnet',
      MIDEN_ACC,
      0,
      BURNER,
      '5.6',
      false,
      expect.any(AbortSignal)
    );
    expect(spotSend).toHaveBeenLastCalledWith(
      'mainnet',
      MIDEN_ACC,
      0,
      BURNER,
      DEPOSIT_ADDR,
      'USDC:0x6d1e7cde53ba9467b783cb7c530ce054',
      '5.6',
      undefined,
      expect.any(AbortSignal)
    );
    expect(wdUser.transfer.amountUsd).toBe('5.6');

    config = { ...perpsNearConfig, spotUsdcTokenId: undefined };
    fetchUserRole.mockRejectedValueOnce(new Error('role endpoint is temporarily unavailable'));
    const testnet = makeSnapshot();
    if (testnet.config?.perps) testnet.config.perps.isTestnet = true;
    await adapter.executeWithdraw({
      snapshot: testnet,
      accountPublicKey: MIDEN_ACC,
      burnerIndex: 0,
      burnerAddress: BURNER,
      amountUsd: '6.60',
      slippageBps: 50
    });
    expect(usdClassTransfer).toHaveBeenLastCalledWith(
      'testnet',
      MIDEN_ACC,
      0,
      BURNER,
      '6.6',
      false,
      expect.any(AbortSignal)
    );
    expect(spotSend).toHaveBeenLastCalledWith(
      'testnet',
      MIDEN_ACC,
      0,
      BURNER,
      DEPOSIT_ADDR,
      'USDC',
      '5.6',
      undefined,
      expect.any(AbortSignal)
    );

    const roleAbort = Object.assign(new Error('Role lookup cancelled'), { name: 'AbortError' });
    fetchUserRole.mockRejectedValueOnce(roleAbort);
    const priorClassTransfers = usdClassTransfer.mock.calls.length;
    const priorSpotSends = spotSend.mock.calls.length;
    await expect(
      adapter.executeWithdraw({
        snapshot: testnet,
        accountPublicKey: MIDEN_ACC,
        burnerIndex: 0,
        burnerAddress: BURNER,
        amountUsd: '6.60',
        slippageBps: 50
      })
    ).rejects.toBe(roleAbort);
    expect(usdClassTransfer).toHaveBeenCalledTimes(priorClassTransfers);
    expect(spotSend).toHaveBeenCalledTimes(priorSpotSends);

    // 4. Rejects amounts <= $1 with RangeError.
    for (const small of ['1', '0.5']) {
      await expect(
        adapter.quoteWithdraw({
          snapshot: snap,
          accountPublicKey: MIDEN_ACC,
          burnerIndex: 0,
          burnerAddress: BURNER,
          amountUsd: small,
          slippageBps: 50
        })
      ).rejects.toThrow(RangeError);
      await expect(
        adapter.executeWithdraw({
          snapshot: snap,
          accountPublicKey: MIDEN_ACC,
          burnerIndex: 0,
          burnerAddress: BURNER,
          amountUsd: small,
          slippageBps: 50
        })
      ).rejects.toThrow(RangeError);
    }

    // 5. Pending-withdraw ledger reconciliation matches spotTransfer amount '5.6' against pending row amountUsd '6.6'.
    fetchUserNonFundingLedgerUpdates.mockResolvedValueOnce([
      {
        time: 1_700_000_000_000,
        hash: '0xspot56',
        delta: {
          type: 'spotTransfer',
          user: BURNER,
          destination: DEPOSIT_ADDR,
          token: 'USDC:0x6d1e7cde53ba9467b783cb7c530ce054',
          amount: '5.6'
        }
      }
    ] as never);
    const pendingRow: IPerpsTransfer = {
      ...wdMissing.transfer,
      status: 'pending'
    };
    expect(await adapter.pollTransferStatus(pendingRow, snap)).toEqual({ status: 'submitted' });
  });
});
