/* eslint-disable import/first */
/**
 * Coverage tests for `lib/miden/back/main.ts` — the message dispatcher
 * that wires intercom requests to backend Actions and the WASM client.
 *
 * `processRequest` is internal, so we exercise it by injecting requests
 * through the mocked `intercom.onRequest` registration.
 */

// Use globalThis for shared mock state because jest.mock factories are
// hoisted and run before const declarations evaluate.
const _g = globalThis as any;
_g.__mainTest = {
  onRequest: jest.fn(),
  onNotFound: jest.fn(),
  onDisconnect: jest.fn(),
  broadcast: jest.fn(),
  storeWatch: jest.fn(),
  doSync: jest.fn(),
  resetSyncBackoffForEndpointChange: jest.fn(),
  releaseGuardianRecoveriesOnEndpointChange: jest.fn(),
  startTransactionProcessing: jest.fn(),
  resetMidenClient: jest.fn(),
  loadEndpointOverrides: jest.fn(),
  initBridgeConfig: jest.fn(async () => undefined),
  burnerShieldEnabled: true,
  bridgeConfigListeners: [] as Array<() => void>,
  swSignCallback: jest.fn(async () => new Uint8Array([0xab, 0xcd])),
  retrySwapPaybackVerification: jest.fn(async (_txId: string) => true),
  client: {
    importNoteBytes: jest.fn(),
    syncState: jest.fn(),
    exportNote: jest.fn(),
    getInputNote: jest.fn()
  }
};

jest.mock('lib/miden/storage-health', () => {
  const actual = jest.requireActual('lib/miden/storage-health');
  return {
    ...actual,
    assertWalletStorageAvailable: jest.fn(actual.assertWalletStorageAvailable),
    markWalletStorageUnavailable: jest.fn(actual.markWalletStorageUnavailable)
  };
});

jest.mock('lib/miden/back/defaults', () => ({
  PublicError: jest.requireActual('lib/miden/back/public-error').PublicError,
  intercom: {
    onRequest: (cb: any) => (globalThis as any).__mainTest.onRequest(cb),
    onNotFound: (cb: any) => (globalThis as any).__mainTest.onNotFound(cb),
    onDisconnect: (port: any, cb: any) => (globalThis as any).__mainTest.onDisconnect(port, cb),
    broadcast: (msg: any) => (globalThis as any).__mainTest.broadcast(msg),
    isConnected: () => true
  }
}));

jest.mock('lib/miden/back/store', () => ({
  store: {
    getState: () => (globalThis as any).__mainTest.sidebarStoreState ?? { vault: null, currentAccount: null },
    watch: jest.fn(),
    map: () => ({ watch: (cb: any) => (globalThis as any).__mainTest.storeWatch(cb) })
  },
  withUnlocked: (run: (state: { vault: unknown }) => unknown) => {
    const state = (globalThis as any).__mainTest.sidebarStoreState ?? { vault: null, currentAccount: null };
    if (!state.vault) throw new Error('Wallet is locked');
    return run({ vault: state.vault });
  },
  toFront: jest.fn()
}));

jest.mock('./sync-manager', () => ({
  doSync: (force?: boolean) => (globalThis as any).__mainTest.doSync(force),
  resetSyncBackoffForEndpointChange: () => (globalThis as any).__mainTest.resetSyncBackoffForEndpointChange()
}));

jest.mock('./guardian-recovery', () => ({
  releaseGuardianRecoveriesOnEndpointChange: () =>
    (globalThis as any).__mainTest.releaseGuardianRecoveriesOnEndpointChange()
}));

jest.mock('lib/miden/swap/payback-claim', () => ({
  retrySwapPaybackVerification: (txId: string) => (globalThis as any).__mainTest.retrySwapPaybackVerification(txId)
}));

jest.mock('./transaction-processor', () => ({
  startTransactionProcessing: () => (globalThis as any).__mainTest.startTransactionProcessing(),
  // The reverse-IPC sign handler's fallback signer (issue #260, slice 5).
  swSignCallback: (...a: any[]) => (globalThis as any).__mainTest.swSignCallback(...a)
}));

// Keep the REAL proxy (handleOffscreenSignRequest / midenClientProxy) but replace
// the two FIRE-AND-FORGET handlers with spies so the reverse-IPC listener's routing
// of them is observable: `markOpStarted` for the OFFSCREEN_OP_STARTED execution-start
// signal (issue #260 flip-prep #3), `handleOffscreenStageEvent` for the
// OFFSCREEN_STAGE_EVENT per-step stage stamp (PR #524). `reloadOffscreenEndpointOverrides`
// is spied for the same reason — its real body is a no-op with the flag off, which
// would make "did the handler invalidate the offscreen realm?" unobservable here (the
// message itself is covered in miden-client-proxy.test.ts).
jest.mock('lib/miden/back/miden-client-proxy', () => {
  const actual = jest.requireActual('lib/miden/back/miden-client-proxy');
  let nextRecordGen = 0;
  return {
    ...actual,
    markOpStarted: jest.fn(),
    acknowledgeRecoveryImportStart: jest.fn(() => undefined),
    handleOffscreenStageEvent: jest.fn(),
    handleOffscreenSubmitGate: jest.fn(async () => ({ ok: true })),
    beginOffscreenSubmitRecord: jest.fn(() => ++nextRecordGen),
    recordOffscreenSubmitRefusal: jest.fn(),
    reloadOffscreenEndpointOverrides: jest.fn(async () => true)
  };
});

const proxyMock: any = jest.requireMock('lib/miden/back/miden-client-proxy');

// In-memory storage so connectivity-state's mirror (the copy the popup renders, and
// the thing an SW restart leaves behind) is both harmless and READABLE here.
_g.__mainConnStore = {} as Record<string, any>;
jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () => ({
    get: async (keys: string[]) => {
      const out: Record<string, any> = {};
      for (const k of keys)
        if (k in (globalThis as any).__mainConnStore) out[k] = (globalThis as any).__mainConnStore[k];
      return out;
    },
    set: async (items: Record<string, any>) => {
      Object.assign((globalThis as any).__mainConnStore, items);
    },
    remove: async (keys: string[]) => {
      for (const k of keys) delete (globalThis as any).__mainConnStore[k];
    }
  })
}));

// Keep the REAL connectivity-state — the listener validates against its canonical
// CONNECTIVITY_CATEGORIES list, and the tests below assert on the snapshot (and its
// storage mirror) the real mutators produce, which is the only way "the SW's node
// issue survived an offscreen prover clear" can be pinned. `applyConnectivityReport`
// is wrapped in a spy that still RUNS the real implementation, so the routing/
// validation tests can assert on the call while the behavioural ones read state.
jest.mock('lib/miden/activity/connectivity-state', () => {
  const actual = jest.requireActual('lib/miden/activity/connectivity-state');
  return {
    ...actual,
    applyConnectivityReport: jest.fn(actual.applyConnectivityReport)
  };
});
const connectivityMock: any = jest.requireMock('lib/miden/activity/connectivity-state');

// The #260 offscreen client proxy reads (getAccount/syncState/exportNote/
// getInputNoteDetails) through the `lib/...` alias of miden-client, which jest
// mocks separately from the relative specifier below; delegate the alias to the
// same mock so the proxy's flag-off passthrough hits it.
// `queueNoteImport` is the manual import's only safety net when the pipeline is
// abandoned, so it has to be observable rather than reaching the real storage queue.
const mockQueueNoteImport = jest.fn(async (_bytes: string) => {});
jest.mock('lib/miden/activity', () => ({
  queueNoteImport: (bytes: string) => mockQueueNoteImport(bytes)
}));

jest.mock('lib/miden/sdk/miden-client', () => jest.requireMock('../sdk/miden-client'));
jest.mock('../sdk/miden-client', () => ({
  getMidenClient: async () => (globalThis as any).__mainTest.client,
  getCurrentWasmLockHold: () => (globalThis as any).__mainTest.currentHold ?? null,
  // Models hold OWNERSHIP: the manual note import re-checks its hold between the import
  // and the trailing sync, so a mock that hands out no hold makes that guard throw on
  // every import and one that never revokes it makes the guard untestable.
  withWasmClientLock: async <T>(fn: (hold: object) => Promise<T>) => {
    const hold = {};
    (globalThis as any).__mainTest.currentHold = hold;
    try {
      return await fn(hold);
    } finally {
      if ((globalThis as any).__mainTest.currentHold === hold) {
        (globalThis as any).__mainTest.currentHold = null;
      }
    }
  },
  runWhenClientIdle: () => {},
  resetMidenClient: async () => (globalThis as any).__mainTest.resetMidenClient()
}));

jest.mock('lib/miden-chain/effective-endpoints', () => ({
  getEffectiveNetworkName: () => 'testnet',
  getEffectiveRpcUrl: () => (globalThis as any).__mainTest.recoveryRpc ?? 'https://node.invalid',
  getEndpointState: () => ({ override: null, feeFaucetId: undefined }),
  whenEndpointOverridesLoaded: async () => undefined,
  loadEndpointOverrides: async () => (globalThis as any).__mainTest.loadEndpointOverrides(),
  subscribeEffectiveEndpoints: jest.fn(),
  // The delivery sweep's pass reads it; without it every pass throws and leaves no idle finding to test.
  isNoteTransportConfigured: () => true
}));

jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  ...jest.requireActual('@miden-sdk/miden-sdk/lazy'),
  getWasmOrThrow: async () => ({}),
  NoteFile: { deserialize: () => ({ noteType: () => 'NoteDetails', noteId: () => undefined, free: () => {} }) }
}));

jest.mock('lib/remote-config/runtime', () => {
  const actual = jest.requireActual('lib/remote-config/runtime');
  return {
    ...actual,
    initBridgeConfig: async () => (globalThis as any).__mainTest.initBridgeConfig(),
    subscribeBridgeConfig: (listener: () => void) => {
      (globalThis as any).__mainTest.bridgeConfigListeners.push(listener);
      return actual.subscribeBridgeConfig(listener);
    }
  };
});

jest.mock('lib/remote-config/values', () => ({
  ...jest.requireActual('lib/remote-config/values'),
  isBurnerShieldEnabled: () => (globalThis as any).__mainTest.burnerShieldEnabled
}));

const mockOnRequest = _g.__mainTest.onRequest;
const mockOnNotFound = _g.__mainTest.onNotFound;
const mockBroadcast = _g.__mainTest.broadcast;
const mockStoreWatch = _g.__mainTest.storeWatch;
const mockDoSync = _g.__mainTest.doSync;
const mockStartTransactionProcessing = _g.__mainTest.startTransactionProcessing;
const mockResetMidenClient = _g.__mainTest.resetMidenClient;
const mockLoadEndpointOverrides = _g.__mainTest.loadEndpointOverrides;
const mockInitBridgeConfig = _g.__mainTest.initBridgeConfig;
const mockClient = _g.__mainTest.client;

jest.mock('../sdk/helpers', () => ({
  getBech32AddressFromAccountId: (x: any) => (typeof x === 'string' ? x : 'bech32-stub')
}));

jest.mock('lib/miden-chain/native-asset', () => ({
  primeNativeAssetId: jest.fn(),
  cacheScope: () => (globalThis as any).__mainTest.nativeScope,
  captureNativeAssetSnapshot: jest.fn((scope: string) => ({
    scope,
    revision: (globalThis as any).__mainTest.nativeRevision
  })),
  recordSyncedFeeFaucetId: jest.fn(async () => true)
}));

const mockPlatformAvailability = jest.fn(async () => true);
const mockPlatformStartup = jest.fn(async () => undefined);
type MockResetArgs = [nonce: string, beforePendingReset?: () => void];
const mockPerformReset = jest.fn<Promise<void>, MockResetArgs>(async () => undefined);
jest.mock('lib/miden/platform-reset', () => ({
  performAuthorizedExtensionReset: (...args: MockResetArgs) => mockPerformReset(...args)
}));
jest.mock('lib/extension/platform-unlock-startup', () => ({
  getPlatformUnlockAvailability: () => mockPlatformAvailability(),
  ensureTrustedPlatformStorage: async () => true,
  ensurePlatformUnlockStartup: () => mockPlatformStartup()
}));

jest.mock('lib/miden/back/actions', () => ({
  init: jest.fn(),
  getFrontState: jest.fn(),
  registerNewWallet: jest.fn(),
  registerWalletFromHotKey: jest.fn(),
  registerImportedWallet: jest.fn(),
  unlock: jest.fn(),
  platformUnlock: jest.fn(),
  lock: jest.fn(),
  createHDAccount: jest.fn(),
  updateCurrentAccount: jest.fn(),
  revealMnemonic: jest.fn(),
  exportWalletBackupMaterial: jest.fn(),
  revealPrivateKey: jest.fn(),
  exportAccountFile: jest.fn(),
  removeAccount: jest.fn(),
  editAccount: jest.fn(),
  importAccount: jest.fn(),
  updateSettings: jest.fn(),
  getSpendingLimit: jest.fn(),
  saveSpendingLimit: jest.fn(),
  assessOutgoingSpendingLimit: jest.fn(),
  getStrictAuthenticationProtectors: jest.fn(),
  verifyStrictActionAuthentication: jest.fn(),
  signTransaction: jest.fn(),
  signEvm: jest.fn(),
  signRelay: jest.fn(),
  getAuthSecretKey: jest.fn(),
  getAllDAppSessions: jest.fn(),
  removeDAppSession: jest.fn(),
  isDAppEnabled: jest.fn(),
  processDApp: jest.fn(),
  confirmationNotFound: jest.fn(),
  setGuardianOperatorCommitment: jest.fn(),
  setGuardianSyncStatus: jest.fn(),
  swapHotKey: jest.fn(),
  importHotKeyPair: jest.fn(),
  checkGuardianDrift: jest.fn(),
  applyUserGuardianEndpoint: jest.fn(),
  handleReportTelemetryEvent: jest.fn(),
  estimateUsdcxBurnFee: jest.fn(),
  retryDeadletteredNotes: jest.fn(async () => ({ requeued: 2 })),
  refreshBackup: jest.fn(),
  deleteBackup: jest.fn(),
  perpsListBurners: jest.fn(),
  perpsCreateBurner: jest.fn(),
  perpsRenameBurner: jest.fn(),
  perpsRestoreBurners: jest.fn(),
  perpsPreviewBurnerAddresses: jest.fn(),
  perpsEnsureAgent: jest.fn(),
  perpsMarkAgentApproved: jest.fn(),
  perpsSignL1Action: jest.fn(),
  perpsSignUserAction: jest.fn(),
  perpsSignBurnerEvmOp: jest.fn(),
  predictionsListBurners: jest.fn(),
  predictionsCreateBurner: jest.fn(),
  predictionsRenameBurner: jest.fn(),
  predictionsRestoreBurners: jest.fn(),
  predictionsPreviewBurnerAddresses: jest.fn(),
  predictionsEnsureAgent: jest.fn(),
  predictionsMarkAgentApproved: jest.fn(),
  predictionsSignL1Action: jest.fn(),
  predictionsSignUserAction: jest.fn(),
  predictionsSignBurnerEvmOp: jest.fn(),
  shieldGetOrCreateBurner: jest.fn(),
  shieldRotateBurner: jest.fn(),
  shieldRetireBurner: jest.fn(),
  shieldListBurners: jest.fn(),
  shieldUpdateBurner: jest.fn(),
  shieldPreviewAddresses: jest.fn(),
  shieldSignEvmOp: jest.fn(),
  shieldSignPersonalMessage: jest.fn(),
  shieldSignTypedData: jest.fn(),
  shieldGetTransitRingStatus: jest.fn(),
  shieldEnsureTransitRing: jest.fn(),
  getAlertsPublicKey: jest.fn(),
  signAlertsLogin: jest.fn(),
  getAlertsE2eePublicKey: jest.fn(),
  decryptAlertEnvelope: jest.fn(),
  stageEphemeralClaimSecret: jest.fn(),
  deleteEphemeralClaimSecretByTxId: jest.fn(),
  buildClaimPacketCreate: jest.fn(),
  getClaimPacketSyncHeight: jest.fn()
}));
const Actions: any = jest.requireMock('lib/miden/back/actions');

import { TEST_BRIDGE_CONFIG_SNAPSHOT } from 'lib/epoch/testing/bridge-config';
import { hiddenTokenStorageKey, SIDEBAR_SYNC_VAULT_KEY } from 'lib/extension/sidebar-home-cache';
import { WALLET_AUTOLOCK_TIME, WALLET_LAST_PAGE_CLOSURE_KEY } from 'lib/fixed-times';
import type { MessageSenderLike } from 'lib/intercom/sender';
import { __resetSyncFuseStateForTests } from 'lib/miden/front/sync-fuse';
import * as Repo from 'lib/miden/repo';
import { WasmClientPoisonedError } from 'lib/miden/sdk/wasm-client-poison';
import { getStorageProvider } from 'lib/platform/storage-adapter';
import { PLATFORM_RESET_STORAGE_KEY } from 'lib/platform-auth/types';
import { WalletMessageType, WalletStatus } from 'lib/shared/types';

import { start } from './main';
import { shieldBackRouter } from './shield-router';
import { CONNECTIVITY_CATEGORIES } from '../activity/connectivity-state';
import { ICON_BY_TYPE, ITransaction, ITransactionStatus, TRANSACTION_STAGES } from '../db/types';
import { __resetNoteDeliverySweepForTests, sweepNoteDeliveries } from '../transaction/note-delivery-sweep';
import { MidenMessageType, NoteTypeEnum } from '../types';

let dispatch: (req: any, port?: any) => Promise<any>;

/** connectivity-state mirrors to storage fire-and-forget; yield so the write lands. */
const flushStorage = () => new Promise(resolve => setTimeout(resolve, 0));

beforeEach(async () => {
  jest.clearAllMocks();
  mockPlatformAvailability.mockReset().mockResolvedValue(true);
  mockPlatformStartup.mockReset().mockResolvedValue(undefined);
  _g.__mainTest.nativeScope = 'rpc|devnet';
  _g.__mainTest.nativeRevision = 0;
  _g.__mainTest.burnerShieldEnabled = true;
  _g.__mainTest.bridgeConfigListeners = [];
  for (const k of Object.keys(_g.__mainConnStore)) delete _g.__mainConnStore[k];
  // `current` in connectivity-state is module state that nothing else here resets, and
  // the real mutators run in this suite. Reset it from the HARNESS, not as a side
  // effect of the code under test — otherwise a test's stated setup can be deleted and
  // it still passes on state leaked from the previous one.
  connectivityMock.resetConnectivityState();
  Actions.isDAppEnabled.mockResolvedValue(true);
  Actions.getFrontState.mockResolvedValue({ status: 'Ready', accounts: [] });
  Actions.revealMnemonic.mockResolvedValue('the mnemonic');
  Actions.exportWalletBackupMaterial.mockResolvedValue({
    seedPhrase: 'seed',
    accounts: [],
    midenClientDbContent: 'db',
    importedAccounts: []
  });
  Actions.revealPrivateKey.mockResolvedValue('deadbeef');
  Actions.exportAccountFile.mockResolvedValue('BAUG');
  Actions.importAccount.mockResolvedValue('mtst1imported-pk');
  Actions.signTransaction.mockResolvedValue('hex-signature');
  Actions.getAuthSecretKey.mockResolvedValue('secret-key');
  Actions.getAllDAppSessions.mockResolvedValue({});
  Actions.removeDAppSession.mockResolvedValue({});
  Actions.processDApp.mockResolvedValue({ payload: 'response' });
  Actions.getSpendingLimit.mockResolvedValue({ revision: 'revision-1' });
  Actions.saveSpendingLimit.mockResolvedValue({ revision: 'revision-2' });
  Actions.assessOutgoingSpendingLimit.mockResolvedValue({ usdAmount: '20', revision: 'revision-1' });
  Actions.getStrictAuthenticationProtectors.mockResolvedValue({ hardware: true, password: false });
  Actions.verifyStrictActionAuthentication.mockResolvedValue(undefined);
  mockClient.importNoteBytes.mockResolvedValue('note-id-1');
  mockClient.syncState.mockResolvedValue(undefined);
  mockClient.exportNote.mockResolvedValue(new Uint8Array([1, 2, 3]));
  mockClient.getInputNote.mockResolvedValue(null);
  mockDoSync.mockResolvedValue(undefined);
  mockStartTransactionProcessing.mockResolvedValue(undefined);

  // Spin up `start()` so the dispatcher gets registered, then capture
  // the handler intercom.onRequest received.
  await start();
  const handler = mockOnRequest.mock.calls[0]![0];
  const browser = (await import('webextension-polyfill')).default;
  const page = { sender: { id: browser.runtime.id, url: browser.runtime.getURL('fullpage.html') } };
  dispatch = (req, port = page) => handler(req, port);
});

describe('main.start', () => {
  it('registers listeners immediately but reads no wallet configuration before reset readiness', async () => {
    let release: () => void = () => undefined;
    mockPlatformStartup.mockImplementationOnce(
      () =>
        new Promise<undefined>(resolve => {
          release = () => resolve(undefined);
        })
    );
    mockOnRequest.mockClear();
    mockLoadEndpointOverrides.mockClear();
    Actions.init.mockClear();
    const starting = start();
    try {
      expect(mockOnRequest).toHaveBeenCalledTimes(1);
      await flushStorage();
      expect(mockLoadEndpointOverrides).not.toHaveBeenCalled();
      expect(Actions.init).not.toHaveBeenCalled();
    } finally {
      release();
      await starting;
    }
  });

  it('rejects waiting requests after reset readiness fails instead of exposing the old wallet', async () => {
    mockPlatformStartup.mockRejectedValueOnce(new Error('reset pending'));
    mockOnRequest.mockClear();
    Actions.getFrontState.mockClear();
    await expect(start()).rejects.toThrow('reset pending');
    const handler = mockOnRequest.mock.calls[0]![0];
    await expect(handler({ type: WalletMessageType.GetStateRequest })).rejects.toThrow('reset pending');
    expect(Actions.getFrontState).not.toHaveBeenCalled();
  });
  it('hydrates the remote config after the endpoint override and before any handler can run', () => {
    expect(mockInitBridgeConfig).toHaveBeenCalledTimes(1);
    expect(mockLoadEndpointOverrides.mock.invocationCallOrder[0]).toBeLessThan(
      mockInitBridgeConfig.mock.invocationCallOrder[0]
    );
    expect(mockInitBridgeConfig.mock.invocationCallOrder[0]).toBeLessThan(Actions.init.mock.invocationCallOrder[0]);
  });

  it('holds every request until start() has hydrated the endpoint override and the bridge config', async () => {
    let hydrated: () => void = () => undefined;
    mockInitBridgeConfig.mockImplementationOnce(
      () =>
        new Promise<undefined>(resolve => {
          hydrated = () => resolve(undefined);
        })
    );
    mockOnRequest.mockClear();
    Actions.getFrontState.mockClear();
    const started = start();
    const handler = mockOnRequest.mock.calls[0]![0];
    const answered = handler({ type: WalletMessageType.GetStateRequest });
    await flushStorage();
    expect(mockInitBridgeConfig).toHaveBeenCalledTimes(2);
    expect(Actions.getFrontState).not.toHaveBeenCalled();
    hydrated();
    await started;
    await expect(answered).resolves.toMatchObject({ type: WalletMessageType.GetStateResponse });
    expect(Actions.getFrontState).toHaveBeenCalled();
  });

  it('initializes Actions and registers an intercom handler', () => {
    expect(Actions.init).toHaveBeenCalled();
    expect(mockOnRequest).toHaveBeenCalledTimes(1);
    expect(mockStoreWatch).toHaveBeenCalled();
  });

  it('requests a fresh Home snapshot from a mounted publisher after a same-scope config update', async () => {
    const bridge = jest.requireMock<typeof import('lib/remote-config/runtime')>('lib/remote-config/runtime');
    const snapshot = jest
      .spyOn(bridge, 'getBridgeConfigSnapshot')
      .mockReturnValue({ ...TEST_BRIDGE_CONFIG_SNAPSHOT, hydrated: true });
    let notify!: () => void;
    const subscription = jest.spyOn(bridge, 'subscribeBridgeConfig').mockImplementation(listener => {
      notify = listener;
      return () => undefined;
    });
    const chromeBefore = globalThis.chrome;
    const handlerBefore: unknown = Reflect.get(globalThis, '__midenSidebarHomeConnect');
    const url = 'chrome-extension://wallet/sidepanel.html';
    globalThis.chrome = {
      ...chromeBefore,
      runtime: { ...chromeBefore.runtime, id: 'wallet', getURL: () => url, onConnect: { addListener: jest.fn() } }
    } as unknown as typeof chrome;
    _g.__mainTest.sidebarStoreState = {
      status: WalletStatus.Ready,
      vault: {},
      currentAccount: { publicKey: 'account-one' }
    };

    try {
      await start();
      const connect: unknown = Reflect.get(globalThis, '__midenSidebarHomeConnect');
      expect(typeof connect).toBe('function');
      if (typeof connect !== 'function') throw new Error('Sidebar cache handler was not installed');
      const postMessage = jest.fn();
      const addPublisherListener = jest.fn();
      await connect({
        name: 'sidebar-home',
        sender: { id: 'wallet', url },
        onMessage: { addListener: addPublisherListener },
        onDisconnect: { addListener: jest.fn() },
        postMessage
      });

      expect(addPublisherListener).toHaveBeenCalledTimes(1);
      notify();
      expect(postMessage).toHaveBeenCalledWith('refresh');
    } finally {
      snapshot.mockRestore();
      subscription.mockRestore();
      globalThis.chrome = chromeBefore;
      Reflect.set(globalThis, '__midenSidebarHomeConnect', handlerBefore);
      delete _g.__mainTest.sidebarStoreState;
    }
  });

  it('broadcasts StateUpdated when the front store changes', () => {
    const watcher = mockStoreWatch.mock.calls[0]![0];
    watcher();
    expect(mockBroadcast).toHaveBeenCalledWith({ type: WalletMessageType.StateUpdated });
  });

  // The connectivity snapshot is per-realm memory and therefore empty on every MV3
  // wake, but its storage mirror — the copy the popup renders — survives. Left
  // unreconciled the two disagree, and the mutators' "already clear" short-circuit
  // then swallows the clear that would repair the mirror: the banner latches an issue
  // that has already recovered. Seeding FROM the mirror fixes that without blanking
  // it, so an outage that is still happening keeps its banner across the wake.
  it('hydrates the connectivity snapshot from the durable mirror at start', async () => {
    _g.__mainConnStore[connectivityMock.CONNECTIVITY_STATE_KEY] = {
      network: { active: false, since: null },
      node: { active: true, since: 7 },
      prover: { active: false, since: null },
      resolving: { active: false, since: null }
    };

    await start();
    await flushStorage();

    // The mirrored issue survives — blanking it here is what would make a real
    // outage's banner vanish on every wake.
    expect(_g.__mainConnStore[connectivityMock.CONNECTIVITY_STATE_KEY].node.active).toBe(true);
    // ...and `current` now agrees with it, which is the point: the next successful
    // sync's clearReachabilityIssues() has something to transition.
    const snap = connectivityMock.getConnectivityState();
    expect(snap.node).toEqual({ active: true, since: 7 });
    connectivityMock.clearReachabilityIssues();
    await flushStorage();
    expect(_g.__mainConnStore[connectivityMock.CONNECTIVITY_STATE_KEY].node.active).toBe(false);
  });

  // A category this realm has already observed for itself is a FRESHER fact than the
  // pre-restart mirror, and the storage read is asynchronous — an offscreen report or
  // a sync result can land while it is in flight.
  it('does not let the mirror overwrite a category observed while it was loading', async () => {
    _g.__mainConnStore[connectivityMock.CONNECTIVITY_STATE_KEY] = {
      network: { active: false, since: null },
      node: { active: true, since: 7 },
      prover: { active: false, since: null },
      resolving: { active: false, since: null }
    };

    const started = start();
    // Same turn the hydrate read is pending in: the node came back.
    connectivityMock.clearReachabilityIssues();
    await started;
    await flushStorage();

    expect(connectivityMock.getConnectivityState().node.active).toBe(false);
    expect(_g.__mainConnStore[connectivityMock.CONNECTIVITY_STATE_KEY].node.active).toBe(false);
  });

  // Anything else under the key (an older build's shape, a hand-edited profile) must
  // not become `current` — the banner renders whatever lands there.
  it('ignores a malformed stored snapshot instead of hydrating it', async () => {
    _g.__mainConnStore[connectivityMock.CONNECTIVITY_STATE_KEY] = {
      network: { active: false, since: null },
      node: { active: 'yes', since: 7 },
      prover: { active: false, since: null },
      resolving: { active: false, since: null }
    };

    await start();

    expect(connectivityMock.getConnectivityState().node).toEqual({ active: false, since: null });
  });
});

