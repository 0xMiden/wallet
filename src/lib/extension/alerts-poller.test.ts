import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { waitFor } from '@testing-library/react';

import { accountRefForPublicKey, sharedAlertsApiClient } from 'lib/alerts/api-client';
import {
  ALERT_DEFAULT_SNOOZE_MS,
  ALERTS_DEVICE_ID_KEY,
  ALERTS_EXTENSION_POLLER_STATE_KEY,
  ALERTS_STORE_STORAGE_KEY
} from 'lib/alerts/constants';
import { dispatchAlertEvent } from 'lib/alerts/dispatcher';
import { consumePendingAlertDeepLink } from 'lib/alerts/pending-deep-link';
import { buildAlertScopeKey, useAlertsStore } from 'lib/alerts/store';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { getBridgeConfigSnapshot } from 'lib/remote-config/runtime';

import {
  createBackgroundActionsAlertsVaultSigner,
  EXTENSION_ALERTS_ALARM_NAME,
  getSyncMemoryNotificationTarget,
  handleExtensionAlertsAlarm,
  handleExtensionNotificationButtonClick,
  registerExtensionAlertsBridge,
  resetExtensionAlertsForTests,
  resolveExtensionAlertClickRoute,
  saveNotificationTarget,
  setupExtensionAlertsPoller,
  showExtensionRichAlertNotification,
  syncExtensionBadgeFromStore,
  updateExtensionToolbarBadge
} from './alerts-poller';

const mockStorage = new Map<string, unknown>();
const mockBadgeText = jest.fn();
const mockBadgeColor = jest.fn();
const mockNotifCreate = jest.fn((_id: string, _opts: unknown, cb: () => void) => cb());
const mockNotifClear = jest.fn<Promise<void>, [string]>(async () => {});
const readStorage = async (keys: string[]) => Object.fromEntries(keys.map(key => [key, mockStorage.get(key)]));
const mockReadStorage = jest.fn(readStorage);
const mockWriteStorage = jest.fn(async (items: Record<string, unknown>) => {
  for (const [key, value] of Object.entries(items)) mockStorage.set(key, value);
});

jest.mock('webextension-polyfill', () => ({
  __esModule: true,
  default: {
    runtime: {
      getURL: (p: string) => `chrome-ext://test/${p}`,
      onMessage: { addListener: jest.fn(), removeListener: jest.fn() }
    },
    storage: {
      onChanged: { addListener: jest.fn(), removeListener: jest.fn() }
    },
    notifications: { clear: (id: string) => mockNotifClear(id) },
    alarms: { get: jest.fn(async () => undefined), create: jest.fn() }
  }
}));

jest.mock('lib/platform/storage-adapter', () => ({
  getStorageProvider: () => ({
    get: (keys: string[]) => mockReadStorage(keys),
    set: (items: Record<string, unknown>) => mockWriteStorage(items),
    remove: async (keys: string[]) => {
      for (const k of keys) mockStorage.delete(k);
    }
  })
}));

jest.mock('lib/remote-config/runtime', () => ({
  getBridgeConfigSnapshot: jest.fn()
}));

// `borrow-loan-check.test.ts` covers the loans.
const mockCheckBorrowLoans = jest.fn(async () => {});
jest.mock('./borrow-loan-check', () => ({ checkBorrowLoans: () => mockCheckBorrowLoans() }));

const actualApiClient = jest.requireActual('lib/alerts/api-client') as typeof import('lib/alerts/api-client');
const mockDecryptRemote = jest.fn((...args: unknown[]) =>
  actualApiClient.decryptRemoteAlertPayload(...(args as Parameters<typeof actualApiClient.decryptRemoteAlertPayload>))
);
jest.mock('lib/alerts/api-client', () => ({
  ...jest.requireActual('lib/alerts/api-client'),
  decryptRemoteAlertPayload: (...args: unknown[]) => (mockDecryptRemote as (...a: unknown[]) => unknown)(...args)
}));

const mockGetAlertsPublicKey = jest.fn(async () => null as string | null);
const mockSignAlertsLogin = jest.fn(async (_msg: string) => null as string | null);
const mockGetAlertsE2eePublicKey = jest.fn(async () => null as string | null);
const mockDecryptAlertEnvelope = jest.fn(
  async (_env: string, _ctx: { profileId: string; deviceId: string; eventId: string }) =>
    null as Record<string, unknown> | null
);
const mockIntercomRequest = jest.fn(async () => {
  throw new Error('Frontend IntercomClient must not be called from MV3 background poller');
});

jest.mock('lib/store', () => ({
  getIntercom: () => ({ request: mockIntercomRequest }),
  useWalletStore: { getState: () => ({ currentAccount: undefined }) }
}));

jest.mock('lib/miden/back/actions', () => ({
  registerAlertsLockListener: () => () => {},
  getAlertsPublicKey: () => mockGetAlertsPublicKey(),
  signAlertsLogin: (msg: string) => mockSignAlertsLogin(msg),
  getAlertsE2eePublicKey: () => mockGetAlertsE2eePublicKey(),
  decryptAlertEnvelope: (env: string, ctx: { profileId: string; deviceId: string; eventId: string }) =>
    mockDecryptAlertEnvelope(env, ctx)
}));

