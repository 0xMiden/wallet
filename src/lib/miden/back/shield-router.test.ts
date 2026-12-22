/**
 * @jest-environment node
 */
import { encodeFunctionResult, erc20Abi, toHex, type Address, type Hex } from 'viem';
import browser from 'webextension-polyfill';

import { batchDigest } from 'lib/evm-relay/batch';
import { extensionBadgeArbiter } from 'lib/extension/badge-arbiter';
import { PublicError } from 'lib/miden/back/public-error';
import type { IShieldBurner } from 'lib/miden/db/types';
import * as platform from 'lib/platform';
import { isBurnerShieldEnabled } from 'lib/remote-config/values';
import { WalletMessageType } from 'lib/shared/types';
import type { ShieldTabStateSnapshot } from 'lib/shield/bridge-types';
import { SHIELD_CHAIN_METADATA } from 'lib/shield/constants';

import { ShieldBackRouter, handleShieldWalletRequest, shieldBackRouter } from './shield-router';

jest.mock('lib/platform', () => {
  const actual = jest.requireActual('lib/platform');
  return {
    ...actual,
    isMobile: jest.fn(() => false)
  };
});

jest.mock('lib/evm-relay/base-url', () => ({
  getRelayBaseUrl: () => 'https://relay.invalid'
}));

jest.mock('lib/remote-config/runtime', () => ({
  initBridgeConfig: jest.fn(async () => undefined),
  getBridgeConfigSnapshot: jest.fn(() => ({ config: null, status: 'ready', hydrated: true }))
}));