describe('reset transport authority', () => {
  it('executes the protected nonce rather than trusting a wire reset payload', async () => {
    await expect(
      dispatch({
        type: WalletMessageType.PlatformResetRequest,
        nonce: 'A'.repeat(43),
        options: { keepEndpointOverride: false }
      })
    ).resolves.toEqual({ type: WalletMessageType.PlatformResetResponse });
    expect(mockPerformReset).toHaveBeenCalledTimes(1);
    expect(mockPerformReset.mock.calls[0]?.[0]).toBe('A'.repeat(43));
  });
  it('revokes cached Home before an authorized reset waits for the wallet lock', async () => {
    const bridge = jest.requireMock<typeof import('lib/remote-config/runtime')>('lib/remote-config/runtime');
    const snapshot = jest
      .spyOn(bridge, 'getBridgeConfigSnapshot')
      .mockReturnValue({ ...TEST_BRIDGE_CONFIG_SNAPSHOT, hydrated: true });
    const chromeBefore = globalThis.chrome;
    const handlerBefore: unknown = Reflect.get(globalThis, '__midenSidebarHomeConnect');
    const url = 'chrome-extension://wallet/sidepanel.html';
    const accountId = 'account-one';
    const model = { accountId, visual: { tag: 'main', attributes: {}, children: ['Settled Home'] } };
    const vaultKey = 'fixture-vault-key';
    let resetMarker: { nonce: string } | undefined;
    const port = {
      sender: { id: 'wallet', url },
      onDisconnect: { addListener: jest.fn() }
    };
    globalThis.chrome = {
      ...chromeBefore,
      runtime: { ...chromeBefore.runtime, id: 'wallet', getURL: () => url, onConnect: { addListener: jest.fn() } },
      storage: {
        ...chromeBefore.storage,
        local: {
          ...chromeBefore.storage?.local,
          get: jest.fn(async () => ({
            [WALLET_LAST_PAGE_CLOSURE_KEY]: Date.now().toString(),
            [PLATFORM_RESET_STORAGE_KEY]: resetMarker,
            [SIDEBAR_SYNC_VAULT_KEY]: { accountId, rpcUrl: 'rpc', effectiveNetwork: 'devnet', vaultKey }
          }))
        }
      }
    } as unknown as typeof chrome;
    _g.__mainTest.sidebarStoreState = {
      status: WalletStatus.Ready,
      vault: {},
      currentAccount: { publicKey: accountId }
    };

    try {
      await start();
      const connect: unknown = Reflect.get(globalThis, '__midenSidebarHomeConnect');
      if (typeof connect !== 'function') throw new Error('Sidebar cache handler was not installed');
      const publisherListener = jest.fn();
      await connect({ ...port, name: 'sidebar-home', onMessage: { addListener: publisherListener } });
      expect(publisherListener).toHaveBeenCalledTimes(1);
      publisherListener.mock.calls[0][0]({ ...model, vaultKey, visibilityKey: '[]' });

      const existingReader = jest.fn();
      await connect({ ...port, name: 'sidebar-home-read', postMessage: existingReader });
      expect(existingReader).toHaveBeenCalledWith(expect.objectContaining(model));
      existingReader.mockClear();

      let enter!: () => void;
      let release!: () => void;
      const started = new Promise<void>(resolve => (enter = resolve));
      const lock = new Promise<void>(resolve => (release = resolve));
      mockPerformReset.mockImplementationOnce(async (nonce, beforePendingReset) => {
        beforePendingReset?.();
        resetMarker = { nonce };
        enter();
        await lock;
        throw new Error('Reset interrupted');
      });
      const reset = dispatch({ type: WalletMessageType.PlatformResetRequest, nonce: 'A'.repeat(43) });
      try {
        await Promise.race([started, reset]);
        expect(existingReader).toHaveBeenCalledWith(null);
        const newReader = jest.fn();
        await connect({ ...port, name: 'sidebar-home-read', postMessage: newReader });
        expect(newReader).toHaveBeenCalledWith(null);
      } finally {
        release();
        await expect(reset).rejects.toThrow('Reset interrupted');
      }

      await connect({ ...port, name: 'sidebar-home', onMessage: { addListener: publisherListener } });
      expect(publisherListener).toHaveBeenCalledTimes(2);
      publisherListener.mock.calls[1][0]({ ...model, vaultKey, visibilityKey: '[]' });
      const afterFailureReader = jest.fn();
      await connect({ ...port, name: 'sidebar-home-read', postMessage: afterFailureReader });
      expect(afterFailureReader).toHaveBeenCalledWith(null);
    } finally {
      snapshot.mockRestore();
      globalThis.chrome = chromeBefore;
      Reflect.set(globalThis, '__midenSidebarHomeConnect', handlerBefore);
      delete _g.__mainTest.sidebarStoreState;
    }
  });
  it('does not accept a reset nonce from a content script', async () => {
    const browser = (await import('webextension-polyfill')).default;
    await expect(
      dispatch(
        { type: WalletMessageType.PlatformResetRequest, nonce: 'A'.repeat(43) },
        { sender: { id: browser.runtime.id, url: 'https://example.com/' } }
      )
    ).rejects.toThrow();
    expect(mockPerformReset).not.toHaveBeenCalled();
  });
});

describe('wallet setup authority', () => {
  it.each([
    WalletMessageType.NewWalletRequest,
    WalletMessageType.NewWalletFromHotKeyRequest,
    WalletMessageType.ImportFromClientRequest
  ])('refuses content-script setup %s', async type => {
    const browser = (await import('webextension-polyfill')).default;
    await expect(
      dispatch(
        {
          type,
          walletType: 'guardian',
          password: 'pw',
          mnemonic: 'fixture',
          ownMnemonic: false,
          keyPairPayload: 'fixture',
          walletAccounts: [],
          importedAccounts: []
        },
        { sender: { id: browser.runtime.id, url: 'https://example.com/' } }
      )
    ).rejects.toThrow();
  });
  it('keeps legitimate content-script dApp traffic outside the private setup gate', async () => {
    const browser = (await import('webextension-polyfill')).default;
    await expect(
      dispatch(
        { type: MidenMessageType.PageRequest, origin: 'https://example.com', payload: 'PING' },
        { sender: { id: browser.runtime.id, url: 'https://example.com/' } }
      )
    ).resolves.toEqual({
      type: MidenMessageType.PageResponse,
      payload: 'PONG'
    });
  });
});

describe('platform unlock authority', () => {
  async function ownPort() {
    const browser = (await import('webextension-polyfill')).default;
    return { sender: { id: browser.runtime.id, url: browser.runtime.getURL('sidepanel.html') } };
  }
  it('dispatches only validated commands from extension pages', async () => {
    const port = await ownPort();
    const state = { available: true, hasPassword: true, credential: null };
    Actions.platformUnlock.mockResolvedValueOnce({ action: 'state', state });
    await expect(
      dispatch(
        { type: WalletMessageType.PlatformUnlockRequest, command: { action: 'state', password: 'must not forward' } },
        port
      )
    ).resolves.toEqual({
      type: WalletMessageType.PlatformUnlockResponse,
      result: { action: 'state', state }
    });
    expect(Actions.platformUnlock).toHaveBeenCalledWith({ action: 'state' }, port, true);
  });
  it('does not grant a content script the extension page authority of its sender ID', async () => {
    const port = await ownPort();
    port.sender.url = 'https://example.com/';
    await expect(
      dispatch(
        { type: WalletMessageType.PlatformUnlockRequest, command: { action: 'remove', expectedCredentialId: null } },
        port
      )
    ).rejects.toThrow();
    expect(Actions.platformUnlock).not.toHaveBeenCalled();
  });
  it('refuses ports without browser-supplied page metadata', async () => {
    await expect(
      dispatch({ type: WalletMessageType.PlatformUnlockRequest, command: { action: 'state' } }, {})
    ).rejects.toThrow();
  });
  it('refuses malformed PRF input before vault adoption', async () => {
    await expect(
      dispatch(
        {
          type: WalletMessageType.PlatformUnlockRequest,
          command: { action: 'unlock', credentialId: 'AQIDBA', prfSecret: '' }
        },
        await ownPort()
      )
    ).rejects.toThrow();
    expect(Actions.platformUnlock).not.toHaveBeenCalled();
  });
  it('does not unlock through an unavailable browser path', async () => {
    mockPlatformAvailability.mockResolvedValueOnce(false);
    await expect(
      dispatch(
        {
          type: WalletMessageType.PlatformUnlockRequest,
          command: { action: 'unlock', credentialId: 'AQIDBA', prfSecret: 'A'.repeat(43) }
        },
        await ownPort()
      )
    ).rejects.toThrow();
    expect(Actions.platformUnlock).not.toHaveBeenCalled();
  });
  it('answers password-only availability without throwing', async () => {
    mockPlatformAvailability.mockResolvedValueOnce(false);
    const state = { available: false, hasPassword: true, credential: null };
    Actions.platformUnlock.mockResolvedValueOnce({ action: 'state', state });
    const port = await ownPort();
    await expect(
      dispatch({ type: WalletMessageType.PlatformUnlockRequest, command: { action: 'state' } }, port)
    ).resolves.toMatchObject({ result: { state } });
    expect(Actions.platformUnlock).toHaveBeenCalledWith({ action: 'state' }, port, false);
  });
  it('resumes deferred processing after a platform unlock', async () => {
    Actions.platformUnlock.mockResolvedValueOnce({ action: 'unlock' });
    await expect(
      dispatch(
        {
          type: WalletMessageType.PlatformUnlockRequest,
          command: { action: 'unlock', credentialId: 'AQIDBA', prfSecret: 'A'.repeat(43) }
        },
        await ownPort()
      )
    ).resolves.toMatchObject({ result: { action: 'unlock' } });
    expect(mockStartTransactionProcessing).toHaveBeenCalledTimes(1);
  });
});

