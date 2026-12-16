/**
 * @jest-environment node
 */
import { encodeFunctionResult, erc20Abi, type Address } from 'viem';

import { extensionBadgeArbiter } from 'lib/extension/badge-arbiter';
import type { IShieldBurner } from 'lib/miden/db/types';
import type { ShieldTabStateSnapshot } from 'lib/shield/bridge-types';

import { ShieldBackRouter } from './shield-router';

jest.mock('lib/evm-relay/base-url', () => ({
  getRelayBaseUrl: () => 'https://relay.invalid'
}));

jest.mock('lib/remote-config/values', () => ({
  ...jest.requireActual('lib/remote-config/values'),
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
    (globalThis as any).fetch = jest.fn(async (url: string) => {
      if (String(url).includes('/account')) {
        return {
          ok: true,
          json: async () => ({
            chainId: 8453,
            address: BURNER_ADDR,
            mode: 'sponsor',
            feeRecipient: null,
            executor: '0x00000000000000000000000000000000000000e1',
            needsAuthorization: false,
            authorizationNonce: 0,
            salt: `0x${'00'.repeat(32)}`,
            sequence: '0',
            feeTokens: [],
            allowedTargets: null,
            balances: [],
            relayerFunded: true
          })
        };
      }
      if (String(url).includes('/simulate')) {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            gasEstimate: '50000',
            limitedSimulation: false,
            assetChanges: [],
            approvalChanges: []
          })
        };
      }
      return { ok: true, json: async () => ({}) };
    });
    try {
      router.setSidePanelOpen(true);
      await router.handlePageRequest(
        'https://app.uniswap.org',
        { __shield: true, kind: 'rpc', method: 'eth_requestAccounts' },
        makePort(61, 0)
      );
      const approveCall = `0x095ea7b30000000000000000000000003333333333333333333333333333333333333333${'0'.repeat(63)}5`;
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
      await new Promise(resolve => setTimeout(resolve, 25));
      const pending = router.getActiveTabState().pendingConfirm;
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
    await router.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 8453, 'sticky');
    router.onBurnerUpdated('pk-1', 'https://app.uniswap.org', cleanBurner);
    expect(router.getActiveTabState().burner?.dirtyApprovals).toBe(false);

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
          salt: `0x${'00'.repeat(32)}`,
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
      await new Promise(resolve => setTimeout(resolve, 25));
      const assetChange = router.getActiveTabState().pendingConfirm?.simulation?.assetChanges[0];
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
      updateBurner
    });

    const snap = await router.connectTabFromPanel('pk-1', 'https://app.uniswap.org', 42161, 'oneshot');
    expect(updateBurner).toHaveBeenCalledWith('pk-1', 'https://app.uniswap.org', {
      mode: 'oneshot',
      chainId: 42161
    });
    expect(snap.chainId).toBe(42161);
    expect(snap.burner).toMatchObject({ mode: 'oneshot', chainId: 42161 });
  });
});