describe('extension MV3 alerts poller & notification action router', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockStorage.clear();
    useAlertsStore.getState().reset();
    resetExtensionAlertsForTests();
    (globalThis as any).chrome = {
      action: { setBadgeText: mockBadgeText, setBadgeBackgroundColor: mockBadgeColor },
      notifications: { create: mockNotifCreate }
    };
  });

  afterEach(() => {
    delete (globalThis as any).chrome;
  });

  const remoteOrigin = (accountPublicKey = 'pk_poll_race') => ({
    accountRef: accountRefForPublicKey(accountPublicKey),
    originNetwork: getEffectiveNetworkName()
  });

  const remoteInboxResponse = {
    profileId: 'profile_poll_race',
    items: [
      {
        id: 'evt_poll_race',
        ...remoteOrigin(),
        kind: 'price_target',
        category: 'prices',
        severity: 'normal',
        redactedTitle: 'Bread Alert',
        redactedBody: 'Open Bread'
      } as const
    ]
  };

  function enableRemoteInbox(persisted = false) {
    const remoteSyncState = {
      profileRegistered: true,
      deviceId: 'dev_poll_race',
      registeredAccountPublicKey: 'pk_poll_race',
      registrationId: 'reg_poll_race',
      registeredEndpoint: 'https://alerts.example'
    };
    useAlertsStore.setState({ hydrated: true });
    const store = useAlertsStore.getState();
    store.setPreferences({ enabled: true, remotePushOptIn: true });
    store.setRemoteSyncState(remoteSyncState);
    if (persisted) {
      const { preferences } = useAlertsStore.getState();
      mockStorage.set(ALERTS_STORE_STORAGE_KEY, { version: 1, preferences, remoteSyncState });
    }
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue({
      status: 'ready',
      network: 'mainnet',
      lastFetch: null,
      derived: null,
      config: {
        network: 'mainnet',
        version: 1,
        'bridge-providers': { epoch: {}, agglayer: {}, usdcx: {} },
        supportedEvmChains: {},
        features: { earn: false, nearIntents: false, alertsPush: true },
        alerts: {
          serviceUrl: 'https://alerts.example',
          platforms: { ios: false, android: false, extension: true, desktop: false }
        }
      }
    });
  }

  it.each(['retryable', 'terminal'] as const)(
    'handles a %s server-only Watch snooze result without renewing the tap deadline',
    async outcome => {
      sharedAlertsApiClient.clearSession();
      enableRemoteInbox(true);
      const endpoint = 'https://alerts.example';
      const accountPublicKey = 'pk_poll_race';
      const deviceId = 'dev_poll_race';
      const profileId = 'profile_watch_snooze';
      const network = getEffectiveNetworkName();
      const scope = buildAlertScopeKey(accountPublicKey, network);
      const registeredOrigin = { deviceId, registeredEndpoint: endpoint };
      useAlertsStore.getState().setRemoteSyncState(registeredOrigin);
      mockStorage.set(ALERTS_DEVICE_ID_KEY, deviceId);

      const tappedAt = Date.UTC(2026, 5, 10, 12);
      const hourMs = 60 * 60 * 1000;
      let clockMs = tappedAt;
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => clockMs);
      const ruleId = 'watch_pf_server_only_snooze_d1';
      const eventId = 'evt_watch_snooze';
      const expectedArmRevision = 9;
      const item = {
        id: eventId,
        ruleId,
        ruleArmRev: expectedArmRevision,
        originNetwork: network,
        accountRef: bytesToHex(sha256(utf8ToBytes(accountPublicKey))),
        kind: 'perps_fill',
        category: 'perps',
        severity: 'normal',
        redactedTitle: 'Bread',
        redactedBody: 'Open Bread to view updated activity.',
        createdAt: tappedAt - 1_000
      };
      const target = {
        route: '/alerts',
        alertId: eventId,
        ruleId,
        ruleArmRev: 4,
        accountPublicKey,
        network,
        createdAt: tappedAt - 2_000
      };
      const originalNotification = 'miden-alert-watch-snooze-original';
      const duplicateNotification = 'miden-alert-watch-snooze-duplicate';
      const sessionToken = 'fixture_watch_snooze_bearer';
      const response = (body: unknown, status = 200): Response =>
        ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) }) as Response;
      let inboxReads = 0;
      let activePosts = 0;
      let maxActivePosts = 0;
      const posts: Array<{ url: string; authorization: string | undefined; body: unknown }> = [];
      let finishFirstPost!: (reply: Response) => void;
      const firstResponse = new Promise<Response>(resolve => {
        finishFirstPost = resolve;
      });
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const url = new URL(String(input));
        if (url.origin !== endpoint) throw new Error('Unexpected alerts endpoint');
        if (url.pathname === '/v1/auth/nonce') return response({ nonce: 'watch_snooze_nonce' });
        if (url.pathname === '/v1/auth/login') {
          return response({ accessToken: sessionToken, expiresIn: 24 * 60 * 60, profileId });
        }
        if (url.pathname === '/v1/inbox' && init?.method === 'GET') {
          inboxReads += 1;
          return response({ profileId, items: inboxReads === 1 ? [item] : [] });
        }
        if (url.pathname === '/v1/inbox/ack') return response({ ok: true });
        if (url.pathname === `/v1/rules/${ruleId}/snooze` && init?.method === 'POST') {
          const headers = init.headers as Record<string, string> | undefined;
          const body = JSON.parse(String(init.body)) as { expectedArmRevision?: number };
          posts.push({ url: url.href, authorization: headers?.authorization, body });
          activePosts += 1;
          maxActivePosts = Math.max(maxActivePosts, activePosts);
          try {
            return posts.length === 1
              ? await firstResponse
              : response({ ok: true, applied: body.expectedArmRevision === expectedArmRevision });
          } finally {
            activePosts -= 1;
          }
        }
        throw new Error('Unexpected alerts request');
      };
      mockGetAlertsPublicKey.mockResolvedValue('02fixture_watch_snooze_identity');
      mockSignAlertsLogin.mockResolvedValue('fixture_watch_snooze_signature');
      const expectedPost = (elapsedMs: number) => ({
        url: `${endpoint}/v1/rules/${ruleId}/snooze`,
        authorization: `Bearer ${sessionToken}`,
        body: {
          durationMs: ALERT_DEFAULT_SNOOZE_MS - elapsedMs,
          expectedArmRevision,
          snoozedUntil: tappedAt + ALERT_DEFAULT_SNOOZE_MS
        }
      });
      const inFlight: Promise<unknown>[] = [];
      try {
        await saveNotificationTarget({ ...target, notificationId: originalNotification });
        await handleExtensionNotificationButtonClick(originalNotification, 1);
        expect(useAlertsStore.getState().rulesByScope[scope] ?? []).toHaveLength(0);
        expect(useAlertsStore.getState().inboxByScope[scope] ?? []).toHaveLength(0);
        expect(posts).toEqual([]);

        clockMs = tappedAt + 2 * hourMs;
        inFlight.push(handleExtensionAlertsAlarm());
        await waitFor(() => {
          expect(inboxReads).toBe(1);
          expect(useAlertsStore.getState().inboxByScope[scope]).toEqual([
            expect.objectContaining({ id: eventId, ruleId, ruleArmRev: expectedArmRevision, createdAt: item.createdAt })
          ]);
        });
        expect(mockSignAlertsLogin).toHaveBeenCalledTimes(1);
        await waitFor(() => expect(posts).toEqual([expectedPost(2 * hourMs)]));

        await saveNotificationTarget({ ...target, notificationId: duplicateNotification });
        await handleExtensionNotificationButtonClick(duplicateNotification, 1);
        expect(mockNotifClear).toHaveBeenCalledWith(duplicateNotification);
        expect(activePosts).toBe(1);
        expect(posts).toEqual([expectedPost(2 * hourMs)]);

        // Resolve the request while its claim is still live.
        clockMs += 1_000;
        finishFirstPost(
          outcome === 'terminal'
            ? response({ ok: true, snoozedUntilMs: tappedAt + ALERT_DEFAULT_SNOOZE_MS, applied: false })
            : response({ error: 'service_unavailable' }, 503)
        );
        await Promise.all(inFlight);
        const intent = useAlertsStore.getState().osSnoozeIntents[eventId];
        expect(intent).toMatchObject({ eventId, tappedAt });
        expect(intent?.claimToken).toBeUndefined();
        expect(intent?.settled).toBe(outcome === 'terminal' ? true : undefined);

        clockMs = tappedAt + 5 * hourMs;
        await handleExtensionAlertsAlarm();
        const expected = [expectedPost(2 * hourMs)];
        if (outcome === 'retryable') expected.push(expectedPost(5 * hourMs));
        await waitFor(() => expect(posts).toEqual(expected));
        expect(maxActivePosts).toBe(1);
        expect(inboxReads).toBeGreaterThanOrEqual(2);

        await handleExtensionAlertsAlarm();
        await saveNotificationTarget({ ...target, notificationId: duplicateNotification });
        await handleExtensionNotificationButtonClick(duplicateNotification, 1);
        await handleExtensionAlertsAlarm();
        expect(posts).toEqual(expected);
      } finally {
        finishFirstPost(response({ error: 'service_unavailable' }, 503));
        await Promise.allSettled(inFlight);
        mockGetAlertsPublicKey.mockResolvedValue(null);
        mockSignAlertsLogin.mockResolvedValue(null);
        globalThis.fetch = originalFetch;
        sharedAlertsApiClient.clearSession();
        clock.mockRestore();
      }
    }
  );

  it('acknowledges a silent alert without displaying an OS notification', async () => {
    enableRemoteInbox(true);
    const item = { ...remoteInboxResponse.items[0]!, severity: 'silent' as const };
    const fetchSpy = jest.spyOn(sharedAlertsApiClient, 'fetchInbox').mockResolvedValueOnce({
      profileId: remoteInboxResponse.profileId,
      items: [item]
    });
    const ackSpy = jest.spyOn(sharedAlertsApiClient, 'ackInbox').mockResolvedValueOnce(true);

    try {
      await expect(handleExtensionAlertsAlarm()).resolves.toEqual({ fetched: 1 });
      const scope = buildAlertScopeKey('pk_poll_race', getEffectiveNetworkName());
      expect(useAlertsStore.getState().inboxByScope[scope]).toMatchObject([{ id: item.id }]);
      expect(ackSpy).toHaveBeenCalledWith(expect.any(Object), [item.id]);
      expect(mockNotifCreate).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      ackSpy.mockRestore();
    }
  });

  it('R5 application inbox extension poller continues behind an unstageable full page', async () => {
    enableRemoteInbox(true);
    const endpoint = 'https://alerts.example';
    const profileId = remoteInboxResponse.profileId;
    const deviceId = 'dev_poll_race';
    const scope = buildAlertScopeKey('pk_poll_race', getEffectiveNetworkName());
    const now = Date.now();
    const item = {
      ...remoteOrigin(),
      kind: 'price_target',
      category: 'prices',
      severity: 'silent',
      redactedTitle: 'Price alert',
      redactedBody: 'Open Wallet'
    };
    const ordinary = { ...item, id: 'evt_ordinary', createdAt: now - 200 };
    const blocked = Array.from({ length: 100 }, (_, index) => ({
      ...item,
      ...remoteOrigin('pk_unowned_remote'),
      id: `evt_unowned_${index}`,
      createdAt: now - index - 1
    }));
    const boundary = blocked[99]!;
    const older = { ...item, id: 'evt_older', createdAt: boundary.createdAt };
    const newest = { ...item, id: 'evt_newest', createdAt: now };
    const registrationId = 'reg_poll_race';
    const freshQuery = { deviceId, registrationId };
    const olderQuery = {
      deviceId,
      registrationId,
      beforeCreatedAt: String(boundary.createdAt),
      beforeEventId: boundary.id
    };
    const inboxRequests: Array<Record<string, string>> = [];
    const acknowledgements: Array<{ deviceId: string; ids: string[] }> = [];
    let freshItems = [ordinary];

    const response = (payload: unknown) =>
      ({ ok: true, status: 200, text: async () => JSON.stringify(payload) }) as Response;
    const fetchFixture: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.origin !== endpoint) throw new Error('Unexpected alerts endpoint');
      if (url.pathname === '/v1/auth/nonce') return response({ nonce: 'fixture_nonce' });
      if (url.pathname === '/v1/auth/login') {
        return response({ accessToken: 'fixture_token', expiresIn: 3600, profileId });
      }
      if (url.pathname === '/v1/inbox' && init?.method === 'GET') {
        const query = Object.fromEntries(url.searchParams);
        inboxRequests.push(query);
        const isOlderPage =
          query.beforeCreatedAt === olderQuery.beforeCreatedAt && query.beforeEventId === olderQuery.beforeEventId;
        return response({ profileId, items: isOlderPage ? [older] : freshItems });
      }
      if (url.pathname === '/v1/inbox/ack' && init?.method === 'POST') {
        acknowledgements.push(JSON.parse(String(init.body)));
        return response({ ok: true });
      }
      throw new Error('Unexpected alerts request');
    };
    const inboxIds = () => (useAlertsStore.getState().inboxByScope[scope] ?? []).map(entry => entry.id).sort();
    const acknowledgedIds = () => acknowledgements.flatMap(ack => ack.ids).sort();

    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchFixture;
    mockGetAlertsPublicKey.mockResolvedValueOnce('fixture_public_key');
    mockSignAlertsLogin.mockResolvedValueOnce('fixture_signature');
    const poll = handleExtensionAlertsAlarm;
    try {
      await poll();
      expect(inboxRequests).toEqual([freshQuery]);
      expect(inboxIds()).toEqual([ordinary.id]);
      expect(acknowledgements).toEqual([{ deviceId, registrationId, ids: [ordinary.id] }]);

      freshItems = blocked;
      await poll();
      expect(inboxRequests).toEqual([freshQuery, freshQuery]);
      expect(inboxIds()).toEqual([ordinary.id]);
      expect(acknowledgedIds()).toEqual([ordinary.id]);

      resetExtensionAlertsForTests();
      sharedAlertsApiClient.clearSession();
      useAlertsStore.getState().reset();
      useAlertsStore.setState({ hydrated: false });
      mockGetAlertsPublicKey.mockResolvedValueOnce('fixture_public_key');
      mockSignAlertsLogin.mockResolvedValueOnce('fixture_signature');

      freshItems = [newest, ...blocked.slice(0, 99)];
      await poll();
      expect(inboxIds()).toContain(newest.id);
      expect(inboxRequests.slice(2)).toEqual([freshQuery, olderQuery]);
      expect(inboxIds()).toEqual([newest.id, older.id, ordinary.id].sort());
      expect(acknowledgedIds()).toEqual([newest.id, older.id, ordinary.id].sort());
      expect(acknowledgements.map(ack => ack.deviceId)).toEqual(acknowledgements.map(() => deviceId));
    } finally {
      globalThis.fetch = originalFetch;
      sharedAlertsApiClient.clearSession();
    }
  });

  it('retries an encrypted inbox event and acknowledges only after decryption', async () => {
    enableRemoteInbox(true);
    const accountPublicKey = 'pk_poll_race';
    const network = getEffectiveNetworkName();
    const scope = buildAlertScopeKey(accountPublicKey, network);
    const rule = useAlertsStore.getState().addRule({
      accountPublicKey,
      network,
      kind: 'spot_price_target',
      category: 'prices',
      params: { symbol: 'BTC', direction: 'above', targetPrice: '100000', repeat: true }
    });
    const item = {
      ...remoteInboxResponse.items[0]!,
      id: 'evt_retry_decrypt',
      ruleId: rule.id,
      ruleArmRev: rule.armRevision,
      e2eeEnvelope: 'temporary_envelope',
      createdAt: Date.now()
    };
    const fetchInbox = jest.spyOn(sharedAlertsApiClient, 'fetchInbox').mockResolvedValue({
      profileId: remoteInboxResponse.profileId,
      items: [item]
    });
    const acknowledge = jest.spyOn(sharedAlertsApiClient, 'ackInbox').mockResolvedValue(true);
    const decrypt = mockDecryptRemote.getMockImplementation()!;
    mockDecryptRemote.mockResolvedValueOnce(null).mockResolvedValueOnce({
      detailedTitle: 'Market details',
      detailedBody: 'Threshold crossed',
      route: '/alerts'
    });
    try {
      await expect(handleExtensionAlertsAlarm()).resolves.toEqual({ fetched: 0 });
      expect(acknowledge).not.toHaveBeenCalled();
      expect(mockNotifCreate).not.toHaveBeenCalled();

      await expect(handleExtensionAlertsAlarm()).resolves.toEqual({ fetched: 1 });
      expect(useAlertsStore.getState().inboxByScope[scope]).toMatchObject([
        { id: item.id, detailedTitle: 'Market details', detailedBody: 'Threshold crossed' }
      ]);
      expect(acknowledge).toHaveBeenCalledTimes(1);
      expect(acknowledge).toHaveBeenCalledWith(expect.any(Object), [item.id]);
    } finally {
      mockDecryptRemote.mockReset().mockImplementation(decrypt);
      fetchInbox.mockRestore();
      acknowledge.mockRestore();
    }
  });

  it('acknowledges profile inbox rows only after storing their originating scopes', async () => {
    enableRemoteInbox(true);
    const owned = [
      { accountPublicKey: 'pk_poll_race', network: getEffectiveNetworkName() },
      { accountPublicKey: 'pk_other_poll', network: 'localnet' }
    ];
    const items = owned.map((origin, index) => {
      const rule = useAlertsStore.getState().addRule({
        ...origin,
        kind: 'spot_price_target',
        category: 'prices',
        params: { symbol: 'BTC', direction: 'above', targetPrice: '100000', repeat: true }
      });
      return {
        ...remoteInboxResponse.items[0]!,
        id: `evt_scope_${index}`,
        accountRef: undefined,
        originNetwork: index === 0 ? undefined : origin.network,
        createdAt: Date.now(),
        ruleId: rule.id,
        ruleArmRev: rule.armRevision
      };
    });
    const hashedOrigin = { accountPublicKey: 'pk_hash_poll', network: 'mainnet' };
    useAlertsStore.getState().addRule({
      ...hashedOrigin,
      kind: 'spot_price_target',
      category: 'prices',
      params: { symbol: 'ETH', direction: 'above', targetPrice: '4000', repeat: true }
    });
    const hashed = {
      ...remoteInboxResponse.items[0]!,
      id: 'evt_origin_hash',
      createdAt: Date.now(),
      originNetwork: hashedOrigin.network,
      accountRef: accountRefForPublicKey(hashedOrigin.accountPublicKey)
    };
    const unresolved = {
      ...remoteInboxResponse.items[0]!,
      id: 'evt_unresolved_legacy',
      ruleId: 'rule_missing_scope',
      accountRef: undefined,
      originNetwork: undefined,
      createdAt: Date.now()
    };
    const unbound = { ...unresolved, id: 'evt_unbound', ruleId: undefined };
    const fetchInbox = jest.spyOn(sharedAlertsApiClient, 'fetchInbox').mockResolvedValueOnce({
      profileId: remoteInboxResponse.profileId,
      items: [...items, hashed, unresolved, unbound]
    });
    const acknowledge = jest.spyOn(sharedAlertsApiClient, 'ackInbox').mockResolvedValue(true);

    try {
      await expect(handleExtensionAlertsAlarm()).resolves.toEqual({ fetched: 3 });
      for (const [index, origin] of owned.entries()) {
        const scope = buildAlertScopeKey(origin.accountPublicKey, origin.network);
        expect(useAlertsStore.getState().inboxByScope[scope]).toMatchObject([{ ...origin, id: items[index]!.id }]);
      }
      const hashedScope = buildAlertScopeKey(hashedOrigin.accountPublicKey, hashedOrigin.network);
      expect(useAlertsStore.getState().inboxByScope[hashedScope]).toMatchObject([{ ...hashedOrigin, id: hashed.id }]);
      const storedIds = Object.values(useAlertsStore.getState().inboxByScope)
        .flat()
        .map(item => item.id);
      expect(storedIds).not.toContain(unresolved.id);
      expect(storedIds).not.toContain(unbound.id);
      expect(acknowledge).toHaveBeenCalledWith(expect.any(Object), [...items.map(item => item.id), hashed.id]);
    } finally {
      fetchInbox.mockRestore();
      acknowledge.mockRestore();
    }
  });

  it('keeps an encrypted inbox item pending when the response has no authenticated profile', async () => {
    enableRemoteInbox(true);
    const item = { ...remoteInboxResponse.items[0]!, e2eeEnvelope: 'cipher_with_no_profile' };
    const profileSpy = jest.spyOn(sharedAlertsApiClient, 'getProfileId').mockReturnValue('unrelated_profile');
    const fetchSpy = jest.spyOn(sharedAlertsApiClient, 'fetchInbox').mockResolvedValueOnce({ items: [item] });
    const ackSpy = jest.spyOn(sharedAlertsApiClient, 'ackInbox').mockResolvedValueOnce(true);
    try {
      await expect(handleExtensionAlertsAlarm()).resolves.toEqual({ fetched: 0 });
      expect(mockDecryptRemote).not.toHaveBeenCalled();
      expect(ackSpy).not.toHaveBeenCalled();
      expect(Object.values(useAlertsStore.getState().inboxByScope).flat()).toEqual([]);
    } finally {
      profileSpy.mockRestore();
      fetchSpy.mockRestore();
      ackSpy.mockRestore();
    }
  });

  it('shares one inbox fetch and acknowledgement across overlapping alarms', async () => {
    enableRemoteInbox(true);
    let completeFetch!: (response: typeof remoteInboxResponse) => void;
    const pending = new Promise<typeof remoteInboxResponse>(resolve => {
      completeFetch = resolve;
    });
    const fetchSpy = jest.spyOn(sharedAlertsApiClient, 'fetchInbox').mockReturnValue(pending);
    const ackSpy = jest.spyOn(sharedAlertsApiClient, 'ackInbox').mockResolvedValue(true);

    try {
      const results = Promise.all([handleExtensionAlertsAlarm(), handleExtensionAlertsAlarm()]);
      completeFetch(remoteInboxResponse);
      await expect(results).resolves.toEqual([{ fetched: 1 }, { fetched: 1 }]);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(ackSpy).toHaveBeenCalledTimes(1);
      expect(mockNotifCreate).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
      ackSpy.mockRestore();
    }
  });

  it('keeps an actionable memory target after the platform read and write reject', async () => {
    const target = {
      notificationId: 'miden-alert-storage-failure',
      route: '/markets',
      alertId: 'memory-alert',
      network: 'testnet' as const,
      createdAt: 1
    };
    mockReadStorage.mockImplementationOnce(readStorage).mockRejectedValueOnce(new Error('Storage read failed'));
    mockWriteStorage.mockRejectedValueOnce(new Error('Storage write failed'));

    await saveNotificationTarget(target);

    expect(mockReadStorage).toHaveBeenCalledWith([ALERTS_EXTENSION_POLLER_STATE_KEY]);
    expect(mockWriteStorage).toHaveBeenCalledWith({ [ALERTS_EXTENSION_POLLER_STATE_KEY]: { targets: [target] } });
    expect(mockStorage.has(ALERTS_EXTENSION_POLLER_STATE_KEY)).toBe(false);
    expect(getSyncMemoryNotificationTarget(target.notificationId)).toEqual(target);
  });

  it('discards an inbox response from the previous service URL', async () => {
    enableRemoteInbox(true);
    const initial = getBridgeConfigSnapshot();
    const registration = { registeredEndpoint: 'https://alerts.example' };
    useAlertsStore.getState().setRemoteSyncState({ registrationId: 'reg_poll_race', ...registration });
    const fetchInbox = jest.spyOn(sharedAlertsApiClient, 'fetchInbox').mockImplementationOnce(async () => {
      jest.mocked(getBridgeConfigSnapshot).mockReturnValue({
        ...initial,
        config: {
          ...initial.config!,
          alerts: { ...initial.config!.alerts!, serviceUrl: 'https://replacement-alerts.example' }
        }
      });
      return remoteInboxResponse;
    });
    const acknowledge = jest.spyOn(sharedAlertsApiClient, 'ackInbox').mockResolvedValue(true);

    try {
      const result = await handleExtensionAlertsAlarm();
      expect(fetchInbox).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ fetched: 0 });
      expect(Object.values(useAlertsStore.getState().inboxByScope).flat()).toEqual([]);
      expect(mockNotifCreate).not.toHaveBeenCalled();
      expect(acknowledge).not.toHaveBeenCalled();
    } finally {
      jest.mocked(getBridgeConfigSnapshot).mockReturnValue(initial);
      fetchInbox.mockRestore();
      acknowledge.mockRestore();
    }
  });

  it('checks the loans at each alarm, also with no registration at the alerts server', async () => {
    await expect(handleExtensionAlertsAlarm()).resolves.toEqual({ fetched: 0 });
    expect(mockCheckBorrowLoans).toHaveBeenCalledTimes(1);
  });

  it('prevents the registered extension poller from fetching after opt-out', async () => {
    enableRemoteInbox(true);
    const fetchInbox = jest.spyOn(sharedAlertsApiClient, 'fetchInbox').mockResolvedValue({
      profileId: remoteInboxResponse.profileId,
      items: []
    });
    try {
      expect(EXTENSION_ALERTS_ALARM_NAME).toBe('miden-alerts-poll');
      await expect(handleExtensionAlertsAlarm()).resolves.toEqual({ fetched: 0 });
      expect(fetchInbox).toHaveBeenCalledTimes(1);

      useAlertsStore.getState().setPreferences({ remotePushOptIn: false });
      await expect(handleExtensionAlertsAlarm()).resolves.toEqual({ fetched: 0 });
      expect(fetchInbox).toHaveBeenCalledTimes(1);
    } finally {
      fetchInbox.mockRestore();
    }
  });

  it.each([
    { transition: 'invalidated', registration: { profileRegistered: false, registrationId: undefined } },
    { transition: 'replaced for the same device', registration: { registrationId: 'reg_replacement' } }
  ])('discards the inbox response when registration is $transition during fetch', async ({ registration }) => {
    enableRemoteInbox(true);
    const fetchSpy = jest.spyOn(sharedAlertsApiClient, 'fetchInbox').mockImplementationOnce(async () => {
      await Promise.resolve();
      useAlertsStore.getState().setRemoteSyncState(registration);
      return remoteInboxResponse;
    });
    const ackSpy = jest.spyOn(sharedAlertsApiClient, 'ackInbox').mockResolvedValueOnce(true);

    try {
      const { fetched } = await handleExtensionAlertsAlarm();
      const inbox = Object.values(useAlertsStore.getState().inboxByScope).flat();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect({
        fetched,
        inbox,
        notifications: mockNotifCreate.mock.calls.length,
        acks: ackSpy.mock.calls.length
      }).toEqual({
        fetched: 0,
        inbox: [],
        notifications: 0,
        acks: 0
      });
    } finally {
      ackSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  });

  it('suppresses Chrome notification creation when consent is revoked during target storage', async () => {
    enableRemoteInbox(true);
    const fetchSpy = jest.spyOn(sharedAlertsApiClient, 'fetchInbox').mockResolvedValueOnce(remoteInboxResponse);
    const ackSpy = jest.spyOn(sharedAlertsApiClient, 'ackInbox').mockResolvedValueOnce(true);
    const originalWrite = mockWriteStorage.getMockImplementation();
    let revokedDuringTargetWrite = false;
    mockWriteStorage.mockImplementation(async items => {
      if (ALERTS_EXTENSION_POLLER_STATE_KEY in items && !revokedDuringTargetWrite) {
        await Promise.resolve();
        revokedDuringTargetWrite = true;
        useAlertsStore.getState().setPreferences({ remotePushOptIn: false });
      }
      await originalWrite?.(items);
    });

    try {
      await handleExtensionAlertsAlarm();
      expect(revokedDuringTargetWrite).toBe(true);
      expect(useAlertsStore.getState().preferences.remotePushOptIn).toBe(false);
      expect(ackSpy).not.toHaveBeenCalled();
      expect(mockNotifCreate).not.toHaveBeenCalled();
    } finally {
      if (originalWrite) mockWriteStorage.mockImplementation(originalWrite);
      ackSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  });

  it.each(['write', 'readback'] as const)(
    'shows the first OS notification after a durable inbox %s retry',
    async failedOperation => {
      enableRemoteInbox(true);
      const item = remoteInboxResponse.items[0]!;
      const fetchSpy = jest.spyOn(sharedAlertsApiClient, 'fetchInbox').mockResolvedValue(remoteInboxResponse);
      const ackSpy = jest.spyOn(sharedAlertsApiClient, 'ackInbox').mockResolvedValue(true);
      const originalWrite = mockWriteStorage.getMockImplementation()!;
      const originalRead = mockReadStorage.getMockImplementation()!;
      let rejectOperation = true;
      let wroteInboxRow = false;
      let rejectedOperations = 0;
      mockWriteStorage.mockImplementation(async items => {
        const candidate = items[ALERTS_STORE_STORAGE_KEY] as
          | { inboxByScope?: Record<string, Array<{ id: string }>> }
          | undefined;
        const writesInboxRow = Object.values(candidate?.inboxByScope ?? {}).some(inbox =>
          inbox.some(row => row.id === item.id)
        );
        if (rejectOperation && writesInboxRow && failedOperation === 'write') {
          rejectedOperations += 1;
          throw new Error('Alerts inbox write refused');
        }
        await originalWrite(items);
        wroteInboxRow ||= writesInboxRow;
      });
      mockReadStorage.mockImplementation(async keys => {
        if (
          rejectOperation &&
          wroteInboxRow &&
          failedOperation === 'readback' &&
          keys.includes(ALERTS_STORE_STORAGE_KEY)
        ) {
          rejectedOperations += 1;
          throw new Error('Alerts inbox readback refused');
        }
        return originalRead(keys);
      });

      try {
        await expect(handleExtensionAlertsAlarm()).resolves.toEqual({ fetched: 0 });
        expect(rejectedOperations).toBeGreaterThan(0);
        expect(ackSpy).not.toHaveBeenCalled();
        expect(mockNotifCreate).not.toHaveBeenCalled();

        rejectOperation = false;
        await expect(handleExtensionAlertsAlarm()).resolves.toEqual({ fetched: 1 });
        expect(ackSpy).toHaveBeenCalledTimes(1);
        expect(ackSpy).toHaveBeenLastCalledWith(expect.anything(), [item.id]);
        expect(mockNotifCreate).toHaveBeenCalledTimes(1);
      } finally {
        mockWriteStorage.mockImplementation(originalWrite);
        mockReadStorage.mockImplementation(originalRead);
        ackSpy.mockRestore();
        fetchSpy.mockRestore();
      }
    }
  );

  it('acknowledges a durably stored inbox redelivery without showing the notification again', async () => {
    enableRemoteInbox(true);
    const fetchSpy = jest
      .spyOn(sharedAlertsApiClient, 'fetchInbox')
      .mockResolvedValueOnce(remoteInboxResponse)
      .mockResolvedValueOnce(remoteInboxResponse);
    const ackSpy = jest
      .spyOn(sharedAlertsApiClient, 'ackInbox')
      .mockRejectedValueOnce(new Error('Inbox acknowledgement unavailable'))
      .mockResolvedValueOnce(true);

    try {
      await handleExtensionAlertsAlarm();
      const saved = mockStorage.get(ALERTS_STORE_STORAGE_KEY) as {
        inboxByScope: Record<string, Array<{ id: string }>>;
      };
      const ids = remoteInboxResponse.items.map(item => item.id);
      expect(
        Object.values(saved.inboxByScope)
          .flat()
          .map(item => item.id)
      ).toEqual(ids);
      expect(ackSpy).toHaveBeenCalledTimes(1);
      expect(mockNotifCreate).toHaveBeenCalledTimes(1);

      await handleExtensionAlertsAlarm();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(ackSpy).toHaveBeenCalledTimes(2);
      expect(ackSpy).toHaveBeenLastCalledWith(expect.anything(), ids);
      expect(mockNotifCreate).toHaveBeenCalledTimes(1);
    } finally {
      ackSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  });

  it('discards a fetched inbox alert when consent is revoked during envelope decryption', async () => {
    enableRemoteInbox();
    const fetchSpy = jest.spyOn(sharedAlertsApiClient, 'fetchInbox').mockResolvedValueOnce({
      profileId: 'profile_poll_race',
      items: [
        {
          id: 'evt_opt_out_race',
          ...remoteOrigin(),
          kind: 'price_target',
          category: 'prices',
          severity: 'normal',
          redactedTitle: 'Bread Alert',
          redactedBody: 'Open Bread',
          e2eeEnvelope: 'encrypted_opt_out_alert'
        }
      ]
    });
    const ackSpy = jest.spyOn(sharedAlertsApiClient, 'ackInbox').mockResolvedValueOnce(true);
    mockDecryptRemote.mockImplementationOnce(async () => {
      await Promise.resolve();
      useAlertsStore.getState().setPreferences({ remotePushOptIn: false });
      return { detailedTitle: 'Decrypted alert', detailedBody: 'Price crossed target', route: '/alerts' };
    });

    try {
      const result = await handleExtensionAlertsAlarm();
      const alerts = useAlertsStore.getState();
      expect(mockDecryptRemote).toHaveBeenCalledWith('encrypted_opt_out_alert', {
        eventId: 'evt_opt_out_race',
        profileId: 'profile_poll_race',
        deviceId: 'dev_poll_race'
      });
      expect(alerts.preferences.remotePushOptIn).toBe(false);
      expect({
        fetched: result.fetched,
        inboxIds: Object.values(alerts.inboxByScope)
          .flat()
          .map(item => item.id),
        notifications: mockNotifCreate.mock.calls.length,
        acknowledgements: ackSpy.mock.calls.length
      }).toEqual({ fetched: 0, inboxIds: [], notifications: 0, acknowledgements: 0 });
    } finally {
      ackSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  });

  it('leaves an inbox event unacknowledged when its durable storage write fails', async () => {
    enableRemoteInbox();
    const fetchSpy = jest.spyOn(sharedAlertsApiClient, 'fetchInbox').mockResolvedValueOnce({
      profileId: 'profile_poll_race',
      items: [
        {
          id: 'evt_unpersisted_alert',
          ...remoteOrigin(),
          kind: 'price_target',
          category: 'prices',
          severity: 'normal',
          redactedTitle: 'Bread Alert',
          redactedBody: 'Open Bread'
        }
      ]
    });
    const ackSpy = jest.spyOn(sharedAlertsApiClient, 'ackInbox').mockResolvedValueOnce(true);
    const originalWrite = mockWriteStorage.getMockImplementation();
    mockWriteStorage.mockImplementation(async items => {
      if (ALERTS_STORE_STORAGE_KEY in items) throw new Error('Inbox storage unavailable');
      await originalWrite?.(items);
    });

    try {
      await handleExtensionAlertsAlarm();
      expect(mockWriteStorage).toHaveBeenCalledWith(
        expect.objectContaining({ [ALERTS_STORE_STORAGE_KEY]: expect.anything() })
      );
      expect(mockStorage.has(ALERTS_STORE_STORAGE_KEY)).toBe(false);
      expect(ackSpy).not.toHaveBeenCalled();
    } finally {
      if (originalWrite) mockWriteStorage.mockImplementation(originalWrite);
      ackSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  });

  it('creates Chrome rich notifications with Primary + Snooze 24h buttons, sets badge, and resolves click/snooze', async () => {
    updateExtensionToolbarBadge(5, true);
    expect(mockBadgeText).toHaveBeenCalledWith({ text: '5' });
    expect(mockBadgeColor).toHaveBeenCalledWith({ color: '#DC2626' });

    const scope = buildAlertScopeKey('pk_1', 'mainnet');
    const rule = useAlertsStore.getState().addRule({
      id: 'ext_rule_1',
      kind: 'perps_margin_health',
      category: 'perps',
      network: 'mainnet',
      accountPublicKey: 'pk_1',
      params: { burnerAddress: '0x1111111111111111111111111111111111111111' }
    });
    expect(rule.id).toBe('ext_rule_1');

    const marginNotification = {
      notificationId: 400_123,
      title: 'Urgent position alert',
      body: 'Review margin.',
      route: '/perps/position/BTC?action=add-margin',
      category: 'perps',
      severity: 'urgent',
      channelId: 'miden_perps_urgent',
      primaryAction: {
        id: 'add_margin',
        labelKey: 'alertsActionAddMargin',
        fallbackLabel: 'Add Margin',
        route: '/perps/position/BTC?action=add-margin'
      },
      alertId: 'alrt_ext_1',
      accountPublicKey: 'pk_1',
      network: 'mainnet',
      silent: false
    } satisfies Parameters<typeof showExtensionRichAlertNotification>[0];
    const notifId = await showExtensionRichAlertNotification(marginNotification);
    expect(notifId).toBe('miden-alert-alrt_ext_1');
    expect(mockNotifCreate).toHaveBeenCalledWith(
      notifId,
      expect.objectContaining({ buttons: [{ title: 'Add Margin' }, { title: 'Snooze 24h' }] }),
      expect.any(Function)
    );

    const route = '/perps/position/BTC?action=add-margin&alertId=alrt_ext_1';
    expect(await resolveExtensionAlertClickRoute(notifId!)).toBe(route);

    const marginButtonId = await showExtensionRichAlertNotification(marginNotification);
    expect(await handleExtensionNotificationButtonClick(marginButtonId!, 0)).toBe(route);
    expect(await consumePendingAlertDeepLink()).toMatchObject({
      route,
      accountPublicKey: 'pk_1',
      alertId: 'alrt_ext_1'
    });

    // Re-create to verify buttonIndex 0 opens primary action & buttonIndex 1 snoozes without opening tab
    const id2 = await showExtensionRichAlertNotification({
      notificationId: 400_124,
      title: 'Bread Alert',
      body: 'Price triggered.',
      route: '/markets/spot',
      category: 'prices',
      severity: 'normal',
      channelId: 'miden_price_alerts',
      primaryAction: {
        id: 'trade',
        labelKey: 'alertsActionTrade',
        fallbackLabel: 'Trade',
        route: '/token-detail/MIDEN?action=trade'
      },
      alertId: 'alrt_ext_2',
      accountPublicKey: 'pk_1',
      network: 'mainnet',
      silent: false
    });
    expect(await handleExtensionNotificationButtonClick(id2!, 0)).toBe('/token-detail/MIDEN?action=trade');

    const id3 = await showExtensionRichAlertNotification({
      notificationId: 400_125,
      title: 'Bread Alert',
      body: 'Price triggered.',
      route: '/markets/spot',
      category: 'prices',
      severity: 'normal',
      channelId: 'miden_price_alerts',
      alertId: 'alrt_ext_3',
      ruleId: 'ext_rule_1',
      accountPublicKey: 'pk_1',
      network: 'mainnet',
      silent: false
    });
    useAlertsStore.getState().recordInboxItem(scope, {
      id: 'alrt_ext_3',
      notificationId: 400_125,
      dedupKey: 'fixture-snooze-matching-event',
      ruleId: 'ext_rule_1',
      kind: 'price_target',
      category: 'prices',
      severity: 'normal',
      accountPublicKey: 'pk_1',
      network: 'mainnet',
      redactedTitle: 'Bread',
      redactedBody: 'Open Bread',
      detailedTitle: 'Price triggered',
      detailedBody: 'Review the alert',
      route: '/markets/spot',
      createdAt: Date.now()
    });
    expect(await handleExtensionNotificationButtonClick(id3!, 1)).toBeNull();
    const snoozedRule = useAlertsStore.getState().rulesByScope[scope]?.find(r => r.id === 'ext_rule_1');
    expect((snoozedRule?.snoozedUntilMs ?? 0) > Date.now()).toBe(true);
  });

  it('preserves prior persisted targets across SW eviction, falls back on lastError, and avoids double inbox recording', async () => {
    await saveNotificationTarget({
      notificationId: 'miden-alert-old',
      route: '/alerts',
      alertId: 'old_1',
      network: 'mainnet',
      createdAt: 100
    });
    // Simulate SW eviction clearing in-memory map before a new target is saved
    resetExtensionAlertsForTests();
    await saveNotificationTarget({
      notificationId: 'miden-alert-new',
      route: '/markets',
      alertId: 'new_1',
      network: 'mainnet',
      createdAt: 200
    });
    const persisted = mockStorage.get(ALERTS_EXTENSION_POLLER_STATE_KEY) as {
      targets: Array<{ notificationId: string }>;
    };
    expect(persisted.targets.map(t => t.notificationId)).toEqual(['miden-alert-old', 'miden-alert-new']);

    // Simulate Chrome runtime.lastError on rich notification fallback to minimal options
    let callIdx = 0;
    (globalThis as any).chrome.runtime = { lastError: null };
    mockNotifCreate.mockImplementation((_id: string, _opts: unknown, cb: () => void) => {
      callIdx += 1;
      (globalThis as any).chrome.runtime.lastError = callIdx === 1 ? { message: 'buttons unsupported' } : null;
      cb();
    });
    await showExtensionRichAlertNotification({
      notificationId: 400_126,
      title: 'Fallback test',
      body: 'Triggers minimal retry',
      route: '/alerts',
      category: 'prices',
      severity: 'normal',
      channelId: 'miden_price_alerts',
      alertId: 'alrt_fb',
      network: 'mainnet',
      silent: false
    });
    expect(mockNotifCreate).toHaveBeenCalledTimes(2);
    (globalThis as any).chrome.runtime.lastError = null;

    // Remote poll should record each alert ONCE into inboxByScope (not double-recorded)
    useAlertsStore.getState().setPreferences({ remotePushOptIn: true, enabled: true });
    useAlertsStore.getState().setRemoteSyncState({
      profileRegistered: true,
      deviceId: 'dev_ext',
      registeredAccountPublicKey: 'pk_poll_race',
      registeredEndpoint: 'https://alerts.example'
    });
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue({
      status: 'ready',
      network: 'testnet',
      lastFetch: null,
      derived: null,
      config: {
        features: { alertsPush: true },
        alerts: { serviceUrl: 'https://alerts.example', platforms: { extension: true } }
      }
    } as any);
    const fetchSpy = jest.spyOn(sharedAlertsApiClient, 'fetchInbox').mockResolvedValueOnce({
      profileId: 'prof_1',
      items: [
        {
          id: 'rem_single_1',
          ...remoteOrigin(),
          kind: 'price_target',
          category: 'prices',
          severity: 'normal',
          redactedTitle: 'Bread alert',
          redactedBody: 'Open Bread to view update.',
          detailedTitle: 'BTC crossed threshold',
          detailedBody: 'Price crossed target',
          route: '/token-detail/BTC?action=trade'
        }
      ]
    });
    const ackSpy = jest.spyOn(sharedAlertsApiClient, 'ackInbox').mockResolvedValueOnce(true);
    const pollResult = await handleExtensionAlertsAlarm();
    expect(pollResult).toEqual({ fetched: 1 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(ackSpy).toHaveBeenCalledTimes(1);
    const totalInboxItems = Object.values(useAlertsStore.getState().inboxByScope).flat();
    expect(
      totalInboxItems.filter(i => i.id.includes('rem_single_1') || i.dedupKey.includes('rem_single_1'))
    ).toHaveLength(1);
  });

  it('redacts a browser fallback when privacy becomes private while the first post fails', async () => {
    useAlertsStore.getState().setPreferences({ enabled: true, privacyMode: 'rich' });
    registerExtensionAlertsBridge();
    mockNotifCreate.mockImplementationOnce(() => {
      useAlertsStore.getState().setPreferences({ privacyMode: 'private' });
      throw new Error('initial notification failed');
    });

    await dispatchAlertEvent({
      entityKey: 'extension-privacy',
      dedupKey: 'extension-privacy',
      kind: 'price_target',
      category: 'prices',
      severity: 'normal',
      network: getEffectiveNetworkName(),
      redactedTitle: 'Price alert',
      redactedBody: 'Open Bread',
      detailedTitle: 'MIDEN crossed the threshold',
      detailedBody: 'The public market price moved.',
      route: '/alerts',
      isPublicMarketAlert: true
    });

    expect(mockNotifCreate).toHaveBeenCalledTimes(2);
    expect(mockNotifCreate.mock.calls[0]?.[1]).toMatchObject({ title: 'MIDEN crossed the threshold' });
    expect(mockNotifCreate.mock.calls[1]?.[1]).toMatchObject({ title: 'Price alert', message: 'Open Bread' });
  });

  it('covers browserAction/99+ badge, browser.notifications fallback, setupPoller, missing targets, and alarm E2EE/errors', async () => {
    const setTextColor = jest.fn();
    (globalThis as any).chrome.action = {
      setBadgeText: mockBadgeText,
      setBadgeBackgroundColor: mockBadgeColor,
      setBadgeTextColor: setTextColor
    };
    updateExtensionToolbarBadge(150, false);
    expect(mockBadgeText).toHaveBeenCalledWith({ text: '99+' });
    expect(mockBadgeColor).toHaveBeenCalledWith({ color: '#F59E0B' });
    expect(setTextColor).toHaveBeenCalledWith({ color: '#FFFFFF' });

    updateExtensionToolbarBadge(0, false);
    expect(mockBadgeText).toHaveBeenCalledWith({ text: '' });

    // browserAction fallback + catch
    (globalThis as any).chrome = {
      browserAction: {
        setBadgeText: () => {
          throw new Error('bad badge');
        }
      }
    };
    expect(() => updateExtensionToolbarBadge(3, false)).not.toThrow();

    // Missing chrome -> browser.notifications create + setupExtensionAlertsPoller
    delete (globalThis as any).chrome;
    const browserPoly = jest.requireMock('webextension-polyfill').default;
    browserPoly.notifications.create = jest.fn(async () => 'created_id');
    useAlertsStore.setState({ hydrated: false });
    await setupExtensionAlertsPoller();
    await syncExtensionBadgeFromStore();
    expect(browserPoly.alarms.create).toHaveBeenCalledWith(EXTENSION_ALERTS_ALARM_NAME, { periodInMinutes: 1 });

    // Trigger both failures (rich + minimal) inside showExtensionRichAlertNotification
    browserPoly.notifications.create.mockRejectedValue(new Error('notif denied'));
    const nid = await showExtensionRichAlertNotification({
      notificationId: 99,
      title: 'T',
      body: 'B',
      route: '/alerts',
      category: 'wallet',
      severity: 'normal',
      channelId: 'miden_notes',
      alertId: 'a_fail',
      network: 'testnet',
      silent: false
    });
    expect(nid).toBe('miden-alert-a_fail');
    expect(getSyncMemoryNotificationTarget(nid!)).not.toBeNull();

    // Missing target resolveClick & handleButtonClick
    expect(await resolveExtensionAlertClickRoute('nonexistent')).toBe('/alerts');
    expect(await handleExtensionNotificationButtonClick('nonexistent', 0)).toBeNull();

    // Lookup ruleId via inbox item on snooze button without ruleId on target
    const scope = buildAlertScopeKey('pk_1', 'testnet');
    const rule = useAlertsStore.getState().addRule({
      kind: 'spot_price_target',
      category: 'prices',
      network: 'testnet',
      accountPublicKey: 'pk_1',
      params: { symbol: 'BTC', direction: 'above', targetPrice: '100000' }
    });
    useAlertsStore.getState().recordInboxItem(scope, {
      id: 'in_lookup',
      notificationId: 77,
      dedupKey: 'dl',
      ruleId: rule.id,
      kind: 'price_target',
      category: 'prices',
      severity: 'normal',
      network: 'testnet',
      accountPublicKey: 'pk_1',
      redactedTitle: 'R',
      redactedBody: 'RB',
      detailedTitle: 'DT',
      detailedBody: 'DB',
      route: '/markets',
      createdAt: 100
    });
    await saveNotificationTarget({
      notificationId: 'miden-alert-lookup',
      route: '/markets',
      alertId: 'in_lookup',
      accountPublicKey: 'pk_1',
      network: 'testnet',
      createdAt: 100
    });
    expect(await handleExtensionNotificationButtonClick('miden-alert-lookup', 1)).toBeNull();

    // Handle alarm with encrypted envelope + error catch
    useAlertsStore.getState().setPreferences({ remotePushOptIn: true, enabled: true });
    useAlertsStore.getState().setRemoteSyncState({
      profileRegistered: true,
      deviceId: 'dev_ext',
      registeredAccountPublicKey: 'pk_1',
      registeredEndpoint: 'https://alerts.example'
    });
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue({
      status: 'ready',
      network: 'testnet',
      lastFetch: null,
      derived: null,
      config: {
        features: { alertsPush: true },
        alerts: { serviceUrl: 'https://alerts.example', platforms: { extension: true } }
      }
    } as any);
    mockDecryptRemote.mockResolvedValueOnce({ detailedTitle: 'Decrypted', detailedBody: 'Body', route: '/perps' });
    jest.spyOn(sharedAlertsApiClient, 'fetchInbox').mockResolvedValueOnce({
      profileId: 'prof_1',
      items: [
        {
          id: 'rem_enc_1',
          ...remoteOrigin('pk_1'),
          kind: 'perps_fill',
          category: 'perps',
          severity: 'normal',
          redactedTitle: 'Bread',
          redactedBody: 'Order',
          e2eeEnvelope: 'env_b64'
        }
      ]
    });
    jest.spyOn(sharedAlertsApiClient, 'ackInbox').mockResolvedValueOnce(true);
    expect(await handleExtensionAlertsAlarm()).toEqual({ fetched: 1 });
    expect(mockDecryptRemote).toHaveBeenCalled();

    jest.spyOn(sharedAlertsApiClient, 'fetchInbox').mockRejectedValueOnce(new Error('offline'));
    expect(await handleExtensionAlertsAlarm()).toEqual({ fetched: 0 });

    // Additional branches: notificationId fallback without alertId, button 0 without primaryActionRoute,
    // Firefox button omission, unhydrated resolve/button click, empty fetchInbox, and alarms error catch
    const prevTarget = process.env.TARGET_BROWSER;
    process.env.TARGET_BROWSER = 'firefox';
    try {
      const noAlertIdNotif = await showExtensionRichAlertNotification({
        notificationId: 777,
        title: 'Firefox T',
        body: 'B',
        route: '/swap',
        category: 'prices',
        severity: 'normal',
        channelId: 'miden_price_alerts',
        alertId: '',
        network: 'testnet',
        silent: false
      });
      expect(noAlertIdNotif).toBe('miden-alert-777');
      useAlertsStore.setState({ hydrated: false });
      expect(await resolveExtensionAlertClickRoute(noAlertIdNotif!)).toBe('/swap');

      await saveNotificationTarget({
        notificationId: 'miden-alert-no-prim',
        route: '/markets',
        network: 'testnet',
        createdAt: 200
      });
      useAlertsStore.setState({ hydrated: false });
      expect(await handleExtensionNotificationButtonClick('miden-alert-no-prim', 0)).toBe('/markets');
    } finally {
      if (prevTarget === undefined) delete process.env.TARGET_BROWSER;
      else process.env.TARGET_BROWSER = prevTarget;
    }

    jest.spyOn(sharedAlertsApiClient, 'fetchInbox').mockResolvedValueOnce({ items: [], profileId: 'p1' });
    expect(await handleExtensionAlertsAlarm()).toEqual({ fetched: 0 });

    browserPoly.alarms.get.mockRejectedValueOnce(new Error('alarms blocked'));
    await expect(setupExtensionAlertsPoller()).resolves.toBeUndefined();

    // Additional poller branches: missing memory target, chrome lastError empty message,
    // missing browser.runtime.getURL / browser.notifications.create, clear() error,
    // and fetchInbox omitting profileId when already hydrated
    expect(getSyncMemoryNotificationTarget('nonexistent_mem_id')).toBeNull();

    const origGetURL = browserPoly.runtime.getURL;
    const origCreate = browserPoly.notifications.create;
    const origClear = browserPoly.notifications.clear;

    browserPoly.runtime.getURL = undefined;
    browserPoly.notifications.create = undefined;
    (globalThis as any).chrome = {
      runtime: { lastError: { message: '' } },
      notifications: { create: (_id: string, _opts: unknown, cb: () => void) => cb() }
    };
    await showExtensionRichAlertNotification({
      notificationId: 888,
      title: 'Err',
      body: 'B',
      route: '/alerts',
      category: 'prices',
      severity: 'normal',
      channelId: 'miden_price_alerts',
      alertId: 'a_err',
      network: 'testnet',
      silent: false
    });
    delete (globalThis as any).chrome;

    browserPoly.notifications.clear = jest.fn(async () => {
      throw new Error('clear fail');
    });
    await saveNotificationTarget({
      notificationId: 'miden-alert-clear-err',
      route: '/markets',
      alertId: 'in_lookup',
      network: 'testnet',
      createdAt: 300
    });
    await expect(handleExtensionNotificationButtonClick('miden-alert-clear-err', 0)).resolves.toBe('/markets');

    useAlertsStore.setState({ hydrated: true });
    jest.spyOn(sharedAlertsApiClient, 'fetchInbox').mockResolvedValueOnce({
      items: [
        {
          id: 'rem_no_prof',
          ...remoteOrigin('pk_1'),
          kind: 'perps_fill',
          category: 'perps',
          severity: 'normal',
          redactedTitle: 'Bread',
          redactedBody: 'Order'
        }
      ]
    });
    jest.spyOn(sharedAlertsApiClient, 'ackInbox').mockResolvedValueOnce(true);
    expect(await handleExtensionAlertsAlarm()).toEqual({ fetched: 1 });

    browserPoly.runtime.getURL = origGetURL;
    browserPoly.notifications.create = origCreate;
    browserPoly.notifications.clear = origClear;
  });

  it('resolves toolbar badge across network scopes when remotePushOptIn is false and honors explicit active account switch', async () => {
    const { getEffectiveNetworkName } = jest.requireActual('lib/miden-chain/effective-endpoints') as {
      getEffectiveNetworkName: () => string;
    };
    const net = getEffectiveNetworkName();
    const otherNet = net === 'testnet' ? 'mainnet' : 'testnet';

    useAlertsStore.setState({
      hydrated: true,
      preferences: { ...useAlertsStore.getState().preferences, remotePushOptIn: false },
      remoteSyncState: { profileRegistered: false },
      inboxByScope: {
        [buildAlertScopeKey('pk_local', net)]: [
          {
            id: 'loc_1',
            notificationId: 1,
            dedupKey: 'k1',
            kind: 'price_target',
            category: 'prices',
            severity: 'urgent',
            network: net,
            redactedTitle: 'T1',
            redactedBody: 'B1',
            detailedTitle: 'T1',
            detailedBody: 'B1',
            route: '/alerts',
            createdAt: 10
          },
          {
            id: 'loc_2',
            notificationId: 2,
            dedupKey: 'k2',
            kind: 'price_target',
            category: 'prices',
            severity: 'normal',
            network: net,
            redactedTitle: 'T2',
            redactedBody: 'B2',
            detailedTitle: 'T2',
            detailedBody: 'B2',
            route: '/alerts',
            createdAt: 20
          }
        ],
        [buildAlertScopeKey('pk_local', otherNet)]: [
          {
            id: 'other_net_1',
            notificationId: 3,
            dedupKey: 'k3',
            kind: 'price_target',
            category: 'prices',
            severity: 'normal',
            network: otherNet,
            redactedTitle: 'O1',
            redactedBody: 'O1',
            detailedTitle: 'O1',
            detailedBody: 'O1',
            route: '/alerts',
            createdAt: 30
          }
        ]
      }
    });

    await (syncExtensionBadgeFromStore as (accountPublicKey?: string) => Promise<void>)();
    expect(mockBadgeText).toHaveBeenLastCalledWith({ text: '2' });
    expect(mockBadgeColor).toHaveBeenLastCalledWith({ color: '#DC2626' });

    // Switching active account to pk_clean clears badge even when stale registeredAccountPublicKey holds pk_local;
    // and remotePushOptIn=false ignores stale registeredAccountPublicKey so pk_local unread count still surfaces
    useAlertsStore.setState({
      remoteSyncState: { profileRegistered: true, registeredAccountPublicKey: 'pk_local' }
    });
    await (syncExtensionBadgeFromStore as (accountPublicKey?: string) => Promise<void>)('pk_clean');
    expect(mockBadgeText).toHaveBeenLastCalledWith({ text: '' });

    useAlertsStore.setState({
      preferences: { ...useAlertsStore.getState().preferences, remotePushOptIn: false },
      remoteSyncState: { profileRegistered: false, registeredAccountPublicKey: 'pk_stale_empty' }
    });
    await (syncExtensionBadgeFromStore as (accountPublicKey?: string) => Promise<void>)();
    expect(mockBadgeText).toHaveBeenLastCalledWith({ text: '2' });
  });

  it('authenticates and decrypts E2EE inbox alerts in handleExtensionAlertsAlarm via direct Actions without IntercomClient', async () => {
    sharedAlertsApiClient.clearSession();
    useAlertsStore.setState({ hydrated: true });
    useAlertsStore.getState().setPreferences({ enabled: true, remotePushOptIn: true });
    useAlertsStore.getState().setRemoteSyncState({
      profileRegistered: true,
      deviceId: 'dev_bg_direct_1',
      registeredAccountPublicKey: 'pk_bg_1',
      registeredEndpoint: 'https://alerts.example'
    });
    mockStorage.set('wallet_alerts_device_id:v1', 'dev_bg_direct_1');
    jest.mocked(getBridgeConfigSnapshot).mockReturnValue({
      status: 'ready',
      network: 'mainnet',
      lastFetch: null,
      derived: null,
      config: {
        features: { alertsPush: true },
        alerts: { serviceUrl: 'https://alerts.example', platforms: { extension: true } }
      }
    } as any);

    mockGetAlertsPublicKey.mockResolvedValueOnce('02bg_pub_hex');
    mockSignAlertsLogin.mockResolvedValueOnce('bg_sig_hex');
    mockGetAlertsE2eePublicKey.mockResolvedValueOnce('bg_e2ee_pub');
    mockDecryptAlertEnvelope.mockResolvedValueOnce({
      detailedTitle: 'Decrypted via Actions',
      detailedBody: 'Direct SW decrypt',
      route: '/perps/position/ETH?action=add-margin'
    });

    const origFetch = globalThis.fetch;
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => JSON.stringify({ nonce: 'bg_n1' }) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ accessToken: 'bg_jwt_1', expiresIn: 3600, profileId: 'prof_bg' })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            profileId: 'prof_bg',
            items: [
              {
                id: 'evt_bg_1',
                ...remoteOrigin('pk_bg_1'),
                kind: 'perps_margin_health',
                category: 'perps',
                severity: 'urgent',
                redactedTitle: 'Bread Alert',
                redactedBody: 'Open Bread',
                e2eeEnvelope: 'env_bg_1'
              }
            ]
          })
      })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => '{}' });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    try {
      const result = await handleExtensionAlertsAlarm();
      expect(result).toEqual({ fetched: 1 });
      expect(mockIntercomRequest).not.toHaveBeenCalled();
      expect(mockGetAlertsPublicKey).toHaveBeenCalledTimes(1);
      expect(mockSignAlertsLogin).toHaveBeenCalledTimes(1);
      expect(mockDecryptAlertEnvelope).toHaveBeenCalledWith('env_bg_1', {
        profileId: 'prof_bg',
        deviceId: 'dev_bg_direct_1',
        eventId: 'evt_bg_1'
      });
      await expect(createBackgroundActionsAlertsVaultSigner().getE2eePublicKey()).resolves.toBe('bg_e2ee_pub');
    } finally {
      globalThis.fetch = origFetch;
      sharedAlertsApiClient.clearSession();
    }
  });
});