describe('processRequest', () => {
  it('returns an unforced SyncResponse without waiting for doSync', async () => {
    mockDoSync.mockImplementationOnce(() => new Promise(() => {}));
    const res = await dispatch({ type: WalletMessageType.SyncRequest });
    expect(res.type).toBe(WalletMessageType.SyncResponse);
    expect(mockDoSync).toHaveBeenCalledWith(undefined);
  });

  it('EstimateUsdcxBurnFeeRequest reaches the estimate action and answers its response', async () => {
    const response = {
      type: WalletMessageType.EstimateUsdcxBurnFeeResponse,
      outcome: 'measured',
      feeReserve: '315',
      faucetId: 'native',
      scope: 'source-scope'
    };
    Actions.estimateUsdcxBurnFee.mockResolvedValueOnce(response);
    const req = {
      type: WalletMessageType.EstimateUsdcxBurnFeeRequest,
      accountPublicKey: 'mm1account',
      destinationChainId: 1
    };

    await expect(dispatch(req)).resolves.toEqual(response);
    expect(Actions.estimateUsdcxBurnFee).toHaveBeenCalledWith(req);
  });

  it('answers a forced sync when that sync settles', async () => {
    let settleSync!: () => void;
    let syncStarted!: () => void;
    const started = new Promise<void>(resolve => {
      syncStarted = resolve;
    });
    mockDoSync.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          settleSync = resolve;
          syncStarted();
        })
    );
    let requestSettled = false;
    const request = dispatch({ type: WalletMessageType.SyncRequest, force: true }).then(response => {
      requestSettled = true;
      return response;
    });

    await started;
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(mockDoSync).toHaveBeenCalledWith(true);
    expect(requestSettled).toBe(false);

    settleSync();
    await expect(request).resolves.toEqual({ type: WalletMessageType.SyncResponse });
    expect(requestSettled).toBe(true);
  });

  it('answers a forced sync after logging a sync failure', async () => {
    const warning = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const error = new Error('sync failed');
    mockDoSync.mockRejectedValueOnce(error);

    try {
      await expect(dispatch({ type: WalletMessageType.SyncRequest, force: true })).resolves.toEqual({
        type: WalletMessageType.SyncResponse
      });
      expect(warning).toHaveBeenCalledWith('[SyncManager] Error:', error);
    } finally {
      warning.mockRestore();
    }
  });

  it('NoteClaimStarted broadcasts the note id and returns ack', async () => {
    const res = await dispatch({ type: WalletMessageType.NoteClaimStarted, noteId: 'n1' });
    expect(res.type).toBe(WalletMessageType.NoteClaimStartedResponse);
    expect(mockBroadcast).toHaveBeenCalledWith({
      type: WalletMessageType.NoteClaimStarted,
      noteId: 'n1'
    });
  });

  it('ProcessTransactionsRequest fires startTransactionProcessing and returns ack', async () => {
    const res = await dispatch({ type: WalletMessageType.ProcessTransactionsRequest });
    expect(res.type).toBe(WalletMessageType.ProcessTransactionsResponse);
    expect(mockStartTransactionProcessing).toHaveBeenCalled();
  });

  it('ReloadEndpointOverridesRequest re-hydrates the override cache, resets the Miden client, and acks', async () => {
    // `start()` in beforeEach already calls loadEndpointOverrides once (see main.ts);
    // clear that call so this assertion is scoped to the dispatched request.
    mockLoadEndpointOverrides.mockClear();
    const res = await dispatch({ type: WalletMessageType.ReloadEndpointOverridesRequest });
    expect(res.type).toBe(WalletMessageType.ReloadEndpointOverridesResponse);
    expect(mockLoadEndpointOverrides).toHaveBeenCalledTimes(1);
    expect(mockResetMidenClient).toHaveBeenCalledTimes(1);
    // And the breaker/fuse state, which is a set of findings about the node the wallet
    // just stopped pointing at. A fused SW that keeps them syncs once per 30 min against
    // the new endpoint and withholds the success that is the fuse's only exit (#777).
    expect(_g.__mainTest.resetSyncBackoffForEndpointChange).toHaveBeenCalledTimes(1);
    expect(_g.__mainTest.releaseGuardianRecoveriesOnEndpointChange).toHaveBeenCalledTimes(1);
    // Before the client is replaced, so the next probe cannot be turned away by a
    // window the old node earned.
    expect(_g.__mainTest.resetSyncBackoffForEndpointChange.mock.invocationCallOrder[0]).toBeLessThan(
      mockResetMidenClient.mock.invocationCallOrder[0]
    );
    expect(mockLoadEndpointOverrides.mock.invocationCallOrder[0]).toBeLessThan(
      _g.__mainTest.releaseGuardianRecoveriesOnEndpointChange.mock.invocationCallOrder[0]
    );
    expect(_g.__mainTest.releaseGuardianRecoveriesOnEndpointChange.mock.invocationCallOrder[0]).toBeLessThan(
      mockResetMidenClient.mock.invocationCallOrder[0]
    );
  });

  // `resetMidenClient()` disposes only THIS realm's singleton. Flag-on
  // (MIDEN_USE_OFFSCREEN_CLIENT, the service worker's default) the client that
  // executes writes/syncs and talks to the node lives in the offscreen document —
  // a separate JS realm with its own override cache and its own client — so a saved
  // override that isn't pushed there never reaches the node the wallet actually uses.
  it('ReloadEndpointOverridesRequest re-hydrates the remote config for the network the override selects', async () => {
    mockLoadEndpointOverrides.mockClear();
    mockInitBridgeConfig.mockClear();
    await dispatch({ type: WalletMessageType.ReloadEndpointOverridesRequest });
    expect(mockInitBridgeConfig).toHaveBeenCalledTimes(1);
    expect(mockLoadEndpointOverrides.mock.invocationCallOrder[0]).toBeLessThan(
      mockInitBridgeConfig.mock.invocationCallOrder[0]
    );
  });

  it('ReloadEndpointOverridesRequest also invalidates the OFFSCREEN realm, after re-reading the override', async () => {
    mockLoadEndpointOverrides.mockClear();
    await dispatch({ type: WalletMessageType.ReloadEndpointOverridesRequest });

    expect(proxyMock.reloadOffscreenEndpointOverrides).toHaveBeenCalledTimes(1);
    // Ordering: the SW's own cache is refreshed first, so the state it sends the
    // offscreen realm is the freshly-saved override.
    expect(mockLoadEndpointOverrides.mock.invocationCallOrder[0]).toBeLessThan(
      proxyMock.reloadOffscreenEndpointOverrides.mock.invocationCallOrder[0]
    );
  });

  it('ImportNoteBytesRequest decodes base64, calls importNoteBytes + syncState, returns id', async () => {
    const res = await dispatch({
      type: WalletMessageType.ImportNoteBytesRequest,
      noteBytes: Buffer.from([1, 2, 3]).toString('base64')
    });
    expect(res.type).toBe(WalletMessageType.ImportNoteBytesResponse);
    expect(res.noteId).toBe('note-id-1');
    expect(mockClient.importNoteBytes).toHaveBeenCalled();
    expect(mockClient.syncState).toHaveBeenCalled();
  });

  it('ImportNoteBytesRequest stops before the sync when the hold was evicted mid-import, and queues the bytes (#777)', async () => {
    // The import is a network round trip; an eviction during it hands the mutex on
    // without stopping this callback, so the trailing `syncState` would be a WASM call
    // with no lock held. Throwing instead takes the catch that queues the bytes, so the
    // note — whose only copy can be those bytes — is preserved either way, and the
    // background pass re-imports it under a hold that is actually its own.
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockClient.importNoteBytes.mockImplementationOnce(async () => {
      (globalThis as any).__mainTest.currentHold = null;
      return 'note-id-1';
    });
    mockClient.syncState.mockClear();
    mockQueueNoteImport.mockClear();

    await expect(
      dispatch({
        type: WalletMessageType.ImportNoteBytesRequest,
        noteBytes: Buffer.from([1, 2, 3]).toString('base64')
      })
    ).rejects.toMatchObject({ name: 'WasmClientPoisonedError' });

    expect(mockClient.syncState).not.toHaveBeenCalled();
    // Not lost: an abandoned import is exactly the "we do not know whether this landed"
    // case the retry queue exists for.
    expect(mockQueueNoteImport).toHaveBeenCalledWith(Buffer.from([1, 2, 3]).toString('base64'));
    errorSpy.mockRestore();
  });

  it('ImportNoteBytesRequest queues the bytes when a terminated client refused the import', async () => {
    mockClient.importNoteBytes.mockRejectedValueOnce(new Error('Client terminated'));
    mockQueueNoteImport.mockClear();

    await expect(
      dispatch({
        type: WalletMessageType.ImportNoteBytesRequest,
        noteBytes: Buffer.from([1, 2, 3]).toString('base64')
      })
    ).rejects.toThrow('Client terminated');

    expect(mockQueueNoteImport).toHaveBeenCalledWith(Buffer.from([1, 2, 3]).toString('base64'));
  });

  it('ImportNoteBytesRequest queues the bytes and rethrows a cause-wrapped poison', async () => {
    const noteBytes = Buffer.from([1, 2, 3]).toString('base64');
    const poison = new WasmClientPoisonedError('watchdog', new Error('note import parked'));
    const error = new Error('import wrapper', { cause: poison });
    mockClient.importNoteBytes.mockRejectedValueOnce(error);

    await expect(dispatch({ type: WalletMessageType.ImportNoteBytesRequest, noteBytes })).rejects.toBe(error);

    expect(mockQueueNoteImport).toHaveBeenCalledWith(noteBytes);
    expect(mockClient.syncState).not.toHaveBeenCalled();
  });

  it('ImportNoteBytesRequest queues the bytes and rethrows WalletStorageUnavailableError', async () => {
    const { WalletStorageUnavailableError } = await import('../storage-health');
    const noteBytes = Buffer.from([1, 2, 3]).toString('base64');
    const error = new WalletStorageUnavailableError();
    mockClient.importNoteBytes.mockRejectedValueOnce(error);

    await expect(dispatch({ type: WalletMessageType.ImportNoteBytesRequest, noteBytes })).rejects.toBe(error);

    expect(mockQueueNoteImport).toHaveBeenCalledWith(noteBytes);
    expect(mockClient.syncState).not.toHaveBeenCalled();
  });

  // #788 follow-up: the Activity notice's Retry drains the dead-letter store in
  // the realm that owns the import pass — here, the SW.
  it('RetryDeadletteredNotesRequest runs the drain action and reports the requeued count', async () => {
    Actions.retryDeadletteredNotes.mockClear();

    const res = await dispatch({ type: WalletMessageType.RetryDeadletteredNotesRequest });

    expect(res.type).toBe(WalletMessageType.RetryDeadletteredNotesResponse);
    expect(res.requeued).toBe(2);
    expect(Actions.retryDeadletteredNotes).toHaveBeenCalledTimes(1);
  });

  it('RetrySwapPaybackVerificationRequest triggers forced sync only when applied and swallows sync failures', async () => {
    const mockRetry = _g.__mainTest.retrySwapPaybackVerification as jest.Mock;
    mockRetry.mockReset();
    mockDoSync.mockClear();

    mockRetry.mockResolvedValueOnce(true);
    mockDoSync.mockRejectedValueOnce(new Error('sync busy'));
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const appliedRes = await dispatch({
        type: WalletMessageType.RetrySwapPaybackVerificationRequest,
        transactionId: 'swap-1'
      });
      await Promise.resolve();
      expect(appliedRes).toEqual({
        type: WalletMessageType.RetrySwapPaybackVerificationResponse,
        applied: true
      });
      expect(mockRetry).toHaveBeenCalledWith('swap-1');
      expect(mockDoSync).toHaveBeenCalledWith(true);

      mockDoSync.mockClear();
      mockRetry.mockResolvedValueOnce(false);
      const skippedRes = await dispatch({
        type: WalletMessageType.RetrySwapPaybackVerificationRequest,
        transactionId: 'swap-2'
      });
      expect(skippedRes).toEqual({
        type: WalletMessageType.RetrySwapPaybackVerificationResponse,
        applied: false
      });
      expect(mockRetry).toHaveBeenCalledWith('swap-2');
      expect(mockDoSync).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('ExportNoteRequest returns base64-encoded export bytes', async () => {
    const res = await dispatch({
      type: WalletMessageType.ExportNoteRequest,
      noteId: 'note-1'
    });
    expect(res.type).toBe(WalletMessageType.ExportNoteResponse);
    expect(res.noteBytes).toBe(Buffer.from([1, 2, 3]).toString('base64'));
  });

  it('ExportNoteRequest falls back to delegatedNoteFileBytes when local export fails', async () => {
    const noteBytes = new Uint8Array([9, 8, 7]);
    mockClient.exportNote.mockRejectedValueOnce(new Error('output note not found'));
    await Repo.transactions.put({
      id: 'delegated-send-1',
      type: 'send',
      accountId: 'acct-1',
      status: ITransactionStatus.Completed,
      initiatedAt: 1,
      displayIcon: ICON_BY_TYPE.send,
      outputNoteIds: ['0xNoteABC'],
      noteDelivery: 'undelivered',
      delegatedNoteFileBytes: noteBytes
    } as ITransaction);

    try {
      const res = await dispatch({
        type: WalletMessageType.ExportNoteRequest,
        noteId: '0xnoteabc'
      });
      expect(res.type).toBe(WalletMessageType.ExportNoteResponse);
      expect(res.noteBytes).toBe(Buffer.from(noteBytes).toString('base64'));
    } finally {
      await Repo.transactions.delete('delegated-send-1');
    }
  });

  it('ExportNoteRequest rethrows when local export fails with no delegated fallback or when killed', async () => {
    mockClient.exportNote.mockRejectedValueOnce(new Error('output note not found'));
    await expect(
      dispatch({
        type: WalletMessageType.ExportNoteRequest,
        noteId: 'missing-note'
      })
    ).rejects.toThrow('output note not found');

    mockClient.exportNote.mockRejectedValueOnce(new Error('output note not found'));
    await Repo.transactions.put({
      id: 'delegated-send-multi',
      type: 'send',
      accountId: 'acct-1',
      status: ITransactionStatus.Completed,
      initiatedAt: 1,
      displayIcon: ICON_BY_TYPE.send,
      outputNoteIds: ['0xNoteMulti1', '0xNoteMulti2'],
      noteDelivery: 'undelivered',
      delegatedNoteFileBytes: new Uint8Array([4, 5, 6])
    } as ITransaction);
    try {
      await expect(
        dispatch({
          type: WalletMessageType.ExportNoteRequest,
          noteId: '0xnotemulti1'
        })
      ).rejects.toThrow('output note not found');
    } finally {
      await Repo.transactions.delete('delegated-send-multi');
    }

    mockClient.exportNote.mockRejectedValueOnce(new Error('output note not found'));
    await Repo.transactions.put({
      id: 'delegated-send-scoped',
      type: 'send',
      accountId: 'acct-1',
      status: ITransactionStatus.Completed,
      initiatedAt: 1,
      displayIcon: ICON_BY_TYPE.send,
      outputNoteIds: ['0xFeeNote', '0xNoteScoped'],
      relayNoteIds: ['0xNoteScoped'],
      noteDelivery: 'undelivered',
      delegatedNoteFileBytes: new Uint8Array([7, 8, 9])
    } as ITransaction);
    try {
      const res = await dispatch({
        type: WalletMessageType.ExportNoteRequest,
        noteId: '0xnotescoped'
      });
      expect(res).toEqual({
        type: WalletMessageType.ExportNoteResponse,
        noteBytes: Buffer.from(new Uint8Array([7, 8, 9])).toString('base64')
      });
      mockClient.exportNote.mockRejectedValueOnce(new Error('output note not found'));
      await expect(
        dispatch({
          type: WalletMessageType.ExportNoteRequest,
          noteId: '0xfeenote'
        })
      ).rejects.toThrow('output note not found');
    } finally {
      await Repo.transactions.delete('delegated-send-scoped');
    }

    mockClient.exportNote.mockRejectedValueOnce(new WasmClientPoisonedError('watchdog'));
    await Repo.transactions.put({
      id: 'delegated-send-2',
      type: 'send',
      accountId: 'acct-1',
      status: ITransactionStatus.Completed,
      initiatedAt: 1,
      displayIcon: ICON_BY_TYPE.send,
      outputNoteIds: ['0xNoteDEF'],
      noteDelivery: 'undelivered',
      delegatedNoteFileBytes: new Uint8Array([1, 2, 3])
    } as ITransaction);
    try {
      await expect(
        dispatch({
          type: WalletMessageType.ExportNoteRequest,
          noteId: '0xnotedef'
        })
      ).rejects.toThrow('WASM client poisoned (watchdog)');
    } finally {
      await Repo.transactions.delete('delegated-send-2');
    }

    const trap = new WebAssembly.RuntimeError('unreachable');
    mockClient.exportNote.mockRejectedValueOnce(trap);
    await Repo.transactions.put({
      id: 'delegated-send-trap',
      type: 'send',
      accountId: 'acct-1',
      status: ITransactionStatus.Completed,
      initiatedAt: 1,
      displayIcon: ICON_BY_TYPE.send,
      outputNoteIds: ['0xNoteTRAP'],
      noteDelivery: 'undelivered',
      delegatedNoteFileBytes: new Uint8Array([7, 8, 9])
    } as ITransaction);
    try {
      await expect(
        dispatch({
          type: WalletMessageType.ExportNoteRequest,
          noteId: '0xnotetrap'
        })
      ).rejects.toBe(trap);
    } finally {
      await Repo.transactions.delete('delegated-send-trap');
    }
  });

  it('GetInputNoteDetailsRequest with empty noteIds returns []', async () => {
    const res = await dispatch({
      type: WalletMessageType.GetInputNoteDetailsRequest,
      noteIds: []
    });
    expect(res.type).toBe(WalletMessageType.GetInputNoteDetailsResponse);
    expect(res.notes).toEqual([]);
  });

  it('GetInputNoteDetailsRequest serialises records returned by client.getInputNote', async () => {
    mockClient.getInputNote.mockResolvedValueOnce({
      details: () => ({
        assets: () => ({
          fungibleAssets: () => [
            {
              amount: () => ({ toString: () => '50' }),
              faucetId: () => 'faucet-x'
            }
          ]
        })
      }),
      state: () => ({ toString: () => 'Committed' }),
      nullifier: () => ({ toString: () => 'nullifier-x' })
    });
    const res = await dispatch({
      type: WalletMessageType.GetInputNoteDetailsRequest,
      noteIds: ['n1']
    });
    expect(res.notes).toHaveLength(1);
    expect(res.notes[0]).toEqual({
      noteId: 'n1',
      state: 'Committed',
      assets: [{ amount: '50', faucetId: 'faucet-x' }],
      nullifier: 'nullifier-x'
    });
  });

  it('GetInputNoteDetailsRequest skips notes that throw and notes that are missing', async () => {
    mockClient.getInputNote
      .mockResolvedValueOnce(null) // missing
      .mockRejectedValueOnce(new Error('not found')); // throws
    const res = await dispatch({
      type: WalletMessageType.GetInputNoteDetailsRequest,
      noteIds: ['n1', 'n2']
    });
    expect(res.notes).toEqual([]);
  });

  it('GetStateRequest returns the front state from Actions', async () => {
    const res = await dispatch({ type: WalletMessageType.GetStateRequest });
    expect(res.type).toBe(WalletMessageType.GetStateResponse);
    expect(res.state).toEqual({ status: 'Ready', accounts: [] });
  });

  it('NewWalletRequest delegates to registerNewWallet (forwarding the picked guardianEndpoint)', async () => {
    const res = await dispatch({
      type: WalletMessageType.NewWalletRequest,
      walletType: 'on-chain',
      password: 'pw',
      mnemonic: 'm',
      ownMnemonic: false,
      guardianEndpoint: 'https://guardian.example'
    });
    expect(Actions.registerNewWallet).toHaveBeenCalledWith(
      'on-chain',
      'pw',
      'm',
      false,
      'https://guardian.example',
      // No mainnet access code in this request.
      undefined
    );
    expect(res.type).toBe(WalletMessageType.NewWalletResponse);
  });

  it('ImportFromClientRequest delegates to registerImportedWallet', async () => {
    const importedAccounts = [
      { accountId: 'account-id', publicKeyCommitment: 'a1b2', authScheme: 'falcon' as const, secretKeyHex: '0102' }
    ];
    const res = await dispatch({
      type: WalletMessageType.ImportFromClientRequest,
      password: 'pw',
      mnemonic: 'm',
      walletAccounts: [],
      importedAccounts
    });
    expect(Actions.registerImportedWallet).toHaveBeenCalledWith('pw', 'm', [], importedAccounts);
    expect(res.type).toBe(WalletMessageType.ImportFromClientResponse);
  });

  it('UnlockRequest / LockRequest forward to Actions', async () => {
    expect((await dispatch({ type: WalletMessageType.UnlockRequest, password: 'p' })).type).toBe(
      WalletMessageType.UnlockResponse
    );
    expect((await dispatch({ type: WalletMessageType.LockRequest })).type).toBe(WalletMessageType.LockResponse);
    expect(Actions.unlock).toHaveBeenCalledWith('p');
    expect(Actions.lock).toHaveBeenCalled();
  });

  // #924: claims requeued while the vault was locked have nothing else to restart them.
  it('UnlockRequest kicks transaction processing once the vault has unlocked', async () => {
    await dispatch({ type: WalletMessageType.UnlockRequest, password: 'p' });
    expect(mockStartTransactionProcessing).toHaveBeenCalledTimes(1);
  });

  it('a failed unlock does not kick transaction processing', async () => {
    (Actions.unlock as jest.Mock).mockRejectedValueOnce(new Error('Invalid password'));
    await expect(dispatch({ type: WalletMessageType.UnlockRequest, password: 'wrong' })).rejects.toThrow(
      'Invalid password'
    );
    expect(mockStartTransactionProcessing).not.toHaveBeenCalled();
  });

  it('CreateAccountRequest forwards walletType + name', async () => {
    const res = await dispatch({
      type: WalletMessageType.CreateAccountRequest,
      walletType: 'OnChain',
      name: 'My Account'
    });
    expect(Actions.createHDAccount).toHaveBeenCalledWith('OnChain', 'My Account');
    expect(res.type).toBe(WalletMessageType.CreateAccountResponse);
  });

  it('UpdateCurrentAccountRequest forwards the public key', async () => {
    const res = await dispatch({
      type: WalletMessageType.UpdateCurrentAccountRequest,
      accountPublicKey: 'pk-1'
    });
    expect(Actions.updateCurrentAccount).toHaveBeenCalledWith('pk-1');
    expect(res.type).toBe(WalletMessageType.UpdateCurrentAccountResponse);
  });

  it('RevealMnemonicRequest returns the mnemonic from Actions', async () => {
    const res = await dispatch({ type: WalletMessageType.RevealMnemonicRequest, password: 'pw' });
    expect(res.type).toBe(WalletMessageType.RevealMnemonicResponse);
    expect(res.mnemonic).toBe('the mnemonic');
  });

  it('ExportWalletBackupMaterialRequest returns the authenticated snapshot from Actions', async () => {
    const res = await dispatch({ type: WalletMessageType.ExportWalletBackupMaterialRequest, password: 'pw' });
    expect(Actions.exportWalletBackupMaterial).toHaveBeenCalledWith('pw');
    expect(res).toEqual({
      type: WalletMessageType.ExportWalletBackupMaterialResponse,
      material: { seedPhrase: 'seed', accounts: [], midenClientDbContent: 'db', importedAccounts: [] }
    });
  });

  it('RemoveAccountRequest / EditAccountRequest delegate to Actions', async () => {
    await dispatch({
      type: WalletMessageType.RemoveAccountRequest,
      accountPublicKey: 'pk',
      password: 'pw'
    });
    await dispatch({
      type: WalletMessageType.EditAccountRequest,
      accountPublicKey: 'pk',
      name: 'new-name'
    });
    expect(Actions.removeAccount).toHaveBeenCalledWith('pk', 'pw');
    expect(Actions.editAccount).toHaveBeenCalledWith('pk', 'new-name');
  });

  it('ImportAccountRequest delegates to Actions and returns new public key', async () => {
    const res = await dispatch({
      type: WalletMessageType.ImportAccountRequest,
      privateKey: 'priv',
      name: 'My Account'
    });
    expect(Actions.importAccount).toHaveBeenCalledWith('priv', 'My Account');
    expect(res.type).toBe(WalletMessageType.ImportAccountResponse);
    expect(res.accountPublicKey).toBe('mtst1imported-pk');
  });

  it('RevealPrivateKeyRequest returns the private key from Actions', async () => {
    const res = await dispatch({
      type: WalletMessageType.RevealPrivateKeyRequest,
      accountPublicKey: 'pk-commitment',
      password: 'pw'
    });
    expect(Actions.revealPrivateKey).toHaveBeenCalledWith('pk-commitment', 'pw');
    expect(res.type).toBe(WalletMessageType.RevealPrivateKeyResponse);
    expect(res.privateKey).toBe('deadbeef');
  });

  it('ExportAccountFileRequest returns the base64 account file from Actions', async () => {
    const res = await dispatch({
      type: WalletMessageType.ExportAccountFileRequest,
      accountPublicKey: 'mtst1account',
      password: 'pw'
    });
    expect(Actions.exportAccountFile).toHaveBeenCalledWith('mtst1account', 'pw');
    expect(res).toEqual({ type: WalletMessageType.ExportAccountFileResponse, accountFileBase64: 'BAUG' });
  });

  it('UpdateSettingsRequest forwards settings to Actions', async () => {
    await dispatch({
      type: WalletMessageType.UpdateSettingsRequest,
      settings: { fiat: 'USD' }
    });
    expect(Actions.updateSettings).toHaveBeenCalledWith({ fiat: 'USD' });
  });

  it('dispatches spending-limit get and save requests', async () => {
    const draft = { accountId: 'account-a', limit: '90' };

    const got = await dispatch({ type: WalletMessageType.GetSpendingLimitRequest, accountId: 'account-a' });
    const saved = await dispatch({
      type: WalletMessageType.SaveSpendingLimitRequest,
      draft,
      observedRevision: 'revision-1',
      strictlyAuthenticated: false
    });

    expect(Actions.getSpendingLimit).toHaveBeenCalledWith('account-a');
    expect(Actions.saveSpendingLimit).toHaveBeenCalledWith(draft, 'revision-1', false);
    expect(got).toEqual({
      type: WalletMessageType.GetSpendingLimitResponse,
      configuration: { revision: 'revision-1' }
    });
    expect(saved).toEqual({
      type: WalletMessageType.SaveSpendingLimitResponse,
      configuration: { revision: 'revision-2' }
    });
  });

  it('dispatches a serializable spending-limit preflight request', async () => {
    const spends = [{ faucetId: 'faucet-a', amount: '20' }];
    const assessed = await dispatch({
      type: WalletMessageType.AssessSpendingLimitRequest,
      accountId: 'account-a',
      spends
    });

    expect(Actions.assessOutgoingSpendingLimit).toHaveBeenCalledWith('account-a', spends);
    expect(assessed).toEqual({
      type: WalletMessageType.AssessSpendingLimitResponse,
      assessment: { usdAmount: '20', revision: 'revision-1' }
    });
  });

  it('dispatches strict authentication protector and verification requests', async () => {
    const protectors = await dispatch({ type: WalletMessageType.GetStrictAuthenticationProtectorsRequest });
    const verified = await dispatch({
      type: WalletMessageType.VerifyStrictActionAuthenticationRequest,
      credential: 'secret',
      purpose: 'switch-guardian'
    });

    expect(Actions.getStrictAuthenticationProtectors).toHaveBeenCalled();
    expect(Actions.verifyStrictActionAuthentication).toHaveBeenCalledWith('secret', 'switch-guardian');
    expect(protectors).toEqual({
      type: WalletMessageType.GetStrictAuthenticationProtectorsResponse,
      protectors: { hardware: true, password: false }
    });
    expect(verified).toEqual({ type: WalletMessageType.VerifyStrictActionAuthenticationResponse });
  });

  it('SignTransactionRequest returns hex signature', async () => {
    const res = await dispatch({
      type: WalletMessageType.SignTransactionRequest,
      publicKey: 'pk',
      signingInputs: 'inputs'
    });
    expect(res.signature).toBe('hex-signature');
  });

  it('SignRelayRequest forwards the structured request to the relay sign action', async () => {
    const result = { op: 'batch', digest: `0x${'11'.repeat(32)}`, signature: '0x22' };
    Actions.signRelay.mockResolvedValueOnce(result);
    const request = { op: 'authorization', chainId: 11155111, nonce: 0 };
    const res = await dispatch({ type: WalletMessageType.SignRelayRequest, accountPublicKey: 'pk', request });
    expect(res).toEqual({ type: WalletMessageType.SignRelayResponse, result });
    expect(Actions.signRelay).toHaveBeenCalledWith('pk', request);
  });

  it('SignEvmRequest drops a key role, so the relay key cannot sign a generic payload', async () => {
    Actions.signEvm.mockResolvedValueOnce('0xsigned');
    const operation = { op: 'message', messageHex: '0x01' };
    await dispatch({ type: WalletMessageType.SignEvmRequest, accountPublicKey: 'pk', operation, key: 'relay' });
    expect(Actions.signEvm.mock.calls[0]).toEqual(['pk', operation]);
  });

  it('dispatches all Perps requests to Actions and strips unexpected keys', async () => {
    const burner = { index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 };
    Actions.perpsListBurners.mockResolvedValueOnce([burner]);
    expect(await dispatch({ type: WalletMessageType.PerpsListBurnersRequest, accountPublicKey: 'pk' })).toEqual({
      type: WalletMessageType.PerpsListBurnersResponse,
      burners: [burner]
    });

    Actions.perpsCreateBurner.mockResolvedValueOnce(burner);
    expect(
      await dispatch({ type: WalletMessageType.PerpsCreateBurnerRequest, accountPublicKey: 'pk', alias: 'Alt' })
    ).toEqual({
      type: WalletMessageType.PerpsCreateBurnerResponse,
      burner
    });

    const l1Res = {
      signature: { r: `0x${'11'.repeat(32)}`, s: `0x${'22'.repeat(32)}`, v: 27 },
      nonce: 1,
      rawHex: '0x01',
      agentAddress: burner.address
    };
    Actions.perpsSignL1Action.mockResolvedValueOnce(l1Res);
    const l1Action = { type: 'order', orders: [] };
    expect(
      await dispatch({
        type: WalletMessageType.PerpsSignL1ActionRequest,
        accountPublicKey: 'pk',
        burnerIndex: 0,
        action: l1Action,
        closeOnly: false
      })
    ).toEqual({ type: WalletMessageType.PerpsSignL1ActionResponse, result: l1Res });
    expect(Actions.perpsSignL1Action).toHaveBeenCalledWith('pk', 0, l1Action, {
      vaultAddress: undefined,
      expiresAfter: undefined
    });

    Actions.perpsRenameBurner.mockResolvedValueOnce([burner]);
    expect(
      await dispatch({
        type: WalletMessageType.PerpsRenameBurnerRequest,
        accountPublicKey: 'pk',
        burnerIndex: 0,
        alias: 'X'
      })
    ).toEqual({ type: WalletMessageType.PerpsRenameBurnerResponse, burners: [burner] });

    const discovered = [{ index: 0, activatedOnHyperCore: true }];
    Actions.perpsRestoreBurners.mockResolvedValueOnce([burner]);
    expect(
      await dispatch({ type: WalletMessageType.PerpsRestoreBurnersRequest, accountPublicKey: 'pk', discovered })
    ).toEqual({ type: WalletMessageType.PerpsRestoreBurnersResponse, burners: [burner] });

    const previewed = [{ index: 0, address: burner.address }];
    Actions.perpsPreviewBurnerAddresses.mockResolvedValueOnce(previewed);
    expect(
      await dispatch({
        type: WalletMessageType.PerpsPreviewBurnerAddressesRequest,
        accountPublicKey: 'pk',
        startIndex: 0,
        count: 1
      })
    ).toEqual({ type: WalletMessageType.PerpsPreviewBurnerAddressesResponse, addresses: previewed });

    const ensureRes = { agentAddress: burner.address, alreadyApproved: true };
    Actions.perpsEnsureAgent.mockResolvedValueOnce(ensureRes);
    expect(
      await dispatch({
        type: WalletMessageType.PerpsEnsureAgentRequest,
        accountPublicKey: 'pk',
        burnerIndex: 0,
        forceRotate: true
      })
    ).toEqual({ type: WalletMessageType.PerpsEnsureAgentResponse, result: ensureRes });
    expect(Actions.perpsEnsureAgent).toHaveBeenCalledWith('pk', 0, { forceRotate: true });

    Actions.perpsMarkAgentApproved.mockResolvedValueOnce(undefined);
    expect(
      await dispatch({
        type: WalletMessageType.PerpsMarkAgentApprovedRequest,
        accountPublicKey: 'pk',
        burnerIndex: 0,
        agentAddress: burner.address
      })
    ).toEqual({ type: WalletMessageType.PerpsMarkAgentApprovedResponse });
    expect(Actions.perpsMarkAgentApproved).toHaveBeenCalledWith('pk', 0, burner.address);

    const userAction = { type: 'withdraw3', destination: burner.address, amount: '5', time: 1 };
    Actions.perpsSignUserAction.mockResolvedValueOnce({ signature: l1Res.signature });
    expect(
      await dispatch({
        type: WalletMessageType.PerpsSignUserActionRequest,
        accountPublicKey: 'pk',
        burnerIndex: 0,
        action: userAction,
        credential: 'pw',
        authPurpose: 'perps-withdraw'
      })
    ).toEqual({ type: WalletMessageType.PerpsSignUserActionResponse, result: { signature: l1Res.signature } });
    expect(Actions.perpsSignUserAction).toHaveBeenCalledWith('pk', 0, userAction, {
      credential: 'pw',
      authPurpose: 'perps-withdraw'
    });

    const evmReq = { op: 'authorization', chainId: 42161, nonce: 0 };
    Actions.perpsSignBurnerEvmOp.mockResolvedValueOnce({ op: 'authorization', signature: '0x01' });
    expect(
      await dispatch({
        type: WalletMessageType.PerpsSignBurnerEvmOpRequest,
        accountPublicKey: 'pk',
        burnerIndex: 0,
        request: evmReq
      })
    ).toEqual({
      type: WalletMessageType.PerpsSignBurnerEvmOpResponse,
      result: { op: 'authorization', signature: '0x01' }
    });
  });

  it('dispatches all Predictions requests to Actions', async () => {
    const burner = { index: 0, address: '0x1111111111111111111111111111111111111111', alias: 'Main', createdAt: 1 };
    const ensureRes = { agentAddress: burner.address, alreadyApproved: true };
    const l1Res = {
      signature: { r: `0x${'11'.repeat(32)}`, s: `0x${'22'.repeat(32)}`, v: 27 },
      nonce: 1,
      rawHex: '0x01',
      agentAddress: burner.address
    };
    const l1Action = { type: 'order', orders: [] };
    const userAction = { type: 'withdraw3', destination: burner.address, amount: '5', time: 1 };
    const evmReq = { op: 'authorization', chainId: 42161, nonce: 0 };
    const discovered = [{ index: 0, activatedOnHyperCore: true }];
    const previewed = [{ index: 0, address: burner.address }];

    Actions.predictionsListBurners.mockResolvedValueOnce([burner]);
    expect(await dispatch({ type: WalletMessageType.PredictionsListBurnersRequest, accountPublicKey: 'pk' })).toEqual({
      type: WalletMessageType.PredictionsListBurnersResponse,
      burners: [burner]
    });

    Actions.predictionsCreateBurner.mockResolvedValueOnce(burner);
    expect(
      await dispatch({ type: WalletMessageType.PredictionsCreateBurnerRequest, accountPublicKey: 'pk', alias: 'Main' })
    ).toEqual({
      type: WalletMessageType.PredictionsCreateBurnerResponse,
      burner
    });

    Actions.predictionsRenameBurner.mockResolvedValueOnce([burner]);
    expect(
      await dispatch({
        type: WalletMessageType.PredictionsRenameBurnerRequest,
        accountPublicKey: 'pk',
        burnerIndex: 0,
        alias: 'Renamed'
      })
    ).toEqual({
      type: WalletMessageType.PredictionsRenameBurnerResponse,
      burners: [burner]
    });

    Actions.predictionsRestoreBurners.mockResolvedValueOnce([burner]);
    expect(
      await dispatch({ type: WalletMessageType.PredictionsRestoreBurnersRequest, accountPublicKey: 'pk', discovered })
    ).toEqual({
      type: WalletMessageType.PredictionsRestoreBurnersResponse,
      burners: [burner]
    });

    Actions.predictionsPreviewBurnerAddresses.mockResolvedValueOnce(previewed);
    expect(
      await dispatch({
        type: WalletMessageType.PredictionsPreviewBurnerAddressesRequest,
        accountPublicKey: 'pk',
        startIndex: 0,
        count: 1
      })
    ).toEqual({
      type: WalletMessageType.PredictionsPreviewBurnerAddressesResponse,
      addresses: previewed
    });

    Actions.predictionsEnsureAgent.mockResolvedValueOnce(ensureRes);
    expect(
      await dispatch({
        type: WalletMessageType.PredictionsEnsureAgentRequest,
        accountPublicKey: 'pk',
        burnerIndex: 0,
        forceRotate: false
      })
    ).toEqual({
      type: WalletMessageType.PredictionsEnsureAgentResponse,
      result: ensureRes
    });
    expect(Actions.predictionsEnsureAgent).toHaveBeenCalledWith('pk', 0, { forceRotate: false });

    Actions.predictionsMarkAgentApproved.mockResolvedValueOnce(undefined);
    expect(
      await dispatch({
        type: WalletMessageType.PredictionsMarkAgentApprovedRequest,
        accountPublicKey: 'pk',
        burnerIndex: 0,
        agentAddress: burner.address
      })
    ).toEqual({
      type: WalletMessageType.PredictionsMarkAgentApprovedResponse
    });
    expect(Actions.predictionsMarkAgentApproved).toHaveBeenCalledWith('pk', 0, burner.address);

    Actions.predictionsSignL1Action.mockResolvedValueOnce(l1Res);
    expect(
      await dispatch({
        type: WalletMessageType.PredictionsSignL1ActionRequest,
        accountPublicKey: 'pk',
        burnerIndex: 0,
        action: l1Action,
        expiresAfter: 123
      })
    ).toEqual({
      type: WalletMessageType.PredictionsSignL1ActionResponse,
      result: l1Res
    });
    expect(Actions.predictionsSignL1Action).toHaveBeenCalledWith('pk', 0, l1Action, {
      vaultAddress: undefined,
      expiresAfter: 123
    });

    Actions.predictionsSignUserAction.mockResolvedValueOnce({ signature: l1Res.signature });
    expect(
      await dispatch({
        type: WalletMessageType.PredictionsSignUserActionRequest,
        accountPublicKey: 'pk',
        burnerIndex: 0,
        action: userAction,
        credential: 'pw'
      })
    ).toEqual({
      type: WalletMessageType.PredictionsSignUserActionResponse,
      result: { signature: l1Res.signature }
    });
    expect(Actions.predictionsSignUserAction).toHaveBeenCalledWith('pk', 0, userAction, { credential: 'pw' });

    Actions.predictionsSignBurnerEvmOp.mockResolvedValueOnce({ op: 'authorization', signature: '0x02' });
    expect(
      await dispatch({
        type: WalletMessageType.PredictionsSignBurnerEvmOpRequest,
        accountPublicKey: 'pk',
        burnerIndex: 0,
        request: evmReq
      })
    ).toEqual({
      type: WalletMessageType.PredictionsSignBurnerEvmOpResponse,
      result: { op: 'authorization', signature: '0x02' }
    });
  });

  it('dispatches all Shield requests to Actions', async () => {
    const shieldBurner = {
      origin: 'https://app.uniswap.org',
      accountPublicKey: 'pk',
      siteIndex: 0,
      epoch: 0,
      retry: 0,
      address: '0x1111111111111111111111111111111111111111',
      mode: 'sticky',
      chainId: 8453,
      dirtyApprovals: false,
      activeApprovals: [],
      createdAt: 1,
      lastActiveAt: 1
    };
    const transitStatus = { enabled: true, accounts: [] };

    Actions.shieldGetOrCreateBurner.mockResolvedValueOnce(shieldBurner);
    expect(
      await dispatch({
        type: WalletMessageType.ShieldGetOrCreateBurnerRequest,
        accountPublicKey: 'pk',
        origin: 'https://app.uniswap.org',
        chainId: 8453
      })
    ).toEqual({ type: WalletMessageType.ShieldGetOrCreateBurnerResponse, burner: shieldBurner });

    Actions.shieldRotateBurner.mockResolvedValueOnce(shieldBurner);
    expect(
      await dispatch({
        type: WalletMessageType.ShieldRotateBurnerRequest,
        accountPublicKey: 'pk',
        origin: 'https://app.uniswap.org',
        chainId: 8453
      })
    ).toEqual({ type: WalletMessageType.ShieldRotateBurnerResponse, burner: shieldBurner });

    Actions.shieldRetireBurner.mockResolvedValueOnce(shieldBurner);
    expect(
      await dispatch({
        type: WalletMessageType.ShieldRetireBurnerRequest,
        accountPublicKey: 'pk',
        origin: 'https://app.uniswap.org'
      })
    ).toEqual({ type: WalletMessageType.ShieldRetireBurnerResponse, burner: shieldBurner });

    Actions.shieldListBurners.mockResolvedValueOnce([shieldBurner]);
    expect(
      await dispatch({ type: WalletMessageType.ShieldListBurnersRequest, accountPublicKey: 'pk', includeRetired: true })
    ).toEqual({ type: WalletMessageType.ShieldListBurnersResponse, burners: [shieldBurner] });

    Actions.shieldUpdateBurner.mockResolvedValueOnce(shieldBurner);
    expect(
      await dispatch({
        type: WalletMessageType.ShieldUpdateBurnerRequest,
        accountPublicKey: 'pk',
        origin: 'https://app.uniswap.org',
        patch: { dirtyApprovals: true }
      })
    ).toEqual({ type: WalletMessageType.ShieldUpdateBurnerResponse, burner: shieldBurner });

    Actions.shieldPreviewAddresses.mockResolvedValueOnce([{ siteIndex: 0, epoch: 0, address: shieldBurner.address }]);
    expect(
      await dispatch({
        type: WalletMessageType.ShieldDerivePreviewRequest,
        accountPublicKey: 'pk',
        startSiteIndex: 0,
        siteCount: 1,
        epochsPerSite: 1
      })
    ).toEqual({
      type: WalletMessageType.ShieldDerivePreviewResponse,
      addresses: [{ siteIndex: 0, epoch: 0, address: shieldBurner.address }]
    });

    Actions.shieldSignEvmOp.mockResolvedValueOnce({ op: 'authorization', signature: '0x03' });
    expect(
      await dispatch({
        type: WalletMessageType.ShieldSignEvmOpRequest,
        accountPublicKey: 'pk',
        origin: 'https://app.uniswap.org',
        chainId: 8453,
        request: { op: 'authorization', chainId: 8453, nonce: 0 }
      })
    ).toEqual({
      type: WalletMessageType.ShieldSignEvmOpResponse,
      result: { op: 'authorization', signature: '0x03' }
    });

    Actions.shieldSignPersonalMessage.mockResolvedValueOnce({
      signature: '0x04',
      erc1271Signature: '0x04',
      address: shieldBurner.address
    });
    expect(
      await dispatch({
        type: WalletMessageType.ShieldSignPersonalMessageRequest,
        accountPublicKey: 'pk',
        origin: 'https://app.uniswap.org',
        message: 'hi'
      })
    ).toEqual({
      type: WalletMessageType.ShieldSignPersonalMessageResponse,
      result: { signature: '0x04', erc1271Signature: '0x04', address: shieldBurner.address }
    });

    Actions.shieldSignTypedData.mockResolvedValueOnce({
      signature: '0x05',
      erc1271Signature: '0x05',
      address: shieldBurner.address
    });
    expect(
      await dispatch({
        type: WalletMessageType.ShieldSignTypedDataRequest,
        accountPublicKey: 'pk',
        origin: 'https://app.uniswap.org',
        chainId: 8453,
        typedData: {}
      })
    ).toEqual({
      type: WalletMessageType.ShieldSignTypedDataResponse,
      result: { signature: '0x05', erc1271Signature: '0x05', address: shieldBurner.address }
    });

    Actions.shieldGetTransitRingStatus.mockResolvedValueOnce(transitStatus);
    expect(
      await dispatch({ type: WalletMessageType.ShieldGetTransitRingStatusRequest, accountPublicKey: 'pk' })
    ).toEqual({ type: WalletMessageType.ShieldGetTransitRingStatusResponse, status: transitStatus });

    Actions.shieldEnsureTransitRing.mockResolvedValueOnce(transitStatus);
    expect(await dispatch({ type: WalletMessageType.ShieldEnsureTransitRingRequest, accountPublicKey: 'pk' })).toEqual({
      type: WalletMessageType.ShieldEnsureTransitRingResponse,
      status: transitStatus
    });

    Actions.shieldListBurners.mockResolvedValueOnce([shieldBurner]);
    Actions.processDApp.mockClear();
    const tabRes = await dispatch(
      {
        type: MidenMessageType.PageRequest,
        origin: 'https://app.uniswap.org',
        payload: { __shield: true, kind: 'tab-active', title: 'Uniswap' }
      },
      { sender: { id: 'ext-1', url: 'https://app.uniswap.org/swap' } }
    );
    expect(tabRes).toEqual({ type: MidenMessageType.PageResponse, payload: { __shield: true, ok: true } });
    expect(Actions.processDApp).not.toHaveBeenCalled();

    const mismatchRes = await dispatch(
      {
        type: MidenMessageType.PageRequest,
        origin: 'https://app.uniswap.org',
        payload: { __shield: true, kind: 'tab-active', title: 'Spoof' }
      },
      { sender: { id: 'ext-1', url: 'https://evil.example/phish' } }
    );
    expect(mismatchRes).toEqual({
      type: MidenMessageType.PageResponse,
      payload: { error: { code: 4100, message: 'Sender origin mismatch' } }
    });

    const missingSenderRes = await dispatch(
      {
        type: MidenMessageType.PageRequest,
        origin: 'https://app.uniswap.org',
        payload: { __shield: true, kind: 'tab-active', title: 'Missing' }
      },
      { sender: { id: 'ext-1' } }
    );
    expect(missingSenderRes).toEqual({
      type: MidenMessageType.PageResponse,
      payload: { error: { code: 4100, message: 'Missing sender origin' } }
    });

    Actions.isDAppEnabled.mockResolvedValueOnce(false);
    const disabledRes = await dispatch(
      {
        type: MidenMessageType.PageRequest,
        origin: 'https://app.uniswap.org',
        payload: { __shield: true, kind: 'tab-active', title: 'Disabled' }
      },
      { sender: { id: 'ext-1', url: 'https://app.uniswap.org/swap' } }
    );
    expect(disabledRes).toEqual({
      type: MidenMessageType.PageResponse,
      payload: { error: { code: 4100, message: 'dApp connections are disabled in settings' } }
    });

    expect(await dispatch({ type: WalletMessageType.ShieldSetSidePanelOpenRequest, open: true })).toEqual({
      type: WalletMessageType.ShieldSetSidePanelOpenResponse
    });
    const activeStateRes = await dispatch({ type: WalletMessageType.ShieldGetActiveTabStateRequest });
    expect(activeStateRes.type).toBe(WalletMessageType.ShieldGetActiveTabStateResponse);

    (_g.__mainTest.onDisconnect as jest.Mock).mockClear();
    const setPanelSpy = jest.spyOn(shieldBackRouter, 'setSidePanelOpen');
    let panelDisconnectCb: (() => void) | undefined;
    (_g.__mainTest.onDisconnect as jest.Mock).mockImplementationOnce((_port: any, cb: () => void) => {
      panelDisconnectCb = cb;
    });
    const sidePanelPort = {
      name: 'sidepanel',
      sender: { id: 'ext-1', url: 'chrome-extension://ext-1/sidepanel.html' },
      onDisconnect: { addListener: jest.fn() }
    };
    await dispatch({ type: WalletMessageType.ShieldSetSidePanelOpenRequest, open: true }, sidePanelPort);
    await dispatch({ type: WalletMessageType.ShieldSetSidePanelOpenRequest, open: true }, sidePanelPort);
    expect(_g.__mainTest.onDisconnect).toHaveBeenCalledTimes(1);
    expect(_g.__mainTest.onDisconnect).toHaveBeenCalledWith(sidePanelPort, expect.any(Function));
    expect((shieldBackRouter as any).deps().hasActiveSidePanel()).toBe(true);
    panelDisconnectCb?.();
    expect(setPanelSpy).toHaveBeenLastCalledWith(false, sidePanelPort);
    shieldBackRouter.setSidePanelOpen(false);
    expect((shieldBackRouter as any).deps().hasActiveSidePanel()).toBe(false);
    setPanelSpy.mockRestore();

    const handlePageSpy = jest
      .spyOn(shieldBackRouter, 'handlePageRequest')
      .mockRejectedValueOnce(new Error('unexpected router crash'));
    const wrappedErrRes = await dispatch(
      {
        type: MidenMessageType.PageRequest,
        origin: 'https://app.uniswap.org',
        payload: { __shield: true, kind: 'rpc', method: 'eth_chainId' }
      },
      { sender: { id: 'ext-1', url: 'https://app.uniswap.org/swap' } }
    );
    expect(wrappedErrRes).toEqual({
      type: MidenMessageType.PageResponse,
      payload: { error: { code: 4900, message: 'unexpected router crash' } }
    });
    handlePageSpy.mockRestore();

    const order: string[] = [];
    let releaseHydrate!: () => void;
    let releaseRotate!: () => void;
    let releaseRetire!: () => void;
    let releaseUpdate!: () => void;
    const hydrateSpy = jest.spyOn(shieldBackRouter, 'ensureSessionHydrated').mockImplementationOnce(
      () =>
        new Promise<void>(r => {
          releaseHydrate = () => {
            order.push('hydrated');
            r();
          };
        })
    );
    const rotSpy = jest.spyOn(shieldBackRouter, 'onBurnerRotated').mockImplementationOnce(
      () =>
        new Promise<void>(r => {
          releaseRotate = () => {
            order.push('rotated');
            r();
          };
        })
    );
    const retSpy = jest.spyOn(shieldBackRouter, 'onBurnerRetired').mockImplementationOnce(
      () =>
        new Promise<void>(r => {
          releaseRetire = () => {
            order.push('retired');
            r();
          };
        })
    );
    const updSpy = jest.spyOn(shieldBackRouter, 'onBurnerUpdated').mockImplementationOnce(
      () =>
        new Promise<void>(r => {
          releaseUpdate = () => {
            order.push('updated');
            r();
          };
        })
    );
    try {
      const pState = dispatch({ type: WalletMessageType.ShieldGetActiveTabStateRequest }).then(() =>
        order.push('reply:state')
      );
      await new Promise(r => setTimeout(r, 0));
      expect(order).toEqual([]);
      releaseHydrate();
      await pState;
      expect(order).toEqual(['hydrated', 'reply:state']);

      order.length = 0;
      Actions.shieldRotateBurner.mockResolvedValueOnce(shieldBurner);
      const pRot = dispatch({
        type: WalletMessageType.ShieldRotateBurnerRequest,
        accountPublicKey: 'pk',
        origin: 'https://app.uniswap.org',
        chainId: 8453
      }).then(() => order.push('reply:rot'));
      await new Promise(r => setTimeout(r, 0));
      expect(order).toEqual([]);
      releaseRotate();
      await pRot;
      expect(order).toEqual(['rotated', 'reply:rot']);

      order.length = 0;
      Actions.shieldRetireBurner.mockResolvedValueOnce(shieldBurner);
      const pRet = dispatch({
        type: WalletMessageType.ShieldRetireBurnerRequest,
        accountPublicKey: 'pk',
        origin: 'https://app.uniswap.org'
      }).then(() => order.push('reply:ret'));
      await new Promise(r => setTimeout(r, 0));
      expect(order).toEqual([]);
      releaseRetire();
      await pRet;
      expect(order).toEqual(['retired', 'reply:ret']);

      order.length = 0;
      Actions.shieldUpdateBurner.mockResolvedValueOnce(shieldBurner);
      const pUpd = dispatch({
        type: WalletMessageType.ShieldUpdateBurnerRequest,
        accountPublicKey: 'pk',
        origin: 'https://app.uniswap.org',
        patch: { dirtyApprovals: true }
      }).then(() => order.push('reply:upd'));
      await new Promise(r => setTimeout(r, 0));
      expect(order).toEqual([]);
      releaseUpdate();
      await pUpd;
      expect(order).toEqual(['updated', 'reply:upd']);
    } finally {
      hydrateSpy.mockRestore();
      rotSpy.mockRestore();
      retSpy.mockRestore();
      updSpy.mockRestore();
    }
  });

  it('answers ShieldEnabledRequest, fails closed when disabled, drops broadcasts, and resets on true-to-false toggle', async () => {
    expect(await dispatch({ type: MidenMessageType.ShieldEnabledRequest })).toEqual({
      type: MidenMessageType.ShieldEnabledResponse,
      enabled: true
    });

    const resetSpy = jest.spyOn(shieldBackRouter, 'resetSession').mockImplementation(() => undefined);
    const setPanelSpy = jest.spyOn(shieldBackRouter, 'setSidePanelOpen');
    const handlePageSpy = jest.spyOn(shieldBackRouter, 'handlePageRequest');

    try {
      _g.__mainTest.burnerShieldEnabled = false;
      for (const listener of _g.__mainTest.bridgeConfigListeners) listener();
      expect(resetSpy).toHaveBeenCalledTimes(1);
      expect(resetSpy).toHaveBeenCalledWith({ clearPersistedSession: true });

      expect(await dispatch({ type: MidenMessageType.ShieldEnabledRequest })).toEqual({
        type: MidenMessageType.ShieldEnabledResponse,
        enabled: false
      });

      mockBroadcast.mockClear();
      (shieldBackRouter as any).broadcastFn?.({
        tabId: 1,
        origin: 'https://app.uniswap.org',
        zone: 'public',
        chainId: 8453,
        burner: null,
        pendingConfirm: null
      });
      expect(mockBroadcast).not.toHaveBeenCalled();

      Actions.isDAppEnabled.mockClear();
      const pageRes = await dispatch(
        {
          type: MidenMessageType.PageRequest,
          origin: 'https://app.uniswap.org',
          payload: { __shield: true, kind: 'rpc', method: 'eth_chainId' }
        },
        { sender: { id: 'ext-1', url: 'https://app.uniswap.org/swap' } }
      );
      expect(pageRes).toEqual({
        type: MidenMessageType.PageResponse,
        payload: { error: { code: 4100, message: 'Burner Shield is disabled' } }
      });
      expect(Actions.isDAppEnabled).not.toHaveBeenCalled();
      expect(handlePageSpy).not.toHaveBeenCalled();

      const reqs = [
        {
          type: WalletMessageType.ShieldGetOrCreateBurnerRequest,
          accountPublicKey: 'pk',
          origin: 'https://app.uniswap.org',
          chainId: 8453
        },
        {
          type: WalletMessageType.ShieldRotateBurnerRequest,
          accountPublicKey: 'pk',
          origin: 'https://app.uniswap.org',
          chainId: 8453
        },
        {
          type: WalletMessageType.ShieldRetireBurnerRequest,
          accountPublicKey: 'pk',
          origin: 'https://app.uniswap.org'
        },
        { type: WalletMessageType.ShieldListBurnersRequest, accountPublicKey: 'pk' },
        {
          type: WalletMessageType.ShieldUpdateBurnerRequest,
          accountPublicKey: 'pk',
          origin: 'https://app.uniswap.org',
          patch: { dirtyApprovals: true }
        },
        {
          type: WalletMessageType.ShieldDerivePreviewRequest,
          accountPublicKey: 'pk',
          startSiteIndex: 0,
          siteCount: 1,
          epochsPerSite: 1
        },
        {
          type: WalletMessageType.ShieldSignEvmOpRequest,
          accountPublicKey: 'pk',
          origin: 'https://app.uniswap.org',
          chainId: 8453,
          request: { op: 'authorization', chainId: 8453, nonce: 0 }
        },
        {
          type: WalletMessageType.ShieldSignPersonalMessageRequest,
          accountPublicKey: 'pk',
          origin: 'https://app.uniswap.org',
          message: '0x1234'
        },
        {
          type: WalletMessageType.ShieldSignTypedDataRequest,
          accountPublicKey: 'pk',
          origin: 'https://app.uniswap.org',
          chainId: 8453,
          typedData: {}
        },
        { type: WalletMessageType.ShieldGetTransitRingStatusRequest, accountPublicKey: 'pk' },
        { type: WalletMessageType.ShieldEnsureTransitRingRequest, accountPublicKey: 'pk' },
        { type: WalletMessageType.ShieldResolveConfirmRequest, confirmId: 'c1', approved: true },
        { type: WalletMessageType.ShieldGetPendingConfirmRequest, confirmId: 'c1' },
        {
          type: WalletMessageType.ShieldConnectTabRequest,
          accountPublicKey: 'pk',
          origin: 'https://app.uniswap.org',
          chainId: 8453
        },
        { type: WalletMessageType.ShieldDisconnectTabRequest, origin: 'https://app.uniswap.org' },
        {
          type: WalletMessageType.ShieldSwitchChainRequest,
          accountPublicKey: 'pk',
          origin: 'https://app.uniswap.org',
          chainId: 42161
        },
        {
          type: WalletMessageType.ShieldSetModeRequest,
          accountPublicKey: 'pk',
          origin: 'https://app.uniswap.org',
          mode: 'oneshot'
        },
        {
          type: WalletMessageType.ShieldSubmitInternalBatchRequest,
          accountPublicKey: 'pk',
          origin: 'https://app.uniswap.org',
          chainId: 8453,
          calls: []
        }
      ];
      for (const r of reqs) {
        await expect(dispatch(r)).rejects.toThrow('Burner Shield is disabled');
      }

      expect(await dispatch({ type: WalletMessageType.ShieldGetActiveTabStateRequest })).toEqual({
        type: WalletMessageType.ShieldGetActiveTabStateResponse,
        state: {
          tabId: null,
          origin: null,
          zone: 'private',
          chainId: 8453,
          burner: null,
          pendingConfirm: null
        }
      });

      setPanelSpy.mockClear();
      expect(await dispatch({ type: WalletMessageType.ShieldSetSidePanelOpenRequest, open: true })).toEqual({
        type: WalletMessageType.ShieldSetSidePanelOpenResponse
      });
      expect(setPanelSpy).not.toHaveBeenCalled();
    } finally {
      resetSpy.mockRestore();
      setPanelSpy.mockRestore();
      handlePageSpy.mockRestore();
    }
  });

  it('clears stale shield_connected_origins_v1 on startup when bridge config is ready and burnerShield is disabled', async () => {
    const browser = (await import('webextension-polyfill')).default;
    const prevStorage = (browser as any).storage;
    const sessionGet = jest.fn<Promise<Record<string, unknown>>, [string]>(async () => ({
      shield_connected_origins_v1: ['pk-1::https://app.uniswap.org']
    }));
    const sessionRemove = jest.fn(async () => undefined);
    (browser as any).storage = {
      ...prevStorage,
      session: { get: sessionGet, set: jest.fn(async () => undefined), remove: sessionRemove }
    };
    const resetSpy = jest.spyOn(shieldBackRouter, 'resetSession');
    _g.__mainTest.burnerShieldEnabled = false;
    mockInitBridgeConfig.mockResolvedValueOnce({ status: 'ready' });
    try {
      await start();
      expect(sessionGet).toHaveBeenCalledWith('shield_connected_origins_v1');
      expect(resetSpy).toHaveBeenCalledWith({ clearPersistedSession: true });
      expect(sessionRemove).toHaveBeenCalledWith('shield_connected_origins_v1');

      // When session storage has no stale origins, default disabled startup performs zero removals.
      resetSpy.mockClear();
      sessionRemove.mockClear();
      sessionGet.mockResolvedValueOnce({});
      mockInitBridgeConfig.mockResolvedValueOnce({ status: 'ready' });
      await start();
      expect(resetSpy).not.toHaveBeenCalled();
      expect(sessionRemove).not.toHaveBeenCalled();
    } finally {
      _g.__mainTest.burnerShieldEnabled = true;
      resetSpy.mockRestore();
      (browser as any).storage = prevStorage;
    }
  });

  it('GetAuthSecretKeyRequest returns the key from Actions', async () => {
    const res = await dispatch({
      type: WalletMessageType.GetAuthSecretKeyRequest,
      key: 'pk'
    });
    expect(res.key).toBe('secret-key');
  });

  it('forwards Red Packet secret staging, build create, and sync height requests to Actions', async () => {
    const fb = [
      {
        link: {
          packId: 'p1',
          slotIndex: 1,
          noteId: '0xn1',
          faucetId: '0xf1',
          amount: '10',
          senderAccountId: '0xs1',
          serialHex: '0x01',
          digestHex: '0x02',
          tag: 1,
          createdAtBlock: 10,
          reclaimHeight: 100
        },
        secretBase64: Buffer.alloc(32, 2).toString('base64')
      }
    ];
    const stageRes = await dispatch({
      type: WalletMessageType.StageEphemeralClaimSecretRequest,
      txId: 'tx-1',
      secretBase64: Buffer.alloc(32, 1).toString('base64'),
      fallbackCandidates: fb
    });
    expect(Actions.stageEphemeralClaimSecret).toHaveBeenCalledWith('tx-1', Buffer.alloc(32, 1).toString('base64'), fb);
    expect(stageRes.type).toBe(WalletMessageType.StageEphemeralClaimSecretResponse);

    const mockCreated = {
      txId: 'queued-packet-1',
      packetRecord: { packId: 'p1' },
      shareUrls: ['https://bread.miden.xyz/claim#v=1&p=test']
    };
    Actions.buildClaimPacketCreate.mockResolvedValueOnce(mockCreated);
    const buildRes = await dispatch({
      type: WalletMessageType.QueueClaimPacketCreateRequest,
      options: { delegateTransaction: false },
      input: {
        accountId: 'acc',
        faucetId: '0xf1',
        totalAmount: '100',
        slotCount: 1,
        distribution: 'equal',
        mode: 'group',
        network: 'testnet',
        blocksUntilExpiry: 0
      }
    });
    expect(buildRes).toEqual({
      type: WalletMessageType.QueueClaimPacketCreateResponse,
      result: mockCreated
    });
    expect(Actions.buildClaimPacketCreate).toHaveBeenCalledWith(
      expect.anything(),
      { delegateTransaction: false },
      expect.any(Function)
    );

    Actions.getClaimPacketSyncHeight.mockResolvedValueOnce(777);
    const heightRes = await dispatch({
      type: WalletMessageType.GetClaimPacketSyncHeightRequest
    });
    expect(heightRes).toEqual({
      type: WalletMessageType.GetClaimPacketSyncHeightResponse,
      syncHeight: 777
    });
  });

  it('SetGuardianOperatorCommitmentRequest forwards to Actions', async () => {
    const res = await dispatch({
      type: WalletMessageType.SetGuardianOperatorCommitmentRequest,
      accountPublicKey: 'pk',
      guardianOperatorCommitment: 'commitment-hex'
    });
    expect(Actions.setGuardianOperatorCommitment).toHaveBeenCalledWith('pk', 'commitment-hex');
    expect(res.type).toBe(WalletMessageType.SetGuardianOperatorCommitmentResponse);
  });

  it('forwards a SwapHotKeyRequest with its expectation (#1233)', async () => {
    const res = await dispatch({
      type: WalletMessageType.SwapHotKeyRequest,
      accountPublicKey: 'acc',
      newHotPubKey: 'new-pub',
      expectedHotPubKey: 'old-pub'
    });
    expect(res.type).toBe(WalletMessageType.SwapHotKeyResponse);
    expect(Actions.swapHotKey).toHaveBeenCalledWith('acc', 'new-pub', 'old-pub');
  });

  it('forwards an ImportHotKeyPairRequest to Actions', async () => {
    const res = await dispatch({
      type: WalletMessageType.ImportHotKeyPairRequest,
      accountPublicKey: 'acc',
      keyPairPayload: 'hot:evm'
    });
    expect(res.type).toBe(WalletMessageType.ImportHotKeyPairResponse);
    expect(Actions.importHotKeyPair).toHaveBeenCalledWith('acc', 'hot:evm');
  });

  it('forwards a SwapHotKeyRequest without an expectation as none (#1233)', async () => {
    const res = await dispatch({
      type: WalletMessageType.SwapHotKeyRequest,
      accountPublicKey: 'acc',
      newHotPubKey: 'new-pub'
    });
    expect(res.type).toBe(WalletMessageType.SwapHotKeyResponse);
    expect(Actions.swapHotKey).toHaveBeenCalledWith('acc', 'new-pub', undefined);
  });

  it('SetGuardianSyncStatusRequest forwards to Actions', async () => {
    const res = await dispatch({
      type: WalletMessageType.SetGuardianSyncStatusRequest,
      accountPublicKey: 'pk',
      guardianSyncStatus: 'needs-user-input'
    });
    expect(Actions.setGuardianSyncStatus).toHaveBeenCalledWith('pk', 'needs-user-input');
    expect(res.type).toBe(WalletMessageType.SetGuardianSyncStatusResponse);
  });

  it('CheckGuardianDriftRequest forwards to Actions and returns the resolved status', async () => {
    Actions.checkGuardianDrift.mockResolvedValueOnce('needs-user-input');
    const res = await dispatch({
      type: WalletMessageType.CheckGuardianDriftRequest,
      accountPublicKey: 'pk'
    });
    expect(Actions.checkGuardianDrift).toHaveBeenCalledWith('pk');
    expect(res.type).toBe(WalletMessageType.CheckGuardianDriftResponse);
    expect(res.guardianSyncStatus).toBe('needs-user-input');
  });

  it('ApplyUserGuardianEndpointRequest forwards to Actions and returns the outcome', async () => {
    Actions.applyUserGuardianEndpoint.mockResolvedValueOnce('applied');
    const res = await dispatch({
      type: WalletMessageType.ApplyUserGuardianEndpointRequest,
      accountPublicKey: 'pk',
      guardianEndpoint: 'https://mine'
    });
    expect(Actions.applyUserGuardianEndpoint).toHaveBeenCalledWith('pk', 'https://mine');
    expect(res.type).toBe(WalletMessageType.ApplyUserGuardianEndpointResponse);
    expect(res.outcome).toBe('applied');
  });

  it('BackupRefreshRequest runs the refresh of the named event and answers its outcome', async () => {
    Actions.refreshBackup.mockResolvedValueOnce('updated');
    const res = await dispatch({ type: WalletMessageType.BackupRefreshRequest, reason: 'transaction-completed' });
    expect(Actions.refreshBackup).toHaveBeenCalledWith('transaction-completed');
    expect(Actions.deleteBackup).not.toHaveBeenCalled();
    expect(res).toEqual({ type: WalletMessageType.BackupRefreshResponse, outcome: 'updated' });

    const badgeWitnesses = { 'first-send': { transactionIds: ['a'.repeat(64)], verifiedAt: 1 } };
    Actions.refreshBackup.mockResolvedValueOnce('unchanged');
    const badgeRes = await dispatch({
      type: WalletMessageType.BackupRefreshRequest,
      reason: 'badges-changed',
      badgeWitnesses
    });
    expect(Actions.refreshBackup).toHaveBeenLastCalledWith('badges-changed', badgeWitnesses);
    expect(badgeRes).toEqual({ type: WalletMessageType.BackupRefreshResponse, outcome: 'unchanged' });
  });

  it('BackupDeleteProfileRequest deletes the backup profile and answers its outcome', async () => {
    Actions.deleteBackup.mockResolvedValueOnce('disabled');
    const res = await dispatch({ type: WalletMessageType.BackupDeleteProfileRequest });
    expect(Actions.deleteBackup).toHaveBeenCalledTimes(1);
    expect(Actions.refreshBackup).not.toHaveBeenCalled();
    expect(res).toEqual({ type: WalletMessageType.BackupDeleteProfileResponse, outcome: 'disabled' });
  });

  it('GetAlertsPublicKeyRequest returns the alerts identity public key', async () => {
    Actions.getAlertsPublicKey.mockResolvedValueOnce('02deadbeef');
    const res = await dispatch({ type: WalletMessageType.GetAlertsPublicKeyRequest });
    expect(Actions.getAlertsPublicKey).toHaveBeenCalledTimes(1);
    expect(res).toEqual({ type: WalletMessageType.GetAlertsPublicKeyResponse, publicKey: '02deadbeef' });
  });

  it('SignAlertsLoginRequest forwards challenge message to signAlertsLogin', async () => {
    Actions.signAlertsLogin.mockResolvedValueOnce('sig_hex');
    const res = await dispatch({
      type: WalletMessageType.SignAlertsLoginRequest,
      message: 'miden-alerts:login:n1:pk1'
    });
    expect(Actions.signAlertsLogin).toHaveBeenCalledWith('miden-alerts:login:n1:pk1');
    expect(res).toEqual({ type: WalletMessageType.SignAlertsLoginResponse, signatureHex: 'sig_hex' });
  });

  it('routes GetAlertsE2eePublicKeyRequest and DecryptAlertEnvelopeRequest through Actions', async () => {
    Actions.getAlertsE2eePublicKey.mockResolvedValueOnce('e2ee_pub_1');
    expect(await dispatch({ type: WalletMessageType.GetAlertsE2eePublicKeyRequest })).toEqual({
      type: WalletMessageType.GetAlertsE2eePublicKeyResponse,
      publicKeyB64Url: 'e2ee_pub_1'
    });

    Actions.decryptAlertEnvelope.mockResolvedValueOnce({ route: '/perps/position/BTC?action=add-margin' });
    const ctx = { profileId: 'p1', deviceId: 'd1', eventId: 'e1' };
    expect(
      await dispatch({ type: WalletMessageType.DecryptAlertEnvelopeRequest, envelopeB64Url: 'env', context: ctx })
    ).toEqual({
      type: WalletMessageType.DecryptAlertEnvelopeResponse,
      payload: { route: '/perps/position/BTC?action=add-margin' }
    });
    expect(Actions.decryptAlertEnvelope.mock.calls).toEqual([
      ['env', { profileId: 'p1', deviceId: 'd1', eventId: 'e1' }]
    ]);
  });

  it('DAppGetAllSessionsRequest returns the sessions map', async () => {
    Actions.getAllDAppSessions.mockResolvedValueOnce({ 'origin.xyz': [{ accountId: 'a' }] });
    const res = await dispatch({ type: MidenMessageType.DAppGetAllSessionsRequest });
    expect(res.sessions).toEqual({ 'origin.xyz': [{ accountId: 'a' }] });
  });

  it('DAppRemoveSessionRequest forwards origin and returns the updated map', async () => {
    Actions.removeDAppSession.mockResolvedValueOnce({});
    const res = await dispatch({
      type: MidenMessageType.DAppRemoveSessionRequest,
      origin: 'origin.xyz'
    });
    expect(Actions.removeDAppSession).toHaveBeenCalledWith('origin.xyz');
    expect(res.sessions).toEqual({});
  });

  it('PageRequest with PING payload returns PONG', async () => {
    const res = await dispatch({
      type: MidenMessageType.PageRequest,
      origin: 'o',
      payload: 'PING'
    });
    expect(res).toEqual({
      type: MidenMessageType.PageResponse,
      payload: 'PONG'
    });
  });

  it('PageRequest with non-PING payload delegates to processDApp', async () => {
    Actions.processDApp.mockResolvedValueOnce({ ok: true });
    const res = await dispatch({
      type: MidenMessageType.PageRequest,
      origin: 'o',
      payload: { method: 'foo' }
    });
    expect(Actions.processDApp).toHaveBeenCalledWith('o', { method: 'foo' }, undefined);
    expect(res.type).toBe(MidenMessageType.PageResponse);
    expect(res.payload).toEqual({ ok: true });
  });

  it('PageRequest is a no-op when isDAppEnabled returns false', async () => {
    Actions.isDAppEnabled.mockResolvedValueOnce(false);
    const res = await dispatch({
      type: MidenMessageType.PageRequest,
      origin: 'o',
      payload: 'PING'
    });
    expect(res).toBeUndefined();
  });

  it('returns undefined for an unknown request type', async () => {
    const res = await dispatch({ type: 'UnknownTypeForCoverage' as any });
    expect(res).toBeUndefined();
  });

  const CONFIRMATION_REQUEST_TYPES = [
    MidenMessageType.DAppGetPayloadRequest,
    MidenMessageType.DAppSimulateTransactionRequest,
    MidenMessageType.DAppUnlockConfirmationRequest,
    MidenMessageType.DAppPermConfirmationRequest,
    MidenMessageType.DAppTransactionConfirmationRequest,
    MidenMessageType.DAppPrivateNotesConfirmationRequest,
    MidenMessageType.DAppSignConfirmationRequest,
    MidenMessageType.DAppAssetsConfirmationRequest,
    MidenMessageType.DAppImportPrivateNoteConfirmationRequest,
    MidenMessageType.DAppConsumableNotesConfirmationRequest
  ];

  it.each(CONFIRMATION_REQUEST_TYPES)(
    'leaves a %s to the live confirmation handlers, whatever their order',
    async type => {
      await expect(dispatch({ type, id: 'confirmation-1' })).resolves.toBeUndefined();
      expect(Actions.confirmationNotFound).not.toHaveBeenCalled();
    }
  );

  it("registers a fallback that codes a declined confirmation request with the background's state, and nothing else", () => {
    expect(mockOnNotFound).toHaveBeenCalledTimes(1);
    const fallback = mockOnNotFound.mock.calls[0]![0];
    const unknown = Object.assign(new Error('Not Found'), { code: 'confirmation_unknown' });
    Actions.confirmationNotFound.mockImplementation(() => unknown);
    try {
      for (const type of CONFIRMATION_REQUEST_TYPES) {
        const req = { type, id: ['never-opened'] };
        expect(fallback(req)).toBe(unknown);
        expect(Actions.confirmationNotFound).toHaveBeenLastCalledWith(req);
      }
      Actions.confirmationNotFound.mockClear();
      for (const req of [
        { type: WalletMessageType.GetStateRequest },
        { type: MidenMessageType.PageRequest, origin: 'o', payload: 'PING' },
        { id: ['never-opened'] },
        null,
        MidenMessageType.DAppGetPayloadRequest
      ]) {
        expect(fallback(req)).toBeUndefined();
      }
      expect(Actions.confirmationNotFound).not.toHaveBeenCalled();
    } finally {
      Actions.confirmationNotFound.mockReset();
    }
  });

  it('PageRequest returns null payload when processDApp returns undefined', async () => {
    Actions.processDApp.mockResolvedValueOnce(undefined);
    const res = await dispatch({
      type: MidenMessageType.PageRequest,
      origin: 'o',
      payload: { method: 'bar' }
    });
    expect(res.payload).toBeNull();
  });

  it('PageRequest threads sessionId through to processDApp', async () => {
    Actions.processDApp.mockResolvedValueOnce({ ok: true });
    await dispatch({
      type: MidenMessageType.PageRequest,
      origin: 'o',
      payload: { method: 'baz' },
      sessionId: 'sess-42'
    });
    expect(Actions.processDApp).toHaveBeenCalledWith('o', { method: 'baz' }, 'sess-42');
  });

  it('GetInputNoteDetailsRequest handles null optional chains on record fields', async () => {
    mockClient.getInputNote.mockResolvedValueOnce({
      details: () => ({
        assets: () => ({
          fungibleAssets: () => [
            {
              amount: () => null,
              faucetId: () => null
            }
          ]
        })
      }),
      state: () => null,
      nullifier: () => null
    });
    const res = await dispatch({
      type: WalletMessageType.GetInputNoteDetailsRequest,
      noteIds: ['n1']
    });
    expect(res.notes).toHaveLength(1);
    expect(res.notes[0]).toEqual({
      noteId: 'n1',
      state: 'Unknown',
      assets: [{ amount: '0', faucetId: '' }],
      nullifier: ''
    });
  });
});