async function waitForPendingConfirm(router: ShieldBackRouter) {
  for (let i = 0; i < 200; i += 1) {
    const pending = router.getActiveTabState().pendingConfirm;
    if (pending) return pending;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  return null;
}

jest.mock('lib/remote-config/values', () => ({
  ...jest.requireActual('lib/remote-config/values'),
  isBurnerShieldEnabled: jest.fn(() => true),
  getRelayChain: jest.fn((chainId: number) => ({
    key: chainId === 42161 ? 'arbitrum' : 'base',
    chainId,
    executor: '0x00000000000000000000000000000000000000e1',
    calibur: {
      address: '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00',
      runtimeHash: `0x${'ab'.repeat(32)}`,
      domainName: 'Calibur',
      domainVersion: '1.0.0'
    },
    maxFeeMicroUsd: 50_000
  }))
}));

const BURNER_ADDR: Address = '0x1111111111111111111111111111111111111111';
const CALIBUR_SALT: Hex = '0x000000000000000000000000000000009b1d0af20d8c6d0a44e162d11f9b8f00';

function makeBurner(overrides: Partial<IShieldBurner> = {}): IShieldBurner {
  return {
    origin: 'https://app.uniswap.org',
    accountPublicKey: 'pk-1',
    siteIndex: 0,
    epoch: 0,
    retry: 0,
    address: BURNER_ADDR,
    mode: 'sticky',
    chainId: 8453,
    dirtyApprovals: false,
    activeApprovals: [],
    createdAt: 1_800_000_000_000,
    lastActiveAt: 1_800_000_000_000,
    ...overrides
  };
}

function makePort(tabId: number | null, frameId = 0) {
  return {
    sender: {
      tab: tabId === null ? undefined : { id: tabId },
      frameId
    }
  } as any;
}

describe('ShieldBackRouter', () => {
  beforeEach(() => {
    extensionBadgeArbiter.resetForTests();
  });

  it('routes tab-active and read-only RPCs on fast-path without triggering confirmation or touching subframes', async () => {
    const broadcasts: ShieldTabStateSnapshot[] = [];
    const router = new ShieldBackRouter({
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      listBurners: async () => [],
      readRpc: async (_chainId, method) => (method === 'eth_blockNumber' ? '0x1234' : null),
      broadcastState: snap => broadcasts.push(snap)
    });

    // Subframe tab-active is ignored cleanly.
    expect(
      await router.handlePageRequest(
        'https://ads.example.com',
        { __shield: true, kind: 'tab-active', title: 'Ad' },
        makePort(9, 2)
      )
    ).toEqual({ __shield: true, ignored: 'subframe' });

    // Top-frame tab-active updates active snapshot & Private Zone badge.
    await router.handlePageRequest(
      'https://app.uniswap.org',
      { __shield: true, kind: 'tab-active', title: 'Uniswap' },
      makePort(9, 0)
    );
    expect(router.getActiveTabState()).toMatchObject({
      tabId: 9,
      origin: 'https://app.uniswap.org',
      title: 'Uniswap',
      zone: 'private'
    });
    expect(extensionBadgeArbiter.getActiveZone()).toBe('private');

    // Read-only RPC works without prompting or changing zone.
    const block = await router.handlePageRequest(
      'https://app.uniswap.org',
      { __shield: true, kind: 'rpc', method: 'eth_blockNumber' },
      makePort(9, 0)
    );
    expect(block).toEqual({ result: '0x1234' });
  });

  it('connects at 0ms, transitions tab to Public Zone, pushes live events, and supports inline Side Panel confirmation', async () => {
    const tabMessages: any[] = [];
    const fallbackOpens: string[] = [];
    let burner = makeBurner();

    const router = new ShieldBackRouter({
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      getOrCreateBurner: async (_pk, _orig, chainId, mode) => {
        burner = makeBurner({ chainId, ...(mode ? { mode } : {}) });
        return burner;
      },
      updateBurner: async (_pk, _orig, patch) => {
        burner = { ...burner, ...patch };
        return burner;
      },
      listBurners: async () => [],
      signPersonalMessage: async () => ({
        signature: `0x${'ab'.repeat(65)}`,
        erc1271Signature: `0x${'ab'.repeat(65)}`,
        address: BURNER_ADDR
      }),
      readRpc: async () => '0x0',
      sendTabMessage: async (tabId, env) => {
        tabMessages.push({ tabId, env });
      },
      openFallbackConfirmWindow: async id => {
        fallbackOpens.push(id);
      }
    });

    await router.handlePageRequest(
      'https://app.uniswap.org',
      { __shield: true, kind: 'tab-active', title: 'Uniswap' },
      makePort(15, 0)
    );

    const connRes = await router.handlePageRequest(
      'https://app.uniswap.org',
      { __shield: true, kind: 'rpc', method: 'eth_requestAccounts' },
      makePort(15, 0)
    );
    expect(connRes).toEqual({ result: [BURNER_ADDR] });
    expect(router.getActiveTabState().zone).toBe('public');
    expect(extensionBadgeArbiter.getActiveZone()).toBe('public');

    // When Side Panel is open, interactive confirm stays inline without calling windows.create!
    router.setSidePanelOpen(true);
    const signPromise = router.handlePageRequest(
      'https://app.uniswap.org',
      { __shield: true, kind: 'rpc', method: 'personal_sign', params: ['Sign in to Uniswap', BURNER_ADDR] },
      makePort(15, 0)
    );

    await new Promise(resolve => setTimeout(resolve, 10));
    const pending = router.getActiveTabState().pendingConfirm;
    expect(pending?.kind).toBe('personal_sign');
    expect(fallbackOpens).toEqual([]);

    expect(router.resolveConfirm(pending!.id, true)).toBe(true);
    expect(await signPromise).toEqual({ result: `0x${'ab'.repeat(65)}` });
    expect(router.getActiveTabState().pendingConfirm).toBeNull();

    // Switching chain from Side Panel notifies tab live.
    await router.switchChainFromPanel('pk-1', 'https://app.uniswap.org', 42161);
    expect(tabMessages.at(-1)).toEqual({
      tabId: 15,
      env: { __shieldEvent: true, event: 'chainChanged', args: ['0xa4b1'] }
    });
  });

  it('opens fallback confirm.html popup when Side Panel is closed', async () => {
    const fallbackOpens: string[] = [];
    const router = new ShieldBackRouter({
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      getOrCreateBurner: async () => makeBurner(),
      signPersonalMessage: async () => ({
        signature: `0x${'ab'.repeat(65)}`,
        erc1271Signature: `0x${'ab'.repeat(65)}`,
        address: BURNER_ADDR
      }),
      openFallbackConfirmWindow: async id => {
        fallbackOpens.push(id);
      }
    });

    router.setSidePanelOpen(false);
    await router.handlePageRequest(
      'https://app.uniswap.org',
      { __shield: true, kind: 'rpc', method: 'eth_requestAccounts' },
      makePort(22, 0)
    );
    const signPromise = router.handlePageRequest(
      'https://app.uniswap.org',
      { __shield: true, kind: 'rpc', method: 'personal_sign', params: ['Sign', BURNER_ADDR] },
      makePort(22, 0)
    );
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(fallbackOpens).toHaveLength(1);
    router.resolveConfirm(fallbackOpens[0]!, false);
    expect(await signPromise).toMatchObject({ error: { code: 4001 } });
  });

  it('pushes accountsChanged and snapshot updates on burner rotate and retire', async () => {
    const tabMessages: any[] = [];
    const broadcasts: ShieldTabStateSnapshot[] = [];
    const rotatedAddr: Address = '0x2222222222222222222222222222222222222222';
    const router = new ShieldBackRouter({
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      getOrCreateBurner: async () => makeBurner(),
      listBurners: async () => [],
      broadcastState: s => broadcasts.push(s),
      sendTabMessage: async (tabId, env) => {
        tabMessages.push({ tabId, env });
      }
    });

    await router.handlePageRequest(
      'https://app.uniswap.org',
      { __shield: true, kind: 'tab-active', title: 'Uniswap' },
      makePort(33, 0)
    );
    await router.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'sticky');

    const nextBurner = makeBurner({ epoch: 1, address: rotatedAddr, chainId: 42161 });
    router.onBurnerRotated('pk-1', 'https://app.uniswap.org', nextBurner);
    expect(router.getActiveTabState()).toMatchObject({
      zone: 'public',
      chainId: 42161,
      burner: expect.objectContaining({ address: rotatedAddr, epoch: 1 })
    });
    expect(tabMessages.at(-1)).toEqual({
      tabId: 33,
      env: { __shieldEvent: true, event: 'accountsChanged', args: [[rotatedAddr]] }
    });

    router.onBurnerRetired('pk-1', 'https://app.uniswap.org');
    expect(router.getActiveTabState()).toMatchObject({
      zone: 'private',
      burner: null
    });
    expect(tabMessages.at(-1)).toEqual({
      tabId: 33,
      env: { __shieldEvent: true, event: 'accountsChanged', args: [[]] }
    });
    expect(broadcasts.length).toBeGreaterThanOrEqual(3);
  });

  it('blocks unconnected signing RPCs and subframe RPCs with 4100', async () => {
    const router = new ShieldBackRouter({
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      getOrCreateBurner: async () => makeBurner(),
      listBurners: async () => []
    });

    await expect(
      router.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'rpc', method: 'personal_sign', params: ['Hi', BURNER_ADDR] },
        makePort(41, 0)
      )
    ).resolves.toMatchObject({ error: { code: 4100 } });

    await expect(
      router.handlePageRequest(
        'https://ads.example',
        { __shield: true, kind: 'rpc', method: 'eth_chainId' },
        makePort(41, 2)
      )
    ).resolves.toMatchObject({ error: { code: 4100 } });
  });

  it('auto-rotates One-Shot burners on disconnectTabFromPanel and onTabRemoved', async () => {
    const rotatedAddr: Address = '0x9999999999999999999999999999999999999999';
    const rotateBurner = jest.fn(async () => makeBurner({ mode: 'oneshot', epoch: 1, address: rotatedAddr }));
    const oneshot = makeBurner({ mode: 'oneshot' });
    const router = new ShieldBackRouter({
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      getOrCreateBurner: async () => oneshot,
      listBurners: async () => [oneshot],
      rotateBurner,
      readRpc: async () => '0x0'
    });

    await router.handlePageRequest(
      'https://app.uniswap.org',
      { __shield: true, kind: 'tab-active', title: 'Uniswap' },
      makePort(51, 0)
    );
    await router.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'oneshot');

    await router.disconnectTabFromPanel('https://app.uniswap.org');
    expect(rotateBurner).toHaveBeenCalledTimes(1);

    await router.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'oneshot');
    router.onTabRemoved(51);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(rotateBurner).toHaveBeenCalledTimes(2);
  });

  it('supports target slot signing in submitInternalBatch for retired and recovered:// burners', async () => {
    const recoveredAddr: Address = '0x7777777777777777777777777777777777777777';
    const previewAddresses = jest.fn(async () => [{ siteIndex: 2, epoch: 1, address: recoveredAddr }]);
    const signSlotEvmOp = jest.fn(async (_pk: string, _s: number, _e: number, _c: number, req: any) => {
      if (req.op === 'authorization') {
        return {
          op: 'authorization' as const,
          authorization: { chainId: 8453, address: '0x00', nonce: 0, r: '0x1', s: '0x2', yParity: 0 as const }
        };
      }
      return {
        op: 'batch' as const,
        digest: `0x${'aa'.repeat(32)}` as const,
        signature: `0x${'bb'.repeat(65)}` as const
      };
    });

    const jsonRes = (body: unknown) => {
      const text = JSON.stringify(body);
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => text,
        json: async () => body
      };
    };
    const origFetch = globalThis.fetch;
    (globalThis as any).fetch = jest.fn(async (url: string) => {
      if (String(url).includes('/account')) {
        return jsonRes({
          chainId: 8453,
          address: recoveredAddr,
          mode: 'sponsor',
          feeRecipient: null,
          executor: '0x00000000000000000000000000000000000000e1',
          needsAuthorization: false,
          authorizationNonce: 0,
          salt: '0x000000000000000000000000000000009b1d0af20d8c6d0a44e162d11f9b8f00',
          sequence: '0',
          feeTokens: [],
          allowedTargets: null,
          balances: [],
          relayerFunded: true
        });
      }
      if (String(url).includes('/simulate')) {
        return jsonRes({
          ok: true,
          gasEstimate: '50000',
          limitedSimulation: false,
          assetChanges: [],
          approvalChanges: []
        });
      }
      return jsonRes({});
    });

    try {
      const router = new ShieldBackRouter({
        isUnlocked: () => true,
        getActiveAccountPublicKey: () => 'pk-1',
        listBurners: async () => [],
        previewAddresses,
        signSlotEvmOp: signSlotEvmOp as any,
        readRpc: async () => '0x0'
      });

      await expect(
        router.submitInternalBatch(
          'pk-1',
          'recovered://site-2',
          8453,
          [{ to: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', value: '0', data: '0xdeadbeef' }],
          { siteIndex: 2, epoch: 1 }
        )
      ).rejects.toThrow('Signed digest mismatch');

      expect(previewAddresses).toHaveBeenCalledWith('pk-1', 2, 1, 1, 1);
      expect(signSlotEvmOp).toHaveBeenCalledWith('pk-1', 2, 1, 8453, expect.objectContaining({ op: 'batch' }));
    } finally {
      (globalThis as any).fetch = origFetch;
    }
  });

  it('tolerates decimals() revert and decodes bytes32 symbol() in confirmation metadata', async () => {
    const fallbackOpens: string[] = [];
    const mkrToken: Address = '0x9f8f72aa9304c8b593d555f12ef6589cc3a579a2';
    const router = new ShieldBackRouter({
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      getOrCreateBurner: async () => makeBurner(),
      listBurners: async () => [makeBurner()],
      openFallbackConfirmWindow: async id => {
        fallbackOpens.push(id);
      },
      readRpc: async (_cid, method, params: any) => {
        if (method === 'eth_call') {
          const callData = String(params?.[0]?.data ?? '').toLowerCase();
          if (callData.startsWith('0x313ce567')) throw new Error('decimals reverted');
          if (callData.startsWith('0x95d89b41')) {
            return `0x4d4b52${'00'.repeat(29)}`;
          }
          return '0x0';
        }
        return '0x0';
      }
    });

    const origFetch = globalThis.fetch;
    const okJson = (body: unknown) => {
      const text = JSON.stringify(body);
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => text,
        json: async () => body
      };
    };
    (globalThis as any).fetch = jest.fn(async (url: string) => {
      if (String(url).includes('/account')) {
        return okJson({
          chainId: 8453,
          address: BURNER_ADDR,
          mode: 'sponsor',
          feeRecipient: null,
          executor: '0x00000000000000000000000000000000000000e1',
          needsAuthorization: false,
          authorizationNonce: 0,
          salt: CALIBUR_SALT,
          sequence: '0',
          feeTokens: [],
          allowedTargets: null,
          balances: [],
          relayerFunded: true
        });
      }
      if (String(url).includes('/simulate')) {
        return okJson({
          ok: true,
          gasEstimate: '50000',
          limitedSimulation: false,
          assetChanges: [],
          approvalChanges: []
        });
      }
      return okJson({});
    });
    try {
      router.setSidePanelOpen(true);
      await router.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'rpc', method: 'eth_requestAccounts' },
        makePort(61, 0)
      );
      const approveCall: Hex = `0x095ea7b30000000000000000000000003333333333333333333333333333333333333333${'0'.repeat(63)}5`;
      const txPromise = router.handlePageRequest(
        'https://app.uniswap.org',
        {
          __shield: true,
          kind: 'rpc',
          method: 'eth_sendTransaction',
          params: [{ to: mkrToken, value: '0x0', data: approveCall }]
        },
        makePort(61, 0)
      );
      const pending = await waitForPendingConfirm(router);
      expect(pending?.detectedApprovals?.[0]?.tokenSymbol).toBe('MKR');
      expect(pending?.detectedApprovals?.[0]?.tokenDecimals).toBeUndefined();
      router.resolveConfirm(pending!.id, false);
      await expect(txPromise).resolves.toMatchObject({ error: { code: 4001 } });
    } finally {
      (globalThis as any).fetch = origFetch;
    }
  });

  it('isolates multiple mobile sessions by sessionId, updates mode cache, and emits page events on RPC connect/switch/revoke', async () => {
    const tabMessages: any[] = [];
    const rotatedAddr: Address = '0x8888888888888888888888888888888888888888';
    const bUni = makeBurner({ origin: 'https://app.uniswap.org', mode: 'sticky', chainId: 8453 });
    const bAave = makeBurner({
      origin: 'https://app.aave.com',
      siteIndex: 1,
      mode: 'sticky',
      chainId: 137,
      address: '0x2222222222222222222222222222222222222222'
    });
    const rotateBurner = jest.fn(async (_pk: string, origin: string) =>
      makeBurner({ origin, epoch: 1, mode: 'oneshot', address: rotatedAddr })
    );
    const router = new ShieldBackRouter({
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      getOrCreateBurner: async (_pk, origin) => (origin.includes('aave') ? bAave : bUni),
      updateBurner: async (_pk, origin, patch) => ({ ...(origin.includes('aave') ? bAave : bUni), ...patch }),
      rotateBurner,
      listBurners: async () => [bUni, bAave],
      sendTabMessage: async (tabId, env) => {
        tabMessages.push({ tabId, env });
      }
    });

    // Multi-session mobile WebView isolation
    await router.handlePageRequest(
      'https://app.uniswap.org',
      { __shield: true, kind: 'tab-active', title: 'Uni' },
      undefined,
      'sess-a'
    );
    await router.handlePageRequest(
      'https://app.uniswap.org',
      { __shield: true, kind: 'rpc', method: 'eth_requestAccounts' },
      undefined,
      'sess-a'
    );
    await router.handlePageRequest(
      'https://app.aave.com',
      { __shield: true, kind: 'tab-active', title: 'Aave' },
      undefined,
      'sess-b'
    );
    expect(router.getActiveTabState()).toMatchObject({ origin: 'https://app.aave.com', zone: 'private' });
    router.setActiveMobileSession('sess-a');
    expect(router.getActiveTabState()).toMatchObject({ origin: 'https://app.uniswap.org', zone: 'public' });

    // Extension tab events + One-Shot setModeFromPanel cache sync
    await router.handlePageRequest(
      'https://app.uniswap.org',
      { __shield: true, kind: 'tab-active', title: 'Uni Tab' },
      makePort(71, 0)
    );
    await router.handlePageRequest(
      'https://app.uniswap.org',
      { __shield: true, kind: 'rpc', method: 'eth_requestAccounts' },
      makePort(71, 0)
    );
    expect(tabMessages).toContainEqual({
      tabId: 71,
      env: { __shieldEvent: true, event: 'accountsChanged', args: [[BURNER_ADDR]] }
    });
    await router.handlePageRequest(
      'https://app.uniswap.org',
      { __shield: true, kind: 'rpc', method: 'wallet_switchEthereumChain', params: [{ chainId: '0xa4b1' }] },
      makePort(71, 0)
    );
    expect(tabMessages).toContainEqual({
      tabId: 71,
      env: { __shieldEvent: true, event: 'chainChanged', args: ['0xa4b1'] }
    });

    await router.setModeFromPanel('pk-1', 'https://app.uniswap.org', 'oneshot');
    await router.handlePageRequest(
      'https://app.uniswap.org',
      { __shield: true, kind: 'rpc', method: 'wallet_revokePermissions' },
      makePort(71, 0)
    );
    expect(tabMessages).toContainEqual({
      tabId: 71,
      env: { __shieldEvent: true, event: 'accountsChanged', args: [[]] }
    });
    expect(rotateBurner).toHaveBeenCalled();
  });

  it('rotates One-Shot on cold-start wallet_revokePermissions, resets on lock/account switch, resolves assetChange decimals, and closes mobile sessions', async () => {
    const rotateBurner = jest.fn(async (_pk: string, origin: string) =>
      makeBurner({ origin, epoch: 1, mode: 'oneshot', address: '0x9999999999999999999999999999999999999999' })
    );
    const oneshotBurner = makeBurner({ mode: 'oneshot', chainId: 8453 });
    const wbtcToken: Address = '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf';

    const router = new ShieldBackRouter({
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      getOrCreateBurner: async () => oneshotBurner,
      rotateBurner,
      updateBurner: async (_pk, _orig, patch) => ({ ...oneshotBurner, ...patch }),
      listBurners: async () => [oneshotBurner],
      readRpc: async (_cid, method, params: any) => {
        if (method === 'eth_call' && String(params?.[0]?.to).toLowerCase() === wbtcToken) {
          const data = String(params?.[0]?.data ?? '').toLowerCase();
          if (data.startsWith('0x313ce567'))
            return encodeFunctionResult({ abi: erc20Abi, functionName: 'decimals', result: 8 });
          if (data.startsWith('0x95d89b41'))
            return encodeFunctionResult({ abi: erc20Abi, functionName: 'symbol', result: 'cbBTC' });
        }
        return '0x0';
      }
    });

    // Simulate cold SW wake where connectedOrigins is persisted for pk-1, tabsById is empty, and dApp calls wallet_revokePermissions.
    await router.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'oneshot');
    (router as any).providers.clear();
    (router as any).tabsById.clear();
    await router.handlePageRequest(
      'https://app.uniswap.org',
      { __shield: true, kind: 'rpc', method: 'wallet_revokePermissions' },
      makePort(88, 0)
    );
    expect(rotateBurner).toHaveBeenCalledTimes(1);

    // Mobile session close rotates unshared One-Shot and removes session entry.
    await router.handlePageRequest(
      'https://app.uniswap.org',
      { __shield: true, kind: 'tab-active', title: 'Uni Mobile' },
      undefined,
      'mob-1'
    );
    await router.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'oneshot');
    router.onMobileSessionClosed('mob-1');
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(rotateBurner).toHaveBeenCalledTimes(2);
    expect(router.getActiveTabState().origin).toBeNull();

    // onBurnerUpdated syncs cached tab burner + assetChange decimals resolved on confirmation.
    const cleanBurner = makeBurner({ dirtyApprovals: false, activeApprovals: [] });
    await router.handlePageRequest(
      'https://app.uniswap.org',
      { __shield: true, kind: 'tab-active', title: 'Uni' },
      makePort(89, 0)
    );
    await router.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'sticky');
    router.onBurnerUpdated('pk-1', 'https://app.uniswap.org', cleanBurner);
    expect(router.getActiveTabState().burner?.dirtyApprovals).toBe(false);
    router.onTabRemoved(89);

    const origFetch = globalThis.fetch;
    const mkRes = (data: unknown) => {
      const body = JSON.stringify(data);
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => body,
        json: async () => data
      };
    };
    (globalThis as any).fetch = jest.fn(async (url: string) => {
      if (String(url).includes('/account')) {
        return mkRes({
          chainId: 8453,
          address: BURNER_ADDR,
          mode: 'sponsor',
          feeRecipient: null,
          executor: '0x00000000000000000000000000000000000000e1',
          needsAuthorization: false,
          authorizationNonce: 0,
          salt: CALIBUR_SALT,
          sequence: '0',
          feeTokens: [],
          allowedTargets: null,
          balances: [],
          relayerFunded: true
        });
      }
      if (String(url).includes('/simulate')) {
        return mkRes({
          ok: true,
          gasEstimate: '50000',
          limitedSimulation: false,
          assetChanges: [{ token: wbtcToken, amount: '100000', direction: 'in', tokenType: 'erc20' }],
          approvalChanges: []
        });
      }
      return mkRes({});
    });
    try {
      router.setSidePanelOpen(true);
      const txPromise = router.handlePageRequest(
        'https://app.uniswap.org',
        {
          __shield: true,
          kind: 'rpc',
          method: 'eth_sendTransaction',
          params: [{ to: wbtcToken, value: '0x0', data: '0x' }]
        },
        undefined,
        'mob-confirm'
      );
      const pending = await waitForPendingConfirm(router);
      const assetChange = pending?.simulation?.assetChanges[0];
      expect(assetChange).toMatchObject({ tokenSymbol: 'cbBTC', tokenDecimals: 8 });

      // resetSession rejects pending confirmations and clears active state cleanly.
      router.resetSession();
      await expect(txPromise).resolves.toMatchObject({ error: { code: 4001 } });
      expect(router.getActiveTabState().origin).toBeNull();
    } finally {
      (globalThis as any).fetch = origFetch;
    }
  });

  it('explicitly updates active burner mode and chainId when connectTabFromPanel specifies a different selection', async () => {
    let stored = makeBurner({ mode: 'sticky', chainId: 8453 });
    const updateBurner = jest.fn(async (_pk, _origin, patch) => {
      stored = { ...stored, ...patch };
      return stored;
    });
    const router = new ShieldBackRouter({
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      getOrCreateBurner: async () => stored,
      listBurners: async () => [stored],
      updateBurner
    });

    await router.handlePageRequest(
      'https://app.uniswap.org',
      { __shield: true, kind: 'tab-active', title: 'Uni' },
      makePort(80, 0)
    );
    const snap = await router.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 42161, 'oneshot');
    expect(updateBurner).toHaveBeenCalledWith('pk-1', 'https://app.uniswap.org', {
      mode: 'oneshot',
      chainId: 42161,
      expectedEpoch: 0,
      expectedAddress: BURNER_ADDR
    });
    expect(snap.chainId).toBe(42161);
    expect(snap.burner).toMatchObject({ mode: 'oneshot', chainId: 42161 });
  });

  it('forwards expected guards on signing calls, uses getBurner (override or listBurners fallback), and skips stale one-shot rotation', async () => {
    const testBurner = makeBurner({ epoch: 3, mode: 'oneshot', chainId: 8453 });
    let activeEpoch = 3;
    let accountSequence = '0';
    const caliburPin = {
      address: '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00' as Address,
      runtimeHash: `0x${'ab'.repeat(32)}` as Hex,
      domainName: 'Calibur',
      domainVersion: '1.0.0'
    };
    const executorAddr: Address = '0x00000000000000000000000000000000000000e1';
    const saltHex = CALIBUR_SALT;
    let lastDigest: Hex = `0x${'cc'.repeat(32)}`;
    const makeMockAccountJson = () => ({
      chainId: 8453,
      address: BURNER_ADDR,
      mode: 'sponsor',
      feeRecipient: null,
      executor: executorAddr,
      needsAuthorization: false,
      authorizationNonce: 0,
      salt: saltHex,
      sequence: accountSequence,
      feeTokens: [],
      allowedTargets: null,
      balances: [],
      relayerFunded: true
    });

    const getBurner = jest.fn(async () => ({ ...testBurner, epoch: activeEpoch }));
    const rotateBurner = jest.fn(async () =>
      makeBurner({ epoch: 4, mode: 'oneshot', address: '0x9999999999999999999999999999999999999999' })
    );
    const signPersonalMessage = jest.fn(async () => ({
      address: BURNER_ADDR,
      signature: `0x${'11'.repeat(65)}` as Hex,
      erc1271Signature: `0x${'ee'.repeat(65)}` as Hex
    }));
    const signTypedData = jest.fn(async () => ({
      address: BURNER_ADDR,
      signature: `0x${'22'.repeat(65)}` as Hex,
      erc1271Signature: `0x${'ff'.repeat(65)}` as Hex
    }));
    const signEvmOp = jest.fn(async (_pk: string, _orig: string, cid: number, req: any) => {
      const digest = batchDigest(
        caliburPin,
        {
          chainId: cid,
          evmAddress: BURNER_ADDR,
          executor: executorAddr,
          batchNonce: BigInt(req.batchNonce),
          salt: req.salt,
          deadline: BigInt(req.deadline)
        },
        req.calls.map((c: any) => ({ to: c.to, value: BigInt(c.value), data: c.data }))
      );
      lastDigest = digest;
      return {
        op: 'batch' as const,
        digest,
        signature: `0x${'33'.repeat(65)}` as Hex
      };
    });

    const jsonRes = (body: unknown) => {
      const text = JSON.stringify(body);
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => text,
        json: async () => body
      };
    };
    const origFetch = globalThis.fetch;
    (globalThis as any).fetch = jest.fn(async (url: string) => {
      if (String(url).includes('/account')) return jsonRes(makeMockAccountJson());
      if (String(url).includes('/simulate')) {
        return jsonRes({
          ok: true,
          gasEstimate: '50000',
          limitedSimulation: false,
          assetChanges: [],
          approvalChanges: []
        });
      }
      if (String(url).includes('/relay')) {
        return jsonRes({
          id: lastDigest,
          state: 'succeeded',
          txHash: `0x${'dd'.repeat(32)}`
        });
      }
      return jsonRes({});
    });

    try {
      // 1. Stale epoch in getBurner prevents duplicate post-settlement one-shot rotation.
      const router = new ShieldBackRouter({
        isUnlocked: () => true,
        getActiveAccountPublicKey: () => 'pk-1',
        getOrCreateBurner: async () => testBurner,
        getBurner,
        updateBurner: async (_pk, _orig, patch) => ({ ...testBurner, ...patch }),
        listBurners: async () => [testBurner],
        rotateBurner,
        signPersonalMessage,
        signTypedData,
        signEvmOp,
        readRpc: async () => '0x0'
      });
      router.setSidePanelOpen(true);
      await router.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'oneshot');

      const personalPromise = router.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'rpc', method: 'personal_sign', params: ['0x48656c6c6f', BURNER_ADDR] },
        makePort(91, 0)
      );
      const personalConfirm = await waitForPendingConfirm(router);
      expect(personalConfirm).not.toBeNull();
      router.resolveConfirm(personalConfirm!.id, true);
      await personalPromise;
      expect(signPersonalMessage).toHaveBeenCalledWith('pk-1', 'https://app.uniswap.org', '0x48656c6c6f', {
        expectedEpoch: 3,
        expectedAddress: BURNER_ADDR
      });

      const typedPromise = router.handlePageRequest(
        'https://app.uniswap.org',
        {
          __shield: true,
          kind: 'rpc',
          method: 'eth_signTypedData_v4',
          params: [
            BURNER_ADDR,
            JSON.stringify({
              domain: { name: 'App', chainId: 8453 },
              types: { EIP712Domain: [], Msg: [{ name: 'v', type: 'string' }] },
              primaryType: 'Msg',
              message: { v: 'ok' }
            })
          ]
        },
        makePort(91, 0)
      );
      const typedConfirm = await waitForPendingConfirm(router);
      expect(typedConfirm).not.toBeNull();
      router.resolveConfirm(typedConfirm!.id, true);
      await typedPromise;
      expect(signTypedData).toHaveBeenCalledWith('pk-1', 'https://app.uniswap.org', 8453, expect.anything(), {
        expectedEpoch: 3,
        expectedAddress: BURNER_ADDR
      });

      // Simulate concurrent rotation before settled tx finishes: rotateBurner must not run twice.
      const txPromise = router.handlePageRequest(
        'https://app.uniswap.org',
        {
          __shield: true,
          kind: 'rpc',
          method: 'eth_sendTransaction',
          params: [{ to: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', value: '0x0', data: '0xdeadbeef' }]
        },
        makePort(91, 0)
      );
      const txConfirm = await waitForPendingConfirm(router);
      expect(txConfirm).not.toBeNull();
      activeEpoch = 4;
      router.resolveConfirm(txConfirm!.id, true);
      await expect(txPromise).resolves.toMatchObject({ result: `0x${'dd'.repeat(32)}` });
      expect(signEvmOp).toHaveBeenCalledWith(
        'pk-1',
        'https://app.uniswap.org',
        8453,
        expect.objectContaining({ op: 'batch' }),
        { expectedEpoch: 3, expectedAddress: BURNER_ADDR }
      );
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(getBurner).toHaveBeenCalled();
      expect(rotateBurner).not.toHaveBeenCalled();

      // 2. When getBurner is omitted, listBurners fallback resolves active burner and settled oneshot rotates once.
      accountSequence = '1';
      const fallbackRouter = new ShieldBackRouter({
        isUnlocked: () => true,
        getActiveAccountPublicKey: () => 'pk-1',
        getOrCreateBurner: async () => testBurner,
        updateBurner: async (_pk, _orig, patch) => ({ ...testBurner, ...patch }),
        listBurners: async () => [testBurner],
        rotateBurner,
        signEvmOp,
        readRpc: async () => '0x0'
      });
      fallbackRouter.setSidePanelOpen(true);
      await fallbackRouter.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'tab-active', title: 'Uni' },
        makePort(92, 0)
      );
      await fallbackRouter.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'oneshot');
      const approveCall: Hex = `0x095ea7b30000000000000000000000003333333333333333333333333333333333333333${'0'.repeat(63)}5`;
      const fallbackTx = fallbackRouter.handlePageRequest(
        'https://app.uniswap.org',
        {
          __shield: true,
          kind: 'rpc',
          method: 'eth_sendTransaction',
          params: [{ to: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', value: '0x0', data: approveCall }]
        },
        makePort(92, 0)
      );
      const fallbackConfirm = await waitForPendingConfirm(fallbackRouter);
      expect(fallbackConfirm).not.toBeNull();
      fallbackRouter.resolveConfirm(fallbackConfirm!.id, true);
      await expect(fallbackTx).resolves.toMatchObject({ result: `0x${'dd'.repeat(32)}` });
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(rotateBurner).toHaveBeenCalledTimes(1);

      // 3. submitInternalBatch slotProvider passes getBurner + validates expectedEpoch/Address during approval batches.
      accountSequence = '2';
      const slotRouter = new ShieldBackRouter({
        isUnlocked: () => true,
        getActiveAccountPublicKey: () => 'pk-1',
        listBurners: async () => [],
        previewAddresses: async () => [{ siteIndex: 2, epoch: 1, address: BURNER_ADDR }],
        signSlotEvmOp: (async (_pk: string, _site: number, _ep: number, cid: number, req: any) =>
          signEvmOp('pk-1', 'recovered://site-2', cid, req)) as any,
        readRpc: async () => '0x0'
      });
      await expect(
        slotRouter.submitInternalBatch(
          'pk-1',
          'recovered://site-2',
          8453,
          [{ to: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', value: '0', data: approveCall }],
          { siteIndex: 2, epoch: 1 }
        )
      ).resolves.toMatchObject({ txHash: `0x${'dd'.repeat(32)}` });
    } finally {
      (globalThis as any).fetch = origFetch;
    }
  });

  it('C-shield-session-and-account-isolation (1): single-flight hydrates storage.session across concurrent wake requests', async () => {
    const sessStore: Record<string, unknown> = {
      shield_connected_origins_v1: ['pk-1::https://app.uniswap.org']
    };
    let resolveSessGet!: (v: Record<string, unknown>) => void;
    const deferredGet = new Promise<Record<string, unknown>>(r => {
      resolveSessGet = r;
    });
    (browser.storage as any).session = {
      get: jest.fn(() => deferredGet),
      set: jest.fn(async (items: Record<string, unknown>) => Object.assign(sessStore, items))
    };
    try {
      const router = new ShieldBackRouter({
        isUnlocked: () => true,
        getActiveAccountPublicKey: () => 'pk-1',
        listBurners: async () => [makeBurner()]
      });
      const p1 = router.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'rpc', method: 'eth_accounts' },
        makePort(101, 0)
      );
      const p2 = router.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'rpc', method: 'eth_accounts' },
        makePort(101, 0)
      );
      await Promise.resolve();
      await Promise.resolve();
      resolveSessGet({ ...sessStore });
      expect(await p1).toEqual({ result: [BURNER_ADDR] });
      expect(await p2).toEqual({ result: [BURNER_ADDR] });
    } finally {
      delete (browser.storage as any).session;
    }
  });

  it('C-shield-session-and-account-isolation (2): preserves cold storage.session across disconnect/connect, rotates oneshot, persists switchChain, and uses burner chainId for read RPC', async () => {
    const sessStore: Record<string, unknown> = {
      shield_connected_origins_v1: ['pk-1::https://app.uniswap.org', 'pk-1::https://other.example']
    };
    (browser.storage as any).session = {
      get: jest.fn(async () => ({ ...sessStore })),
      set: jest.fn(async (items: Record<string, unknown>) => Object.assign(sessStore, items))
    };
    try {
      const oneshot = makeBurner({ origin: 'https://app.uniswap.org', mode: 'oneshot', chainId: 42161 });
      const rotateBurner = jest.fn(async () => makeBurner({ epoch: 1, mode: 'oneshot', chainId: 42161 }));
      const updateBurner = jest.fn(async (_pk: string, _orig: string, patch: any) => ({ ...oneshot, ...patch }));
      const readRpc = jest.fn(async () => '0xabc');

      const coldReadRouter = new ShieldBackRouter({
        isUnlocked: () => true,
        getActiveAccountPublicKey: () => 'pk-1',
        listBurners: async () => [oneshot],
        updateBurner,
        readRpc
      });
      await coldReadRouter.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'rpc', method: 'eth_call', params: [{ to: BURNER_ADDR, data: '0x' }, 'latest'] },
        makePort(102, 0)
      );
      expect(readRpc).toHaveBeenLastCalledWith(42161, 'eth_call', expect.anything());

      await coldReadRouter.switchChainFromPanel('pk-1', 'https://app.uniswap.org', 8453);
      expect(updateBurner).toHaveBeenCalledWith(
        'pk-1',
        'https://app.uniswap.org',
        expect.objectContaining({ chainId: 8453 })
      );

      const coldDisconnectRouter = new ShieldBackRouter({
        isUnlocked: () => true,
        getActiveAccountPublicKey: () => 'pk-1',
        listBurners: async () => [oneshot],
        rotateBurner
      });
      await coldDisconnectRouter.disconnectTabFromPanel('https://app.uniswap.org');
      await new Promise(r => setTimeout(r, 10));
      expect(sessStore.shield_connected_origins_v1).toEqual(['pk-1::https://other.example']);
      expect(rotateBurner).toHaveBeenCalledWith('pk-1', 'https://app.uniswap.org', 42161);

      const thirdBurner = makeBurner({
        origin: 'https://third.example',
        address: '0x4444444444444444444444444444444444444444'
      });
      const coldConnectRouter = new ShieldBackRouter({
        isUnlocked: () => true,
        getActiveAccountPublicKey: () => 'pk-1',
        getOrCreateBurner: async () => thirdBurner,
        updateBurner: async (_pk, _orig, patch) => ({ ...thirdBurner, ...patch }),
        listBurners: async () => [thirdBurner]
      });
      await coldConnectRouter.connectTabFromPanel('pk-1', 'https://third.example', 8453, 'sticky');
      expect(sessStore.shield_connected_origins_v1).toEqual([
        'pk-1::https://other.example',
        'pk-1::https://third.example'
      ]);
    } finally {
      delete (browser.storage as any).session;
    }
  });

  it('C-shield-session-and-account-isolation (3): non-target submitInternalBatch isolates provider and keeps unconnected Private Zone eth_accounts empty', async () => {
    const caliburPin = {
      address: '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00' as Address,
      runtimeHash: `0x${'ab'.repeat(32)}` as Hex,
      domainName: 'Calibur',
      domainVersion: '1.0.0'
    };
    const executorAddr: Address = '0x00000000000000000000000000000000000000e1';
    let lastDigest: Hex = `0x${'cc'.repeat(32)}`;
    const batchRouter = new ShieldBackRouter({
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      listBurners: async () => [makeBurner({ origin: 'https://private.example', chainId: 8453 })],
      signEvmOp: async (_pk: string, _orig: string, cid: number, req: any) => {
        const digest = batchDigest(
          caliburPin,
          {
            chainId: cid,
            evmAddress: BURNER_ADDR,
            executor: executorAddr,
            batchNonce: BigInt(req.batchNonce),
            salt: req.salt,
            deadline: BigInt(req.deadline)
          },
          req.calls.map((c: any) => ({ to: c.to, value: BigInt(c.value), data: c.data }))
        );
        lastDigest = digest;
        return {
          op: 'batch' as const,
          digest,
          signature: `0x${'33'.repeat(65)}` as Hex
        };
      },
      readRpc: async () => '0x0'
    });
    const origFetch = globalThis.fetch;
    const mkRes = (data: unknown) => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify(data),
      json: async () => data
    });
    (globalThis as any).fetch = jest.fn(async (url: string) => {
      if (String(url).includes('/account')) {
        return mkRes({
          chainId: 8453,
          address: BURNER_ADDR,
          mode: 'sponsor',
          feeRecipient: null,
          executor: executorAddr,
          needsAuthorization: false,
          authorizationNonce: 0,
          salt: CALIBUR_SALT,
          sequence: '0',
          feeTokens: [],
          allowedTargets: null,
          balances: [],
          relayerFunded: true
        });
      }
      if (String(url).includes('/simulate')) {
        return mkRes({
          ok: true,
          gasEstimate: '50000',
          limitedSimulation: false,
          assetChanges: [],
          approvalChanges: []
        });
      }
      if (String(url).includes('/relay')) {
        return mkRes({
          id: lastDigest,
          state: 'succeeded',
          txHash: `0x${'dd'.repeat(32)}`
        });
      }
      return mkRes({});
    });
    try {
      await batchRouter.submitInternalBatch('pk-1', 'https://private.example', 8453, [
        { to: '0x3333333333333333333333333333333333333333', value: '0', data: '0x1234' }
      ]);
      expect(
        await batchRouter.handlePageRequest(
          'https://private.example',
          { __shield: true, kind: 'rpc', method: 'eth_accounts' },
          makePort(103, 0)
        )
      ).toEqual({ result: [] });

      // Connected tab on Ethereum (chainId 1) must not have its cached provider chain mutated by internal batch on 8453.
      const ethBurner = makeBurner({ origin: 'https://private.example', chainId: 1 });
      const liveBatchRouter = new ShieldBackRouter({
        isUnlocked: () => true,
        getActiveAccountPublicKey: () => 'pk-1',
        getOrCreateBurner: async () => ethBurner,
        updateBurner: async (_pk, _orig, patch) => ({ ...ethBurner, ...patch }),
        listBurners: async () => [ethBurner],
        signEvmOp: async (_pk: string, _orig: string, cid: number, req: any) => {
          const digest = batchDigest(
            caliburPin,
            {
              chainId: cid,
              evmAddress: BURNER_ADDR,
              executor: executorAddr,
              batchNonce: BigInt(req.batchNonce),
              salt: req.salt,
              deadline: BigInt(req.deadline)
            },
            req.calls.map((c: any) => ({ to: c.to, value: BigInt(c.value), data: c.data }))
          );
          lastDigest = digest;
          return {
            op: 'batch' as const,
            digest,
            signature: `0x${'33'.repeat(65)}` as Hex
          };
        },
        readRpc: async () => '0x0'
      });
      await liveBatchRouter.connectTabFromPanel('pk-1', 'https://private.example', 1, 'sticky');
      await liveBatchRouter.submitInternalBatch('pk-1', 'https://private.example', 8453, [
        { to: '0x4444444444444444444444444444444444444444', value: '0', data: '0x5678' }
      ]);
      expect(
        await liveBatchRouter.handlePageRequest(
          'https://private.example',
          { __shield: true, kind: 'rpc', method: 'eth_chainId' },
          makePort(105, 0)
        )
      ).toEqual({ result: '0x1' });
    } finally {
      (globalThis as any).fetch = origFetch;
    }
  });

  it('C-shield-session-and-account-isolation (4-5): isolates non-active/disconnected rotations and preserves tab origin on resetSession with accountsChanged', async () => {
    const tabMessages: any[] = [];
    const isoRouter = new ShieldBackRouter({
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      listBurners: async () => [],
      getOrCreateBurner: async () => makeBurner(),
      sendTabMessage: async (tabId, env) => {
        tabMessages.push({ tabId, env });
      }
    });
    await isoRouter.handlePageRequest(
      'https://app.uniswap.org',
      { __shield: true, kind: 'tab-active', title: 'Uni' },
      makePort(104, 0)
    );
    await Promise.resolve(isoRouter.onBurnerRotated('pk-1', 'https://app.uniswap.org', makeBurner({ epoch: 2 })));
    expect(isoRouter.getActiveTabState().zone).toBe('private');

    await isoRouter.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'sticky');
    await Promise.resolve(
      isoRouter.onBurnerRotated('pk-2', 'https://app.uniswap.org', makeBurner({ accountPublicKey: 'pk-2', epoch: 9 }))
    );
    await Promise.resolve(
      isoRouter.onBurnerUpdated(
        'pk-2',
        'https://app.uniswap.org',
        makeBurner({ accountPublicKey: 'pk-2', chainId: 10 })
      )
    );
    expect(isoRouter.getActiveTabState().burner?.accountPublicKey).toBe('pk-1');
    expect(isoRouter.getActiveTabState().chainId).toBe(8453);

    isoRouter.resetSession();
    expect(isoRouter.getActiveTabState().origin).toBe('https://app.uniswap.org');
    expect(isoRouter.getActiveTabState().zone).toBe('private');
    expect(tabMessages.at(-1)).toEqual({
      tabId: 104,
      env: { __shieldEvent: true, event: 'accountsChanged', args: [[]] }
    });
  });

  it('C-shield-session-and-account-isolation (deltas & strict gating): replays pre-hydration resetSession and gates panel/retire/tab-remove to active unlocked account and Public Zone', async () => {
    const sessStore: Record<string, unknown> = {
      shield_connected_origins_v1: ['pk-1::https://app.uniswap.org']
    };
    let resolveSessGet!: (v: Record<string, unknown>) => void;
    const deferredGet = new Promise<Record<string, unknown>>(r => {
      resolveSessGet = r;
    });
    (browser.storage as any).session = {
      get: jest.fn(() => deferredGet),
      set: jest.fn(async (items: Record<string, unknown>) => Object.assign(sessStore, items))
    };
    try {
      const router = new ShieldBackRouter({
        isUnlocked: () => true,
        getActiveAccountPublicKey: () => 'pk-1',
        listBurners: async () => [makeBurner()]
      });
      const pendingReq = router.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'rpc', method: 'eth_accounts' },
        makePort(110, 0)
      );
      await Promise.resolve();
      router.resetSession();
      resolveSessGet({ shield_connected_origins_v1: ['pk-1::https://app.uniswap.org'] });
      expect(await pendingReq).toEqual({
        error: { code: 4100, message: 'Burner Shield session reset or disabled' }
      });
      expect(sessStore.shield_connected_origins_v1).toEqual([]);
    } finally {
      delete (browser.storage as any).session;
    }

    const tabMessages: any[] = [];
    const rotateBurner = jest.fn(async () => makeBurner({ epoch: 2, mode: 'oneshot' }));
    let activePk: string | null = 'pk-1';
    const gatedRouter = new ShieldBackRouter({
      isUnlocked: () => activePk !== null,
      getActiveAccountPublicKey: () => activePk,
      getOrCreateBurner: async () => makeBurner({ mode: 'oneshot' }),
      updateBurner: async (_pk, _orig, patch) => makeBurner({ ...patch }),
      listBurners: async () => [],
      rotateBurner,
      sendTabMessage: async (tabId, env) => {
        tabMessages.push({ tabId, env });
      }
    });

    await gatedRouter.handlePageRequest(
      'https://app.uniswap.org',
      { __shield: true, kind: 'tab-active', title: 'Uni' },
      makePort(111, 0)
    );
    await expect(gatedRouter.connectTabFromPanel('pk-2', 'https://app.uniswap.org', 8453, 'sticky')).rejects.toThrow();
    await expect(gatedRouter.switchChainFromPanel('pk-2', 'https://app.uniswap.org', 42161)).rejects.toThrow();
    await expect(gatedRouter.setModeFromPanel('pk-2', 'https://app.uniswap.org', 'oneshot')).rejects.toThrow();

    await gatedRouter.setModeFromPanel('pk-1', 'https://app.uniswap.org', 'oneshot');
    expect(gatedRouter.getActiveTabState().burner).toBeNull();

    await gatedRouter.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'oneshot');
    const msgCountBeforeRetire = tabMessages.length;
    await Promise.resolve(gatedRouter.onBurnerRetired('pk-2', 'https://app.uniswap.org'));
    expect(gatedRouter.getActiveTabState().zone).toBe('public');
    expect(tabMessages).toHaveLength(msgCountBeforeRetire);

    activePk = 'pk-2';
    gatedRouter.onTabRemoved(111);
    await new Promise(r => setTimeout(r, 10));
    expect(rotateBurner).not.toHaveBeenCalled();
  });

  it('C-shield-session-and-account-isolation (cold switchChain and lifecycle)', async () => {
    const sessStore: Record<string, unknown> = {
      shield_connected_origins_v1: ['pk-1::https://app.uniswap.org']
    };
    (browser.storage as any).session = {
      get: jest.fn(async () => ({ ...sessStore })),
      set: jest.fn(async (items: Record<string, unknown>) => Object.assign(sessStore, items))
    };
    try {
      const connectedBurner = makeBurner({ origin: 'https://app.uniswap.org', chainId: 42161 });
      const updateBurner = jest.fn(async (_pk, _orig, patch) => ({ ...connectedBurner, ...patch }));
      const coldSwitchRouter = new ShieldBackRouter({
        isUnlocked: () => true,
        getActiveAccountPublicKey: () => 'pk-1',
        listBurners: async () => [connectedBurner],
        updateBurner
      });
      await coldSwitchRouter.handlePageRequest(
        'https://private.example',
        { __shield: true, kind: 'tab-active', title: 'Priv' },
        makePort(120, 0)
      );
      await coldSwitchRouter.switchChainFromPanel('pk-1', 'https://private.example', 8453);
      expect(coldSwitchRouter.getActiveTabState().burner).toBeNull();

      await coldSwitchRouter.switchChainFromPanel('pk-1', 'https://app.uniswap.org', 8453);
      expect(updateBurner).toHaveBeenCalledWith(
        'pk-1',
        'https://app.uniswap.org',
        expect.objectContaining({ chainId: 8453 })
      );

      const snapshots: ShieldTabStateSnapshot[] = [];
      const coldLifecycleRouter = new ShieldBackRouter({
        isUnlocked: () => true,
        getActiveAccountPublicKey: () => 'pk-1',
        listBurners: async () => [connectedBurner],
        broadcastState: s => snapshots.push(s)
      });
      await coldLifecycleRouter.handlePageRequest(
        'https://private.example',
        { __shield: true, kind: 'tab-active', title: 'Priv' },
        makePort(121, 0)
      );
      await Promise.resolve(
        coldLifecycleRouter.onBurnerUpdated(
          'pk-1',
          'https://private.example',
          makeBurner({ origin: 'https://private.example' })
        )
      );
      expect(coldLifecycleRouter.getActiveTabState().burner).toBeNull();

      await coldLifecycleRouter.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'tab-active', title: 'Uni' },
        makePort(122, 0)
      );
      snapshots.length = 0;
      await Promise.resolve(
        coldLifecycleRouter.onBurnerUpdated('pk-1', 'https://app.uniswap.org', {
          ...connectedBurner,
          dirtyApprovals: true
        })
      );
      expect(snapshots).toHaveLength(1);
      expect(coldLifecycleRouter.getActiveTabState().burner?.dirtyApprovals).toBe(true);

      const freshUpdatedRouter = new ShieldBackRouter({
        isUnlocked: () => true,
        getActiveAccountPublicKey: () => 'pk-1',
        listBurners: async () => [connectedBurner]
      });
      await Promise.resolve(
        freshUpdatedRouter.onBurnerUpdated('pk-1', 'https://app.uniswap.org', {
          ...connectedBurner,
          dirtyApprovals: true
        })
      );
      expect(freshUpdatedRouter.getActiveTabState().burner).toBeNull();

      const retiredRouter = new ShieldBackRouter({
        isUnlocked: () => true,
        getActiveAccountPublicKey: () => 'pk-1',
        listBurners: async () => [connectedBurner]
      });
      await Promise.resolve(retiredRouter.onBurnerRetired('pk-1', 'https://app.uniswap.org'));
      expect(sessStore.shield_connected_origins_v1).toEqual([]);
    } finally {
      delete (browser.storage as any).session;
    }
  });

  it('C-shield-session-and-account-isolation (mobile resetSession and tab-remove mobile guard)', async () => {
    const webViewEvents: Array<{ origin: string; envelope: unknown }> = [];
    const oneshotBurner = makeBurner({ mode: 'oneshot' });
    const oneshotRotate = jest.fn(async () => makeBurner({ epoch: 2, mode: 'oneshot' }));
    const mobileRouter = new ShieldBackRouter({
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      getOrCreateBurner: async () => oneshotBurner,
      updateBurner: async (_pk, _orig, patch) => ({ ...oneshotBurner, ...patch }),
      listBurners: async () => [oneshotBurner],
      rotateBurner: oneshotRotate
    });
    mobileRouter.setWebViewEventSender(async (origin, envelope) => {
      webViewEvents.push({ origin, envelope });
    });
    await mobileRouter.handlePageRequest(
      'https://app.uniswap.org',
      { __shield: true, kind: 'tab-active', title: 'Mob' },
      undefined,
      'mob-reset'
    );
    await mobileRouter.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'oneshot');
    await mobileRouter.handlePageRequest(
      'https://app.uniswap.org',
      { __shield: true, kind: 'tab-active', title: 'Tab' },
      makePort(123, 0)
    );
    // Closing browser tab while mobile session still holds origin must not rotate oneshot.
    mobileRouter.onTabRemoved(123);
    await new Promise(r => setTimeout(r, 10));
    expect(oneshotRotate).not.toHaveBeenCalled();

    mobileRouter.resetSession();
    expect(mobileRouter.getActiveTabState().origin).toBe('https://app.uniswap.org');
    expect(mobileRouter.getActiveTabState().zone).toBe('private');
    expect(webViewEvents).toContainEqual({
      origin: 'https://app.uniswap.org',
      envelope: { __shieldEvent: true, event: 'accountsChanged', args: [[]] }
    });
  });

  it('C-shield-session-and-account-isolation (resetForTests aborts stale hydration)', async () => {
    let resolveStaleGet!: (v: Record<string, unknown>) => void;
    let getCount = 0;
    (browser.storage as any).session = {
      get: jest.fn(() => {
        getCount += 1;
        if (getCount === 1) {
          return new Promise<Record<string, unknown>>(r => {
            resolveStaleGet = r;
          });
        }
        return Promise.resolve({});
      }),
      set: jest.fn(async () => undefined)
    };
    try {
      const abortRouter = new ShieldBackRouter({
        isUnlocked: () => true,
        getActiveAccountPublicKey: () => 'pk-1',
        listBurners: async () => [makeBurner()]
      });
      const staleReq = abortRouter.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'rpc', method: 'eth_accounts' },
        makePort(124, 0)
      );
      await Promise.resolve();
      abortRouter.resetForTests();
      resolveStaleGet({ shield_connected_origins_v1: ['pk-1::https://app.uniswap.org'] });
      await expect(staleReq).resolves.toEqual({
        error: { code: 4100, message: 'Burner Shield session reset or disabled' }
      });
      expect(abortRouter.getActiveTabState().connectedOrigins).toEqual([]);
    } finally {
      delete (browser.storage as any).session;
    }
  });

  it('C-shield-tabs-confirms-and-invariants (1-3): filters inactive tab-active, guards async listBurners races, and downgrades unsupported origins', async () => {
    let resolveDelayedBurners!: (v: IShieldBurner[]) => void;
    const delayedBurner = makeBurner({ origin: 'https://delayed.example', mode: 'oneshot' });
    const listBurners = jest.fn<Promise<IShieldBurner[]>, [string, boolean?]>(async () => []);
    const router = new ShieldBackRouter({
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      getOrCreateBurner: async () => makeBurner({ origin: 'https://app.uniswap.org' }),
      updateBurner: async (_pk, _orig, patch) => makeBurner({ origin: 'https://app.uniswap.org', ...patch }),
      listBurners
    });

    await router.handlePageRequest(
      'https://app.uniswap.org',
      { __shield: true, kind: 'tab-active', title: 'Active Tab' },
      { sender: { tab: { id: 10, active: true }, frameId: 0 } } as any
    );
    expect(router.getActiveTabState().tabId).toBe(10);

    // (1) Inactive tab-active must not steal activeTabId.
    await router.handlePageRequest(
      'https://background.example',
      { __shield: true, kind: 'tab-active', title: 'Background Tab' },
      { sender: { tab: { id: 11, active: false }, frameId: 0 } } as any
    );
    expect(router.getActiveTabState().tabId).toBe(10);
    expect(router.getActiveTabState().origin).toBe('https://app.uniswap.org');

    // (2) Closing tab while listBurners is pending must not resurrect it in tabsById.
    listBurners.mockImplementationOnce(
      () =>
        new Promise<IShieldBurner[]>(r => {
          resolveDelayedBurners = r;
        })
    );
    const closedTabReq = router.handlePageRequest(
      'https://delayed.example',
      { __shield: true, kind: 'tab-active', title: 'Delayed' },
      { sender: { tab: { id: 20, active: true }, frameId: 0 } } as any
    );
    await Promise.resolve();
    router.onTabRemoved(20);
    resolveDelayedBurners([delayedBurner]);
    await closedTabReq;
    router.onTabActivated(20);
    expect(router.getActiveTabState().origin).toBeNull();

    // (3) Navigating a Public Zone tab to unsupported http://example.com downgrades stale Public Zone state without TypeError.
    await router.handlePageRequest(
      'https://app.uniswap.org',
      { __shield: true, kind: 'tab-active', title: 'Uni' },
      makePort(30, 0)
    );
    await router.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'sticky');
    expect(router.getActiveTabState().zone).toBe('public');

    await expect(
      router.handlePageRequest(
        'http://example.com',
        { __shield: true, kind: 'tab-active', title: 'Insecure' },
        makePort(30, 0)
      )
    ).resolves.toMatchObject({ __shield: true });
    expect(router.getActiveTabState().zone).toBe('private');
    expect(router.getActiveTabState().burner).toBeNull();
  });

  it('C-shield-tabs-confirms-and-invariants (4-6): scopes confirms & side panel origin, validates resolveConfirm before delete, enforces chainChanged and private burner invariants', async () => {
    const tabMessages: any[] = [];
    const openFallbackConfirmWindow = jest.fn(async () => undefined);
    const burnerA = makeBurner({ origin: 'https://origin-a.example', chainId: 8453 });
    const burnerB = makeBurner({ origin: 'https://origin-b.example', chainId: 8453 });
    const router = new ShieldBackRouter({
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      getOrCreateBurner: async (_pk, origin) => (origin.includes('origin-b') ? burnerB : burnerA),
      updateBurner: async (_pk, origin, patch) => ({ ...(origin.includes('origin-b') ? burnerB : burnerA), ...patch }),
      listBurners: async () => [burnerA, burnerB],
      signPersonalMessage: async () => ({
        address: BURNER_ADDR,
        signature: `0x${'11'.repeat(65)}` as Hex,
        erc1271Signature: `0x${'ee'.repeat(65)}` as Hex
      }),
      openFallbackConfirmWindow,
      sendTabMessage: async (tabId, env) => {
        tabMessages.push({ tabId, env });
      }
    });

    await router.handlePageRequest(
      'https://origin-a.example',
      { __shield: true, kind: 'tab-active', title: 'Origin A' },
      makePort(40, 0)
    );
    await router.connectTabFromPanel('pk-1', 'https://origin-a.example', 8453, 'sticky');

    // Side panel is open on Origin A.
    router.setSidePanelOpen(true);

    // Connect Origin B and trigger a confirmation from Origin B while active tab & side panel are on Origin A.
    await router.handlePageRequest(
      'https://origin-b.example',
      { __shield: true, kind: 'tab-active', title: 'Origin B' },
      makePort(41, 0)
    );
    await router.connectTabFromPanel('pk-1', 'https://origin-b.example', 8453, 'sticky');
    await router.handlePageRequest(
      'https://origin-a.example',
      { __shield: true, kind: 'tab-active', title: 'Origin A' },
      makePort(40, 0)
    );
    const signBPromise = router.handlePageRequest(
      'https://origin-b.example',
      { __shield: true, kind: 'rpc', method: 'personal_sign', params: ['0x1234', BURNER_ADDR] },
      makePort(41, 0)
    );
    try {
      await new Promise(r => setTimeout(r, 20));
      expect(openFallbackConfirmWindow).toHaveBeenCalledTimes(1);

      // (4) Switching to an untracked tab must NOT expose origin B's pendingConfirm.
      router.onTabActivated(999);
      expect(router.getActiveTabState().pendingConfirm).toBeNull();

      // (5) resolveConfirm with invalid clampedCalls throws BEFORE deleting pendingConfirm so valid retry succeeds.
      await router.handlePageRequest(
        'https://origin-b.example',
        { __shield: true, kind: 'tab-active', title: 'Origin B' },
        makePort(41, 0)
      );
      const confirmB = await waitForPendingConfirm(router);
      expect(confirmB).not.toBeNull();
      expect(() =>
        router.resolveConfirm(confirmB!.id, true, [
          { to: '0x2222222222222222222222222222222222222222', value: 'not-a-bigint', data: '0x' }
        ])
      ).toThrow();
      expect(router.resolveConfirm(confirmB!.id, false)).toBe(true);
      await expect(signBPromise).resolves.toMatchObject({ error: { code: 4001 } });

      // (6) onBurnerUpdated with changed chainId emits chainChanged; private zone tab keeps burner null even when activeBurner exists.
      tabMessages.length = 0;
      await Promise.resolve(router.onBurnerUpdated('pk-1', 'https://origin-b.example', { ...burnerB, chainId: 42161 }));
      expect(router.getActiveTabState().chainId).toBe(42161);
      expect(tabMessages).toContainEqual({
        tabId: 41,
        env: { __shieldEvent: true, event: 'chainChanged', args: ['0xa4b1'] }
      });
    } finally {
      router.resetForTests();
      await signBPromise.catch(() => undefined);
    }

    const privRouter = new ShieldBackRouter({
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      listBurners: async () => [makeBurner({ origin: 'https://private.example' })]
    });
    await privRouter.handlePageRequest(
      'https://private.example',
      { __shield: true, kind: 'tab-active', title: 'Priv' },
      makePort(42, 0)
    );
    expect(privRouter.getActiveTabState().zone).toBe('private');
    expect(privRouter.getActiveTabState().burner).toBeNull();
  });

  it('C-shield-tabs-confirms-and-invariants (hidden/navigation/cold-adopt/port-disconnect/confirm-cleanup/no-default-leak)', async () => {
    const mobileMock = platform.isMobile as jest.Mock;
    const rotateBurner = jest.fn(async (_pk: string, orig: string) =>
      makeBurner({ origin: orig, epoch: 1, mode: 'oneshot' })
    );
    const openFallbackConfirmWindow = jest.fn(async () => undefined);
    const oneShotA = makeBurner({ origin: 'https://nav-a.example', mode: 'oneshot', chainId: 8453 });
    const stickyB = makeBurner({ origin: 'https://nav-b.example', mode: 'sticky', chainId: 8453 });
    const router = new ShieldBackRouter({
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      getOrCreateBurner: async (_pk, orig) => (orig.includes('nav-a') ? oneShotA : stickyB),
      updateBurner: async (_pk, orig, patch) => ({ ...(orig.includes('nav-a') ? oneShotA : stickyB), ...patch }),
      rotateBurner,
      listBurners: async () => [oneShotA, stickyB],
      signPersonalMessage: async () => ({
        address: BURNER_ADDR,
        signature: `0x${'11'.repeat(65)}` as Hex,
        erc1271Signature: `0x${'ee'.repeat(65)}` as Hex
      }),
      openFallbackConfirmWindow
    });

    try {
      // Hidden visibilityState tab-active is ignored.
      await router.handlePageRequest(
        'https://nav-a.example',
        { __shield: true, kind: 'tab-active', title: 'Nav A' },
        makePort(200, 0)
      );
      await router.handlePageRequest(
        'https://hidden.example',
        { __shield: true, kind: 'tab-active', title: 'Hidden', visibilityState: 'hidden' },
        makePort(201, 0)
      );
      expect(router.getActiveTabState().tabId).toBe(200);
      expect(router.getActiveTabState().origin).toBe('https://nav-a.example');

      // In-place navigation away from active One-Shot origin rejects pending confirms and rotates outgoing origin.
      const portA = makePort(200, 0);
      await router.connectTabFromPanel('pk-1', 'https://nav-a.example', 8453, 'oneshot');
      router.setSidePanelOpen(true, portA);
      const navSignPromise = router.handlePageRequest(
        'https://nav-a.example',
        { __shield: true, kind: 'rpc', method: 'personal_sign', params: ['0x1234', BURNER_ADDR] },
        portA
      );
      await waitForPendingConfirm(router);
      expect(openFallbackConfirmWindow).not.toHaveBeenCalled();

      await router.handlePageRequest(
        'https://nav-b.example',
        { __shield: true, kind: 'tab-active', title: 'Nav B' },
        makePort(200, 0)
      );
      await expect(navSignPromise).resolves.toMatchObject({ error: { code: 4001 } });
      expect(rotateBurner).toHaveBeenCalledWith('pk-1', 'https://nav-a.example', 8453);

      // Disconnecting side panel port re-enables fallback confirm window.
      router.setSidePanelOpen(false, portA);
      await router.connectTabFromPanel('pk-1', 'https://nav-b.example', 8453, 'sticky');
      const signB1 = router.handlePageRequest(
        'https://nav-b.example',
        { __shield: true, kind: 'rpc', method: 'personal_sign', params: ['0xaaaa', BURNER_ADDR] },
        makePort(200, 0)
      );
      await new Promise(r => setTimeout(r, 20));
      expect(openFallbackConfirmWindow).toHaveBeenCalledTimes(1);
      router.onTabRemoved(200);
      await expect(signB1).resolves.toMatchObject({ error: { code: 4001 } });

      // connectTabFromPanel on extension (!isMobile) must not leak __default__ into mobileSessions.
      await router.connectTabFromPanel('pk-1', 'https://nav-b.example', 8453, 'sticky');
      expect(router.getActiveTabState().origin).toBeNull();

      // Cold eth_requestAccounts adopts activeTabId when activeTabId === null, and disconnect/retire/revoke/mobile-close reject pendingConfirms.
      await router.handlePageRequest(
        'https://nav-b.example',
        { __shield: true, kind: 'rpc', method: 'eth_requestAccounts' },
        makePort(210, 0)
      );
      expect(router.getActiveTabState().tabId).toBe(210);
      expect(router.getActiveTabState().zone).toBe('public');

      const signDisconnect = router.handlePageRequest(
        'https://nav-b.example',
        { __shield: true, kind: 'rpc', method: 'personal_sign', params: ['0xbbbb', BURNER_ADDR] },
        makePort(210, 0)
      );
      await new Promise(r => setTimeout(r, 20));
      await router.disconnectTabFromPanel('https://nav-b.example');
      await expect(signDisconnect).resolves.toMatchObject({ error: { code: 4001 } });

      await router.connectTabFromPanel('pk-1', 'https://nav-b.example', 8453, 'sticky');
      const signRetire = router.handlePageRequest(
        'https://nav-b.example',
        { __shield: true, kind: 'rpc', method: 'personal_sign', params: ['0xcccc', BURNER_ADDR] },
        makePort(210, 0)
      );
      await new Promise(r => setTimeout(r, 20));
      await Promise.resolve(router.onBurnerRetired('pk-1', 'https://nav-b.example'));
      await expect(signRetire).resolves.toMatchObject({ error: { code: 4001 } });

      await router.connectTabFromPanel('pk-1', 'https://nav-b.example', 8453, 'sticky');
      const signRevoke = router.handlePageRequest(
        'https://nav-b.example',
        { __shield: true, kind: 'rpc', method: 'personal_sign', params: ['0xdddd', BURNER_ADDR] },
        makePort(210, 0)
      );
      await new Promise(r => setTimeout(r, 20));
      await router.handlePageRequest(
        'https://nav-b.example',
        { __shield: true, kind: 'rpc', method: 'wallet_revokePermissions' },
        makePort(210, 0)
      );
      await expect(signRevoke).resolves.toMatchObject({ error: { code: 4001 } });
      router.onTabRemoved(210);

      // Mobile: same-origin connect preserves title/favicon, cross-origin connect does not overwrite activeMobileSessionId, and close rejects confirms.
      mobileMock.mockReturnValue(true);
      await router.handlePageRequest(
        'https://nav-a.example',
        { __shield: true, kind: 'tab-active', title: 'Mobile A Title', favicon: 'https://nav-a.example/fav.ico' },
        undefined,
        'mob-a'
      );
      await router.connectTabFromPanel('pk-1', 'https://nav-b.example', 8453, 'sticky');
      expect(router.getActiveTabState()).toMatchObject({
        origin: 'https://nav-a.example',
        title: 'Mobile A Title',
        favicon: 'https://nav-a.example/fav.ico'
      });
      const connectedSnap = await router.connectTabFromPanel('pk-1', 'https://nav-a.example', 8453, 'sticky');
      expect(connectedSnap).toMatchObject({
        origin: 'https://nav-a.example',
        title: 'Mobile A Title',
        favicon: 'https://nav-a.example/fav.ico',
        zone: 'public'
      });
      const signMob = router.handlePageRequest(
        'https://nav-a.example',
        { __shield: true, kind: 'rpc', method: 'personal_sign', params: ['0xeeee', BURNER_ADDR] },
        undefined,
        'mob-a'
      );
      await new Promise(r => setTimeout(r, 20));
      router.onMobileSessionClosed('mob-a');
      await expect(signMob).resolves.toMatchObject({ error: { code: 4001 } });

      // In-flight mobile listBurners cannot resurrect a closed mobile session.
      mobileMock.mockReturnValue(false);
      let resolveRaceAssigned = false;
      let resolveRaceFn: (v: IShieldBurner[]) => void = () => undefined;
      const raceRotate = jest.fn(async (_pk: string, orig: string) => makeBurner({ origin: orig }));
      const raceBurner = makeBurner({ origin: 'https://race.example', chainId: 42161 });
      const raceList = jest.fn(async (): Promise<IShieldBurner[]> => []);
      const raceRouter = new ShieldBackRouter({
        isUnlocked: () => true,
        getActiveAccountPublicKey: () => 'pk-1',
        getOrCreateBurner: async () => raceBurner,
        updateBurner: async (_pk, _orig, patch) => ({ ...raceBurner, ...patch, chainId: 1 }),
        rotateBurner: raceRotate,
        listBurners: raceList
      });
      await raceRouter.ensureSessionHydrated();

      // onTabActivated mid-listBurners prevents slow tab-active from stealing activeTabId.
      raceList.mockImplementationOnce(
        () =>
          new Promise<IShieldBurner[]>(r => {
            resolveRaceFn = r;
            resolveRaceAssigned = true;
          })
      );
      const slowTabReq = raceRouter.handlePageRequest(
        'https://slow.example',
        { __shield: true, kind: 'tab-active', title: 'Slow' },
        { sender: { tab: { id: 301, active: true }, frameId: 0 } } as any
      );
      for (let i = 0; i < 10 && !resolveRaceAssigned; i += 1) {
        await Promise.resolve();
      }
      raceRouter.onTabActivated(10);
      resolveRaceFn([]);
      resolveRaceAssigned = false;
      await slowTabReq;
      expect(raceRouter.getActiveTabState().tabId).toBe(10);

      // onMobileSessionClosed mid-listBurners prevents slow mobile tab-active from resurrecting closed session.
      raceRouter.resetForTests();
      await raceRouter.ensureSessionHydrated();
      await raceRouter.handlePageRequest(
        'https://race.example',
        { __shield: true, kind: 'tab-active', title: 'Mob Race Initial' },
        undefined,
        'mob-race'
      );
      raceList.mockImplementationOnce(
        () =>
          new Promise<IShieldBurner[]>(r => {
            resolveRaceFn = r;
            resolveRaceAssigned = true;
          })
      );
      const slowMobReq = raceRouter.handlePageRequest(
        'https://race.example',
        { __shield: true, kind: 'tab-active', title: 'Mob Race' },
        undefined,
        'mob-race'
      );
      for (let i = 0; i < 10 && !resolveRaceAssigned; i += 1) {
        await Promise.resolve();
      }
      raceRouter.onMobileSessionClosed('mob-race');
      resolveRaceFn([raceBurner]);
      resolveRaceAssigned = false;
      await slowMobReq;
      expect(raceRouter.getActiveTabState().origin).toBeNull();

      // Extension RPC without tabId and without mobile context must not leak __default__ into mobileSessions.
      raceRouter.resetForTests();
      await raceRouter.ensureSessionHydrated();
      await raceRouter.handlePageRequest('https://race.example', {
        __shield: true,
        kind: 'rpc',
        method: 'eth_requestAccounts'
      });
      await raceRouter.handlePageRequest('https://race.example', {
        __shield: true,
        kind: 'rpc',
        method: 'wallet_switchEthereumChain',
        params: [{ chainId: '0xa4b1' }]
      });
      await raceRouter.handlePageRequest('https://race.example', {
        __shield: true,
        kind: 'rpc',
        method: 'wallet_revokePermissions'
      });
      expect(raceRouter.getActiveTabState().origin).toBeNull();

      // resetForTests clears sidePanelPorts and setBroadcast receives null pendingConfirm on disconnected applyBurnerRetired.
      const portSpyPanel = makePort(999, 0);
      raceRouter.setSidePanelOpen(true, portSpyPanel);
      raceRouter.resetForTests();
      expect((raceRouter as any).deps().hasActiveSidePanel()).toBe(false);

      // setModeFromPanel syncs returned burner.chainId onto connected tabs.
      await raceRouter.handlePageRequest(
        'https://race.example',
        { __shield: true, kind: 'tab-active', title: 'Race Tab' },
        makePort(302, 0)
      );
      await raceRouter.connectTabFromPanel('pk-1', 'https://race.example', 42161, 'sticky');
      const modeSnap = await raceRouter.setModeFromPanel('pk-1', 'https://race.example', 'oneshot');
      expect(modeSnap.chainId).toBe(1);
      raceRouter.resetForTests();

      // applyBurnerRetired broadcasts cleaned snapshot when rejecting a pendingConfirm even without connectedOrigins entry.
      const broadcasts: any[] = [];
      raceRouter.setBroadcast(s => broadcasts.push(s));
      const retiredEarlySign = raceRouter.handlePageRequest(
        'https://race.example',
        { __shield: true, kind: 'rpc', method: 'personal_sign', params: ['0xabcd', BURNER_ADDR] },
        makePort(303, 0)
      );
      await raceRouter.connectTabFromPanel('pk-1', 'https://race.example', 8453, 'sticky');
      await new Promise(r => setTimeout(r, 20));
      (raceRouter as any).connectedOrigins.delete('pk-1::https://race.example');
      broadcasts.length = 0;
      await Promise.resolve(raceRouter.onBurnerRetired('pk-1', 'https://race.example'));
      await expect(retiredEarlySign).resolves.toMatchObject({ error: { code: 4001 } });
      expect(broadcasts.at(-1)?.pendingConfirm).toBeNull();
      raceRouter.resetForTests();
    } finally {
      mobileMock.mockReturnValue(false);
      router.resetForTests();
    }
  });

  it('fails closed with zero badge, storage, tab message, or broadcast side effects when disabled', async () => {
    const broadcasts: ShieldTabStateSnapshot[] = [];
    const sendTabMessage = jest.fn(async () => undefined);
    const readRpc = jest.fn(async () => '0x1');
    const storageGet = jest.fn(async () => ({}));
    const storageSet = jest.fn(async () => undefined);
    const storageRemove = jest.fn(async () => undefined);
    const prevStorage = (browser as any).storage;
    (browser as any).storage = {
      session: { get: storageGet, set: storageSet, remove: storageRemove }
    };
    const setTabZoneSpy = jest.spyOn(extensionBadgeArbiter, 'setTabZone');
    const removeTabSpy = jest.spyOn(extensionBadgeArbiter, 'removeTab');

    const disabledRouter = new ShieldBackRouter({
      isEnabled: () => false,
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      readRpc,
      broadcastState: s => broadcasts.push(s),
      sendTabMessage
    });

    try {
      await disabledRouter.ensureSessionHydrated();
      disabledRouter.setSidePanelOpen(true);
      disabledRouter.onTabActivated(42);
      disabledRouter.onTabRemoved(42);
      disabledRouter.resetSession();

      expect(
        await disabledRouter.handlePageRequest(
          'https://app.uniswap.org',
          { __shield: true, kind: 'rpc', method: 'eth_chainId' },
          makePort(42, 0)
        )
      ).toEqual({ error: { code: 4100, message: 'Burner Shield is disabled' } });

      await expect(disabledRouter.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453)).rejects.toThrow(
        'Burner Shield is disabled'
      );
      await expect(disabledRouter.switchChainFromPanel('pk-1', 'https://app.uniswap.org', 42161)).rejects.toThrow(
        'Burner Shield is disabled'
      );
      await expect(disabledRouter.setModeFromPanel('pk-1', 'https://app.uniswap.org', 'oneshot')).rejects.toThrow(
        'Burner Shield is disabled'
      );
      await expect(disabledRouter.submitInternalBatch('pk-1', 'https://app.uniswap.org', 8453, [])).rejects.toThrow(
        'Burner Shield is disabled'
      );
      expect(disabledRouter.getActiveTabState()).toMatchObject({ origin: null, zone: 'private', pendingConfirm: null });
      expect(setTabZoneSpy).not.toHaveBeenCalled();
      expect(removeTabSpy).not.toHaveBeenCalled();
      expect(sendTabMessage).not.toHaveBeenCalled();
      expect(storageGet).not.toHaveBeenCalled();
      expect(storageSet).not.toHaveBeenCalled();
      expect(storageRemove).not.toHaveBeenCalled();
      expect(broadcasts).toEqual([]);
      expect(readRpc).not.toHaveBeenCalled();
    } finally {
      setTabZoneSpy.mockRestore();
      removeTabSpy.mockRestore();
      (browser as any).storage = prevStorage;
      disabledRouter.resetForTests();
    }
  });

  it('clears active state and removes session storage on true-to-false transition resetSession', async () => {
    let enabled = true;
    const sendTabMessage = jest.fn(async () => undefined);
    const storageRemove = jest.fn(async () => undefined);
    const prevStorage = (browser as any).storage;
    (browser as any).storage = {
      session: {
        get: jest.fn(async () => ({})),
        set: jest.fn(async () => undefined),
        remove: storageRemove
      }
    };
    const removeTabSpy = jest.spyOn(extensionBadgeArbiter, 'removeTab');

    const toggleRouter = new ShieldBackRouter({
      isEnabled: () => enabled,
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      getOrCreateBurner: async (_pk, _orig, chainId) => makeBurner({ chainId }),
      updateBurner: async (_pk, _orig, patch) => makeBurner(patch),
      listBurners: async () => [],
      sendTabMessage
    });

    try {
      await toggleRouter.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'tab-active', title: 'Uniswap' },
        makePort(77, 0)
      );
      await toggleRouter.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'sticky');
      sendTabMessage.mockClear();

      enabled = false;
      toggleRouter.resetSession();

      expect(removeTabSpy).toHaveBeenCalledWith(77);
      expect(sendTabMessage).toHaveBeenCalledWith(77, { __shieldEvent: true, event: 'accountsChanged', args: [[]] });
      expect(storageRemove).toHaveBeenCalledWith('shield_connected_origins_v1');
    } finally {
      removeTabSpy.mockRestore();
      (browser as any).storage = prevStorage;
      toggleRouter.resetForTests();
    }
  });

  it('aborts pending token metadata confirmation on resetSession and enforces account isolation on confirms', async () => {
    let activePk = 'pk-1';
    let enabled = true;
    const openFallback = jest.fn(async () => undefined);
    let releaseMeta!: () => void;
    const metaStarted = new Promise<void>(resolve => {
      releaseMeta = resolve;
    });
    const resolvers: Array<(v: Hex) => void> = [];
    const readRpc = jest.fn(async (_chainId: number, method: string) => {
      if (method === 'eth_call') {
        releaseMeta();
        return new Promise<Hex>(resolve => {
          resolvers.push(resolve);
        });
      }
      return '0x0';
    });
    const router = new ShieldBackRouter({
      isEnabled: () => enabled,
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => activePk,
      getOrCreateBurner: async (_pk, _orig, chainId) => makeBurner({ chainId }),
      updateBurner: async (_pk, _orig, patch) => makeBurner(patch),
      listBurners: async () => [],
      readRpc,
      openFallbackConfirmWindow: openFallback,
      hasActiveSidePanel: () => false
    });

    try {
      await router.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'tab-active', title: 'Uniswap' },
        makePort(11, 0)
      );
      await router.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'sticky');
      const token = '0x5555555555555555555555555555555555555555';
      const sourceProvider = (router as any).providers.get('pk-1::https://app.uniswap.org');
      const confirmPromise = (router as any).requestUserConfirmation(
        {
          kind: 'tx',
          origin: 'https://app.uniswap.org',
          chainId: 8453,
          burner: makeBurner(),
          detectedApprovals: [
            {
              token,
              spender: '0x3333333333333333333333333333333333333333',
              amount: 1_000_000n,
              isUnlimited: false,
              standard: 'erc20'
            }
          ]
        },
        'pk-1',
        sourceProvider
      );
      await metaStarted;
      enabled = false;
      router.resetSession();
      for (const resolve of resolvers) {
        resolve(encodeFunctionResult({ abi: erc20Abi, functionName: 'symbol', result: 'TKN' }) as Hex);
      }
      await expect(confirmPromise).resolves.toEqual({ approved: false });
      expect(router.getActiveTabState().pendingConfirm).toBeNull();
      expect(openFallback).not.toHaveBeenCalled();

      // Re-enable and verify cross-account confirm isolation.
      enabled = true;
      activePk = 'pk-1';
      readRpc.mockImplementation(async (_chainId: number, method: string) =>
        method === 'eth_call' ? encodeFunctionResult({ abi: erc20Abi, functionName: 'decimals', result: 6 }) : '0x0'
      );
      await router.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'tab-active', title: 'Uniswap' },
        makePort(11, 0)
      );
      await router.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'sticky');
      const signReq = router.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'rpc', method: 'personal_sign', params: ['0xabcd', BURNER_ADDR] },
        makePort(11, 0)
      );
      const pending = await waitForPendingConfirm(router);
      expect(pending).not.toBeNull();
      const confirmId = pending!.id;

      activePk = 'pk-2';
      expect(router.getActiveTabState().pendingConfirm).toBeNull();
      expect(router.getPendingConfirm(confirmId)).toBeNull();
      expect(router.resolveConfirm(confirmId, true)).toBe(false);

      activePk = 'pk-1';
      expect(router.getPendingConfirm(confirmId)?.id).toBe(confirmId);
      expect(router.resolveConfirm(confirmId, false)).toBe(true);
      await expect(signReq).resolves.toMatchObject({ error: { code: 4001 } });
    } finally {
      router.resetForTests();
    }
  });

  it('rejects pending confirmations on applyBurnerRotated and on chainChanged in applyBurnerUpdated', async () => {
    const router = new ShieldBackRouter({
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      getOrCreateBurner: async (_pk, _orig, chainId) => makeBurner({ chainId }),
      updateBurner: async (_pk, _orig, patch) => makeBurner(patch),
      listBurners: async () => []
    });

    try {
      await router.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'tab-active', title: 'Uniswap' },
        makePort(21, 0)
      );
      await router.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'sticky');

      const signRotate = router.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'rpc', method: 'personal_sign', params: ['0x1111', BURNER_ADDR] },
        makePort(21, 0)
      );
      expect(await waitForPendingConfirm(router)).not.toBeNull();
      await Promise.resolve(
        router.onBurnerRotated(
          'pk-1',
          'https://app.uniswap.org',
          makeBurner({ epoch: 1, address: '0x2222222222222222222222222222222222222222' })
        )
      );
      await expect(signRotate).resolves.toMatchObject({ error: { code: 4001 } });
      expect(router.getActiveTabState().pendingConfirm).toBeNull();

      const signChain = router.handlePageRequest(
        'https://app.uniswap.org',
        {
          __shield: true,
          kind: 'rpc',
          method: 'personal_sign',
          params: ['0x2222', '0x2222222222222222222222222222222222222222']
        },
        makePort(21, 0)
      );
      expect(await waitForPendingConfirm(router)).not.toBeNull();
      await Promise.resolve(
        router.onBurnerUpdated(
          'pk-1',
          'https://app.uniswap.org',
          makeBurner({ epoch: 1, chainId: 42161, address: '0x2222222222222222222222222222222222222222' })
        )
      );
      await expect(signChain).resolves.toMatchObject({ error: { code: 4001 } });
      expect(router.getActiveTabState().pendingConfirm).toBeNull();
    } finally {
      router.resetForTests();
    }
  });

  it('guards post-await session/account changes, avoids double oneshot rotation, and checks account in submitInternalBatch', async () => {
    let activePk: string | null = 'pk-1';
    const rotateBurner = jest.fn(async (_pk: string, orig: string) => makeBurner({ origin: orig, epoch: 1 }));
    const updateBurner = jest.fn(async (_pk: string, _orig: string, patch: any) => makeBurner(patch));
    const listBurners = jest.fn(async () => [makeBurner({ mode: 'oneshot', chainId: 8453 })]);
    const getOrCreateBurner = jest.fn(async (_pk: string, _orig: string, chainId: number) =>
      makeBurner({ mode: 'oneshot', chainId })
    );
    const router = new ShieldBackRouter({
      isUnlocked: () => activePk !== null,
      getActiveAccountPublicKey: () => activePk,
      getOrCreateBurner,
      updateBurner,
      rotateBurner,
      listBurners
    });

    try {
      await router.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'tab-active', title: 'Uniswap' },
        makePort(31, 0)
      );
      await router.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'oneshot');
      // connectTabFromPanel no longer does a redundant eth_requestAccounts round-trip.
      expect(getOrCreateBurner).toHaveBeenCalledTimes(1);

      // Concurrent double wallet_revokePermissions on oneshot rotates exactly once.
      await Promise.all([
        router.handlePageRequest(
          'https://app.uniswap.org',
          { __shield: true, kind: 'rpc', method: 'wallet_revokePermissions' },
          makePort(31, 0)
        ),
        router.handlePageRequest(
          'https://app.uniswap.org',
          { __shield: true, kind: 'rpc', method: 'wallet_revokePermissions' },
          makePort(31, 0)
        )
      ]);
      expect(rotateBurner).toHaveBeenCalledTimes(1);

      // submitInternalBatch rejects locked or mismatched active account.
      activePk = 'pk-2';
      await expect(
        router.submitInternalBatch('pk-1', 'https://app.uniswap.org', 8453, [
          { to: '0x3333333333333333333333333333333333333333', value: '0', data: '0x' }
        ])
      ).rejects.toMatchObject({ code: 4100 });
      activePk = null;
      await expect(
        router.submitInternalBatch('pk-1', 'https://app.uniswap.org', 8453, [
          { to: '0x3333333333333333333333333333333333333333', value: '0', data: '0x' }
        ])
      ).rejects.toMatchObject({ code: 4100 });

      // Non-target submitInternalBatch on another chain never persists chainId to updateBurner or mutates tab chain.
      activePk = 'pk-1';
      await router.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'sticky');
      updateBurner.mockClear();
      listBurners.mockResolvedValue([makeBurner({ mode: 'sticky', chainId: 8453 })]);
      const batchRouter = new ShieldBackRouter({
        isUnlocked: () => true,
        getActiveAccountPublicKey: () => 'pk-1',
        getOrCreateBurner: async () => makeBurner({ mode: 'sticky', chainId: 8453 }),
        updateBurner,
        listBurners,
        readRpc: async () => '0x0',
        signEvmOp: async (_pk, _orig, cid, req: any) => ({
          op: 'batch',
          digest: batchDigest(
            {
              address: '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00',
              runtimeHash: `0x${'ab'.repeat(32)}`,
              domainName: 'Calibur',
              domainVersion: '1.0.0'
            },
            {
              chainId: cid,
              evmAddress: BURNER_ADDR,
              executor: '0x00000000000000000000000000000000000000e1',
              batchNonce: BigInt(req.batchNonce),
              salt: req.salt,
              deadline: BigInt(req.deadline)
            },
            req.calls.map((c: any) => ({ to: c.to, value: BigInt(c.value), data: c.data }))
          ),
          signature: `0x${'11'.repeat(65)}`
        })
      });
      await batchRouter.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'tab-active', title: 'Uniswap' },
        makePort(32, 0)
      );
      await batchRouter.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'sticky');
      updateBurner.mockClear();
      const origFetch = global.fetch;
      global.fetch = jest.fn(async (url: any) => {
        const u = String(url);
        if (u.includes('/quote')) {
          return {
            ok: true,
            json: async () => ({
              chainId: 42161,
              token: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
              recipient: '0x00000000000000000000000000000000000000fe',
              fee: '1000',
              gas: '100000',
              sequence: '1',
              validUntil: Math.floor(Date.now() / 1000) + 120,
              l1Fee: '0',
              signature: `0x${'ab'.repeat(65)}`
            })
          } as any;
        }
        if (u.includes('/account')) {
          return {
            ok: true,
            json: async () => ({
              chainId: 42161,
              address: BURNER_ADDR,
              mode: 'deduct',
              executor: '0x00000000000000000000000000000000000000e1',
              feeRecipient: '0x00000000000000000000000000000000000000fe',
              needsAuthorization: false,
              authorizationNonce: 0,
              salt: CALIBUR_SALT,
              sequence: '1',
              feeTokens: ['0xaf88d065e77c8cC2239327C5EDb3A432268e5831'],
              allowedTargets: null,
              balances: [],
              relayerFunded: true
            })
          } as any;
        }
        return {
          ok: true,
          json: async () => ({
            id: `0x${'aa'.repeat(32)}`,
            state: 'succeeded',
            txHash: `0x${'bb'.repeat(32)}`
          })
        } as any;
      }) as any;
      try {
        await batchRouter
          .submitInternalBatch('pk-1', 'https://app.uniswap.org', 42161, [
            { to: '0x3333333333333333333333333333333333333333', value: '0', data: '0x1234' }
          ])
          .catch(() => undefined);
        for (const [, , patch] of updateBurner.mock.calls) {
          expect(patch).not.toHaveProperty('chainId');
        }
        expect(batchRouter.getActiveTabState().chainId).toBe(8453);
      } finally {
        global.fetch = origFetch;
        batchRouter.resetForTests();
      }
    } finally {
      router.resetForTests();
    }
  });

  it('aborts in-flight hydration and removes persisted origins on true-to-false disable and explicit clearPersistedSession', async () => {
    let enabled = true;
    let resolveGet!: (v: Record<string, unknown>) => void;
    const storageGet = jest.fn(
      () =>
        new Promise<Record<string, unknown>>(resolve => {
          resolveGet = resolve;
        })
    );
    const storageRemove = jest.fn(async () => undefined);
    const prevStorage = (browser as any).storage;
    (browser as any).storage = {
      session: { get: storageGet, set: jest.fn(async () => undefined), remove: storageRemove }
    };
    const router = new ShieldBackRouter({
      isEnabled: () => enabled,
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      listBurners: async () => []
    });

    try {
      const hydration = router.ensureSessionHydrated();
      enabled = false;
      router.resetSession();
      resolveGet({ shield_connected_origins_v1: ['pk-1::https://app.uniswap.org'] });
      await hydration;
      expect(storageRemove).toHaveBeenCalledWith('shield_connected_origins_v1');

      storageRemove.mockClear();
      router.resetSession();
      expect(storageRemove).not.toHaveBeenCalled();

      router.resetSession({ clearPersistedSession: true });
      expect(storageRemove).toHaveBeenCalledWith('shield_connected_origins_v1');
    } finally {
      (browser as any).storage = prevStorage;
      router.resetForTests();
    }
  });

  it('clears mobile __default__ on unsupported origin and deduplicates approval token metadata RPC calls', async () => {
    const mobileMock = platform.isMobile as jest.Mock;
    mobileMock.mockReturnValue(true);
    const token = '0x5555555555555555555555555555555555555555';
    let ethCallCount = 0;
    const readRpc = jest.fn(async (_chainId: number, method: string) => {
      if (method === 'eth_call') {
        ethCallCount += 1;
        return encodeFunctionResult({ abi: erc20Abi, functionName: 'symbol', result: 'TKN' });
      }
      return '0x0';
    });
    const router = new ShieldBackRouter({
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      getOrCreateBurner: async (_pk, _orig, chainId) => makeBurner({ chainId }),
      updateBurner: async (_pk, _orig, patch) => makeBurner(patch),
      listBurners: async () => [],
      readRpc
    });

    try {
      await router.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'sticky');
      expect(router.getActiveTabState().origin).toBe('https://app.uniswap.org');

      await router.handlePageRequest(
        'chrome://newtab',
        { __shield: true, kind: 'tab-active', title: 'New Tab' },
        undefined,
        'mob-2'
      );
      expect(router.getActiveTabState().origin).toBeNull();
      expect((router as any).mobileSessions.has('__default__')).toBe(false);

      // Move active mobile context back to Uniswap so pendingConfirm is visible in the snapshot.
      await router.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'tab-active', title: 'Uniswap' },
        undefined,
        'mob-2'
      );

      // Deduplicate metadata lookups when the same ERC-20 token appears in approvals and assetChanges.
      const decisionPromise = (router as any).requestUserConfirmation(
        {
          kind: 'tx',
          origin: 'https://app.uniswap.org',
          chainId: 8453,
          burner: makeBurner(),
          detectedApprovals: [
            {
              token,
              spender: '0x3333333333333333333333333333333333333333',
              amount: 100n,
              isUnlimited: false,
              standard: 'erc20'
            }
          ],
          simulation: {
            ok: true,
            gasEstimate: 50_000n,
            limitedSimulation: false,
            assetChanges: [{ token, amount: 100n, direction: 'out', tokenType: 'erc20' }],
            approvalChanges: []
          }
        },
        'pk-1'
      );
      const pending = await waitForPendingConfirm(router);
      expect(pending).not.toBeNull();
      // resolveApprovalTokenMeta calls symbol() + decimals() = 2 eth_call requests once, not 4.
      expect(ethCallCount).toBe(2);
      router.resolveConfirm(pending!.id, false);
      await decisionPromise;
    } finally {
      mobileMock.mockReturnValue(false);
      router.resetForTests();
    }
  });

  it('preserves mobile oneshot connection and pending confirm when first real sessionId replaces __default__', async () => {
    const mobileMock = platform.isMobile as jest.Mock;
    mobileMock.mockReturnValue(true);
    const rotateBurner = jest.fn(async () => makeBurner({ epoch: 1, mode: 'oneshot' }));
    const router = new ShieldBackRouter({
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      getOrCreateBurner: async (_pk, _orig, chainId) => makeBurner({ chainId, mode: 'oneshot' }),
      updateBurner: async (_pk, _orig, patch) => makeBurner({ mode: 'oneshot', ...patch }),
      rotateBurner,
      listBurners: async () => [makeBurner({ mode: 'oneshot' })]
    });

    try {
      await router.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'oneshot');
      expect((router as any).mobileSessions.has('__default__')).toBe(true);

      const signPromise = router.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'rpc', method: 'personal_sign', params: ['0xabcd', BURNER_ADDR] },
        undefined,
        '__default__'
      );
      const beforeConfirm = await waitForPendingConfirm(router);
      expect(beforeConfirm).not.toBeNull();

      await router.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'tab-active', title: 'Uniswap' },
        undefined,
        'mob-real-1'
      );

      expect((router as any).mobileSessions.has('__default__')).toBe(false);
      expect(router.getActiveTabState()).toMatchObject({
        origin: 'https://app.uniswap.org',
        zone: 'public'
      });
      expect(router.getActiveTabState().pendingConfirm?.id).toBe(beforeConfirm!.id);
      expect(rotateBurner).not.toHaveBeenCalled();

      router.resolveConfirm(beforeConfirm!.id, false);
      await expect(signPromise).resolves.toMatchObject({ error: { code: 4001 } });
    } finally {
      mobileMock.mockReturnValue(false);
      router.resetForTests();
    }
  });

  it('guards disconnectTabFromPanel, hydrateProviderIfConnected, applyTabActive, and switchChain against races', async () => {
    let activePk = 'pk-1';
    const rotateBurner = jest.fn(async (_pk: string, orig: string) =>
      makeBurner({ origin: orig, epoch: 1, mode: 'oneshot' })
    );
    let resolveList!: (v: IShieldBurner[]) => void;
    const listBurners = jest.fn<Promise<IShieldBurner[]>, [string, boolean?]>(async () => [
      makeBurner({ mode: 'sticky', chainId: 8453 })
    ]);
    const router = new ShieldBackRouter({
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => activePk,
      getOrCreateBurner: async (_pk, _orig, chainId, mode) => makeBurner({ chainId, mode: mode ?? 'sticky' }),
      updateBurner: async (_pk, _orig, patch) => makeBurner(patch),
      rotateBurner,
      listBurners
    });

    try {
      // 1. disconnectTabFromPanel aborts when a replacement provider appears mid-listBurners.
      await router.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'tab-active', title: 'Uniswap' },
        makePort(51, 0)
      );
      await router.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'sticky');
      // Remove in-memory provider and cached tab burner so disconnect takes cold listBurners path.
      (router as any).providers.delete('pk-1::https://app.uniswap.org');
      (router as any).tabsById.get(51).burner = null;
      let listStarted!: () => void;
      let listStartedP = new Promise<void>(resolve => {
        listStarted = resolve;
      });
      listBurners.mockImplementationOnce(
        () =>
          new Promise<IShieldBurner[]>(resolve => {
            listStarted();
            resolveList = resolve;
          })
      );
      const disconnectP = router.disconnectTabFromPanel('https://app.uniswap.org');
      await listStartedP;
      // Replacement session created while listBurners is pending.
      await router.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'oneshot');
      resolveList([makeBurner({ mode: 'oneshot', chainId: 8453 })]);
      await disconnectP;
      expect(router.getActiveTabState().zone).toBe('public');
      expect(rotateBurner).not.toHaveBeenCalled();

      // 2. hydrateProviderIfConnected does not re-hydrate a burner after mid-listBurners sticky disconnect.
      const provider = (router as any).providers.get('pk-1::https://app.uniswap.org');
      await router.disconnectTabFromPanel('https://app.uniswap.org');
      rotateBurner.mockClear();
      await router.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'sticky');
      const stickyProvider = (router as any).providers.get('pk-1::https://app.uniswap.org');
      stickyProvider.revoke();
      listStartedP = new Promise<void>(resolve => {
        listStarted = resolve;
      });
      listBurners.mockImplementationOnce(
        () =>
          new Promise<IShieldBurner[]>(resolve => {
            listStarted();
            resolveList = resolve;
          })
      );
      const hydrateP = (router as any).hydrateProviderIfConnected('pk-1', 'https://app.uniswap.org', stickyProvider);
      await listStartedP;
      await router.disconnectTabFromPanel('https://app.uniswap.org');
      resolveList([makeBurner({ mode: 'sticky', chainId: 8453 })]);
      expect(await hydrateP).toBeNull();
      expect(stickyProvider.getConnectedBurner()).toBeNull();
      expect(provider).toBeDefined();

      // 3. applyTabActive re-reads connectedOrigins after listBurners so mid-await disconnect keeps tab private.
      await router.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'sticky');
      (router as any).tabsById.get(51).burner = null;
      listStartedP = new Promise<void>(resolve => {
        listStarted = resolve;
      });
      listBurners.mockImplementationOnce(
        () =>
          new Promise<IShieldBurner[]>(resolve => {
            listStarted();
            resolveList = resolve;
          })
      );
      const tabActiveP = router.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'tab-active', title: 'Uniswap' },
        makePort(51, 0)
      );
      await listStartedP;
      await router.disconnectTabFromPanel('https://app.uniswap.org');
      resolveList([makeBurner({ mode: 'sticky', chainId: 8453 })]);
      await tabActiveP;
      expect(router.getActiveTabState()).toMatchObject({ zone: 'private', burner: null });

      // 4. wallet_switchEthereumChain never attaches tab.burner onto a sibling Private Zone tab.
      await router.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'tab-active', title: 'Tab 52' },
        makePort(52, 0)
      );
      await router.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'sticky');
      (router as any).tabsById.get(51).zone = 'private';
      (router as any).tabsById.get(51).burner = null;
      await router.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'rpc', method: 'wallet_switchEthereumChain', params: [{ chainId: '0xa4b1' }] },
        makePort(52, 0)
      );
      expect((router as any).tabsById.get(51).burner).toBeNull();
      expect((router as any).tabsById.get(52).burner?.chainId).toBe(42161);

      // 5. submitInternalBatch aborts signing if active account switches while /account fetch is in flight.
      const signSlotSpy = jest.fn();
      const signBatchSpy = jest.fn();
      const origFetch = global.fetch;
      let releaseFetch!: () => void;
      const fetchStarted = new Promise<void>(resolve => {
        releaseFetch = resolve;
      });
      let resolveFetch!: (v: any) => void;
      global.fetch = jest.fn(async () => {
        releaseFetch();
        return new Promise(resolve => {
          resolveFetch = resolve;
        });
      }) as any;
      const switchRouter = new ShieldBackRouter({
        isUnlocked: () => true,
        getActiveAccountPublicKey: () => activePk,
        previewAddresses: async () => [{ siteIndex: 0, epoch: 0, address: BURNER_ADDR }],
        listBurners: async () => [makeBurner({ mode: 'sticky', chainId: 8453 })],
        signSlotEvmOp: (async () => {
          signSlotSpy();
          throw new Error('must not sign after account switch');
        }) as any,
        signEvmOp: (async () => {
          signBatchSpy();
          throw new Error('must not sign after account switch');
        }) as any,
        readRpc: async () => '0x0'
      });
      try {
        activePk = 'pk-1';
        const batchP = switchRouter.submitInternalBatch('pk-1', 'https://app.uniswap.org', 8453, [
          { to: '0x3333333333333333333333333333333333333333', value: '0', data: '0x1234' }
        ]);
        await fetchStarted;
        activePk = 'pk-2';
        resolveFetch({
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          text: async () =>
            JSON.stringify({
              chainId: 8453,
              address: BURNER_ADDR,
              mode: 'deduct',
              executor: '0x00000000000000000000000000000000000000e1',
              feeRecipient: '0x00000000000000000000000000000000000000fe',
              needsAuthorization: false,
              authorizationNonce: 0,
              salt: CALIBUR_SALT,
              sequence: '1',
              feeTokens: ['0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'],
              allowedTargets: null,
              balances: [],
              relayerFunded: true
            }),
          json: async () => ({
            chainId: 8453,
            address: BURNER_ADDR,
            mode: 'deduct',
            executor: '0x00000000000000000000000000000000000000e1',
            feeRecipient: '0x00000000000000000000000000000000000000fe',
            needsAuthorization: false,
            authorizationNonce: 0,
            salt: CALIBUR_SALT,
            sequence: '1',
            feeTokens: ['0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'],
            allowedTargets: null,
            balances: [],
            relayerFunded: true
          })
        });
        await batchP.catch(() => undefined);
        expect(signSlotSpy).not.toHaveBeenCalled();
        expect(signBatchSpy).not.toHaveBeenCalled();
      } finally {
        global.fetch = origFetch;
        switchRouter.resetForTests();
      }

      // 6. loadConnectedOrigins clears sessionHydrationPromise on early !isEnabled() return without resetSession.
      let enabled = true;
      let getCalls = 0;
      const prevStorage = (browser as any).storage;
      (browser as any).storage = {
        session: {
          get: jest.fn(async () => {
            getCalls += 1;
            if (getCalls === 1) {
              enabled = false;
              return { shield_connected_origins_v1: ['pk-1::https://stale.example'] };
            }
            return { shield_connected_origins_v1: ['pk-1::https://fresh.example'] };
          }),
          set: jest.fn(async () => undefined)
        }
      };
      const hydRouter = new ShieldBackRouter({
        isEnabled: () => enabled,
        isUnlocked: () => true,
        getActiveAccountPublicKey: () => 'pk-1',
        listBurners: async () => []
      });
      try {
        await hydRouter.ensureSessionHydrated();
        expect(hydRouter.getActiveTabState().connectedOrigins).toBeUndefined();
        expect((hydRouter as any).connectedOrigins.size).toBe(0);
        enabled = true;
        await hydRouter.ensureSessionHydrated();
        expect(hydRouter.getActiveTabState().connectedOrigins).toEqual(['https://fresh.example']);
      } finally {
        (browser as any).storage = prevStorage;
        hydRouter.resetForTests();
      }
    } finally {
      router.resetForTests();
    }
  });

  it('reads live burner in non-target submitInternalBatch and shares rotatingOneShotKeys with onJobSettled', async () => {
    let storedBurner = makeBurner({ mode: 'sticky', chainId: 8453, activeApprovals: [] });
    const getBurner = jest.fn(async () => storedBurner);
    const updateBurner = jest.fn(async (_pk: string, _orig: string, patch: any) => {
      storedBurner = { ...storedBurner, ...patch };
      return storedBurner;
    });
    let lastDigest: Hex = `0x${'aa'.repeat(32)}`;
    const jsonRes = (body: unknown) =>
      ({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        text: async () => JSON.stringify(body),
        json: async () => body
      }) as any;
    const origFetch = global.fetch;
    global.fetch = jest.fn(async (url: any) => {
      const u = String(url);
      if (u.includes('/account')) {
        return jsonRes({
          chainId: 42161,
          address: BURNER_ADDR,
          mode: 'deduct',
          executor: '0x00000000000000000000000000000000000000e1',
          feeRecipient: '0x00000000000000000000000000000000000000e1',
          needsAuthorization: false,
          authorizationNonce: 0,
          salt: CALIBUR_SALT,
          sequence: '1',
          feeTokens: ['0xaf88d065e77c8cC2239327C5EDb3A432268e5831'],
          allowedTargets: null,
          balances: [],
          relayerFunded: true
        });
      }
      if (u.includes('/quote')) {
        return jsonRes({
          chainId: 42161,
          token: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
          recipient: '0x00000000000000000000000000000000000000e1',
          fee: '1000',
          gas: '100000',
          sequence: '1',
          validUntil: Math.floor(Date.now() / 1000) + 120,
          l1Fee: '0',
          signature: `0x${'ab'.repeat(65)}`
        });
      }
      return jsonRes({ id: lastDigest, state: 'succeeded', txHash: `0x${'bb'.repeat(32)}` });
    }) as any;
    const router = new ShieldBackRouter({
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      getBurner,
      updateBurner,
      listBurners: async () => [storedBurner],
      readRpc: async () => '0x0',
      signEvmOp: async (_pk, _orig, cid, req: any) => {
        const digest = batchDigest(
          {
            address: '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00',
            runtimeHash: `0x${'ab'.repeat(32)}`,
            domainName: 'Calibur',
            domainVersion: '1.0.0'
          },
          {
            chainId: cid,
            evmAddress: BURNER_ADDR,
            executor: '0x00000000000000000000000000000000000000e1',
            batchNonce: BigInt(req.batchNonce),
            salt: req.salt,
            deadline: BigInt(req.deadline)
          },
          req.calls.map((c: any) => ({ to: c.to, value: BigInt(c.value), data: c.data }))
        );
        lastDigest = digest;
        // Simulate a concurrent same-epoch approval update arriving before reconciliation.
        storedBurner = {
          ...storedBurner,
          dirtyApprovals: true,
          activeApprovals: [
            {
              chainId: 42161,
              tokenAddress: '0x5555555555555555555555555555555555555555',
              spender: '0x4444444444444444444444444444444444444444',
              amount: '42',
              isUnlimited: false,
              standard: 'erc20',
              updatedAt: 1
            }
          ]
        };
        return {
          op: 'batch',
          digest,
          signature: `0x${'11'.repeat(65)}`
        };
      }
    });
    try {
      const approveData: Hex = `0x095ea7b30000000000000000000000003333333333333333333333333333333333333333${'0'.repeat(63)}5`;
      await router.submitInternalBatch('pk-1', 'https://app.uniswap.org', 42161, [
        { to: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', value: '0', data: approveData }
      ]);
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(getBurner).toHaveBeenCalled();
      expect(storedBurner.activeApprovals.map(a => a.tokenAddress.toLowerCase())).toEqual(
        expect.arrayContaining([
          '0x5555555555555555555555555555555555555555',
          '0xaf88d065e77c8cc2239327c5edb3a432268e5831'
        ])
      );

      // onJobSettled must skip rotateBurner when rotatingOneShotKeys already holds the origin key.
      const rotateBurner = jest.fn(async () => makeBurner({ mode: 'oneshot', epoch: 1 }));
      const oneshotBurner = makeBurner({ mode: 'oneshot', chainId: 42161 });
      const settledRouter = new ShieldBackRouter({
        isUnlocked: () => true,
        getActiveAccountPublicKey: () => 'pk-1',
        getOrCreateBurner: async () => oneshotBurner,
        updateBurner: async (_pk, _orig, patch) => ({ ...oneshotBurner, ...patch }),
        rotateBurner,
        listBurners: async () => [oneshotBurner],
        readRpc: async () => '0x0',
        signEvmOp: async (_pk, _orig, cid, req: any) => {
          const digest = batchDigest(
            {
              address: '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00',
              runtimeHash: `0x${'ab'.repeat(32)}`,
              domainName: 'Calibur',
              domainVersion: '1.0.0'
            },
            {
              chainId: cid,
              evmAddress: BURNER_ADDR,
              executor: '0x00000000000000000000000000000000000000e1',
              batchNonce: BigInt(req.batchNonce),
              salt: req.salt,
              deadline: BigInt(req.deadline)
            },
            req.calls.map((c: any) => ({ to: c.to, value: BigInt(c.value), data: c.data }))
          );
          lastDigest = digest;
          return { op: 'batch', digest, signature: `0x${'11'.repeat(65)}` };
        }
      });
      try {
        settledRouter.setSidePanelOpen(true);
        await settledRouter.handlePageRequest(
          'https://app.uniswap.org',
          { __shield: true, kind: 'tab-active', title: 'Uni' },
          makePort(93, 0)
        );
        await settledRouter.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 42161, 'oneshot');
        (settledRouter as any).rotatingOneShotKeys.add('pk-1::https://app.uniswap.org');
        const txP = settledRouter.handlePageRequest(
          'https://app.uniswap.org',
          {
            __shield: true,
            kind: 'rpc',
            method: 'eth_sendTransaction',
            params: [{ to: '0x3333333333333333333333333333333333333333', value: '0x0', data: '0x1234' }]
          },
          makePort(93, 0)
        );
        const confirm = await waitForPendingConfirm(settledRouter);
        expect(confirm).not.toBeNull();
        settledRouter.resolveConfirm(confirm!.id, true);
        await expect(txP).resolves.toMatchObject({ result: `0x${'bb'.repeat(32)}` });
        await new Promise(resolve => setTimeout(resolve, 25));
        expect(rotateBurner).not.toHaveBeenCalled();
      } finally {
        settledRouter.resetForTests();
      }
    } finally {
      global.fetch = origFetch;
      router.resetForTests();
    }
  });

  it('guards disabled Shield mode across router methods and handleShieldWalletRequest', async () => {
    const disabledRouter = new ShieldBackRouter({
      isEnabled: () => false,
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      broadcastState: () => {
        throw new Error('must not broadcast when disabled');
      }
    });
    disabledRouter.setActiveMobileSession('m1');
    disabledRouter.setSidePanelOpen(true);
    disabledRouter.onTabActivated(1);
    disabledRouter.onTabRemoved(1);
    disabledRouter.onMobileSessionClosed('m1');
    await disabledRouter.onBurnerRotated('pk-1', 'https://app.uniswap.org', makeBurner());
    await disabledRouter.onBurnerUpdated('pk-1', 'https://app.uniswap.org', makeBurner());
    await disabledRouter.onBurnerRetired('pk-1', 'https://app.uniswap.org');
    expect(disabledRouter.getActiveTabState()).toMatchObject({ tabId: null, origin: null, zone: 'private' });
    expect(disabledRouter.getPendingConfirm('missing')).toBeNull();
    expect(disabledRouter.resolveConfirm('missing', true)).toBe(false);
    await expect(disabledRouter.connectTabFromPanel('pk-1', 'https://app.uniswap.org')).rejects.toMatchObject({
      code: 4100
    });
    await expect(disabledRouter.disconnectTabFromPanel('https://app.uniswap.org')).resolves.toMatchObject({
      tabId: null,
      origin: null
    });
    await expect(disabledRouter.switchChainFromPanel('pk-1', 'https://app.uniswap.org', 8453)).rejects.toMatchObject({
      code: 4100
    });
    await expect(disabledRouter.setModeFromPanel('pk-1', 'https://app.uniswap.org', 'sticky')).rejects.toMatchObject({
      code: 4100
    });
    await expect(disabledRouter.submitInternalBatch('pk-1', 'https://app.uniswap.org', 8453, [])).rejects.toMatchObject(
      { code: 4100 }
    );
    await expect(
      disabledRouter.handlePageRequest('https://app.uniswap.org', {
        __shield: true,
        kind: 'rpc',
        method: 'eth_chainId'
      })
    ).resolves.toEqual({ error: { code: 4100, message: 'Burner Shield is disabled' } });

    const mockEnabled = isBurnerShieldEnabled as jest.Mock;
    mockEnabled.mockReturnValue(false);
    try {
      const disabledReqs = [
        { type: WalletMessageType.ShieldResolveConfirmRequest, confirmId: 'c1', approved: true },
        { type: WalletMessageType.ShieldGetPendingConfirmRequest, confirmId: 'c1' },
        {
          type: WalletMessageType.ShieldConnectTabRequest,
          accountPublicKey: 'pk-1',
          origin: 'https://app.uniswap.org',
          chainId: 8453
        },
        { type: WalletMessageType.ShieldDisconnectTabRequest, origin: 'https://app.uniswap.org' },
        {
          type: WalletMessageType.ShieldSwitchChainRequest,
          accountPublicKey: 'pk-1',
          origin: 'https://app.uniswap.org',
          chainId: 8453
        },
        {
          type: WalletMessageType.ShieldSetModeRequest,
          accountPublicKey: 'pk-1',
          origin: 'https://app.uniswap.org',
          mode: 'sticky'
        },
        {
          type: WalletMessageType.ShieldSubmitInternalBatchRequest,
          accountPublicKey: 'pk-1',
          origin: 'https://app.uniswap.org',
          chainId: 8453,
          calls: []
        }
      ];
      for (const req of disabledReqs) {
        await expect(handleShieldWalletRequest(req as any)).rejects.toBeInstanceOf(PublicError);
      }
      await expect(
        handleShieldWalletRequest({ type: WalletMessageType.ShieldGetActiveTabStateRequest } as any)
      ).resolves.toMatchObject({ type: WalletMessageType.ShieldGetActiveTabStateResponse });
      await expect(
        handleShieldWalletRequest({ type: WalletMessageType.ShieldSetSidePanelOpenRequest, open: false } as any)
      ).resolves.toMatchObject({ type: WalletMessageType.ShieldSetSidePanelOpenResponse });
      await expect(handleShieldWalletRequest({ type: 'UNKNOWN' } as any)).resolves.toBeNull();
    } finally {
      mockEnabled.mockReturnValue(true);
      shieldBackRouter.resetForTests();
    }
  });

  it('handles storage failures, delete deltas before hydration, session clear fallback, and broadcast errors', async () => {
    const origStorage = (browser as any).storage;
    const origTabs = browser.tabs;
    const origWindows = browser.windows;
    const setMock = jest.fn(async () => undefined);
    (browser as any).storage = {
      session: {
        get: async () => {
          throw new Error('session get failed');
        },
        set: () => {
          throw new Error('session set failed');
        }
      }
    };
    const router = new ShieldBackRouter({
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      listBurners: async () => [],
      broadcastState: () => {
        throw new Error('broadcast failed');
      }
    });
    try {
      // Trigger pendingOriginDeltas delete branch and session storage throw resilience.
      (router as any).connectedOrigins.add('pk-1::https://app.uniswap.org');
      (router as any).unmarkOriginConnected('pk-1', 'https://app.uniswap.org');
      await router.ensureSessionHydrated();
      expect((router as any).connectedOrigins.has('pk-1::https://app.uniswap.org')).toBe(false);

      // clearPersistedConnectedOrigins falls back to set([]) when remove is absent, and catches throws.
      (browser as any).storage = { session: { set: setMock } };
      (router as any).clearPersistedConnectedOrigins();
      expect(setMock).toHaveBeenCalledWith({ shield_connected_origins_v1: [] });
      (browser as any).storage = {
        session: {
          remove: () => {
            throw new Error('remove boom');
          }
        }
      };
      (router as any).clearPersistedConnectedOrigins();

      // Default tab message and confirm window helpers no-op cleanly when APIs are missing.
      (browser as any).tabs = {};
      (browser as any).windows = {};
      await (router as any).deps().sendTabMessage(1, { __shieldEvent: true, event: 'accountsChanged', args: [[]] });
      await (router as any).deps().openFallbackConfirmWindow('cfm-1');

      // Invalid tab id and unknown mobile session are ignored.
      router.onTabActivated(-5);
      router.onMobileSessionClosed('unknown-session');
      expect(router.getPendingConfirm('missing')).toBeNull();
      expect(router.resolveConfirm('missing', false)).toBe(false);
    } finally {
      (browser as any).storage = origStorage;
      (browser as any).tabs = origTabs;
      (browser as any).windows = origWindows;
      router.resetForTests();
    }
  });

  it('handles wrapped native/nft-all/malformed token metadata, simulation revertReason, and clamped confirm resolution', async () => {
    const wrapped = SHIELD_CHAIN_METADATA[8453]!.wrappedNative;
    const weirdToken = '0x4444444444444444444444444444444444444444' as Address;
    const router = new ShieldBackRouter({
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      getOrCreateBurner: async () => makeBurner(),
      listBurners: async () => [makeBurner()],
      readRpc: async (_cid, _method, params) => {
        const call = (params as Array<{ to?: string; data?: string }>)?.[0];
        if (call?.to?.toLowerCase() === weirdToken.toLowerCase()) {
          // Malformed decimals and invalid bytes32 symbol.
          if (call.data?.startsWith('0x313ce567')) return '0x1234';
          return `0x${'ff'.repeat(32)}`;
        }
        return '0x0';
      }
    });
    try {
      (router as any).connectedOrigins.add('pk-1::https://app.uniswap.org');
      (router as any).sessionHydrated = true;
      router.setSidePanelOpen(true);
      await router.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'tab-active', title: 'Uni' },
        makePort(11, 0)
      );

      // Confirmation with unrelated pending confirm tests origin/account skipping in rejectPendingConfirmsForOrigin.
      const otherTimer = setTimeout(() => {}, 60_000);
      (router as any).pendingConfirms.set('other-origin', {
        view: { id: 'other-origin', origin: 'https://other.example' },
        accountPublicKey: 'pk-1',
        resolve: () => {},
        timer: otherTimer
      });
      const otherAcctTimer = setTimeout(() => {}, 60_000);
      (router as any).pendingConfirms.set('other-acct', {
        view: { id: 'other-acct', origin: 'https://app.uniswap.org' },
        accountPublicKey: 'pk-other',
        resolve: () => {},
        timer: otherAcctTimer
      });
      expect((router as any).rejectPendingConfirmsForOrigin('https://app.uniswap.org', 'pk-1')).toBe(false);

      const confirmP = (router as any).requestUserConfirmation(
        {
          kind: 'tx',
          origin: 'https://app.uniswap.org',
          chainId: 8453,
          burner: makeBurner(),
          simulation: {
            ok: false,
            gasEstimate: null,
            limitedSimulation: true,
            revertReason: 'INSUFFICIENT_OUTPUT_AMOUNT',
            assetChanges: [
              { token: wrapped, amount: 100n, direction: 'in', tokenType: 'erc20' },
              { token: weirdToken, amount: 50n, direction: 'out', tokenType: 'erc20' }
            ],
            approvalChanges: []
          },
          detectedApprovals: [
            {
              callIndex: 0,
              standard: 'nft-all',
              token: weirdToken,
              spender: '0x3333333333333333333333333333333333333333',
              amount: 1n,
              isUnlimited: true
            },
            {
              callIndex: 1,
              standard: 'erc20',
              token: wrapped,
              spender: '0x3333333333333333333333333333333333333333',
              amount: 10n,
              isUnlimited: false
            }
          ]
        },
        'pk-1'
      );
      const pending = await waitForPendingConfirm(router);
      expect(pending?.feeEstimateUsd).toBe('~$0.02');
      expect(pending?.simulation?.revertReason).toBe('INSUFFICIENT_OUTPUT_AMOUNT');
      expect(pending?.simulation?.assetChanges[0]?.tokenSymbol).toBe('WETH');
      expect(pending?.detectedApprovals?.[1]?.tokenDecimals).toBe(18);
      expect(router.resolveConfirm(pending!.id, true, [{ to: weirdToken, value: '0', data: '0x1234' }])).toBe(true);
      await expect(confirmP).resolves.toMatchObject({
        approved: true,
        clampedCalls: [{ to: weirdToken, value: 0n, data: '0x1234' }]
      });
    } finally {
      router.resetForTests();
    }
  });

  it('handles panel/event guards, session-epoch races, unsupported origins, mobile sessions, and RPC error mapping', async () => {
    const mobileSpy = platform.isMobile as jest.Mock;
    let activePk: string | null = 'pk-1';
    let unlocked = true;
    const router = new ShieldBackRouter({
      isUnlocked: () => unlocked,
      getActiveAccountPublicKey: () => activePk,
      getOrCreateBurner: async () => makeBurner({ mode: 'sticky', chainId: 8453 }),
      updateBurner: async (_pk, _orig, patch) => makeBurner({ ...patch, chainId: patch.chainId ?? 8453 }),
      listBurners: async () => [],
      readRpc: async (_cid, method) => {
        if (method === 'eth_blockNumber') return Promise.reject('non-error rpc failure');
        return '0x0';
      },
      previewAddresses: async () => []
    });
    try {
      // Unsupported chain and session-change guards.
      await expect(router.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 999_999)).rejects.toMatchObject({
        code: 4902
      });
      await expect(router.submitInternalBatch('pk-1', 'https://app.uniswap.org', 999_999, [])).rejects.toMatchObject({
        code: 4902
      });
      await expect(
        router.submitInternalBatch('pk-1', 'https://app.uniswap.org', 8453, [
          { to: BURNER_ADDR, value: '', data: '0x' }
        ])
      ).rejects.toMatchObject({ code: 4100 });
      await expect(
        router.submitInternalBatch('pk-1', 'https://app.uniswap.org', 8453, [], { siteIndex: 2, epoch: 1 })
      ).rejects.toMatchObject({ code: -32603 });

      // disconnectTabFromPanel when locked or never public is a safe no-op.
      unlocked = false;
      expect((await router.disconnectTabFromPanel('https://app.uniswap.org')).zone).toBe('private');
      await expect(
        router.handlePageRequest('https://app.uniswap.org', {
          __shield: true,
          kind: 'rpc',
          method: 'eth_requestAccounts'
        })
      ).resolves.toMatchObject({ error: { code: 4100 } });

      // Missing active account key throws 4100.
      unlocked = true;
      activePk = null;
      await expect(
        router.handlePageRequest('https://app.uniswap.org', {
          __shield: true,
          kind: 'rpc',
          method: 'eth_requestAccounts'
        })
      ).resolves.toMatchObject({ error: { code: 4100 } });
      activePk = 'pk-1';

      // Invalid origins on tab-active: subframe and hidden are ignored cleanly.
      expect(
        await router.handlePageRequest(
          'http://insecure.example',
          { __shield: true, kind: 'tab-active', title: 'X' },
          makePort(5, 1)
        )
      ).toEqual({ __shield: true, ignored: 'subframe' });
      expect(
        await router.handlePageRequest(
          'http://insecure.example',
          { __shield: true, kind: 'tab-active', title: 'X', visibilityState: 'hidden' },
          makePort(5, 0)
        )
      ).toEqual({ __shield: true, ignored: 'inactive' });

      // Read-only RPC non-Error catch maps to code 4900 with generic message.
      expect(
        await router.handlePageRequest('https://app.uniswap.org', {
          __shield: true,
          kind: 'rpc',
          method: 'eth_blockNumber'
        })
      ).toEqual({ error: { code: 4900, message: 'Burner Shield request failed' } });

      // Mobile session connect, switchChain, revoke, and invalid-origin cleanup.
      mobileSpy.mockReturnValue(true);
      await router.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'rpc', method: 'eth_requestAccounts' },
        undefined,
        'mob-1'
      );
      expect(router.getActiveTabState()).toMatchObject({ origin: 'https://app.uniswap.org', zone: 'public' });
      await router.handlePageRequest(
        'https://app.uniswap.org',
        {
          __shield: true,
          kind: 'rpc',
          method: 'wallet_switchEthereumChain',
          params: [{ chainId: toHex(42161) }]
        },
        undefined,
        'mob-2'
      );
      await router.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'rpc', method: 'wallet_revokePermissions' },
        undefined,
        'mob-3'
      );
      // Burner update with different chainId on mobile session detects chainChanged.
      await router.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'sticky');
      await router.onBurnerUpdated('pk-1', 'https://app.uniswap.org', makeBurner({ chainId: 42161 }));
      // Invalid origin tab-active on named mobile session cleans up default session.
      (router as any).mobileSessions.set('__default__', {
        origin: 'https://def.example',
        zone: 'private',
        chainId: 8453,
        burner: null
      });
      expect(
        await router.handlePageRequest(
          'http://insecure.example',
          { __shield: true, kind: 'tab-active', title: 'Bad' },
          undefined,
          'mob-1'
        )
      ).toEqual({ __shield: true, ignored: 'unsupported-origin' });

      // onBurnerRotated / onBurnerUpdated / onBurnerRetired run after lazy hydration when unhydrated.
      router.resetForTests();
      await router.onBurnerRotated('pk-1', 'https://app.uniswap.org', makeBurner());
      router.resetForTests();
      await router.onBurnerUpdated('pk-1', 'https://app.uniswap.org', makeBurner());
      router.resetForTests();
      await router.onBurnerRetired('pk-1', 'https://app.uniswap.org');

      // hydrateProviderIfConnected revokes provider when origin is no longer connected.
      const provider = (router as any).providerFor('pk-1', 'https://app.uniswap.org');
      provider.hydrateConnectedBurner(makeBurner());
      expect(await (router as any).hydrateProviderIfConnected('pk-1', 'https://app.uniswap.org', provider)).toBeNull();
      expect(provider.getConnectedBurner()).toBeNull();

      // rotateOneShotOnce ignores duplicate key and stale epoch.
      (router as any).rotatingOneShotKeys.add('pk-1::https://app.uniswap.org');
      await (router as any).rotateOneShotOnce('pk-1', 'https://app.uniswap.org', 8453);
      (router as any).rotatingOneShotKeys.delete('pk-1::https://app.uniswap.org');
      await (router as any).rotateOneShotOnce('pk-1', 'https://app.uniswap.org', 8453, -999);

      // resetSession removes __default__ mobile entry when running on desktop.
      mobileSpy.mockReturnValue(false);
      (router as any).mobileSessions.set('__default__', {
        origin: 'https://app.uniswap.org',
        zone: 'public',
        chainId: 8453,
        burner: makeBurner()
      });
      (router as any).activeMobileSessionId = '__default__';
      router.resetSession();
      expect((router as any).mobileSessions.has('__default__')).toBe(false);
      expect((router as any).activeMobileSessionId).toBeNull();
    } finally {
      mobileSpy.mockReturnValue(false);
      router.resetForTests();
    }
  });

  it('aborts panel mutations and slot batch submission when session epoch resets mid-flight', async () => {
    let releaseList!: (v: IShieldBurner[]) => void;
    let releasePreview!: (v: Array<{ siteIndex: number; epoch: number; address: Address }>) => void;
    const router = new ShieldBackRouter({
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      getOrCreateBurner: async () => {
        router.resetSession();
        return makeBurner();
      },
      updateBurner: async () => {
        router.resetSession();
        return makeBurner();
      },
      listBurners: () =>
        new Promise(resolve => {
          releaseList = resolve;
        }),
      previewAddresses: () =>
        new Promise(resolve => {
          releasePreview = resolve;
        })
    });
    try {
      await expect(router.connectTabFromPanel('pk-1', 'https://app.uniswap.org')).rejects.toMatchObject({ code: 4100 });
      await expect(router.setModeFromPanel('pk-1', 'https://app.uniswap.org', 'oneshot')).rejects.toMatchObject({
        code: 4100
      });

      const slotP = router.submitInternalBatch(
        'pk-1',
        'https://app.uniswap.org',
        8453,
        [{ to: BURNER_ADDR, value: '0', data: '0x' }],
        { siteIndex: 1, epoch: 0 }
      );
      router.resetSession();
      releasePreview([{ siteIndex: 1, epoch: 0, address: BURNER_ADDR }]);
      await expect(slotP).rejects.toMatchObject({ code: 4100 });

      const tabActiveP = router.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'tab-active', title: 'Race' },
        makePort(21, 0)
      );
      await new Promise(resolve => setTimeout(resolve, 10));
      router.resetSession();
      releaseList([]);
      await expect(tabActiveP).resolves.toEqual({ __shield: true, ignored: 'stale' });
    } finally {
      router.resetForTests();
    }
  });

  it('covers target slot matching existing burner, epoch/address assertions, oneshot settlement error logging, and mobile/tab event guards', async () => {
    const mobileSpy = platform.isMobile as jest.Mock;
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const origFetch = global.fetch;
    let lastDigest: Hex = `0x${'aa'.repeat(32)}`;
    const jsonRes = (body: unknown) =>
      ({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        text: async () => JSON.stringify(body),
        json: async () => body
      }) as any;
    global.fetch = jest.fn(async (url: any) => {
      const s = String(url);
      if (s.includes('/account')) {
        return jsonRes({
          chainId: 8453,
          address: BURNER_ADDR,
          mode: 'sponsor',
          executor: '0x00000000000000000000000000000000000000e1',
          feeRecipient: null,
          needsAuthorization: false,
          authorizationNonce: 0,
          salt: CALIBUR_SALT,
          sequence: '1',
          feeTokens: [],
          allowedTargets: null,
          balances: [],
          relayerFunded: true
        });
      }
      return jsonRes({ id: lastDigest, state: 'succeeded', txHash: `0x${'bb'.repeat(32)}` });
    }) as any;

    const existingSlot = makeBurner({ siteIndex: 3, epoch: 2, chainId: 8453, mode: 'oneshot' });
    const router = new ShieldBackRouter({
      isUnlocked: () => true,
      getActiveAccountPublicKey: () => 'pk-1',
      getOrCreateBurner: async () => existingSlot,
      previewAddresses: async () => [{ siteIndex: 3, epoch: 2, address: BURNER_ADDR }],
      listBurners: async () => [existingSlot],
      updateBurner: async (_pk, _orig, patch) => ({ ...existingSlot, ...patch }),
      rotateBurner: async () => {
        throw new Error('rotate failed');
      },
      signSlotEvmOp: async (_pk, _site, _epoch, cid, req: any) => {
        const digest = batchDigest(
          {
            address: '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00',
            runtimeHash: `0x${'ab'.repeat(32)}`,
            domainName: 'Calibur',
            domainVersion: '1.0.0'
          },
          {
            chainId: cid,
            evmAddress: BURNER_ADDR,
            executor: '0x00000000000000000000000000000000000000e1',
            batchNonce: BigInt(req.batchNonce),
            salt: req.salt,
            deadline: BigInt(req.deadline)
          },
          req.calls.map((c: any) => ({ to: c.to, value: BigInt(c.value), data: c.data }))
        );
        lastDigest = digest;
        return { op: 'batch', digest, signature: `0x${'11'.repeat(65)}` };
      },
      signEvmOp: async (_pk, _orig, cid, req: any) => {
        const digest = batchDigest(
          {
            address: '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00',
            runtimeHash: `0x${'ab'.repeat(32)}`,
            domainName: 'Calibur',
            domainVersion: '1.0.0'
          },
          {
            chainId: cid,
            evmAddress: BURNER_ADDR,
            executor: '0x00000000000000000000000000000000000000e1',
            batchNonce: BigInt(req.batchNonce),
            salt: req.salt,
            deadline: BigInt(req.deadline)
          },
          req.calls.map((c: any) => ({ to: c.to, value: BigInt(c.value), data: c.data }))
        );
        lastDigest = digest;
        return { op: 'batch', digest, signature: `0x${'11'.repeat(65)}` };
      },
      readRpc: async () => '0x0'
    });
    try {
      // Matched existing slot burner submits cleanly and updates slot burner state.
      await expect(
        router.submitInternalBatch(
          'pk-1',
          'recovered://slot-3',
          8453,
          [{ to: '0x3333333333333333333333333333333333333333', value: '0', data: '0x1234' }],
          { siteIndex: 3, epoch: 2 }
        )
      ).resolves.toMatchObject({ txHash: `0x${'bb'.repeat(32)}` });

      // onJobSettled logs warning when rotateBurner throws for an active oneshot burner.
      router.setSidePanelOpen(true);
      await router.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'oneshot');
      const txP = router.handlePageRequest(
        'https://app.uniswap.org',
        {
          __shield: true,
          kind: 'rpc',
          method: 'eth_sendTransaction',
          params: [{ to: '0x3333333333333333333333333333333333333333', value: '0x0', data: '0x5678' }]
        },
        makePort(88, 0)
      );
      const confirm = await waitForPendingConfirm(router);
      expect(confirm).not.toBeNull();
      router.resolveConfirm(confirm!.id, true);
      await expect(txP).resolves.toMatchObject({ result: `0x${'bb'.repeat(32)}` });
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(warnSpy).toHaveBeenCalled();

      // applyTabActive returns ok without mutating state when neither ext tab nor mobile context.
      expect(
        await router.handlePageRequest('https://app.uniswap.org', {
          __shield: true,
          kind: 'tab-active',
          title: 'Desktop no tab'
        })
      ).toEqual({ __shield: true, ok: true });

      // applyTabActive upgrades activeMobileSessionId from __default__ and cleans up old origin.
      mobileSpy.mockReturnValue(true);
      (router as any).mobileSessions.set('__default__', {
        origin: 'https://old.example',
        zone: 'private',
        chainId: 8453,
        burner: null
      });
      (router as any).activeMobileSessionId = '__default__';
      (router as any).lastMobileActivationSeq = 99;
      await router.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'tab-active', title: 'New' },
        undefined,
        'mob-upgrade'
      );
      expect((router as any).mobileSessions.has('__default__')).toBe(false);

      // onBurnerRotated and onBurnerRetired emit snapshot when rejecting a confirm for disconnected origin.
      const t1 = setTimeout(() => {}, 60_000);
      (router as any).pendingConfirms.set('disc-cfm', {
        view: { id: 'disc-cfm', origin: 'https://disconnected.example' },
        accountPublicKey: 'pk-1',
        resolve: () => {},
        timer: t1
      });
      await router.onBurnerRotated(
        'pk-1',
        'https://disconnected.example',
        makeBurner({ origin: 'https://disconnected.example' })
      );
      expect((router as any).pendingConfirms.has('disc-cfm')).toBe(false);

      // onBurnerUpdated detects chainChanged from public tab state even without cached provider chainId.
      (router as any).connectedOrigins.add('pk-1::https://tabonly.example');
      (router as any).tabsById.set(77, {
        tabId: 77,
        origin: 'https://tabonly.example',
        zone: 'public',
        chainId: 8453,
        burner: makeBurner({ origin: 'https://tabonly.example', chainId: 8453 })
      });
      await router.onBurnerUpdated(
        'pk-1',
        'https://tabonly.example',
        makeBurner({ origin: 'https://tabonly.example', chainId: 42161 })
      );
      expect((router as any).tabsById.get(77)?.chainId).toBe(42161);

      // disconnectTabFromPanel discovers public mobile session and falls back to listBurners.
      (router as any).mobileSessions.set('mob-pub', {
        origin: 'https://app.uniswap.org',
        zone: 'public',
        chainId: 8453,
        burner: existingSlot
      });
      (router as any).connectedOrigins.add('pk-1::https://app.uniswap.org');
      (router as any).providers.delete('pk-1::https://app.uniswap.org');
      const discSnap = await router.disconnectTabFromPanel('https://app.uniswap.org');
      expect(discSnap.zone).toBe('private');

      // wallet_switchEthereumChain on a new mobile session without connected burner creates private session entry.
      await router.handlePageRequest(
        'https://fresh-mobile.example',
        { __shield: true, kind: 'rpc', method: 'wallet_switchEthereumChain', params: [{ chainId: toHex(42161) }] },
        undefined,
        'mob-fresh'
      );
      expect((router as any).mobileSessions.get('mob-fresh')).toMatchObject({
        origin: 'https://fresh-mobile.example',
        zone: 'private',
        chainId: 42161
      });
    } finally {
      warnSpy.mockRestore();
      mobileSpy.mockReturnValue(false);
      global.fetch = origFetch;
      router.resetForTests();
    }
  });
});
