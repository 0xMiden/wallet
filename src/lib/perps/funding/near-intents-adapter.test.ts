import type { Address } from 'viem';

import type { IPerpsTransfer } from 'lib/miden/db/types';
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
      '20',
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
      const expiredCore = buildNearIntentsAdapterCore<IPerpsTransfer, IPerpsTransfer['status']>({
        label: 'Perps',
        idPrefix: 'perps-ni',
        mutexPrefix: 'perps-spot',
        activationFeeUsd: 1,
        minWithdrawUsd: 2,
        withdrawStrategy: 'perp-first',
        quoteExpiryMs: 60_000,
        getConfig: () => perpsNearConfig,
        fetchStatus: jest.fn(async () => {
          throw Object.assign(new Error('Not present'), { status: 404 });
        }) as never,
        transferStore: { add: jest.fn(), update: jest.fn() },
        markFailedBestEffort: jest.fn(),
        getNow: () => nowMs,
        formatDecimal: v => String(v),
        getNetwork: () => 'mainnet',
        mapOneClickStatus: s => (s === 'SUCCESS' ? 'completed' : 'submitted'),
        venue: {
          fetchSpotClearinghouseState: jest.fn(),
          usdClassTransfer: jest.fn(),
          spotSend: jest.fn()
        }
      });
      nowMs = 200_000;
      await expect(
        expiredCore.pollTransferStatus(
          { depositAddress: DEPOSIT_ADDR, status: 'submitted', createdAt: 100_000 },
          makeSnapshot()
        )
      ).resolves.toEqual({
        status: 'failed',
        errorMessage: 'Transfer expired before deposit reached 1Click address'
      });

      // Production Perps adapter expires PENDING_DEPOSIT and 404 past the 20m quote window while keeping earlier PENDING_DEPOSIT submitted.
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
        status: 'pending',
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

      adapterNowMs = 100_000 + 20 * 60_000;
      await expect(prodExpiryAdapter.pollTransferStatus(expiryRow, makeSnapshot())).resolves.toEqual({
        status: 'failed',
        errorMessage: 'Transfer expired before deposit reached 1Click address'
      });

      adapterFetchStatus.mockRejectedValueOnce(Object.assign(new Error('HTTP 404 Not Found'), { status: 404 }));
      await expect(prodExpiryAdapter.pollTransferStatus(expiryRow, makeSnapshot())).resolves.toEqual({
        status: 'failed',
        errorMessage: 'Transfer expired before deposit reached 1Click address'
      });
    } finally {
      jest.useRealTimers();
    }
  });
});