// On the extension the delivery sweep runs here and skips its query while nothing is due. A page's delivery write
// moves only the page's count, so the page reports it and this realm counts it as a write of its own (#1473).
describe('a delivery write a page reports', () => {
  const nowSeconds = () => Math.floor(Date.now() / 1000);
  const spies: { mockRestore: () => void }[] = [];

  const owingRow = (overrides: Partial<ITransaction>): ITransaction => ({
    id: 'tx-delivery',
    accountId: 'acct-1',
    type: 'send',
    status: ITransactionStatus.Completed,
    initiatedAt: nowSeconds() - 120,
    completedAt: nowSeconds() - 120,
    displayIcon: ICON_BY_TYPE.send,
    transactionId: '0xland',
    outputNoteIds: ['0xnote'],
    secondaryAccountId: 'mtst1recipient',
    noteType: NoteTypeEnum.Private,
    noteDelivery: 'relayed',
    relayAttempts: 1,
    ...overrides
  });

  /** The sweep's candidate reads, counted from here on; a row write is `where({ id })`. */
  const countQueries = () => {
    const where = jest.spyOn(Repo.transactions, 'where');
    spies.push(where);
    return () => where.mock.calls.filter(([index]) => String(index) === 'noteDelivery').length;
  };

  beforeEach(() => {
    __resetNoteDeliverySweepForTests();
    __resetSyncFuseStateForTests();
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  it('counts the write here, so the next sweep queries inside its idle window', async () => {
    await Repo.transactions.add(owingRow({ nextRelayAt: nowSeconds() + 600 }));
    const queries = countQueries();
    await sweepNoteDeliveries();
    await sweepNoteDeliveries();
    expect(queries()).toBe(1);

    const response = await dispatch({ type: WalletMessageType.NoteDeliveryWrittenRequest });
    await sweepNoteDeliveries();

    expect(queries()).toBe(2);
    expect(response).toEqual({ type: WalletMessageType.NoteDeliveryWrittenResponse });
  });

  it('reaches the sweep through a pass that was running when it arrived', async () => {
    // Receipts only, so the pass makes no delivery write of its own to move the count past the one it took.
    await Repo.transactions.add(owingRow({ nextRelayAt: nowSeconds() - 1, restoredFromBackup: true }));
    const queries = countQueries();
    let reached: () => void = () => {};
    const readReached = new Promise<void>(resolve => {
      reached = resolve;
    });
    let release: (consumed: boolean) => void = () => {};
    spies.push(
      jest.spyOn(proxyMock.midenClientProxy, 'isOutputNoteConsumed').mockImplementation(() => {
        reached();
        return new Promise<boolean>(resolve => {
          release = resolve;
        });
      }),
      jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    );

    const pass = sweepNoteDeliveries();
    await readReached;
    await dispatch({ type: WalletMessageType.NoteDeliveryWrittenRequest });
    release(false);
    await pass;
    await sweepNoteDeliveries();

    expect(queries()).toBe(2);
  });
});

// Capture the reverse-IPC listener `start()` registers on the global
// webextension `chrome` mock. `registerOffscreenSignHandler` self-guards, so it
// wires the listener exactly ONCE (during the first beforeEach's start()). Wrap
// `addListener` at file scope — before that first start() — and stash listeners
// in a plain array `jest.clearAllMocks()` won't wipe. `start()` only ever calls
// `chrome.runtime.onMessage.addListener` from the sign handler (intercom.onRequest
// is a separate, mocked channel), so index 0 is the sign listener.
const capturedRuntimeListeners: Array<(m: any, s: any, r: (x?: any) => void) => any> = [];

/**
 * The listener refuses any sender that is not this extension's offscreen
 * document, so every fixture has to name one. Shared rather than inlined so the
 * identity check has one place to be wrong in, and so a test about routing is
 * not silently also a test about identity.
 */
const OWN_EXTENSION_ID = 'this-extension';
const ownSender = { id: OWN_EXTENSION_ID, url: `chrome-extension://${OWN_EXTENSION_ID}/offscreen.html` };

beforeAll(() => {
  const chromeAny = (globalThis as any).chrome;
  if (chromeAny?.runtime) {
    chromeAny.runtime.id = OWN_EXTENSION_ID;
    chromeAny.runtime.getURL = (path: string) => `chrome-extension://${OWN_EXTENSION_ID}/${path}`;
  }
  if (chromeAny?.runtime?.onMessage) {
    chromeAny.runtime.onMessage.addListener = (l: any) => capturedRuntimeListeners.push(l);
  }
});

describe('registerOffscreenSignHandler (reverse-IPC sign channel, issue #260 slice 5)', () => {
  const flushMicro = () => new Promise(resolve => setTimeout(resolve, 0));
  const signListener = () => capturedRuntimeListeners[0]!;

  it('does not accept a content-script connectivity write from the same extension ID', () => {
    signListener()(
      { target: 'sw', type: 'OFFSCREEN_CONNECTIVITY_EVENT', category: 'node', active: true },
      { id: OWN_EXTENSION_ID, url: 'https://example.com/' },
      jest.fn()
    );
    expect(connectivityMock.getConnectivityState().node.active).toBe(false);
  });

  it('defers reverse-IPC storage publication until initial reset readiness settles', async () => {
    let release: () => void = () => undefined;
    mockPlatformStartup.mockImplementationOnce(
      () =>
        new Promise<undefined>(resolve => {
          release = () => resolve(undefined);
        })
    );
    const starting = start();
    try {
      signListener()(
        { target: 'sw', type: 'OFFSCREEN_CONNECTIVITY_EVENT', category: 'node', active: true },
        ownSender,
        jest.fn()
      );
      expect(connectivityMock.getConnectivityState().node.active).toBe(false);
    } finally {
      release();
      await starting;
      await flushMicro();
    }
    expect(connectivityMock.getConnectivityState().node.active).toBe(true);
  });

  it('registers exactly one runtime.onMessage listener that ignores non-sign messages (returns false)', () => {
    expect(capturedRuntimeListeners.length).toBe(1);
    const listener = signListener();
    expect(typeof listener).toBe('function');
    // Wrong target / wrong type → not ours, let other listeners handle it.
    expect(listener({ target: 'offscreen', type: 'OFFSCREEN_CALL' }, ownSender, jest.fn())).toBe(false);
    expect(listener({ type: 'OFFSCREEN_READY' }, ownSender, jest.fn())).toBe(false);
    expect(listener(undefined, ownSender, jest.fn())).toBe(false);
  });

  it('answers an OFFSCREEN_SIGN_REQUEST via handleOffscreenSignRequest → swSignCallback (bytes only)', async () => {
    _g.__mainTest.swSignCallback.mockResolvedValue(new Uint8Array([0xab, 0xcd]));
    // The default signer serves only an op this worker runs that signs with it, such as a dry run.
    const release = proxyMock.__test.allowDefaultSigner('op-x');
    const sendResponse = jest.fn();
    const ret = signListener()(
      {
        target: 'sw',
        type: 'OFFSCREEN_SIGN_REQUEST',
        op_id: 'op-x',
        sign_id: 'sign-x',
        publicKeyB64: Buffer.from([0x01, 0x02]).toString('base64'),
        signingInputsB64: Buffer.from([0x03, 0x04]).toString('base64')
      },
      ownSender,
      sendResponse
    );
    // Returning true keeps the message port open for the async sendResponse.
    expect(ret).toBe(true);
    await flushMicro();
    release();
    // The fallback signer was called with HEX-converted pubkey / signing inputs.
    expect(_g.__mainTest.swSignCallback).toHaveBeenCalledWith('0102', '0304');
    // And the signature bytes flowed back base64-encoded.
    expect(sendResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        ok: true,
        sign_id: 'sign-x',
        signatureB64: Buffer.from([0xab, 0xcd]).toString('base64')
      })
    );
  });

  it('refuses an OFFSCREEN_SIGN_REQUEST for an op this worker is not running', async () => {
    _g.__mainTest.swSignCallback.mockResolvedValue(new Uint8Array([0xab, 0xcd]));
    const sendResponse = jest.fn();

    const ret = signListener()(
      {
        target: 'sw',
        type: 'OFFSCREEN_SIGN_REQUEST',
        op_id: 'op-not-running',
        sign_id: 'sign-z',
        publicKeyB64: Buffer.from([0x01, 0x02]).toString('base64'),
        signingInputsB64: Buffer.from([0x03, 0x04]).toString('base64')
      },
      ownSender,
      sendResponse
    );
    expect(ret).toBe(true);
    await flushMicro();

    expect(sendResponse).toHaveBeenCalledWith(expect.objectContaining({ ok: false, sign_id: 'sign-z' }));
    expect(_g.__mainTest.swSignCallback).not.toHaveBeenCalled();
  });

  it('routes an OFFSCREEN_OP_STARTED signal to markOpStarted (arms the deadline at execution start) and returns false', () => {
    const sendResponse = jest.fn();
    const ret = signListener()(
      { target: 'sw', type: 'OFFSCREEN_OP_STARTED', op_id: 'op-started-42' },
      ownSender,
      sendResponse
    );
    // Fire-and-forget: no async response, so the port is NOT held open.
    expect(ret).toBe(false);
    expect(sendResponse).not.toHaveBeenCalled();
    // Routed to markOpStarted with the op id — NOT to the sign handler.
    expect(proxyMock.markOpStarted).toHaveBeenCalledWith('op-started-42');
    expect(_g.__mainTest.swSignCallback).not.toHaveBeenCalled();
  });

  it.each([
    ['accepted', () => Promise.resolve({ ok: true }), true],
    ['denied', () => Promise.resolve({ ok: false }), false],
    ['invalid', () => Promise.resolve({ ok: true, generation: 'gen-secret' }), false],
    ['rejected', () => Promise.reject(new Error('port closed')), false]
  ] as const)('answers a %s recovery import acknowledgement', async (_name, reply, ok) => {
    proxyMock.acknowledgeRecoveryImportStart.mockImplementationOnce(reply);
    const sendResponse = jest.fn();

    const ret = signListener()(
      { target: 'sw', type: 'OFFSCREEN_OP_STARTED', op_id: 'op-import' },
      ownSender,
      sendResponse
    );

    expect(ret).toBe(true);
    expect(proxyMock.markOpStarted).toHaveBeenCalledWith('op-import');
    await flushMicro();
    expect(sendResponse).toHaveBeenCalledWith({ ok });
  });

  it('routes an OFFSCREEN_TELEMETRY_EVENT to the telemetry handler and returns false', async () => {
    // The offscreen document is the one realm that can neither install a page
    // transport nor be detected as the worker — it has a `window` and never
    // loads the React app — so it forwards over this channel instead. Proving
    // runs there on the extension's default build, which makes this listener
    // the whole path by which a prove event reaches the wire.
    Actions.handleReportTelemetryEvent.mockResolvedValue({ type: 'x' });
    const sendResponse = jest.fn();
    const event = { phase: 'settled', operation: 'prove', runId: 'r', result: 'completed', durationMs: 12 };

    const ret = signListener()({ target: 'sw', type: 'OFFSCREEN_TELEMETRY_EVENT', event }, ownSender, sendResponse);

    // Fire-and-forget, like OFFSCREEN_OP_STARTED: nothing answers, so holding
    // the port open would leave the sender's promise pending until Chrome
    // closed it.
    expect(ret).toBe(false);
    expect(sendResponse).not.toHaveBeenCalled();
    expect(Actions.handleReportTelemetryEvent).toHaveBeenCalledWith({ event });
    // And it did NOT reach the sign handler this listener is shared with.
    expect(_g.__mainTest.swSignCallback).not.toHaveBeenCalled();
  });

  describe('the sender check, which nothing else in this listener stands behind', () => {
    // `chrome.runtime.onMessage` is not private to the extension. With no
    // `externally_connectable` declared, Chrome's default is that other
    // EXTENSIONS may send here even though web pages may not — and every branch
    // below the check trusts its message: the op-started signal arms a write
    // deadline, the sign request reaches the vault, the telemetry event reaches
    // the wire. So the check sits above all three rather than on the newest one,
    // and these assertions cover all three.
    const foreign = { id: 'some-other-extension-id' };

    it('refuses a telemetry event from another extension', () => {
      Actions.handleReportTelemetryEvent.mockResolvedValue({ type: 'x' });
      const event = { phase: 'settled', operation: 'prove', runId: 'r', result: 'completed' };

      const ret = signListener()({ target: 'sw', type: 'OFFSCREEN_TELEMETRY_EVENT', event }, foreign, jest.fn());

      expect(ret).toBe(false);
      expect(Actions.handleReportTelemetryEvent).not.toHaveBeenCalled();
    });

    it('refuses an op-started signal from another extension, so a write deadline cannot be armed remotely', () => {
      const sendResponse = jest.fn();
      const ret = signListener()(
        { target: 'sw', type: 'OFFSCREEN_OP_STARTED', op_id: 'not-ours' },
        foreign,
        sendResponse
      );
      expect(proxyMock.acknowledgeRecoveryImportStart).not.toHaveBeenCalled();
      expect(sendResponse).not.toHaveBeenCalled();

      expect(ret).toBe(false);
      expect(proxyMock.markOpStarted).not.toHaveBeenCalled();
    });

    it('refuses a sign request from another extension, which is the one that reaches the vault', () => {
      const sendResponse = jest.fn();

      const ret = signListener()(
        { target: 'sw', type: 'OFFSCREEN_SIGN_REQUEST', op_id: 'op-x', sign_id: 'sign-x', messageB64: 'AA==' },
        foreign,
        sendResponse
      );

      expect(ret).toBe(false);
      expect(sendResponse).not.toHaveBeenCalled();
      expect(_g.__mainTest.swSignCallback).not.toHaveBeenCalled();
    });

    it('refuses a sign request from a content script of this extension', () => {
      const sendResponse = jest.fn();
      const contentScript = { id: OWN_EXTENSION_ID, url: 'https://dapp.example/', tab: { id: 1 } };

      const ret = signListener()(
        { target: 'sw', type: 'OFFSCREEN_SIGN_REQUEST', op_id: 'op-x', sign_id: 'sign-x', messageB64: 'AA==' },
        contentScript,
        sendResponse
      );

      expect(ret).toBe(false);
      expect(sendResponse).not.toHaveBeenCalled();
      expect(_g.__mainTest.swSignCallback).not.toHaveBeenCalled();
    });

    it('refuses an op-started signal and a telemetry event from an extension page that is not the offscreen document', () => {
      Actions.handleReportTelemetryEvent.mockResolvedValue({ type: 'x' });
      const popup = { id: OWN_EXTENSION_ID, url: 'chrome-extension://this-extension/popup.html' };
      const event = { phase: 'settled', operation: 'prove', runId: 'r', result: 'completed' };

      expect(signListener()({ target: 'sw', type: 'OFFSCREEN_OP_STARTED', op_id: 'op-p' }, popup, jest.fn())).toBe(
        false
      );
      expect(signListener()({ target: 'sw', type: 'OFFSCREEN_TELEMETRY_EVENT', event }, popup, jest.fn())).toBe(false);

      expect(proxyMock.markOpStarted).not.toHaveBeenCalled();
      expect(Actions.handleReportTelemetryEvent).not.toHaveBeenCalled();
    });

    it('refuses a sender that carries our id but no url', () => {
      // The op may sign, so only the sender check stands between this message and the vault.
      const release = proxyMock.__test.allowDefaultSigner('op-x');
      const sendResponse = jest.fn();

      const ret = signListener()(
        {
          target: 'sw',
          type: 'OFFSCREEN_SIGN_REQUEST',
          op_id: 'op-x',
          sign_id: 'sign-x',
          publicKeyB64: Buffer.from([0x01]).toString('base64'),
          signingInputsB64: Buffer.from([0x02]).toString('base64')
        },
        { id: OWN_EXTENSION_ID },
        sendResponse
      );
      release();

      expect(ret).toBe(false);
      expect(sendResponse).not.toHaveBeenCalled();
      expect(_g.__mainTest.swSignCallback).not.toHaveBeenCalled();
    });

    it('refuses a sender with a tab even at the offscreen url', () => {
      const sendResponse = jest.fn();
      const inTab = { ...ownSender, tab: { id: 2 } };

      const ret = signListener()(
        { target: 'sw', type: 'OFFSCREEN_SIGN_REQUEST', op_id: 'op-x', sign_id: 'sign-x', messageB64: 'AA==' },
        inTab,
        sendResponse
      );

      expect(ret).toBe(false);
      expect(sendResponse).not.toHaveBeenCalled();
      expect(_g.__mainTest.swSignCallback).not.toHaveBeenCalled();
    });

    it('still accepts our own offscreen document, which is the only legitimate sender', () => {
      // The other half of the check. Without this, a guard that refused
      // everything would pass all three assertions above and silently break the
      // channel that carries every prove event on the default build.
      Actions.handleReportTelemetryEvent.mockResolvedValue({ type: 'x' });
      const event = { phase: 'settled', operation: 'prove', runId: 'r', result: 'completed' };

      signListener()({ target: 'sw', type: 'OFFSCREEN_TELEMETRY_EVENT', event }, ownSender, jest.fn());

      expect(Actions.handleReportTelemetryEvent).toHaveBeenCalledWith({ event });
    });
  });

  it('swallows a rejecting telemetry handler, so a signing listener cannot fail because of telemetry', async () => {
    // This listener is shared with signing. An unhandled rejection here is an
    // unhandled rejection in the worker, which in some runtimes is fatal — and
    // it would be fatal on behalf of the one subsystem that must never be able
    // to break a transaction.
    Actions.handleReportTelemetryEvent.mockRejectedValue(new Error('sink is gone'));

    expect(() =>
      signListener()(
        { target: 'sw', type: 'OFFSCREEN_TELEMETRY_EVENT', event: { phase: 'settled' } },
        ownSender,
        jest.fn()
      )
    ).not.toThrow();
    await new Promise(resolve => setTimeout(resolve, 0));
  });

  it('ignores an OFFSCREEN_OP_STARTED with a non-string op_id (no markOpStarted, no crash)', () => {
    const sendResponse = jest.fn();
    const ret = signListener()({ target: 'sw', type: 'OFFSCREEN_OP_STARTED' }, ownSender, sendResponse);
    expect(proxyMock.acknowledgeRecoveryImportStart).not.toHaveBeenCalled();
    expect(sendResponse).not.toHaveBeenCalled();
    expect(ret).toBe(false);
    expect(proxyMock.markOpStarted).not.toHaveBeenCalled();
  });

  it('routes an OFFSCREEN_STAGE_EVENT to handleOffscreenStageEvent (op_id + stage) and returns false (PR #524)', () => {
    const sendResponse = jest.fn();
    const ret = signListener()(
      { target: 'sw', type: 'OFFSCREEN_STAGE_EVENT', op_id: 'op-524', stage: 'proving' },
      ownSender,
      sendResponse
    );
    // Fire-and-forget like the start signal: no async response, port not held open.
    expect(ret).toBe(false);
    expect(sendResponse).not.toHaveBeenCalled();
    // Routed to the stage handler — NOT to the sign handler or markOpStarted.
    expect(proxyMock.handleOffscreenStageEvent).toHaveBeenCalledWith('op-524', 'proving', undefined);
    expect(proxyMock.markOpStarted).not.toHaveBeenCalled();
    expect(_g.__mainTest.swSignCallback).not.toHaveBeenCalled();
  });

  it('parses the evidence an OFFSCREEN_STAGE_EVENT carries, and drops malformed evidence (#1081)', () => {
    const id = `0x${'b'.repeat(64)}`;
    signListener()(
      {
        target: 'sw',
        type: 'OFFSCREEN_STAGE_EVENT',
        op_id: 'op-1',
        stage: 'submitting',
        evidence: { transactionId: id, smuggled: 1 }
      },
      ownSender,
      jest.fn()
    );
    expect(proxyMock.handleOffscreenStageEvent).toHaveBeenLastCalledWith('op-1', 'submitting', { transactionId: id });
    signListener()(
      { target: 'sw', type: 'OFFSCREEN_STAGE_EVENT', op_id: 'op-2', stage: 'submitting', evidence: { refBlock: -4 } },
      ownSender,
      jest.fn()
    );
    // The crossing is still recorded downstream, as an evidence-less entry.
    expect(proxyMock.handleOffscreenStageEvent).toHaveBeenLastCalledWith('op-2', 'submitting', undefined);
  });

  // #1644: the Guardian leaf's submit gate is answered, not fire-and-forget, so the port is held and every fault
  // answers no.
  it('routes an OFFSCREEN_SUBMIT_GATE to handleOffscreenSubmitGate with parsed evidence and answers its reply', async () => {
    const id = `0x${'c'.repeat(64)}`;
    const sendResponse = jest.fn();
    const ret = signListener()(
      { target: 'sw', type: 'OFFSCREEN_SUBMIT_GATE', op_id: 'op-gate', evidence: { transactionId: id, smuggled: 1 } },
      ownSender,
      sendResponse
    );
    expect(ret).toBe(true);
    await flushStorage();
    expect(proxyMock.handleOffscreenSubmitGate).toHaveBeenCalledWith(
      {
        target: 'sw',
        type: 'OFFSCREEN_SUBMIT_GATE',
        op_id: 'op-gate',
        evidence: { transactionId: id }
      },
      expect.any(Number)
    );
    expect(sendResponse).toHaveBeenCalledWith({ ok: true });
    expect(_g.__mainTest.swSignCallback).not.toHaveBeenCalled();
  });

  it('answers an OFFSCREEN_SUBMIT_GATE no when its handler rejects, and ignores one without an op_id', async () => {
    proxyMock.handleOffscreenSubmitGate.mockRejectedValueOnce(new Error('IndexedDB closed'));
    const sendResponse = jest.fn();
    signListener()({ target: 'sw', type: 'OFFSCREEN_SUBMIT_GATE', op_id: 'op-gate' }, ownSender, sendResponse);
    await flushStorage();
    expect(sendResponse).toHaveBeenCalledWith({ ok: false, error: 'IndexedDB closed' });
    expect(signListener()({ target: 'sw', type: 'OFFSCREEN_SUBMIT_GATE' }, ownSender, jest.fn())).toBe(false);
  });

  it('routes the final Sepolia recheck to the existing live operation', async () => {
    const reply = jest.fn();
    const message = { target: 'sw', type: 'OFFSCREEN_SUBMIT_GATE', op_id: 'op-gate', action: 'recheck' };
    expect(signListener()(message, ownSender, reply)).toBe(true);
    await flushStorage();
    expect(proxyMock.handleOffscreenSubmitGate).toHaveBeenCalledWith(message);
    expect(reply).toHaveBeenCalledWith({ ok: true });
  });

  it('answers an OFFSCREEN_SUBMIT_GATE with reason storage_unavailable when assertWalletStorageAvailable rejects', async () => {
    const storageHealth = await import('lib/miden/storage-health');
    const { SubmitCrossingUnrecordedError } = await import('lib/miden/sdk/sdk-error-code');
    const { readSubmitGateRecordFailureReason } = await import('lib/telemetry/offscreen-guardian-diagnostics');
    const storageSpy = jest.mocked(storageHealth.assertWalletStorageAvailable);
    proxyMock.handleOffscreenSubmitGate.mockClear();
    proxyMock.beginOffscreenSubmitRecord.mockClear();
    proxyMock.recordOffscreenSubmitRefusal.mockClear();

    const directErr = new storageHealth.WalletStorageUnavailableError();
    storageSpy.mockRejectedValueOnce(directErr);
    const directReply = jest.fn();
    signListener()({ target: 'sw', type: 'OFFSCREEN_SUBMIT_GATE', op_id: 'op-gate-storage' }, ownSender, directReply);
    await flushStorage();
    const directGen = proxyMock.beginOffscreenSubmitRecord.mock.results.at(-1)!.value;
    expect(proxyMock.handleOffscreenSubmitGate).not.toHaveBeenCalled();
    expect(directReply).toHaveBeenCalledWith({
      ok: false,
      error: 'Wallet storage unavailable',
      errorBeforeSubmit: true,
      reason: 'storage_unavailable'
    });
    expect(proxyMock.recordOffscreenSubmitRefusal).toHaveBeenLastCalledWith(
      'op-gate-storage',
      expect.any(SubmitCrossingUnrecordedError),
      directGen
    );
    const directRefusal = proxyMock.recordOffscreenSubmitRefusal.mock.calls.at(-1)![1] as Error;
    expect(directRefusal.cause).toBe(directErr);
    expect(directRefusal.message).toContain('could not record its submit crossing (storage_unavailable)');
    expect(readSubmitGateRecordFailureReason(directRefusal)).toBe('storage_unavailable');

    const wrappedInner = new storageHealth.WalletStorageUnavailableError();
    storageSpy.mockRejectedValueOnce(new Error('wrapped storage fault', { cause: wrappedInner }));
    const wrappedReply = jest.fn();
    signListener()(
      { target: 'sw', type: 'OFFSCREEN_SUBMIT_GATE', op_id: 'op-gate-storage-wrapped', action: 'enter' },
      ownSender,
      wrappedReply
    );
    await flushStorage();
    const wrappedGen = proxyMock.beginOffscreenSubmitRecord.mock.results.at(-1)!.value;
    expect(proxyMock.handleOffscreenSubmitGate).not.toHaveBeenCalled();
    expect(wrappedReply).toHaveBeenCalledWith({
      ok: false,
      error: 'wrapped storage fault',
      errorBeforeSubmit: true,
      reason: 'storage_unavailable'
    });
    expect(proxyMock.recordOffscreenSubmitRefusal).toHaveBeenLastCalledWith(
      'op-gate-storage-wrapped',
      expect.any(SubmitCrossingUnrecordedError),
      wrappedGen
    );
    const wrappedRefusal = proxyMock.recordOffscreenSubmitRefusal.mock.calls.at(-1)![1] as Error;
    expect((wrappedRefusal.cause as Error).cause).toBe(wrappedInner);
    expect(readSubmitGateRecordFailureReason(wrappedRefusal)).toBe('storage_unavailable');

    storageSpy.mockRejectedValueOnce(new Error('storage read failed'));
    const rawReply = jest.fn();
    signListener()({ target: 'sw', type: 'OFFSCREEN_SUBMIT_GATE', op_id: 'op-gate-storage-raw' }, ownSender, rawReply);
    await flushStorage();
    const rawGen = proxyMock.beginOffscreenSubmitRecord.mock.results.at(-1)!.value;
    expect(proxyMock.handleOffscreenSubmitGate).not.toHaveBeenCalled();
    expect(rawReply).toHaveBeenCalledWith({
      ok: false,
      error: 'storage read failed',
      errorBeforeSubmit: true,
      reason: 'storage_unavailable'
    });
    expect(proxyMock.recordOffscreenSubmitRefusal).toHaveBeenLastCalledWith(
      'op-gate-storage-raw',
      expect.any(SubmitCrossingUnrecordedError),
      rawGen
    );

    proxyMock.beginOffscreenSubmitRecord.mockClear();
    proxyMock.recordOffscreenSubmitRefusal.mockClear();
    for (const action of ['retract', 'recheck'] as const) {
      storageSpy.mockRejectedValueOnce(new storageHealth.WalletStorageUnavailableError());
      const nonRecordReply = jest.fn();
      signListener()(
        { target: 'sw', type: 'OFFSCREEN_SUBMIT_GATE', op_id: `op-gate-${action}`, action },
        ownSender,
        nonRecordReply
      );
      await flushStorage();
      expect(nonRecordReply).toHaveBeenCalledWith({
        ok: false,
        error: 'Wallet storage unavailable',
        reason: 'storage_unavailable'
      });
    }
    expect(proxyMock.beginOffscreenSubmitRecord).not.toHaveBeenCalled();
    expect(proxyMock.recordOffscreenSubmitRefusal).not.toHaveBeenCalled();

    proxyMock.handleOffscreenSubmitGate.mockRejectedValueOnce(
      new Error('wrapped gate fault', { cause: new storageHealth.WalletStorageUnavailableError() })
    );
    const wrappedGateReply = jest.fn();
    signListener()(
      { target: 'sw', type: 'OFFSCREEN_SUBMIT_GATE', op_id: 'op-gate-wrapped-fault' },
      ownSender,
      wrappedGateReply
    );
    await flushStorage();
    expect(wrappedGateReply).toHaveBeenCalledWith({
      ok: false,
      error: 'wrapped gate fault',
      reason: 'storage_unavailable'
    });
    expect(proxyMock.recordOffscreenSubmitRefusal).not.toHaveBeenCalled();

    proxyMock.handleOffscreenSubmitGate.mockClear();
    mockPlatformStartup.mockRejectedValueOnce(new Error('startup failed'));
    await start().catch(() => undefined);
    const startupReply = jest.fn();
    signListener()({ target: 'sw', type: 'OFFSCREEN_SUBMIT_GATE', op_id: 'op-gate-startup' }, ownSender, startupReply);
    await flushStorage();
    expect(proxyMock.handleOffscreenSubmitGate).not.toHaveBeenCalled();
    expect(startupReply).toHaveBeenCalledWith({ ok: false, error: 'startup failed' });
    expect(proxyMock.recordOffscreenSubmitRefusal).not.toHaveBeenCalled();
  });

  it('scopes delayed storage failures to the record generation minted on entry and skips inactive ops', async () => {
    const storageHealth = await import('lib/miden/storage-health');
    const { SubmitCrossingUnrecordedError } = await import('lib/miden/sdk/sdk-error-code');
    const storageSpy = jest.mocked(storageHealth.assertWalletStorageAvailable);
    proxyMock.handleOffscreenSubmitGate.mockClear();
    proxyMock.beginOffscreenSubmitRecord.mockClear();
    proxyMock.recordOffscreenSubmitRefusal.mockClear();

    proxyMock.beginOffscreenSubmitRecord.mockReturnValueOnce(undefined);
    storageSpy.mockRejectedValueOnce(new storageHealth.WalletStorageUnavailableError());
    const inactiveReply = jest.fn();
    signListener()({ target: 'sw', type: 'OFFSCREEN_SUBMIT_GATE', op_id: 'op-inactive' }, ownSender, inactiveReply);
    await flushStorage();
    expect(inactiveReply).toHaveBeenCalledWith({
      ok: false,
      error: 'Wallet storage unavailable',
      errorBeforeSubmit: true,
      reason: 'storage_unavailable'
    });
    expect(proxyMock.recordOffscreenSubmitRefusal).not.toHaveBeenCalled();

    let rejectFirstStorage!: (err: Error) => void;
    storageSpy.mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          rejectFirstStorage = reject;
        })
    );
    const firstReply = jest.fn();
    signListener()({ target: 'sw', type: 'OFFSCREEN_SUBMIT_GATE', op_id: 'op-delayed' }, ownSender, firstReply);
    expect(proxyMock.beginOffscreenSubmitRecord).toHaveBeenCalledTimes(2);
    const firstGen = proxyMock.beginOffscreenSubmitRecord.mock.results.at(-1)!.value;
    await flushStorage();

    storageSpy.mockResolvedValueOnce(undefined);
    const secondReply = jest.fn();
    signListener()({ target: 'sw', type: 'OFFSCREEN_SUBMIT_GATE', op_id: 'op-delayed' }, ownSender, secondReply);
    const secondGen = proxyMock.beginOffscreenSubmitRecord.mock.results.at(-1)!.value;
    expect(secondGen).not.toBe(firstGen);
    await flushStorage();
    expect(secondReply).toHaveBeenCalledWith({ ok: true });

    rejectFirstStorage(new storageHealth.WalletStorageUnavailableError());
    await flushStorage();
    expect(firstReply).toHaveBeenCalledWith({
      ok: false,
      error: 'Wallet storage unavailable',
      errorBeforeSubmit: true,
      reason: 'storage_unavailable'
    });
    expect(proxyMock.recordOffscreenSubmitRefusal).toHaveBeenCalledTimes(1);
    expect(proxyMock.recordOffscreenSubmitRefusal).toHaveBeenCalledWith(
      'op-delayed',
      expect.any(SubmitCrossingUnrecordedError),
      firstGen
    );
  });

  it('routes OFFSCREEN_SUBMIT_GATE retract actions and rejects invalid gate actions (#2325)', async () => {
    const retractReply = jest.fn();
    expect(
      signListener()(
        { target: 'sw', type: 'OFFSCREEN_SUBMIT_GATE', op_id: 'op-gate', action: 'retract' },
        ownSender,
        retractReply
      )
    ).toBe(true);
    await flushStorage();
    expect(proxyMock.handleOffscreenSubmitGate).toHaveBeenCalledWith({
      target: 'sw',
      type: 'OFFSCREEN_SUBMIT_GATE',
      op_id: 'op-gate',
      action: 'retract',
      evidence: undefined
    });
    expect(retractReply).toHaveBeenCalledWith({ ok: true });

    proxyMock.handleOffscreenSubmitGate.mockClear();
    const badReply = jest.fn();
    expect(
      signListener()(
        { target: 'sw', type: 'OFFSCREEN_SUBMIT_GATE', op_id: 'op-gate', action: 'bogus' },
        ownSender,
        badReply
      )
    ).toBe(true);
    expect(badReply).toHaveBeenCalledWith({ ok: false, error: 'Invalid submit gate action' });
    expect(proxyMock.handleOffscreenSubmitGate).not.toHaveBeenCalled();
  });

  it('ignores an OFFSCREEN_STAGE_EVENT missing op_id or stage (no handler call, no crash)', () => {
    expect(
      signListener()({ target: 'sw', type: 'OFFSCREEN_STAGE_EVENT', stage: 'proving' }, ownSender, jest.fn())
    ).toBe(false);
    expect(signListener()({ target: 'sw', type: 'OFFSCREEN_STAGE_EVENT', op_id: 'op-524' }, ownSender, jest.fn())).toBe(
      false
    );
    expect(proxyMock.handleOffscreenStageEvent).not.toHaveBeenCalled();
  });

  // The message type declares `stage?: ITransactionStage`, but the value arrives off
  // the extension message bus — the compiler never saw it. A `typeof === 'string'`
  // narrowing therefore validates NOTHING, and whatever string arrived would be
  // written to the row as its stage, where the generating-transaction screen reads it
  // to pick the active step (and, on a Failed row, to pin the step that failed).
  it('drops an OFFSCREEN_STAGE_EVENT whose stage is not a real ITransactionStage (a string is not a stage)', () => {
    for (const stage of ['not-a-stage', '', 'Proving', 'proving ', '__proto__', 'toString']) {
      expect(
        signListener()({ target: 'sw', type: 'OFFSCREEN_STAGE_EVENT', op_id: 'op-524', stage }, ownSender, jest.fn())
      ).toBe(false);
    }
    expect(proxyMock.handleOffscreenStageEvent).not.toHaveBeenCalled();
  });

  it('forwards every real ITransactionStage (the check is derived from the canonical list, not a hand-copied subset)', () => {
    // Guards the other failure mode of a value check: rejecting stages that ARE real.
    // Sourced from the same tuple the union is derived from, so a stage added there
    // is exercised here automatically.
    for (const stage of TRANSACTION_STAGES) {
      signListener()({ target: 'sw', type: 'OFFSCREEN_STAGE_EVENT', op_id: 'op-524', stage }, ownSender, jest.fn());
    }
    expect(proxyMock.handleOffscreenStageEvent).toHaveBeenCalledTimes(TRANSACTION_STAGES.length);
    expect(proxyMock.handleOffscreenStageEvent.mock.calls.map((c: unknown[]) => c[1])).toEqual([...TRANSACTION_STAGES]);
  });

  // Connectivity reports (issue #260 single writer). The offscreen realm executes
  // the writes, so it observes prover health, but the snapshot is module-scoped and
  // mirrors to ONE shared key — so it reports here and the SW stays the only writer.
  it('applies an OFFSCREEN_CONNECTIVITY_EVENT to the SW snapshot (active → mark) and returns false', () => {
    const sendResponse = jest.fn();
    const ret = signListener()(
      { target: 'sw', type: 'OFFSCREEN_CONNECTIVITY_EVENT', category: 'prover', active: true },
      ownSender,
      sendResponse
    );
    // Fire-and-forget like the other two signals: no response, port not held open.
    expect(ret).toBe(false);
    expect(sendResponse).not.toHaveBeenCalled();
    expect(connectivityMock.applyConnectivityReport).toHaveBeenCalledWith('prover', true);
    // Routed as its own family — not to the sign handler or the stage/start signals.
    expect(proxyMock.handleOffscreenStageEvent).not.toHaveBeenCalled();
    expect(proxyMock.markOpStarted).not.toHaveBeenCalled();
    expect(_g.__mainTest.swSignCallback).not.toHaveBeenCalled();
  });

  it('applies `active: false` as a CLEAR of that one category', () => {
    expect(
      signListener()(
        { target: 'sw', type: 'OFFSCREEN_CONNECTIVITY_EVENT', category: 'node', active: false },
        ownSender,
        jest.fn()
      )
    ).toBe(false);
    expect(connectivityMock.applyConnectivityReport).toHaveBeenCalledWith('node', false);
  });

  // Same reasoning as the stage stamp's value check: the declared type is a claim
  // about bytes off the message bus. An unvalidated category would be written into
  // the snapshot the banner renders.
  it('drops a report whose category is not a real ConnectivityCategory', () => {
    for (const category of ['not-a-category', '', 'Prover', 'prover ', '__proto__', 'toString']) {
      expect(
        signListener()(
          { target: 'sw', type: 'OFFSCREEN_CONNECTIVITY_EVENT', category, active: true },
          ownSender,
          jest.fn()
        )
      ).toBe(false);
    }
    expect(connectivityMock.applyConnectivityReport).not.toHaveBeenCalled();
  });

  // A missing `active` must not read as "clear" — that would let a malformed
  // message silently dismiss a live banner.
  it('drops a report whose `active` is not a boolean', () => {
    for (const active of [undefined, null, 'true', 1, 0]) {
      signListener()(
        { target: 'sw', type: 'OFFSCREEN_CONNECTIVITY_EVENT', category: 'prover', active },
        ownSender,
        jest.fn()
      );
    }
    expect(connectivityMock.applyConnectivityReport).not.toHaveBeenCalled();
  });

  it('accepts every real ConnectivityCategory (the check is derived from the canonical list)', () => {
    for (const category of CONNECTIVITY_CATEGORIES) {
      signListener()(
        { target: 'sw', type: 'OFFSCREEN_CONNECTIVITY_EVENT', category, active: true },
        ownSender,
        jest.fn()
      );
    }
    expect(connectivityMock.applyConnectivityReport.mock.calls.map((c: unknown[]) => c[0])).toEqual([
      ...CONNECTIVITY_CATEGORIES
    ]);
  });

  // The headline user-visible property of the single-writer fix, asserted on real
  // state rather than on the spy: pre-fix BOTH realms blind-wrote the whole snapshot
  // to one storage key, so an offscreen prover SUCCESS erased a live "node
  // unreachable" banner. The report has to land per category.
  it('an offscreen prover clear leaves the node issue the SW marked standing (snapshot + mirror)', async () => {
    connectivityMock.markConnectivityIssue('node');

    signListener()(
      { target: 'sw', type: 'OFFSCREEN_CONNECTIVITY_EVENT', category: 'prover', active: false },
      ownSender,
      jest.fn()
    );
    await flushStorage();

    const snap = connectivityMock.getConnectivityState();
    expect(snap.node.active).toBe(true);
    expect(snap.prover.active).toBe(false);
    // The mirror is what the popup renders (`use-connectivity-state` prefers it over
    // its in-memory copy on the extension), so it has to keep node too.
    expect(_g.__mainConnStore[connectivityMock.CONNECTIVITY_STATE_KEY].node.active).toBe(true);
  });

  // Drop-safety, receiving half. The offscreen realm re-sends its observation on
  // EVERY prove; `current` here is per-realm memory an MV3 eviction resets while the
  // mirror is durable, so the two routinely disagree. Applying through the ordinary
  // de-duplicating clear would see "already clear", skip the notify, and latch the
  // stale mirrored banner with no in-app recovery.
  it('a reported clear repairs a stale mirror this realm already believes clear', async () => {
    _g.__mainConnStore[connectivityMock.CONNECTIVITY_STATE_KEY] = {
      network: { active: false, since: null },
      node: { active: false, since: null },
      prover: { active: true, since: 4242 },
      resolving: { active: false, since: null }
    };
    expect(connectivityMock.getConnectivityState().prover.active).toBe(false);

    signListener()(
      { target: 'sw', type: 'OFFSCREEN_CONNECTIVITY_EVENT', category: 'prover', active: false },
      ownSender,
      jest.fn()
    );
    await flushStorage();

    expect(_g.__mainConnStore[connectivityMock.CONNECTIVITY_STATE_KEY].prover.active).toBe(false);
  });

  it('responds ok:false when the sign handler itself throws (never drops the response)', async () => {
    // Force an internal fault inside handleOffscreenSignRequest by feeding a
    // malformed base64 that b64ToBytes/Buffer will still process but the signer
    // rejects — simplest: make the fallback signer throw a non-classified error.
    _g.__mainTest.swSignCallback.mockRejectedValueOnce(new Error('keystore exploded'));
    const release = proxyMock.__test.allowDefaultSigner('op-y');
    const sendResponse = jest.fn();
    signListener()(
      {
        target: 'sw',
        type: 'OFFSCREEN_SIGN_REQUEST',
        op_id: 'op-y',
        sign_id: 'sign-y',
        publicKeyB64: Buffer.from([0x01]).toString('base64'),
        signingInputsB64: Buffer.from([0x02]).toString('base64')
      },
      ownSender,
      sendResponse
    );
    await flushMicro();
    release();
    expect(_g.__mainTest.swSignCallback).toHaveBeenCalledTimes(1);
    // A thrown signer is classified (internal) and returned as ok:false — the
    // offscreen stub then rejects, failing the write rather than hanging.
    const resp = sendResponse.mock.calls[0][0];
    expect(resp.ok).toBe(false);
    expect(resp.sign_id).toBe('sign-y');
  });
});

describe('offscreen recovery note retention', () => {
  function makeVault() {
    const writes: string[][] = [];
    const retain = async (
      change: (data: {
        accounts: unknown[];
        notes: string[];
        transfers: Record<string, unknown>;
        limits: unknown[];
      }) =>
        | { accounts: unknown[]; notes: string[]; transfers: Record<string, unknown>; limits: unknown[] }
        | Promise<{ accounts: unknown[]; notes: string[]; transfers: Record<string, unknown>; limits: unknown[] }>,
      assertCurrent: () => void
    ) => {
      assertCurrent();
      const data = await change({ accounts: [], notes: [], transfers: {}, limits: [] });
      assertCurrent();
      writes.push(data.notes);
    };
    return { storageJournal: { retain }, writes };
  }

  it.each([
    { name: 'retains a body-bearing note in the initiating vault', replaceVault: false },
    { name: 'refuses retention after the initiating vault is replaced at the same RPC', replaceVault: true }
  ])('$name', async ({ replaceVault }) => {
    const vaultA = makeVault();
    const vaultB = makeVault();
    _g.__mainTest.recoveryRpc = 'https://node.invalid';
    _g.__mainTest.sidebarStoreState = { vault: vaultA, currentAccount: null, status: WalletStatus.Ready };
    const offscreen = Object.getOwnPropertyDescriptor(chrome, 'offscreen');
    const sendMessage = Object.getOwnPropertyDescriptor(chrome.runtime, 'sendMessage');
    const noteBytes = Uint8Array.of(1, 2, 3);
    const noteB64 = 'AQID';
    const resultB64 = 'bm90ZS1pZA==';
    let finishCall: (response: { ok: true; op_id: string; resultB64: string; durationMs: number }) => void = () => {};
    const send = jest.fn(
      (_message: { op_id: string }) =>
        new Promise<{ ok: true; op_id: string; resultB64: string; durationMs: number }>(resolve => {
          finishCall = resolve;
        })
    );
    Object.defineProperty(chrome, 'offscreen', {
      configurable: true,
      value: { hasDocument: async () => true, createDocument: jest.fn() }
    });
    Object.defineProperty(chrome.runtime, 'sendMessage', { configurable: true, value: send });
    const pending: Promise<string | null> = proxyMock.midenClientProxy.call('importNoteBytes', [noteBytes]);

    try {
      await flushStorage();
      expect(send).toHaveBeenCalledTimes(1);
      const [{ op_id: opId }] = send.mock.calls[0]!;
      expect(opId).toEqual(expect.any(String));
      if (replaceVault) {
        _g.__mainTest.sidebarStoreState = { vault: vaultB, currentAccount: null, status: WalletStatus.Ready };
      }

      const reply = jest.fn();
      expect(
        capturedRuntimeListeners[0]!(
          {
            target: 'sw',
            type: 'OFFSCREEN_RETAIN_RECOVERY_NOTES',
            op_id: opId,
            scope: 'https://node.invalid',
            notes: [noteB64]
          },
          ownSender,
          reply
        )
      ).toBe(true);
      await flushStorage();

      expect({ reply: reply.mock.calls, writesA: vaultA.writes, writesB: vaultB.writes }).toEqual({
        reply: [[!replaceVault]],
        writesA: replaceVault ? [] : [[noteB64]],
        writesB: []
      });
    } finally {
      finishCall({ ok: true, op_id: send.mock.calls[0]?.[0].op_id ?? '', resultB64, durationMs: 0 });
      delete _g.__mainTest.sidebarStoreState;
      delete _g.__mainTest.recoveryRpc;
      if (offscreen) Object.defineProperty(chrome, 'offscreen', offscreen);
      else Reflect.deleteProperty(chrome, 'offscreen');
      if (sendMessage) Object.defineProperty(chrome.runtime, 'sendMessage', sendMessage);
      else Reflect.deleteProperty(chrome.runtime, 'sendMessage');
      await pending;
    }
  });

  it('validates OFFSCREEN_STORAGE_FAILURE kind and phase strictly and drops raw IPC strings', async () => {
    const storageHealth = await import('lib/miden/storage-health');
    const spy = jest.mocked(storageHealth.markWalletStorageUnavailable);
    spy.mockClear();
    spy.mockResolvedValue(undefined);
    try {
      const reply1 = jest.fn();
      expect(
        capturedRuntimeListeners[0]!(
          {
            target: 'sw',
            type: 'OFFSCREEN_STORAGE_FAILURE',
            kind: 'quota',
            phase: 'write',
            errorName: 'QuotaExceededError mtst1aqsjql4cyylvpu2d2cwpxumpvvw5depe'
          },
          ownSender,
          reply1
        )
      ).toBe(true);
      await flushStorage();
      expect(spy).toHaveBeenLastCalledWith('sdk_indexeddb_failure', undefined, {
        site: 'sdk_on_failure',
        kind: 'quota',
        phase: 'write'
      });
      expect(reply1).toHaveBeenCalledWith(true);

      const reply2 = jest.fn();
      const rawSecret = '0x' + 'bb'.repeat(32);
      expect(
        capturedRuntimeListeners[0]!(
          {
            target: 'sw',
            type: 'OFFSCREEN_STORAGE_FAILURE',
            kind: `injected-${rawSecret}`,
            phase: 'read',
            errorName: rawSecret
          },
          ownSender,
          reply2
        )
      ).toBe(true);
      await flushStorage();
      expect(spy).toHaveBeenLastCalledWith('sdk_indexeddb_failure', undefined, {
        site: 'sdk_on_failure',
        phase: 'read'
      });
      expect(JSON.stringify(spy.mock.calls)).not.toContain(rawSecret);
      expect(reply2).toHaveBeenCalledWith(true);

      spy.mockRejectedValueOnce(new Error('storage failure rejected'));
      const reply3 = jest.fn();
      expect(
        capturedRuntimeListeners[0]!(
          {
            target: 'sw',
            type: 'OFFSCREEN_STORAGE_FAILURE',
            kind: 'io',
            phase: 'commit'
          },
          ownSender,
          reply3
        )
      ).toBe(true);
      await flushStorage();
      expect(reply3).toHaveBeenCalledWith(false);
    } finally {
      const actual = jest.requireActual<typeof import('lib/miden/storage-health')>('lib/miden/storage-health');
      spy.mockImplementation(actual.markWalletStorageUnavailable);
      spy.mockClear();
    }
  });
});

describe('bounded E2E offscreen authorization storage', () => {
  const key = 'e2e_mainnet_send_authorization';
  const mode = process.env.MIDEN_E2E_TEST;
  let getUrl: PropertyDescriptor | undefined;
  beforeEach(() => {
    getUrl = Object.getOwnPropertyDescriptor(chrome.runtime, 'getURL');
    process.env.MIDEN_E2E_TEST = 'true';
    Object.defineProperty(chrome.runtime, 'getURL', {
      configurable: true,
      value: (path: string) => `chrome-extension://${OWN_EXTENSION_ID}/${path}`
    });
  });
  afterEach(() => {
    if (mode === undefined) delete process.env.MIDEN_E2E_TEST;
    else process.env.MIDEN_E2E_TEST = mode;
    if (getUrl) Object.defineProperty(chrome.runtime, 'getURL', getUrl);
    else Reflect.deleteProperty(chrome.runtime, 'getURL');
  });
  const invoke = (
    message: unknown,
    sender = { ...ownSender, url: `chrome-extension://${OWN_EXTENSION_ID}/offscreen.html` },
    reply = jest.fn()
  ) => capturedRuntimeListeners[0]?.(message, sender, reply);
  const read = { target: 'sw', type: 'OFFSCREEN_TEST_AUTHORIZATION_STORAGE', operation: 'get', keys: [key] };
  it('reads only the public authorization through the owning service worker', async () => {
    const policy = { nonce: 'original', accountId: 'actor', status: 'armed' };
    await getStorageProvider().set({ [key]: policy });
    const reply = jest.fn();
    expect(invoke(read, undefined, reply)).toBe(true);
    await flushStorage();
    expect(reply).toHaveBeenCalledWith({ ok: true, value: { [key]: policy } });
  });
  it('persists an original waiting fingerprint without granting a release', async () => {
    const policy = { nonce: 'original', accountId: 'actor', status: 'armed' };
    const waiting = { ...policy, status: 'waiting', sha256: 'a'.repeat(64) };
    await getStorageProvider().set({ [key]: policy });
    const reply = jest.fn();
    expect(
      invoke({ target: 'sw', type: read.type, operation: 'set', items: { [key]: waiting } }, undefined, reply)
    ).toBe(true);
    await flushStorage();
    expect(reply).toHaveBeenCalledWith({ ok: true });
    expect(await getStorageProvider().get([key])).toEqual({ [key]: waiting });
  });
  it.each([
    { ...read, keys: ['mnemonic'] },
    {
      target: 'sw',
      type: read.type,
      operation: 'set',
      items: { [key]: { nonce: 'replacement', accountId: 'actor', status: 'waiting' } }
    },
    {
      target: 'sw',
      type: read.type,
      operation: 'set',
      items: { [key]: { nonce: 'original', accountId: 'actor', status: 'released' } }
    },
    { target: 'sw', type: read.type, operation: 'set', items: { [`${key}_required`]: {} } }
  ])('rejects secret storage access, scope replacement and self-release: %j', async message => {
    const original = { nonce: 'original', accountId: 'actor', status: 'armed' };
    await getStorageProvider().set({ [key]: original });
    const reply = jest.fn();
    expect(invoke(message, undefined, reply)).toBe(true);
    await flushStorage();
    expect(reply).toHaveBeenCalledWith({ ok: false });
    expect(await getStorageProvider().get([key])).toEqual({ [key]: original });
  });
  it('does not expose the relay in production or to a different realm or extension', () => {
    process.env.MIDEN_E2E_TEST = 'false';
    expect(invoke(read)).toBe(false);
    process.env.MIDEN_E2E_TEST = 'true';
    expect(invoke(read, { id: 'foreign', url: `chrome-extension://${OWN_EXTENSION_ID}/offscreen.html` })).toBe(false);
    expect(invoke(read, { ...ownSender, url: `chrome-extension://${OWN_EXTENSION_ID}/fullpage.html` })).toBe(false);
  });
});

describe('scoped offscreen native identity relay', () => {
  const id = '0x817edea77acc5d71616e493afecea3';
  const publication = () => jest.requireMock('lib/miden-chain/native-asset').recordSyncedFeeFaucetId;
  const invoke = (message: unknown, sender: MessageSenderLike = ownSender, reply = jest.fn()) =>
    capturedRuntimeListeners[0]?.(message, sender, reply);
  it.each([
    {
      scope: 'rpc|devnet',
      accepted: true,
      expectedPublication: [[id, { scope: 'rpc|devnet', revision: 1 }]],
      expectedCaptures: [['rpc|devnet']]
    },
    { scope: 'old-rpc|devnet', accepted: false, expectedPublication: [], expectedCaptures: [] }
  ])(
    'waits for hydrated scope before acknowledging the first publication from $scope',
    async ({ scope, accepted, expectedPublication, expectedCaptures }) => {
      let hydrate: () => void = () => undefined;
      mockLoadEndpointOverrides.mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            hydrate = () => {
              _g.__mainTest.nativeScope = 'rpc|devnet';
              _g.__mainTest.nativeRevision = 1;
              resolve();
            };
          })
      );
      _g.__mainTest.nativeScope = 'default-rpc|testnet';
      if (accepted) {
        publication().mockImplementationOnce(
          async (_id: string, snapshot: { revision: number }) => snapshot.revision === 1
        );
      }
      const capture = jest.requireMock('lib/miden-chain/native-asset').captureNativeAssetSnapshot;
      const started = start();
      await flushStorage();
      const reply = jest.fn();
      expect(invoke({ target: 'sw', type: 'OFFSCREEN_NATIVE_ASSET_EVENT', id, scope }, ownSender, reply)).toBe(true);
      await flushStorage();
      expect(reply).not.toHaveBeenCalled();
      hydrate();
      await started;
      await flushStorage();
      expect(reply).toHaveBeenCalledWith({ ok: accepted });
      expect(publication().mock.calls).toEqual(expectedPublication);
      expect(capture.mock.calls).toEqual(expectedCaptures);
    }
  );
  it('acknowledges a same-scope SDK identity after durable adoption', async () => {
    const reply = jest.fn();
    expect(
      invoke({ target: 'sw', type: 'OFFSCREEN_NATIVE_ASSET_EVENT', id, scope: 'rpc|devnet' }, ownSender, reply)
    ).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(publication()).toHaveBeenCalledWith(id, { scope: 'rpc|devnet', revision: 0 });
    expect(reply).toHaveBeenCalledWith({ ok: true });
  });
  it.each([undefined, 7, '', 'bech32-untrusted', '0x123'])('refuses invalid plain IDs (%s)', badId => {
    expect(invoke({ target: 'sw', type: 'OFFSCREEN_NATIVE_ASSET_EVENT', id: badId, scope: 'rpc|devnet' })).toBe(false);
    expect(publication()).not.toHaveBeenCalled();
  });
  it('refuses a message from another extension before adoption', () => {
    expect(
      invoke({ target: 'sw', type: 'OFFSCREEN_NATIVE_ASSET_EVENT', id, scope: 'rpc|devnet' }, { id: 'other-extension' })
    ).toBe(false);
    expect(publication()).not.toHaveBeenCalled();
  });
  it('rejects an obsolete endpoint without publishing to the active cache', async () => {
    const reply = jest.fn();
    invoke({ target: 'sw', type: 'OFFSCREEN_NATIVE_ASSET_EVENT', id, scope: 'old-rpc|devnet' }, ownSender, reply);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(publication()).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledWith({ ok: false });
  });
  it('reports storage failure to the offscreen publisher', async () => {
    const reply = jest.fn();
    publication().mockRejectedValueOnce(new Error('storage unavailable'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    invoke({ target: 'sw', type: 'OFFSCREEN_NATIVE_ASSET_EVENT', id, scope: 'rpc|devnet' }, ownSender, reply);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(reply).toHaveBeenCalledWith({ ok: false });
    warn.mockRestore();
  });
});

describe('sidebar canRead storage cache', () => {
  type StorageChangeListener = (
    changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
    areaName: string
  ) => void;

  async function setupSidebarHarness(options?: { withOnChanged?: boolean; initial?: Record<string, unknown> }) {
    const accountId = 'account-one';
    const vaultKey = '["faucet","123"]';
    const model = { accountId, visual: { tag: 'main', attributes: {}, children: ['Settled Home'] } };
    const url = 'chrome-extension://wallet/sidepanel.html';
    const hiddenKey = hiddenTokenStorageKey('testnet', accountId);
    const backingStore: Record<string, unknown> = {
      [WALLET_LAST_PAGE_CLOSURE_KEY]: Date.now().toString(),
      [SIDEBAR_SYNC_VAULT_KEY]: { accountId, rpcUrl: 'rpc', effectiveNetwork: 'devnet', vaultKey },
      ...options?.initial
    };

    const bridge = jest.requireMock<typeof import('lib/remote-config/runtime')>('lib/remote-config/runtime');
    const snapshot = jest
      .spyOn(bridge, 'getBridgeConfigSnapshot')
      .mockReturnValue({ ...TEST_BRIDGE_CONFIG_SNAPSHOT, hydrated: true });
    const storeModule = jest.requireMock<{ store: { watch: jest.Mock } }>('lib/miden/back/store');
    const endpoints = jest.requireMock<{ subscribeEffectiveEndpoints: jest.Mock }>(
      'lib/miden-chain/effective-endpoints'
    );
    storeModule.store.watch.mockClear();
    endpoints.subscribeEffectiveEndpoints.mockClear();

    const listeners: StorageChangeListener[] = [];
    const getSpy = jest.fn(async (keys?: string | string[] | null) => {
      const list = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(backingStore);
      const out: Record<string, unknown> = {};
      for (const k of list) {
        if (k in backingStore) out[k] = backingStore[k];
      }
      return out;
    });

    const emitChanges = (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area = 'local') => {
      for (const listener of [...listeners]) {
        listener(changes, area);
      }
    };

    const setStorage = (updates: Record<string, unknown>) => {
      const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
      for (const [key, value] of Object.entries(updates)) {
        changes[key] = { oldValue: backingStore[key], newValue: value };
        backingStore[key] = value;
      }
      emitChanges(changes);
    };

    const removeStorage = (keys: string[]) => {
      const changes: Record<string, { oldValue?: unknown }> = {};
      for (const key of keys) {
        changes[key] = { oldValue: backingStore[key] };
        delete backingStore[key];
      }
      emitChanges(changes);
    };

    const chromeBefore = globalThis.chrome;
    const handlerBefore: unknown = Reflect.get(globalThis, '__midenSidebarHomeConnect');
    const withOnChanged = options?.withOnChanged ?? true;

    globalThis.chrome = {
      ...chromeBefore,
      runtime: { ...chromeBefore.runtime, id: 'wallet', getURL: () => url, onConnect: { addListener: jest.fn() } },
      storage: {
        local: {
          ...chromeBefore.storage?.local,
          get: getSpy
        },
        ...(withOnChanged
          ? {
              onChanged: {
                addListener: jest.fn((listener: StorageChangeListener) => {
                  listeners.push(listener);
                })
              }
            }
          : {})
      }
    } as unknown as typeof chrome;

    _g.__mainTest.sidebarStoreState = {
      status: WalletStatus.Ready,
      vault: {},
      currentAccount: { publicKey: accountId }
    };

    await start();
    const connect = Reflect.get(globalThis, '__midenSidebarHomeConnect') as (port: unknown) => Promise<void>;
    if (typeof connect !== 'function') throw new Error('Sidebar cache handler was not installed');

    const portBase = {
      sender: { id: 'wallet', url },
      onDisconnect: { addListener: jest.fn() }
    };

    const connectPublisher = async (visibilityKey = '[]') => {
      const addListener = jest.fn();
      const postMessage = jest.fn();
      const disconnect = jest.fn();
      await connect({ ...portBase, name: 'sidebar-home', postMessage, disconnect, onMessage: { addListener } });
      await flushStorage();
      const publish = addListener.mock.calls[0][0] as (msg: unknown) => void;
      publish({ ...model, vaultKey, visibilityKey });
      return { publish, postMessage, disconnect };
    };

    const connectReader = async () => {
      const postMessage = jest.fn();
      await connect({ ...portBase, name: 'sidebar-home-read', postMessage });
      return postMessage;
    };

    return {
      accountId,
      vaultKey,
      hiddenKey,
      model,
      backingStore,
      getSpy,
      listeners,
      emitChanges,
      setStorage,
      removeStorage,
      connectPublisher,
      connectReader,
      storeModule,
      endpoints,
      cleanup: () => {
        snapshot.mockRestore();
        globalThis.chrome = chromeBefore;
        Reflect.set(globalThis, '__midenSidebarHomeConnect', handlerBefore);
        delete _g.__mainTest.sidebarStoreState;
      }
    };
  }

  it('primes storage on publisher connect and avoids repeated get calls across warm reader opens', async () => {
    const h = await setupSidebarHarness();
    try {
      await h.connectPublisher();
      expect(h.getSpy).toHaveBeenCalledTimes(1);

      const reader1 = await h.connectReader();
      const reader2 = await h.connectReader();
      const reader3 = await h.connectReader();

      expect(reader1).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });
      expect(reader2).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });
      expect(reader3).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });
      expect(h.getSpy).toHaveBeenCalledTimes(1);
    } finally {
      h.cleanup();
    }
  });

  it('updates cached closure timestamp via onChanged and enforces autolock without extra storage reads', async () => {
    const h = await setupSidebarHarness();
    try {
      await h.connectPublisher();
      expect(await h.connectReader()).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });
      expect(h.getSpy).toHaveBeenCalledTimes(1);

      h.setStorage({ [WALLET_LAST_PAGE_CLOSURE_KEY]: String(Date.now() - WALLET_AUTOLOCK_TIME - 1000) });
      expect(await h.connectReader()).toHaveBeenCalledWith(null);

      h.setStorage({ [WALLET_LAST_PAGE_CLOSURE_KEY]: String(Date.now()) });
      expect(await h.connectReader()).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });
      expect(h.getSpy).toHaveBeenCalledTimes(1);
    } finally {
      h.cleanup();
    }
  });

  it('refuses warm readers when SIDEBAR_SYNC_VAULT_KEY changes via onChanged', async () => {
    const h = await setupSidebarHarness();
    try {
      await h.connectPublisher();
      expect(await h.connectReader()).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });

      h.setStorage({
        [SIDEBAR_SYNC_VAULT_KEY]: {
          accountId: h.accountId,
          rpcUrl: 'rpc',
          effectiveNetwork: 'devnet',
          vaultKey: 'different-vault-key'
        }
      });
      expect(await h.connectReader()).toHaveBeenCalledWith(null);
      expect(h.getSpy).toHaveBeenCalledTimes(1);
    } finally {
      h.cleanup();
    }
  });

  it('tracks PLATFORM_RESET_STORAGE_KEY set and removal via onChanged without extra storage reads', async () => {
    const h = await setupSidebarHarness();
    try {
      await h.connectPublisher();
      expect(await h.connectReader()).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });

      h.setStorage({ [PLATFORM_RESET_STORAGE_KEY]: { nonce: 'reset-1' } });
      expect(await h.connectReader()).toHaveBeenCalledWith(null);

      h.removeStorage([PLATFORM_RESET_STORAGE_KEY]);
      expect(await h.connectReader()).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });
      expect(h.getSpy).toHaveBeenCalledTimes(1);
    } finally {
      h.cleanup();
    }
  });

  it('updates hidden tokens via onChanged, refreshes publisher, and validates updated visibilityKey without extra gets', async () => {
    const h = await setupSidebarHarness();
    try {
      const pub = await h.connectPublisher('[]');
      expect(await h.connectReader()).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });
      expect(h.getSpy).toHaveBeenCalledTimes(1);

      h.setStorage({ [h.hiddenKey]: ['faucet-a'] });
      expect(pub.postMessage).toHaveBeenCalledWith('refresh');
      expect(await h.connectReader()).toHaveBeenCalledWith(null);

      pub.publish({ ...h.model, vaultKey: h.vaultKey, visibilityKey: '["faucet-a"]' });
      expect(await h.connectReader()).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });
      expect(h.getSpy).toHaveBeenCalledTimes(1);
    } finally {
      h.cleanup();
    }
  });

  it('falls back to cached miden_sync_data when SIDEBAR_SYNC_VAULT_KEY is absent and tracks changes', async () => {
    const h = await setupSidebarHarness({
      initial: {
        [SIDEBAR_SYNC_VAULT_KEY]: undefined,
        miden_sync_data: {
          accountPublicKey: 'account-one',
          balanceSnapshot: { rpcUrl: 'rpc', effectiveNetwork: 'devnet', network: 'devnet' },
          vaultAssets: [{ faucetId: 'faucet', amountBaseUnits: '123' }]
        }
      }
    });
    try {
      delete h.backingStore[SIDEBAR_SYNC_VAULT_KEY];
      await h.connectPublisher();
      expect(await h.connectReader()).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });
      const getsAfterFirstRead = h.getSpy.mock.calls.length;

      expect(await h.connectReader()).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });
      expect(h.getSpy).toHaveBeenCalledTimes(getsAfterFirstRead);

      h.setStorage({
        miden_sync_data: {
          accountPublicKey: 'account-one',
          balanceSnapshot: { rpcUrl: 'rpc', effectiveNetwork: 'devnet', network: 'devnet' },
          vaultAssets: [{ faucetId: 'faucet', amountBaseUnits: '999' }]
        }
      });
      expect(await h.connectReader()).toHaveBeenCalledWith(null);
      expect(h.getSpy).toHaveBeenCalledTimes(getsAfterFirstRead);
    } finally {
      h.cleanup();
    }
  });

  it('clears cached storage keys when onChanged emits an empty clear change map', async () => {
    const h = await setupSidebarHarness();
    try {
      await h.connectPublisher();
      expect(await h.connectReader()).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });
      expect(h.getSpy).toHaveBeenCalledTimes(1);

      h.backingStore[WALLET_LAST_PAGE_CLOSURE_KEY] = '0';
      h.emitChanges({}, 'local');
      expect(await h.connectReader()).toHaveBeenCalledWith(null);

      await h.connectPublisher();
      expect(await h.connectReader()).toHaveBeenCalledWith(null);
      expect(h.getSpy).toHaveBeenCalledTimes(2);
    } finally {
      h.cleanup();
    }
  });

  it('clears cached storage state on LockRequest and re-reads storage after unlock', async () => {
    const h = await setupSidebarHarness();
    try {
      await h.connectPublisher();
      expect(await h.connectReader()).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });
      expect(h.getSpy).toHaveBeenCalledTimes(1);

      await dispatch({ type: WalletMessageType.LockRequest });
      // Silently invalidate backing store without onChanged to prove LockRequest dropped cached proof.
      delete h.backingStore[SIDEBAR_SYNC_VAULT_KEY];

      await h.connectPublisher();
      expect(await h.connectReader()).toHaveBeenCalledWith(null);
      expect(h.getSpy.mock.calls.length).toBeGreaterThan(1);
    } finally {
      h.cleanup();
    }
  });

  it('clears cached storage state when store leaves Ready or vault is cleared', async () => {
    const h = await setupSidebarHarness();
    try {
      await h.connectPublisher();
      expect(await h.connectReader()).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });
      expect(h.getSpy).toHaveBeenCalledTimes(1);

      const storeWatcher = h.storeModule.store.watch.mock.calls[0]?.[0] as (() => void) | undefined;
      expect(typeof storeWatcher).toBe('function');

      _g.__mainTest.sidebarStoreState = {
        status: WalletStatus.Locked,
        vault: null,
        currentAccount: null
      };
      storeWatcher?.();

      delete h.backingStore[SIDEBAR_SYNC_VAULT_KEY];
      _g.__mainTest.sidebarStoreState = {
        status: WalletStatus.Ready,
        vault: {},
        currentAccount: { publicKey: h.accountId }
      };
      storeWatcher?.();

      await h.connectPublisher();
      expect(await h.connectReader()).toHaveBeenCalledWith(null);
      expect(h.getSpy.mock.calls.length).toBeGreaterThan(1);
    } finally {
      h.cleanup();
    }
  });

  it('clears cached storage state when effective endpoints change', async () => {
    const h = await setupSidebarHarness();
    try {
      const pub = await h.connectPublisher();
      expect(await h.connectReader()).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });
      expect(h.getSpy).toHaveBeenCalledTimes(1);

      const endpointListener = h.endpoints.subscribeEffectiveEndpoints.mock.calls[0]?.[0] as (() => void) | undefined;
      expect(typeof endpointListener).toBe('function');

      delete h.backingStore[SIDEBAR_SYNC_VAULT_KEY];
      endpointListener?.();
      expect(pub.disconnect).toHaveBeenCalledTimes(1);

      await h.connectPublisher();
      expect(await h.connectReader()).toHaveBeenCalledWith(null);
      expect(h.getSpy.mock.calls.length).toBeGreaterThan(1);
    } finally {
      h.cleanup();
    }
  });

  it('disables storage caching when chrome.storage.onChanged is unavailable', async () => {
    const h = await setupSidebarHarness({ withOnChanged: false });
    try {
      await h.connectPublisher();
      const getsBeforeReaders = h.getSpy.mock.calls.length;

      expect(await h.connectReader()).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });
      h.backingStore[WALLET_LAST_PAGE_CLOSURE_KEY] = '0';
      expect(await h.connectReader()).toHaveBeenCalledWith(null);
      expect(h.getSpy).toHaveBeenCalledTimes(getsBeforeReaders + 2);
    } finally {
      h.cleanup();
    }
  });

  it('fails closed without poisoning the cache when storage get rejects or returns invalid data', async () => {
    const h = await setupSidebarHarness();
    try {
      h.getSpy.mockRejectedValueOnce(new Error('priming offline')).mockRejectedValueOnce(new Error('reader offline'));
      await h.connectPublisher();
      expect(await h.connectReader()).toHaveBeenCalledWith(null);

      h.getSpy.mockResolvedValueOnce(undefined as unknown as Record<string, unknown>);
      expect(await h.connectReader()).toHaveBeenCalledWith(null);

      expect(await h.connectReader()).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });
    } finally {
      h.cleanup();
    }
  });

  it('ignores stale in-flight storage get results overtaken by chrome.storage.onChanged', async () => {
    const h = await setupSidebarHarness();
    try {
      let resolveDelayed!: (value: Record<string, unknown>) => void;
      h.getSpy.mockImplementationOnce(
        () =>
          new Promise<Record<string, unknown>>(resolve => {
            resolveDelayed = resolve;
          })
      );

      await h.connectPublisher();
      // In-flight publisher priming is paused before resolving; simulate reset marker change via onChanged.
      h.setStorage({ [PLATFORM_RESET_STORAGE_KEY]: { nonce: 'live-reset' } });
      delete h.backingStore[PLATFORM_RESET_STORAGE_KEY];

      resolveDelayed({
        [WALLET_LAST_PAGE_CLOSURE_KEY]: Date.now().toString(),
        [SIDEBAR_SYNC_VAULT_KEY]: {
          accountId: h.accountId,
          rpcUrl: 'rpc',
          effectiveNetwork: 'devnet',
          vaultKey: h.vaultKey
        }
      });
      await flushStorage();

      expect(await h.connectReader()).toHaveBeenCalledWith(null);
      expect(await h.connectReader()).toHaveBeenCalledWith(null);
    } finally {
      h.cleanup();
    }
  });

  it('does not fail closed when an unrelated tracked key updates via onChanged during an in-flight read', async () => {
    const h = await setupSidebarHarness();
    try {
      h.getSpy.mockRejectedValueOnce(new Error('priming offline'));
      await h.connectPublisher();

      let tick = 0;
      const readWithClosureTicks = async () => {
        const pendingGets: Array<{ keys: string[]; resolve: (value: Record<string, unknown>) => void }> = [];
        h.getSpy.mockImplementation(
          (keys?: string | string[] | null) =>
            new Promise<Record<string, unknown>>(resolve => {
              pendingGets.push({
                keys: Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : [],
                resolve
              });
            })
        );
        const readerPromise = h.connectReader();
        await flushStorage();
        let steps = 0;
        while (pendingGets.length > 0 && steps < 4) {
          const next = pendingGets.shift()!;
          steps++;
          h.setStorage({ [WALLET_LAST_PAGE_CLOSURE_KEY]: String(Date.now() + tick++) });
          const picked: Record<string, unknown> = {};
          for (const key of next.keys) {
            if (key in h.backingStore) picked[key] = h.backingStore[key];
          }
          next.resolve(picked);
          await flushStorage();
        }
        return readerPromise;
      };

      // Case 1: WALLET_LAST_PAGE_CLOSURE_KEY updates twice during an in-flight read of SIDEBAR_SYNC_VAULT_KEY.
      expect(await readWithClosureTicks()).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });

      // Case 2: Unrelated WALLET_LAST_PAGE_CLOSURE_KEY updates do not race a miden_sync_data fallback read.
      h.emitChanges({}, 'local');
      delete h.backingStore[SIDEBAR_SYNC_VAULT_KEY];
      h.backingStore.miden_sync_data = {
        accountPublicKey: h.accountId,
        balanceSnapshot: { rpcUrl: 'rpc', effectiveNetwork: 'devnet', network: 'devnet' },
        vaultAssets: [{ faucetId: 'faucet', amountBaseUnits: '123' }]
      };
      h.getSpy.mockImplementation(async (keys?: string | string[] | null) => {
        const list = Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(h.backingStore);
        const out: Record<string, unknown> = {};
        for (const k of list) {
          if (k in h.backingStore) out[k] = h.backingStore[k];
        }
        return out;
      });
      await h.connectPublisher();

      expect(await readWithClosureTicks()).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });
    } finally {
      h.cleanup();
    }
  });

  it('recovers after chrome.storage.local.get throws synchronously without poisoning pending', async () => {
    const h = await setupSidebarHarness();
    try {
      h.getSpy.mockRejectedValueOnce(new Error('priming offline')).mockImplementationOnce(() => {
        throw new Error('sync storage failure');
      });

      await h.connectPublisher();
      expect(await h.connectReader()).toHaveBeenCalledWith(null);
      expect(await h.connectReader()).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });
      expect(h.getSpy).toHaveBeenCalledTimes(3);
    } finally {
      h.cleanup();
    }
  });

  it('ignores miden_sync_data changes while SIDEBAR_SYNC_VAULT_KEY is tracked without racing in-flight reads', async () => {
    const h = await setupSidebarHarness();
    try {
      let resolveDelayed!: (value: Record<string, unknown>) => void;
      h.getSpy.mockImplementationOnce(
        () =>
          new Promise<Record<string, unknown>>(resolve => {
            resolveDelayed = resolve;
          })
      );

      await h.connectPublisher();
      h.setStorage({
        miden_sync_data: {
          accountPublicKey: h.accountId,
          balanceSnapshot: { rpcUrl: 'rpc', effectiveNetwork: 'devnet', network: 'devnet' },
          vaultAssets: [{ faucetId: 'faucet', amountBaseUnits: '999' }]
        }
      });

      resolveDelayed({
        [WALLET_LAST_PAGE_CLOSURE_KEY]: Date.now().toString(),
        [SIDEBAR_SYNC_VAULT_KEY]: {
          accountId: h.accountId,
          rpcUrl: 'rpc',
          effectiveNetwork: 'devnet',
          vaultKey: h.vaultKey
        }
      });
      await flushStorage();

      expect(await h.connectReader()).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });
      expect(h.getSpy).toHaveBeenCalledTimes(1);
    } finally {
      h.cleanup();
    }
  });

  it('evicts miden_sync_data tracking after combined SIDEBAR_SYNC_VAULT_KEY onChanged update', async () => {
    const h = await setupSidebarHarness({
      initial: {
        [SIDEBAR_SYNC_VAULT_KEY]: undefined,
        miden_sync_data: {
          accountPublicKey: 'account-one',
          balanceSnapshot: { rpcUrl: 'rpc', effectiveNetwork: 'devnet', network: 'devnet' },
          vaultAssets: [{ faucetId: 'faucet', amountBaseUnits: '123' }]
        }
      }
    });
    try {
      delete h.backingStore[SIDEBAR_SYNC_VAULT_KEY];
      await h.connectPublisher();
      expect(await h.connectReader()).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });
      h.getSpy.mockClear();

      h.setStorage({
        miden_sync_data: {
          accountPublicKey: h.accountId,
          balanceSnapshot: { rpcUrl: 'rpc', effectiveNetwork: 'devnet', network: 'devnet' },
          vaultAssets: [{ faucetId: 'faucet', amountBaseUnits: '123' }],
          syncedAt: Date.now()
        },
        [SIDEBAR_SYNC_VAULT_KEY]: {
          accountId: h.accountId,
          rpcUrl: 'rpc',
          effectiveNetwork: 'devnet',
          vaultKey: h.vaultKey
        }
      });

      expect(await h.connectReader()).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });
      expect(h.getSpy).not.toHaveBeenCalled();

      h.removeStorage([SIDEBAR_SYNC_VAULT_KEY]);
      const reader = await h.connectReader();
      expect(h.getSpy.mock.calls).toEqual([[['miden_sync_data']]]);
      expect(reader).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });
    } finally {
      h.cleanup();
    }
  });

  it('resets trackedKeys on LockRequest so miden_sync_data stops being tracked once vault proof exists', async () => {
    const h = await setupSidebarHarness({
      initial: {
        [SIDEBAR_SYNC_VAULT_KEY]: undefined,
        miden_sync_data: {
          accountPublicKey: 'account-one',
          balanceSnapshot: { rpcUrl: 'rpc', effectiveNetwork: 'devnet', network: 'devnet' },
          vaultAssets: [{ faucetId: 'faucet', amountBaseUnits: '123' }]
        }
      }
    });
    try {
      delete h.backingStore[SIDEBAR_SYNC_VAULT_KEY];
      await h.connectPublisher();
      expect(await h.connectReader()).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });

      await dispatch({ type: WalletMessageType.LockRequest });
      // Seed the proof without an onChanged event so only the lock can reset legacy tracking.
      h.backingStore[SIDEBAR_SYNC_VAULT_KEY] = {
        accountId: h.accountId,
        rpcUrl: 'rpc',
        effectiveNetwork: 'devnet',
        vaultKey: h.vaultKey
      };

      h.setStorage({ [WALLET_LAST_PAGE_CLOSURE_KEY]: Date.now().toString() });
      h.setStorage({
        miden_sync_data: {
          accountPublicKey: h.accountId,
          balanceSnapshot: { rpcUrl: 'rpc', effectiveNetwork: 'devnet', network: 'devnet' },
          vaultAssets: [{ faucetId: 'faucet', amountBaseUnits: '123' }],
          syncedAt: Date.now()
        }
      });

      h.getSpy.mockClear();
      await h.connectPublisher();
      expect(h.getSpy.mock.calls).toEqual([[[SIDEBAR_SYNC_VAULT_KEY, PLATFORM_RESET_STORAGE_KEY, h.hiddenKey]]]);

      h.getSpy.mockClear();
      h.removeStorage([SIDEBAR_SYNC_VAULT_KEY]);
      const reader = await h.connectReader();
      expect(h.getSpy.mock.calls).toEqual([[['miden_sync_data']]]);
      expect(reader).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });
    } finally {
      h.cleanup();
    }
  });

  it('completes an in-flight miden_sync_data fallback read overtaken by SIDEBAR_SYNC_VAULT_KEY and fails closed on clear', async () => {
    const h = await setupSidebarHarness({
      initial: {
        [SIDEBAR_SYNC_VAULT_KEY]: undefined,
        miden_sync_data: {
          accountPublicKey: 'account-one',
          balanceSnapshot: { rpcUrl: 'rpc', effectiveNetwork: 'devnet', network: 'devnet' },
          vaultAssets: [{ faucetId: 'faucet', amountBaseUnits: '123' }]
        }
      }
    });
    try {
      delete h.backingStore[SIDEBAR_SYNC_VAULT_KEY];
      await h.connectPublisher();

      let resolveFallback!: (value: Record<string, unknown>) => void;
      h.getSpy.mockImplementationOnce(
        () =>
          new Promise<Record<string, unknown>>(resolve => {
            resolveFallback = resolve;
          })
      );

      const postMessage = jest.fn();
      const connect = Reflect.get(globalThis, '__midenSidebarHomeConnect') as (port: unknown) => Promise<void>;
      const readerPromise = connect({
        sender: { id: 'wallet', url: 'chrome-extension://wallet/sidepanel.html' },
        onDisconnect: { addListener: jest.fn() },
        name: 'sidebar-home-read',
        postMessage
      });
      await flushStorage();

      // Populate SIDEBAR_SYNC_VAULT_KEY via onChanged while the fallback read is in flight.
      h.setStorage({
        [SIDEBAR_SYNC_VAULT_KEY]: {
          accountId: h.accountId,
          rpcUrl: 'rpc',
          effectiveNetwork: 'devnet',
          vaultKey: h.vaultKey
        }
      });

      resolveFallback({ miden_sync_data: h.backingStore.miden_sync_data });
      await readerPromise;
      expect(postMessage).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });

      // When a direct fallback read runs while cleared mid-flight, it fails closed as null.
      h.emitChanges({}, 'local');
      delete h.backingStore[SIDEBAR_SYNC_VAULT_KEY];
      await h.connectPublisher();

      let resolveDirect!: (value: Record<string, unknown>) => void;
      h.getSpy
        .mockImplementationOnce(
          () =>
            new Promise<Record<string, unknown>>(resolve => {
              resolveFallback = resolve;
            })
        )
        .mockImplementationOnce(
          () =>
            new Promise<Record<string, unknown>>(resolve => {
              resolveDirect = resolve;
            })
        );

      const postMessageCleared = jest.fn();
      const clearedPromise = connect({
        sender: { id: 'wallet', url: 'chrome-extension://wallet/sidepanel.html' },
        onDisconnect: { addListener: jest.fn() },
        name: 'sidebar-home-read',
        postMessage: postMessageCleared
      });
      await flushStorage();
      h.setStorage({
        [SIDEBAR_SYNC_VAULT_KEY]: {
          accountId: h.accountId,
          rpcUrl: 'rpc',
          effectiveNetwork: 'devnet',
          vaultKey: h.vaultKey
        }
      });
      resolveFallback({ miden_sync_data: h.backingStore.miden_sync_data });
      await flushStorage();
      h.emitChanges({}, 'local');
      resolveDirect({ miden_sync_data: h.backingStore.miden_sync_data });
      await clearedPromise;
      expect(postMessageCleared).toHaveBeenCalledWith(null);

      // Direct fallback reads also fail closed when storage.get returns undefined or rejects,
      // and concurrent waiters re-partition after waitBatches if SIDEBAR_SYNC_VAULT_KEY arrives.
      h.emitChanges({}, 'local');
      delete h.backingStore[SIDEBAR_SYNC_VAULT_KEY];
      await h.connectPublisher();

      h.getSpy
        .mockImplementationOnce(
          () =>
            new Promise<Record<string, unknown>>(resolve => {
              resolveFallback = resolve;
            })
        )
        .mockResolvedValueOnce(undefined as unknown as Record<string, unknown>)
        .mockRejectedValueOnce(new Error('direct read offline'));

      const postMessageUndefined = jest.fn();
      const postMessageRejected = jest.fn();
      const firstReader = connect({
        sender: { id: 'wallet', url: 'chrome-extension://wallet/sidepanel.html' },
        onDisconnect: { addListener: jest.fn() },
        name: 'sidebar-home-read',
        postMessage: postMessageUndefined
      });
      await flushStorage();
      const waitingReader = connect({
        sender: { id: 'wallet', url: 'chrome-extension://wallet/sidepanel.html' },
        onDisconnect: { addListener: jest.fn() },
        name: 'sidebar-home-read',
        postMessage: postMessageRejected
      });
      await flushStorage();

      h.setStorage({
        [SIDEBAR_SYNC_VAULT_KEY]: {
          accountId: h.accountId,
          rpcUrl: 'rpc',
          effectiveNetwork: 'devnet',
          vaultKey: h.vaultKey
        }
      });
      resolveFallback({ miden_sync_data: h.backingStore.miden_sync_data });
      await Promise.all([firstReader, waitingReader]);
      expect(postMessageUndefined).toHaveBeenCalledWith(null);
      expect(postMessageRejected).toHaveBeenCalledWith(null);

      // Re-partitioning after waitBatches avoids a duplicate fetchBatch when SIDEBAR_SYNC_VAULT_KEY arrives mid-wait.
      h.emitChanges({}, 'local');
      delete h.backingStore[SIDEBAR_SYNC_VAULT_KEY];
      await h.connectPublisher();

      const getsBeforeWaitRace = h.getSpy.mock.calls.length;
      h.getSpy.mockImplementationOnce(
        () =>
          new Promise<Record<string, unknown>>(resolve => {
            resolveFallback = resolve;
          })
      );
      const postFirstOk = jest.fn();
      const postWaitOk = jest.fn();
      const firstOkPromise = connect({
        sender: { id: 'wallet', url: 'chrome-extension://wallet/sidepanel.html' },
        onDisconnect: { addListener: jest.fn() },
        name: 'sidebar-home-read',
        postMessage: postFirstOk
      });
      await flushStorage();
      const waitOkPromise = connect({
        sender: { id: 'wallet', url: 'chrome-extension://wallet/sidepanel.html' },
        onDisconnect: { addListener: jest.fn() },
        name: 'sidebar-home-read',
        postMessage: postWaitOk
      });
      await flushStorage();

      h.setStorage({
        [SIDEBAR_SYNC_VAULT_KEY]: {
          accountId: h.accountId,
          rpcUrl: 'rpc',
          effectiveNetwork: 'devnet',
          vaultKey: h.vaultKey
        }
      });
      resolveFallback({ miden_sync_data: h.backingStore.miden_sync_data });
      await Promise.all([firstOkPromise, waitOkPromise]);
      expect(postFirstOk).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });
      expect(postWaitOk).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });
      expect(h.getSpy).toHaveBeenCalledTimes(getsBeforeWaitRace + 3);
    } finally {
      h.cleanup();
    }
  });

  it('prunes stale hidden-tokens keys before onChanged checks and skips stale pre-switch fetchBatch writes', async () => {
    const h = await setupSidebarHarness({
      initial: {
        [hiddenTokenStorageKey('testnet', 'account-one')]: ['old-hidden']
      }
    });
    try {
      const storeWatcher = h.storeModule.store.watch.mock.calls[0]?.[0] as (() => void) | undefined;
      const connect = Reflect.get(globalThis, '__midenSidebarHomeConnect') as (port: unknown) => Promise<void>;

      // Case 1: A's hidden-token change while B is active forces a fresh read on return to A.
      await h.connectPublisher('["old-hidden"]');
      expect(await h.connectReader()).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });
      await flushStorage();
      h.getSpy.mockClear();

      const accountB = 'account-two';
      _g.__mainTest.sidebarStoreState = {
        status: WalletStatus.Ready,
        vault: {},
        currentAccount: { publicKey: accountB }
      };
      storeWatcher?.();

      h.setStorage({ [h.hiddenKey]: ['updated-hidden'] });

      _g.__mainTest.sidebarStoreState = {
        status: WalletStatus.Ready,
        vault: {},
        currentAccount: { publicKey: h.accountId }
      };
      storeWatcher?.();
      await h.connectPublisher('["updated-hidden"]');
      const reader = await h.connectReader();
      expect(h.getSpy.mock.calls).toEqual([[[h.hiddenKey]]]);
      expect(reader).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });

      // Case 2: Pre-switch in-flight fetchBatch for account A resolves after switching to B; must not cache stale hiddenKeyA.
      h.emitChanges({}, 'local');
      _g.__mainTest.sidebarStoreState = {
        status: WalletStatus.Ready,
        vault: {},
        currentAccount: { publicKey: h.accountId }
      };
      storeWatcher?.();
      h.backingStore[h.hiddenKey] = ['old-hidden'];

      let resolvePreSwitchA!: (value: Record<string, unknown>) => void;
      h.getSpy.mockImplementationOnce(
        () =>
          new Promise<Record<string, unknown>>(resolve => {
            resolvePreSwitchA = resolve;
          })
      );
      await connect({
        sender: { id: 'wallet', url: 'chrome-extension://wallet/sidepanel.html' },
        onDisconnect: { addListener: jest.fn() },
        name: 'sidebar-home',
        postMessage: jest.fn(),
        onMessage: { addListener: jest.fn() }
      });
      await flushStorage();

      _g.__mainTest.sidebarStoreState = {
        status: WalletStatus.Ready,
        vault: {},
        currentAccount: { publicKey: accountB }
      };
      storeWatcher?.();
      h.setStorage({ [h.hiddenKey]: ['fresh-hidden'] });

      resolvePreSwitchA({
        [WALLET_LAST_PAGE_CLOSURE_KEY]: Date.now().toString(),
        [SIDEBAR_SYNC_VAULT_KEY]: h.backingStore[SIDEBAR_SYNC_VAULT_KEY],
        [h.hiddenKey]: ['old-hidden']
      });
      await flushStorage();

      _g.__mainTest.sidebarStoreState = {
        status: WalletStatus.Ready,
        vault: {},
        currentAccount: { publicKey: h.accountId }
      };
      storeWatcher?.();
      const pubA = await h.connectPublisher('["fresh-hidden"]');
      pubA.publish({ ...h.model, vaultKey: h.vaultKey, visibilityKey: '["fresh-hidden"]' });
      expect(await h.connectReader()).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });

      // Case 3: A -> B -> onChanged(hiddenKeyA) -> B -> A while pre-switch fetchBatch for A is still in flight.
      h.emitChanges({}, 'local');
      _g.__mainTest.sidebarStoreState = {
        status: WalletStatus.Ready,
        vault: {},
        currentAccount: { publicKey: h.accountId }
      };
      storeWatcher?.();
      h.backingStore[h.hiddenKey] = ['old-hidden'];

      let resolveRoundTripA!: (value: Record<string, unknown>) => void;
      h.getSpy.mockImplementationOnce(
        () =>
          new Promise<Record<string, unknown>>(resolve => {
            resolveRoundTripA = resolve;
          })
      );
      await connect({
        sender: { id: 'wallet', url: 'chrome-extension://wallet/sidepanel.html' },
        onDisconnect: { addListener: jest.fn() },
        name: 'sidebar-home',
        postMessage: jest.fn(),
        onMessage: { addListener: jest.fn() }
      });
      await flushStorage();

      _g.__mainTest.sidebarStoreState = {
        status: WalletStatus.Ready,
        vault: {},
        currentAccount: { publicKey: accountB }
      };
      storeWatcher?.();
      h.setStorage({ [h.hiddenKey]: ['fresh-hidden'] });

      _g.__mainTest.sidebarStoreState = {
        status: WalletStatus.Ready,
        vault: {},
        currentAccount: { publicKey: h.accountId }
      };
      storeWatcher?.();

      resolveRoundTripA({
        [WALLET_LAST_PAGE_CLOSURE_KEY]: Date.now().toString(),
        [SIDEBAR_SYNC_VAULT_KEY]: h.backingStore[SIDEBAR_SYNC_VAULT_KEY],
        [h.hiddenKey]: ['old-hidden']
      });
      await flushStorage();

      const pubRoundTrip = await h.connectPublisher('["fresh-hidden"]');
      pubRoundTrip.publish({ ...h.model, vaultKey: h.vaultKey, visibilityKey: '["fresh-hidden"]' });
      expect(await h.connectReader()).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });

      // Case 4: Pre-clear batch settling while a post-clear batch is in flight preserves inFlightCounts for A -> B -> A.
      h.emitChanges({}, 'local');
      _g.__mainTest.sidebarStoreState = {
        status: WalletStatus.Ready,
        vault: {},
        currentAccount: { publicKey: h.accountId }
      };
      storeWatcher?.();
      h.backingStore[h.hiddenKey] = ['old-hidden'];

      let resolvePreClear!: (value: Record<string, unknown>) => void;
      let resolvePostClear!: (value: Record<string, unknown>) => void;
      h.getSpy
        .mockImplementationOnce(
          () =>
            new Promise<Record<string, unknown>>(resolve => {
              resolvePreClear = resolve;
            })
        )
        .mockImplementationOnce(
          () =>
            new Promise<Record<string, unknown>>(resolve => {
              resolvePostClear = resolve;
            })
        );

      await connect({
        sender: { id: 'wallet', url: 'chrome-extension://wallet/sidepanel.html' },
        onDisconnect: { addListener: jest.fn() },
        name: 'sidebar-home',
        postMessage: jest.fn(),
        onMessage: { addListener: jest.fn() }
      });
      await flushStorage();

      h.emitChanges({}, 'local');
      await connect({
        sender: { id: 'wallet', url: 'chrome-extension://wallet/sidepanel.html' },
        onDisconnect: { addListener: jest.fn() },
        name: 'sidebar-home',
        postMessage: jest.fn(),
        onMessage: { addListener: jest.fn() }
      });
      await flushStorage();

      resolvePreClear({
        [WALLET_LAST_PAGE_CLOSURE_KEY]: Date.now().toString(),
        [SIDEBAR_SYNC_VAULT_KEY]: h.backingStore[SIDEBAR_SYNC_VAULT_KEY],
        [h.hiddenKey]: ['old-hidden']
      });
      await flushStorage();

      _g.__mainTest.sidebarStoreState = {
        status: WalletStatus.Ready,
        vault: {},
        currentAccount: { publicKey: accountB }
      };
      storeWatcher?.();
      h.setStorage({ [h.hiddenKey]: ['newer-hidden'] });

      _g.__mainTest.sidebarStoreState = {
        status: WalletStatus.Ready,
        vault: {},
        currentAccount: { publicKey: h.accountId }
      };
      storeWatcher?.();

      resolvePostClear({
        [WALLET_LAST_PAGE_CLOSURE_KEY]: Date.now().toString(),
        [SIDEBAR_SYNC_VAULT_KEY]: h.backingStore[SIDEBAR_SYNC_VAULT_KEY],
        [h.hiddenKey]: ['old-hidden']
      });
      await flushStorage();

      const pubCase4 = await h.connectPublisher('["newer-hidden"]');
      pubCase4.publish({ ...h.model, vaultKey: h.vaultKey, visibilityKey: '["newer-hidden"]' });
      expect(await h.connectReader()).toHaveBeenCalledWith({ ...h.model, networkName: 'testnet' });
    } finally {
      h.cleanup();
    }
  });
});
