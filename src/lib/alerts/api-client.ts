import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';

import { inStorageTurn } from 'lib/miden/front/storage';
import { getStorageProvider } from 'lib/platform/storage-adapter';
import { detectPerpsPlatform } from 'lib/remote-config/availability';
import { getBridgeConfigSnapshot, type BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { PerpsPlatform } from 'lib/remote-config/schema';
import { selectAlertsServiceUrl } from 'lib/remote-config/values';
import { WalletMessageType } from 'lib/shared/types';
import { getIntercom, useWalletStore } from 'lib/store';

import { alertsLoginMessage } from './alert-key';
import { ALERTS_DEVICE_ID_KEY, ALERTS_WATCH_REV_KEY, REMOTE_SYNCABLE_KINDS } from './constants';
import {
  MAX_ALERTS_DEVICE_RETIREMENTS,
  updateDurableAlertsRemoteSyncState,
  useAlertsStore,
  type AlertsDeviceRetirement,
  type AlertsRemoteSyncState
} from './store';
import type {
  AlertInboxItem,
  AlertPreferences,
  AlertPrivacyMode,
  AlertQuietHours,
  AlertRule,
  AlertRuleKind
} from './types';

const BURNER_WATCH_KINDS = new Set<AlertRuleKind>([
  'perps_margin_health',
  'perps_fill',
  'prediction_fill',
  'prediction_settlement'
]);

export function hashPushTokenForState(platform: PerpsPlatform, token: string): string {
  return bytesToHex(sha256(utf8ToBytes(`${platform}:${token}`))).slice(0, 32);
}

/** Opaque account scope for remote rules. Full sha256 hex; the raw wallet key stays local. */
export function accountRefForPublicKey(accountPublicKey: string): string {
  return bytesToHex(sha256(utf8ToBytes(accountPublicKey)));
}

export function isRuleAllowedByPreferences(
  rule: Pick<AlertRule, 'kind'>,
  preferences?: Partial<Pick<AlertPreferences, 'burnerWatchOptIn' | 'noteTagWakeupOptIn'>>
): boolean {
  if (BURNER_WATCH_KINDS.has(rule.kind)) {
    return preferences?.burnerWatchOptIn === true;
  }
  if (rule.kind === 'miden_notetag_wakeup') {
    return preferences?.noteTagWakeupOptIn === true;
  }
  return true;
}

export interface AlertsVaultSigner {
  getPublicKey: () => Promise<string | null>;
  signLogin: (message: string) => Promise<string | null>;
  getE2eePublicKey: () => Promise<string | null>;
  decryptEnvelope: (
    envelopeB64Url: string,
    context: { profileId: string; deviceId: string; eventId: string }
  ) => Promise<Record<string, unknown> | null>;
}

export class AlertsApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'AlertsApiError';
  }
}

type RemoteAlertPreferences = Pick<AlertPreferences, 'enabled' | 'remotePushOptIn'> &
  Partial<
    Pick<AlertPreferences, 'burnerWatchOptIn' | 'noteTagWakeupOptIn' | 'privacyMode' | 'quietHours' | 'categories'>
  >;

export interface RemoteAlertsEligibilityInput {
  remoteConfig: BridgeConfigSnapshot | null | undefined;
  preferences: RemoteAlertPreferences;
  platform?: PerpsPlatform;
  envOverride?: string;
  /** Optional live preferences getter re-checked before and after serialized lifecycle requests. */
  resolveCurrentPreferences?: () => RemoteAlertPreferences;
  resolveCurrentRemoteConfig?: () => BridgeConfigSnapshot;
  isCurrentWalletScope?: () => boolean;
}

type RuleSyncContext = RemoteAlertsEligibilityInput & {
  snapshotRevision?: number;
  registrationId?: string | null;
  incompleteWatchCategories?: ('perps' | 'predictions')[];
};

class AlertsRequestCancelled extends AlertsApiError {
  constructor() {
    super(0, 'alerts_request_cancelled', 'Remote alert preferences changed');
  }
}

function allowedPreferences(
  context: RemoteAlertsEligibilityInput,
  platform: PerpsPlatform,
  endpoint: string,
  network?: BridgeConfigSnapshot['network']
): RemoteAlertPreferences {
  if (context.isCurrentWalletScope?.() === false) throw new AlertsRequestCancelled();
  const remoteConfig = context.resolveCurrentRemoteConfig?.() ?? context.remoteConfig;
  const liveEndpoint = resolveAlertsApiUrl(remoteConfig, platform, context.envOverride);
  const preferences = context.resolveCurrentPreferences?.() ?? context.preferences;
  if (
    !preferences.enabled ||
    !preferences.remotePushOptIn ||
    remoteConfig?.network !== network ||
    !liveEndpoint ||
    normalizeAlertsEndpoint(liveEndpoint) !== endpoint
  ) {
    throw new AlertsRequestCancelled();
  }
  return preferences;
}

export interface RegisterDeviceParams {
  platform?: PerpsPlatform;
  pushToken?: string | null;
  fcmToken?: string | null;
  apnsToken?: string | null;
  locale?: string;
  privacyMode: AlertPrivacyMode;
  quietHours?: AlertQuietHours;
  categories?: AlertPreferences['categories'];
  accountPublicKey?: string;
  network?: string;
  canStart?: () => boolean;
}

export interface RemoteInboxRawItem {
  id: string;
  ruleId?: string;
  ruleArmRev?: number;
  kind: AlertInboxItem['kind'];
  category: AlertInboxItem['category'];
  severity: AlertInboxItem['severity'];
  redactedTitle: string;
  redactedBody: string;
  detailedTitle?: string;
  detailedBody?: string;
  route?: string;
  primaryAction?: AlertInboxItem['primaryAction'];
  e2eeEnvelope?: string;
  originNetwork?: string | null;
  accountRef?: string | null;
  createdAt?: number;
  readAt?: number;
}

export interface RemoteInboxPage {
  items: RemoteInboxRawItem[];
  profileId?: string;
}

export interface RemoteInboxCursor {
  beforeCreatedAt: number;
  beforeEventId: string;
}

export interface RemoteInboxContinuation {
  profileId: string;
  before: RemoteInboxCursor;
}

const REMOTE_INBOX_PAGE_SIZE = 100;

export function isRemoteInboxContinuation(value: unknown): value is RemoteInboxContinuation {
  const continuation = value as Partial<RemoteInboxContinuation> | undefined;
  const beforeCreatedAt = continuation?.before?.beforeCreatedAt;
  const beforeEventId = continuation?.before?.beforeEventId;
  return (
    typeof continuation?.profileId === 'string' &&
    continuation.profileId.length > 0 &&
    typeof beforeCreatedAt === 'number' &&
    Number.isSafeInteger(beforeCreatedAt) &&
    beforeCreatedAt > 0 &&
    typeof beforeEventId === 'string' &&
    /^[a-z0-9_-]{1,128}$/i.test(beforeEventId)
  );
}

function inboxPageContinuation(page: RemoteInboxPage): RemoteInboxContinuation | undefined {
  if (page.items.length < REMOTE_INBOX_PAGE_SIZE) return undefined;
  const last = page.items.at(-1);
  const continuation = {
    profileId: page.profileId,
    before: { beforeCreatedAt: last?.createdAt, beforeEventId: last?.id }
  };
  return isRemoteInboxContinuation(continuation) ? continuation : undefined;
}

export async function readRemoteInboxPages(
  fetchPage: (before?: RemoteInboxCursor) => Promise<RemoteInboxPage>,
  continuation: RemoteInboxContinuation | undefined,
  isCurrent: () => boolean,
  ingest: (page: RemoteInboxPage) => Promise<void>
): Promise<RemoteInboxContinuation | undefined> {
  const fresh = await fetchPage();
  if (!isCurrent()) return undefined;
  await ingest(fresh);
  if (!isCurrent()) return undefined;
  if (!continuation || fresh.profileId !== continuation.profileId) return inboxPageContinuation(fresh);

  const older = await fetchPage(continuation.before);
  if (!isCurrent()) return undefined;
  if (older.profileId !== continuation.profileId) return inboxPageContinuation(fresh);
  await ingest(older);
  return inboxPageContinuation(older);
}

export interface RemoteTestPushResult {
  sent: boolean;
  delivered: number;
  eventId?: string;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const RETRY_DELAYS_MS = [1000, 2000];
const DEFAULT_TOKEN_TTL_BUFFER_MS = 30_000;
const REQUEST_TIMEOUT_MS = 10_000;
const ALERTS_DEVICE_LIFECYCLE_LOCK = 'wallet_alerts_device_lifecycle';

function inAlertsEndpointTurn<T>(endpoint: string, operation: () => Promise<T>): Promise<T> {
  return inStorageTurn(ALERTS_DEVICE_LIFECYCLE_LOCK + ':' + endpoint, operation);
}

export function isActiveAlertsDevice(state: AlertsRemoteSyncState, record: AlertsDeviceRetirement): boolean {
  return (
    state.profileRegistered &&
    state.registeredEndpoint === record.endpoint &&
    state.deviceId === record.deviceId &&
    (!state.registeredVaultPublicKey || state.registeredVaultPublicKey === record.vaultPublicKey)
  );
}

async function forgetRetirement(record: AlertsDeviceRetirement, signal?: AbortSignal): Promise<void> {
  await updateDurableAlertsRemoteSyncState(state => {
    if (signal?.aborted) return;
    return { retiredDevices: state.retiredDevices?.filter(candidate => candidate.id !== record.id) };
  });
}

export function normalizeAlertsEndpoint(baseUrl: string): string {
  return new URL(baseUrl).href.replace(/\/+$/, '');
}

export function isLoopbackHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === 'http:' &&
      LOOPBACK_HOSTS.has(parsed.hostname) &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash
    );
  } catch {
    return false;
  }
}

export function isValidAlertsServiceUrl(raw: string, allowLoopbackHttp: boolean): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
    if (parsed.protocol === 'https:') return true;
    return allowLoopbackHttp && parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Resolves the alerts service base URL.
 * - Remote-config kill switch (`features.alertsPush === false`) takes absolute precedence.
 * - Optional `MIDEN_ALERTS_API_URL` env define is accepted ONLY for loopback HTTP URLs.
 * - Signed remote config production URLs require HTTPS (`allowLoopbackHttp = false`).
 */
export function resolveAlertsApiUrl(
  remoteConfig: BridgeConfigSnapshot | null | undefined,
  platform: PerpsPlatform = detectPerpsPlatform(),
  envOverride: string | undefined = process.env.MIDEN_ALERTS_API_URL
): string | null {
  if (remoteConfig?.config?.features.alertsPush === false) {
    return null;
  }

  const trimmedEnv = envOverride?.trim();
  if (trimmedEnv) {
    const normalizedEnv = trimmedEnv.replace(/\/+$/, '');
    return isLoopbackHttpUrl(normalizedEnv) ? normalizedEnv : null;
  }

  const fromRemote = selectAlertsServiceUrl(remoteConfig, platform)?.trim();
  if (!fromRemote) return null;
  const normalized = fromRemote.replace(/\/+$/, '');
  const allowE2eLocalHttp =
    process.env.MIDEN_E2E_TEST === 'true' && Boolean(process.env.MIDEN_REMOTE_CONFIG_URL?.trim());
  return isValidAlertsServiceUrl(normalized, allowE2eLocalHttp) ? normalized : null;
}

/**
 * Triple-gate zero-egress guarantee:
 * Network egress to `services/alerts-push` is strictly disabled unless ALL three hold:
 *   1. `preferences.enabled === true`
 *   2. `preferences.remotePushOptIn === true`
 *   3. `resolveAlertsApiUrl(...)` returns a non-null validated endpoint.
 */
export function isRemoteAlertsEligible({
  remoteConfig,
  preferences,
  platform = detectPerpsPlatform(),
  envOverride
}: RemoteAlertsEligibilityInput): boolean {
  if (!preferences.enabled || !preferences.remotePushOptIn) {
    return false;
  }
  return resolveAlertsApiUrl(remoteConfig, platform, envOverride) !== null;
}

let pendingDeviceIdPromise: Promise<string> | null = null;

async function resolveDeviceIdLocked(isUnavailable?: (id: string) => boolean): Promise<string> {
  const storage = getStorageProvider();
  try {
    const res = await storage.get([ALERTS_DEVICE_ID_KEY]);
    const existing = res?.[ALERTS_DEVICE_ID_KEY];
    if (typeof existing === 'string' && !isUnavailable?.(existing) && /^[A-Za-z0-9_-]{8,64}$/.test(existing)) {
      return existing;
    }
  } catch (error) {
    if (isUnavailable) throw error;
    // Fall back to fresh UUID
  }
  const generated =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `dev_${crypto.randomUUID()}`
      : `dev_${Date.now().toString(36)}_${Array.from(crypto.getRandomValues(new Uint8Array(8)))
          .map(b => b.toString(16).padStart(2, '0'))
          .join('')}`;
  try {
    await storage.set({ [ALERTS_DEVICE_ID_KEY]: generated });
  } catch (error) {
    if (isUnavailable) throw error;
    // Ignore read-only test storage
  }
  return generated;
}

export function getOrCreateAlertsDeviceId(): Promise<string> {
  if (!pendingDeviceIdPromise) {
    const inFlight = inStorageTurn(ALERTS_DEVICE_ID_KEY, () => resolveDeviceIdLocked()).finally(() => {
      pendingDeviceIdPromise = null;
    });
    pendingDeviceIdPromise = inFlight;
    return inFlight;
  }
  return pendingDeviceIdPromise;
}

async function registeredAlertsDeviceId(): Promise<string> {
  const state = useAlertsStore.getState().remoteSyncState;
  return (state.registeredEndpoint && state.deviceId) || getOrCreateAlertsDeviceId();
}

let watchRevisionQueue: Promise<unknown> = Promise.resolve();

function reserveWatchRevision(deviceId: string): Promise<number> {
  const key = `${ALERTS_WATCH_REV_KEY}:${deviceId}`;
  const reserve = async () => {
    const storage = getStorageProvider();
    const previous = (await storage.get([key]))?.[key];
    const revision = typeof previous === 'number' && Number.isSafeInteger(previous) ? previous + 1 : 1;
    await storage.set({ [key]: revision });
    return revision;
  };
  const next = watchRevisionQueue.then(async () => {
    if (typeof navigator === 'undefined' || typeof navigator.locks?.request !== 'function') return reserve();
    const revision = await navigator.locks.request(key, reserve);
    if (revision === undefined) throw new Error('Could not reserve the Watch rule revision');
    return revision;
  });
  watchRevisionQueue = next.catch(() => undefined);
  return next;
}

export function createIntercomAlertsVaultSigner(): AlertsVaultSigner {
  return {
    async getPublicKey() {
      const res = await getIntercom().request({ type: WalletMessageType.GetAlertsPublicKeyRequest });
      if (
        res &&
        typeof res === 'object' &&
        'type' in res &&
        res.type === WalletMessageType.GetAlertsPublicKeyResponse
      ) {
        return res.publicKey;
      }
      return null;
    },
    async signLogin(message: string) {
      const res = await getIntercom().request({ type: WalletMessageType.SignAlertsLoginRequest, message });
      if (res && typeof res === 'object' && 'type' in res && res.type === WalletMessageType.SignAlertsLoginResponse) {
        return res.signatureHex;
      }
      return null;
    },
    async getE2eePublicKey() {
      const res = await getIntercom().request({ type: WalletMessageType.GetAlertsE2eePublicKeyRequest });
      if (
        res &&
        typeof res === 'object' &&
        'type' in res &&
        res.type === WalletMessageType.GetAlertsE2eePublicKeyResponse
      ) {
        return res.publicKeyB64Url;
      }
      return null;
    },
    async decryptEnvelope(envelopeB64Url, context) {
      const res = await getIntercom().request({
        type: WalletMessageType.DecryptAlertEnvelopeRequest,
        envelopeB64Url,
        context
      });
      if (
        res &&
        typeof res === 'object' &&
        'type' in res &&
        res.type === WalletMessageType.DecryptAlertEnvelopeResponse
      ) {
        return res.payload;
      }
      return null;
    }
  };
}

function cachedAccountRef(accountPublicKey: string | undefined, cache: Map<string, string>): string | undefined {
  const key = accountPublicKey?.trim();
  if (!key) return undefined;
  const cached = cache.get(key);
  if (cached) return cached;
  const ref = accountRefForPublicKey(key);
  cache.set(key, ref);
  return ref;
}

function serializeRemoteRule(
  rule: AlertRule,
  syncTimestamp: number,
  accountRefs: Map<string, string>,
  watchRevision?: number
): Record<string, unknown> {
  const isWatch = rule.id.startsWith('watch_');
  const updatedAt =
    isWatch || rule.updatedAt <= 0 ? Math.max(rule.updatedAt, syncTimestamp) : (rule.editedAt ?? rule.updatedAt);
  const clientRevision = isWatch ? watchRevision : rule.clientRevision;
  const armRevision = isWatch
    ? Number.parseInt(bytesToHex(sha256(utf8ToBytes(JSON.stringify(rule.params)))).slice(0, 13), 16) + 1
    : rule.armRevision;
  const accountRef = cachedAccountRef(rule.accountPublicKey, accountRefs);
  return {
    id: rule.id,
    kind: rule.kind,
    category: rule.category,
    network: rule.network,
    status: rule.status,
    params: rule.params,
    cooldownSec: rule.cooldownSec,
    ...(typeof rule.expiresAt === 'number' ? { expiresAt: rule.expiresAt } : {}),
    ...(typeof rule.snoozedUntilMs === 'number' ? { snoozedUntilMs: rule.snoozedUntilMs } : {}),
    ...(typeof rule.reactivatedAt === 'number' ? { reactivatedAt: rule.reactivatedAt } : {}),
    ...(clientRevision === undefined ? {} : { clientRevision }),
    ...(armRevision === undefined ? {} : { armRevision }),
    ...(accountRef ? { accountRef } : {}),
    updatedAt
  };
}

export function scopeWatchRuleIdForDevice(ruleId: string, deviceId: string): string {
  const trimmedDeviceId = deviceId.trim();
  if (!ruleId.startsWith('watch_') || !trimmedDeviceId) return ruleId;
  const devSuffix = `d${bytesToHex(sha256(utf8ToBytes(trimmedDeviceId))).slice(0, 10)}`;
  if (ruleId.endsWith(`_${devSuffix}`)) return ruleId;
  const candidate = `${ruleId}_${devSuffix}`;
  if (candidate.length <= 64) return candidate;
  const tailHash = bytesToHex(sha256(utf8ToBytes(ruleId))).slice(0, 16);
  const headLen = Math.max(8, 64 - tailHash.length - devSuffix.length - 2);
  return `${ruleId.slice(0, headLen)}_${tailHash}_${devSuffix}`;
}

export function scopeWatchRulesForDevice(rules: AlertRule[], deviceId: string): AlertRule[] {
  const trimmedDeviceId = deviceId.trim();
  if (!trimmedDeviceId) return rules;
  return rules.map(rule => {
    const scopedId = scopeWatchRuleIdForDevice(rule.id, trimmedDeviceId);
    return scopedId === rule.id ? rule : { ...rule, id: scopedId };
  });
}

const syncableKindSet = new Set<string>(REMOTE_SYNCABLE_KINDS);

function isIdempotentRequest(method: string, path: string): boolean {
  if (method !== 'POST') return true;
  return path === '/v1/auth/nonce' || path === '/v1/inbox/ack';
}

function mergeAbortSignals(
  external?: AbortSignal,
  timeoutMs = REQUEST_TIMEOUT_MS
): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Alerts HTTP timeout')), timeoutMs);
  const onExternalAbort = () => controller.abort(external?.reason);
  if (external) {
    if (external.aborted) controller.abort(external.reason);
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener('abort', onExternalAbort);
    }
  };
}

let configuredSharedSigner: AlertsVaultSigner | null = null;

/** Overrides the vault signer used by `sharedAlertsApiClient` (e.g. direct Actions in MV3 SW). */
export function setAlertsVaultSigner(signer: AlertsVaultSigner | null): void {
  configuredSharedSigner = signer;
}

export class AlertsApiClient {
  private accessToken: string | null = null;
  private tokenExpiresAtMs = 0;
  private authPromise: Promise<string> | null = null;
  private profileId: string | null = null;
  private sessionPublicKey: string | null = null;
  private sessionEndpoint: string | null = null;
  private sessionEpoch = 0;
  private lastRuleSyncAt = 0;
  private registrationGeneration = 0;
  private boundDevice: { deviceId: string; endpoint: string } | null = null;
  private deviceLifecycleChain: Promise<unknown> = Promise.resolve();

  private runSerializedLifecycle<T>(fn: () => Promise<T>): Promise<T> {
    const run = () => inStorageTurn(ALERTS_DEVICE_LIFECYCLE_LOCK, fn);
    const next = this.deviceLifecycleChain.then(run, run);
    this.deviceLifecycleChain = next.catch(() => undefined);
    return next;
  }

  constructor(
    private readonly deps: {
      signer?: AlertsVaultSigner;
      fetchImpl?: typeof fetch;
      sleepMs?: (ms: number) => Promise<void>;
      nowMs?: () => number;
      resolveCurrentRemoteConfig?: () => BridgeConfigSnapshot;
      resolveCurrentPreferences?: () => RemoteAlertPreferences;
      getCurrentAccountPublicKey?: () => string | undefined;
    } = {}
  ) {}

  private get signer(): AlertsVaultSigner {
    return this.deps.signer ?? configuredSharedSigner ?? createIntercomAlertsVaultSigner();
  }

  private get fetchFn(): typeof fetch {
    return this.deps.fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  private get now(): () => number {
    return this.deps.nowMs ?? Date.now;
  }

  private async sleep(ms: number): Promise<void> {
    if (this.deps.sleepMs) return this.deps.sleepMs(ms);
    await new Promise(resolve => setTimeout(resolve, ms));
  }

  clearSession(): void {
    this.sessionEpoch += 1;
    this.sessionEndpoint = null;
    this.accessToken = null;
    this.tokenExpiresAtMs = 0;
    this.authPromise = null;
    this.profileId = null;
    this.sessionPublicKey = null;
  }

  private bindSessionEndpoint(baseUrl: string): string {
    const endpoint = normalizeAlertsEndpoint(baseUrl);
    if (this.sessionEndpoint !== endpoint) {
      this.clearSession();
      this.sessionEndpoint = endpoint;
    }
    return endpoint;
  }

  private bindRequestToSession<T>(baseUrl: string, checkRequest: () => T) {
    checkRequest();
    const endpoint = this.bindSessionEndpoint(baseUrl);
    const epoch = this.sessionEpoch;
    return {
      endpoint,
      checkSession: () => {
        if (epoch !== this.sessionEpoch) throw new AlertsRequestCancelled();
        return checkRequest();
      }
    };
  }

  getProfileId(): string | null {
    return this.profileId;
  }

  async decryptInboxEnvelope(
    envelopeB64Url: string,
    context: { profileId: string; deviceId: string; eventId: string }
  ): Promise<Record<string, unknown> | null> {
    try {
      return await this.signer.decryptEnvelope(envelopeB64Url, context);
    } catch {
      return null;
    }
  }

  async ensureAuthenticated(
    baseUrl: string,
    forceRefresh = false,
    signal?: AbortSignal,
    checkRequest?: () => void,
    expectedPublicKey?: string
  ): Promise<string> {
    checkRequest?.();
    const endpoint = this.bindSessionEndpoint(baseUrl);
    const nowMs = this.now();
    if (
      !forceRefresh &&
      this.accessToken &&
      nowMs + DEFAULT_TOKEN_TTL_BUFFER_MS < this.tokenExpiresAtMs &&
      (!expectedPublicKey || this.sessionPublicKey === expectedPublicKey)
    ) {
      return this.accessToken;
    }
    if (this.authPromise && !forceRefresh) {
      const token = await this.authPromise;
      if (expectedPublicKey && this.sessionPublicKey !== expectedPublicKey) throw new AlertsRequestCancelled();
      return token;
    }

    const epochAtStart = this.sessionEpoch;
    const checkAuthentication = () => {
      checkRequest?.();
      if (epochAtStart !== this.sessionEpoch) {
        throw new AlertsApiError(401, 'session_locked', 'Alerts session changed during authentication');
      }
    };
    const run = async (): Promise<string> => {
      const publicKey = await this.signer.getPublicKey();
      if (!publicKey || epochAtStart !== this.sessionEpoch) {
        throw new AlertsApiError(401, 'alerts_key_unavailable', 'Alerts identity key is locked or unavailable');
      }
      if (expectedPublicKey && publicKey !== expectedPublicKey) throw new AlertsRequestCancelled();

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const nonceRes = await this.rawJson<{ nonce: string }>(
          endpoint,
          'POST',
          '/v1/auth/nonce',
          undefined,
          { publicKey },
          signal,
          checkAuthentication
        );
        checkAuthentication();
        const message = alertsLoginMessage(nonceRes.nonce, publicKey);
        const signatureHex = await this.signer.signLogin(message);
        if (!signatureHex || epochAtStart !== this.sessionEpoch) {
          throw new AlertsApiError(401, 'alerts_sign_unavailable', 'Unable to sign alerts login challenge');
        }
        try {
          const loginRes = await this.rawJson<{ accessToken: string; expiresIn: number; profileId: string }>(
            endpoint,
            'POST',
            '/v1/auth/login',
            undefined,
            { publicKey, message, signature: signatureHex },
            signal,
            checkAuthentication
          );
          checkAuthentication();
          this.accessToken = loginRes.accessToken;
          this.tokenExpiresAtMs = this.now() + loginRes.expiresIn * 1000;
          this.profileId = loginRes.profileId;
          this.sessionPublicKey = publicKey;
          return loginRes.accessToken;
        } catch (err) {
          if (err instanceof AlertsApiError && err.code === 'nonce_invalid' && attempt === 0) {
            continue;
          }
          throw err;
        }
      }
      throw new AlertsApiError(401, 'auth_failed', 'Authentication failed');
    };

    const promise = run().finally(() => {
      if (this.authPromise === promise) {
        this.authPromise = null;
      }
    });
    this.authPromise = promise;
    return promise;
  }

  private async requestAuthed<T>(
    baseUrl: string,
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    checkRequest?: () => void,
    checkResponse = true,
    expectedPublicKey?: string,
    beforeSend?: () => Promise<void>
  ): Promise<T> {
    const { endpoint, checkSession } = this.bindRequestToSession(baseUrl, () => checkRequest?.());
    let token = await this.ensureAuthenticated(endpoint, false, signal, checkSession, expectedPublicKey);
    const send = async () => {
      if (beforeSend) await beforeSend();
      const response = await this.rawJson<T>(endpoint, method, path, token, body, signal, checkSession);
      if (checkResponse) checkSession();
      return response;
    };
    try {
      return await send();
    } catch (err) {
      if (err instanceof AlertsApiError && err.status === 401 && !signal?.aborted) {
        token = await this.ensureAuthenticated(endpoint, true, signal, checkSession, expectedPublicKey);
        return await send();
      }
      throw err;
    }
  }

  private async rawJson<T>(
    baseUrl: string,
    method: string,
    path: string,
    token?: string,
    body?: unknown,
    externalSignal?: AbortSignal,
    checkRequest?: () => void
  ): Promise<T> {
    const canRetry = isIdempotentRequest(method, path);
    const cleanupRequest = method === 'DELETE' && (path === '/v1/profile' || path.startsWith('/v1/devices/'));
    const maxAttempts = canRetry ? RETRY_DELAYS_MS.length + 1 : 1;
    let lastError: unknown;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      checkRequest?.();
      const requestBody = typeof body === 'function' ? body() : body;
      const { signal, cleanup } = mergeAbortSignals(externalSignal, REQUEST_TIMEOUT_MS);
      try {
        const res = await this.fetchFn(`${baseUrl}${path}`, {
          method,
          cache: 'no-store',
          credentials: 'omit',
          ...(cleanupRequest ? { redirect: 'error' as const } : {}),
          signal,
          headers: {
            'content-type': 'application/json',
            ...(token ? { authorization: `Bearer ${token}` } : {})
          },
          ...(requestBody !== undefined ? { body: JSON.stringify(requestBody) } : {})
        });
        const text = await res.text();
        let parsed: Record<string, unknown> = {};
        if (text) {
          try {
            parsed = JSON.parse(text) as Record<string, unknown>;
          } catch {
            parsed = {};
          }
        }

        if (!res.ok) {
          const apiErr = new AlertsApiError(
            res.status,
            typeof parsed.error === 'string' ? parsed.error : `http_${res.status}`,
            typeof parsed.message === 'string' ? parsed.message : `Alerts API HTTP ${res.status}`
          );
          if (canRetry && (res.status === 429 || res.status >= 500) && attempt < maxAttempts - 1) {
            await this.sleep(RETRY_DELAYS_MS[attempt]!);
            continue;
          }
          throw apiErr;
        }

        return parsed as T;
      } catch (err) {
        lastError = err;
        if (err instanceof AlertsApiError || externalSignal?.aborted) throw err;
        if (canRetry && attempt < maxAttempts - 1) {
          await this.sleep(RETRY_DELAYS_MS[attempt]!);
          continue;
        }
      } finally {
        cleanup();
      }
    }
    throw lastError instanceof Error ? lastError : new AlertsApiError(0, 'network_error', 'Network request failed');
  }

  async registerDevice(
    context: RemoteAlertsEligibilityInput,
    params: RegisterDeviceParams
  ): Promise<{ registered: boolean; deviceId?: string; skipped?: string }> {
    const platform = params.platform ?? context.platform ?? detectPerpsPlatform();
    const getCurrentAccount = this.deps.getCurrentAccountPublicKey;
    const liveContext = this.liveContext({
      ...context,
      platform,
      isCurrentWalletScope: () =>
        context.isCurrentWalletScope?.() !== false &&
        (!params.accountPublicKey || !getCurrentAccount || params.accountPublicKey === getCurrentAccount())
    });
    const result = await this.requestWithConsent(liveContext, (endpoint, checkSession) => {
      // Bump before the lifecycle queue so an older cleanup observes the replacement immediately.
      const generation = ++this.registrationGeneration;
      return this.runSerializedLifecycle(() =>
        inAlertsEndpointTurn(endpoint, () =>
          this.performRegisterDevice(liveContext, params, platform, endpoint, checkSession, generation)
        )
      );
    });
    return result ?? { registered: false, skipped: 'disabled' };
  }

  private async deviceIdFor(endpoint: string): Promise<string> {
    const deviceId = await getOrCreateAlertsDeviceId();
    const stored = useAlertsStore.getState().remoteSyncState;
    const isUnavailable = (id: string) =>
      ((stored.profileRegistered || stored.registeredEndpoint) &&
        stored.registeredEndpoint !== endpoint &&
        stored.deviceId === id) ||
      Boolean(this.boundDevice && this.boundDevice.endpoint !== endpoint && this.boundDevice.deviceId === id) ||
      Boolean(stored.retiredDevices?.some(record => record.deviceId === id && !isActiveAlertsDevice(stored, record)));
    return isUnavailable(deviceId)
      ? inStorageTurn(ALERTS_DEVICE_ID_KEY, () => resolveDeviceIdLocked(isUnavailable))
      : deviceId;
  }

  private registrationStillCurrent(endpoint: string, generation: number): boolean {
    return generation === this.registrationGeneration && this.sessionEndpoint === endpoint;
  }

  private async performRegisterDevice(
    context: RemoteAlertsEligibilityInput,
    params: RegisterDeviceParams,
    platform: PerpsPlatform,
    endpoint: string,
    checkSession: () => RemoteAlertPreferences,
    generation: number
  ): Promise<{ registered: boolean; deviceId?: string; skipped?: string }> {
    const effectiveToken = (params.pushToken ?? params.apnsToken ?? params.fcmToken)?.trim() || undefined;
    const pushTokenHash = effectiveToken ? hashPushTokenForState(platform, effectiveToken) : undefined;
    let attemptedDeviceId: string | undefined;
    let candidate: AlertsDeviceRetirement | undefined;
    let privacyMode = params.privacyMode;
    let quietHours = params.quietHours;
    let categories = params.categories;
    const network = params.network;
    const accountRef =
      params.accountPublicKey && (network === 'mainnet' || network === 'testnet' || network === 'localnet')
        ? accountRefForPublicKey(params.accountPublicKey)
        : undefined;

    const switchedEndpoint = () => {
      if (context.isCurrentWalletScope?.() === false) return false;
      const current = context.resolveCurrentRemoteConfig
        ? resolveAlertsApiUrl(context.resolveCurrentRemoteConfig(), platform, context.envOverride)
        : this.sessionEndpoint;
      return current !== null && normalizeAlertsEndpoint(current) !== endpoint;
    };
    const superseded = async (deviceId: string | undefined): Promise<{ registered: false; skipped: 'superseded' }> => {
      if (deviceId && switchedEndpoint()) {
        const removed = await this.performUnregisterDevice(
          endpoint,
          deviceId,
          switchedEndpoint,
          candidate?.vaultPublicKey
        ).catch(() => false);
        if (removed && candidate) await forgetRetirement(candidate);
      }
      return { registered: false, skipped: 'superseded' };
    };

    try {
      checkSession();
      if (!this.registrationStillCurrent(endpoint, generation)) return superseded(undefined);
      await useAlertsStore.getState().hydrate();
      checkSession();
      const deviceId = await this.deviceIdFor(endpoint);
      checkSession();
      if (!this.registrationStillCurrent(endpoint, generation)) return superseded(undefined);
      const e2eePublicKey = await this.signer.getE2eePublicKey();
      if (!e2eePublicKey) return { registered: false, skipped: 'locked' };
      checkSession();
      const vaultPublicKey = await this.signer.getPublicKey();
      if (!vaultPublicKey) return { registered: false, skipped: 'locked' };
      checkSession();

      const result = await this.requestAuthed<{ registrationId?: string; accountRef?: string; network?: string }>(
        endpoint,
        'PUT',
        '/v1/devices',
        () => {
          if (!attemptedDeviceId && params.canStart?.() === false) throw new AlertsRequestCancelled();
          const preferences = context.resolveCurrentPreferences?.();
          privacyMode = preferences?.privacyMode ?? params.privacyMode;
          quietHours = preferences?.quietHours ?? params.quietHours;
          categories = preferences?.categories ?? params.categories;
          attemptedDeviceId = deviceId;
          this.boundDevice = { deviceId, endpoint };
          return {
            deviceId,
            platform,
            locale: params.locale ?? 'en',
            privacyMode,
            e2eePublicKey,
            ...(accountRef ? { accountRef, network } : {}),
            ...(effectiveToken ? { pushToken: effectiveToken } : {}),
            ...(quietHours ? { quietHours } : {}),
            ...(categories ? { categories } : {})
          };
        },
        undefined,
        checkSession,
        true,
        vaultPublicKey,
        async () => {
          if (candidate) return;
          if (this.sessionPublicKey !== vaultPublicKey) throw new AlertsRequestCancelled();
          const next = {
            id: bytesToHex(crypto.getRandomValues(new Uint8Array(16))),
            endpoint,
            deviceId,
            vaultPublicKey
          };
          const saved = await updateDurableAlertsRemoteSyncState(state => {
            const retiredDevices = [...(state.retiredDevices ?? [])];
            const currentVault = state.registeredVaultPublicKey ?? vaultPublicKey;
            if (
              retiredDevices.some(
                record =>
                  record.endpoint === endpoint && record.deviceId === deviceId && !isActiveAlertsDevice(state, record)
              )
            ) {
              return;
            }
            if (state.profileRegistered && state.registeredEndpoint && state.deviceId) {
              const current = {
                endpoint: state.registeredEndpoint,
                deviceId: state.deviceId,
                vaultPublicKey: currentVault
              };
              if (
                current.endpoint === endpoint &&
                current.deviceId === deviceId &&
                current.vaultPublicKey === vaultPublicKey
              ) {
                return {};
              }
              if (
                !retiredDevices.some(
                  record =>
                    record.endpoint === current.endpoint &&
                    record.deviceId === current.deviceId &&
                    record.vaultPublicKey === current.vaultPublicKey
                )
              ) {
                retiredDevices.push({
                  ...current,
                  id: bytesToHex(crypto.getRandomValues(new Uint8Array(16))),
                  registrationId: state.registrationId
                });
              }
            }
            retiredDevices.push(next);
            if (retiredDevices.length > MAX_ALERTS_DEVICE_RETIREMENTS) return;
            candidate = next;
            return { retiredDevices };
          });
          if (!saved) throw new AlertsRequestCancelled();
        }
      );
      checkSession();
      if (!this.registrationStillCurrent(endpoint, generation)) return superseded(attemptedDeviceId);

      const applied = await updateDurableAlertsRemoteSyncState(state => {
        checkSession();
        if (
          !this.registrationStillCurrent(endpoint, generation) ||
          (candidate && !state.retiredDevices?.some(record => record.id === candidate?.id))
        )
          return;
        return {
          profileRegistered: true,
          registeredAccountPublicKey: params.accountPublicKey,
          registeredNetwork: network,
          registeredScopeConfirmed: Boolean(
            accountRef && result?.accountRef === accountRef && result?.network === network
          ),
          registeredVaultPublicKey: vaultPublicKey,
          registeredEndpoint: endpoint,
          deviceId,
          registrationId: result?.registrationId ?? null,
          ...(state.pendingUnregisterDeviceId === deviceId ? { pendingUnregisterDeviceId: undefined } : {}),
          retiredDevices: state.retiredDevices?.filter(record => record.id !== candidate?.id),
          ...(pushTokenHash ? { pushTokenHash } : {}),
          lastSyncedPrivacyMode: privacyMode,
          lastSyncedQuietHoursJson: quietHours ? JSON.stringify(quietHours) : undefined,
          lastSyncedCategoriesJson: categories ? JSON.stringify(categories) : undefined,
          lastSyncAt: this.now(),
          lastError: null
        };
      });
      if (!applied) return { registered: false, skipped: 'superseded' };

      return { registered: true, deviceId };
    } catch (err) {
      if (candidate && !attemptedDeviceId) await forgetRetirement(candidate).catch(() => {});
      if (attemptedDeviceId && switchedEndpoint()) return superseded(attemptedDeviceId);
      const preferences = context.resolveCurrentPreferences?.() ?? context.preferences;
      const stillEligible = isRemoteAlertsEligible({ ...context, preferences, platform });
      if (stillEligible && !(err instanceof AlertsRequestCancelled)) throw err;
      if (!stillEligible && attemptedDeviceId && context.isCurrentWalletScope?.() !== false) {
        const removed = await this.removeOptedOutRegistration(
          context,
          platform,
          endpoint,
          attemptedDeviceId,
          generation,
          candidate?.vaultPublicKey
        );
        if (removed && candidate) await forgetRetirement(candidate);
      }
      return { registered: false, skipped: 'disabled' };
    }
  }

  private async removeOptedOutRegistration(
    context: RemoteAlertsEligibilityInput,
    platform: PerpsPlatform,
    endpoint: string,
    deviceId: string,
    generation: number,
    vaultPublicKey?: string
  ): Promise<boolean> {
    const store = useAlertsStore.getState();
    const owner = store.remoteSyncState;
    if (owner.registeredEndpoint && owner.registeredEndpoint !== endpoint) return false;
    store.setRemoteSyncState({ deviceId, registeredEndpoint: endpoint, pendingUnregisterDeviceId: deviceId });
    const shouldContinue = () =>
      generation === this.registrationGeneration &&
      context.isCurrentWalletScope?.() !== false &&
      !isRemoteAlertsEligible({
        ...context,
        platform,
        preferences: context.resolveCurrentPreferences?.() ?? context.preferences
      });
    const removed = await this.performUnregisterDevice(endpoint, deviceId, shouldContinue, vaultPublicKey).catch(
      () => false
    );
    if (!removed) return false;
    const latest = useAlertsStore.getState().remoteSyncState;
    if (
      latest.registeredEndpoint !== endpoint ||
      latest.deviceId !== deviceId ||
      latest.registrationId !== owner.registrationId
    ) {
      return true;
    }
    this.clearSession();
    useAlertsStore.getState().setRemoteSyncState({
      profileRegistered: false,
      deviceId: undefined,
      registrationId: undefined,
      pendingUnregisterDeviceId: undefined,
      pushTokenHash: undefined,
      lastSyncedPrivacyMode: undefined,
      lastSyncedQuietHoursJson: undefined,
      lastSyncedCategoriesJson: undefined
    });
    return true;
  }

  async unregisterDevice(
    remoteConfig: BridgeConfigSnapshot | null | undefined,
    deviceId: string,
    platform: PerpsPlatform = detectPerpsPlatform(),
    envOverride?: string,
    shouldContinue?: () => boolean,
    registeredEndpoint?: string,
    retirement?: AlertsDeviceRetirement
  ): Promise<boolean> {
    if (retirement) return this.deleteRetiredDevice(retirement, shouldContinue);
    const ownerGeneration = this.registrationGeneration;
    const captured = useAlertsStore.getState().remoteSyncState;
    const matchesDevice = captured.deviceId === deviceId || captured.pendingUnregisterDeviceId === deviceId;
    if (!registeredEndpoint && matchesDevice && !captured.registeredEndpoint) return false;
    const targetEndpoint =
      registeredEndpoint ??
      (matchesDevice ? captured.registeredEndpoint : undefined) ??
      resolveAlertsApiUrl(remoteConfig, platform, envOverride);
    if (!targetEndpoint || !isValidAlertsServiceUrl(targetEndpoint, true)) return false;
    const endpoint = normalizeAlertsEndpoint(targetEndpoint);
    const preservesOwner = () => {
      if (ownerGeneration !== this.registrationGeneration || shouldContinue?.() === false) return false;
      if (!matchesDevice || captured.registeredEndpoint !== endpoint) return true;
      const current = useAlertsStore.getState().remoteSyncState;
      return (
        current.deviceId === captured.deviceId &&
        current.registeredEndpoint === endpoint &&
        current.registrationId === captured.registrationId &&
        current.registeredVaultPublicKey === captured.registeredVaultPublicKey
      );
    };
    return this.runSerializedLifecycle(() =>
      inAlertsEndpointTurn(endpoint, async () => {
        await useAlertsStore.getState().hydrate();
        return this.performUnregisterDevice(
          endpoint,
          deviceId,
          preservesOwner,
          captured.registeredEndpoint === endpoint ? captured.registeredVaultPublicKey : undefined
        );
      })
    ).catch(error => {
      if (error instanceof AlertsRequestCancelled) return false;
      throw error;
    });
  }

  private deleteRetiredDevice(
    retirement: AlertsDeviceRetirement,
    shouldContinue?: () => boolean,
    signal?: AbortSignal
  ): Promise<boolean> {
    return inAlertsEndpointTurn(retirement.endpoint, async () => {
      if (signal?.aborted) return false;
      await useAlertsStore.getState().hydrate();
      const stillRetired = () => {
        const state = useAlertsStore.getState().remoteSyncState;
        return (
          !signal?.aborted &&
          shouldContinue?.() !== false &&
          !isActiveAlertsDevice(state, retirement) &&
          state.retiredDevices?.some(
            record =>
              record.id === retirement.id &&
              record.endpoint === retirement.endpoint &&
              record.deviceId === retirement.deviceId &&
              record.vaultPublicKey === retirement.vaultPublicKey &&
              record.registrationId === retirement.registrationId
          ) === true
        );
      };
      if (!stillRetired()) return false;
      const cleanup = new AlertsApiClient(this.deps);
      const removed = await cleanup.performUnregisterDevice(
        retirement.endpoint,
        retirement.deviceId,
        stillRetired,
        retirement.vaultPublicKey,
        signal
      );
      if (removed) await forgetRetirement(retirement, signal);
      return removed;
    }).catch(error => {
      if (error instanceof AlertsRequestCancelled) return false;
      throw error;
    });
  }

  private async performUnregisterDevice(
    endpoint: string,
    deviceId: string,
    shouldContinue: () => boolean,
    expectedVaultPublicKey?: string,
    signal?: AbortSignal
  ): Promise<boolean> {
    if (!isValidAlertsServiceUrl(endpoint, true)) return false;
    const state = useAlertsStore.getState().remoteSyncState;
    // A cleanup at a previous endpoint must keep the active session intact.
    const useSeparateSession = this.sessionEndpoint !== null && this.sessionEndpoint !== endpoint;
    const cleanupClient = useSeparateSession ? new AlertsApiClient(this.deps) : this;
    const checkRequest = () => {
      if (!shouldContinue()) throw new AlertsRequestCancelled();
    };
    const owningVault =
      expectedVaultPublicKey ??
      (state.deviceId === deviceId && state.registeredEndpoint === endpoint
        ? state.registeredVaultPublicKey
        : undefined);
    checkRequest();
    if (owningVault && (await this.signer.getPublicKey()) !== owningVault) return false;
    const response = await cleanupClient.requestAuthed<{ deleted?: boolean }>(
      endpoint,
      'DELETE',
      `/v1/devices/${encodeURIComponent(deviceId)}`,
      undefined,
      signal,
      checkRequest,
      false,
      owningVault
    );
    return response?.deleted === true;
  }

  async syncRules(context: RuleSyncContext, rules: AlertRule[]): Promise<{ synced: number; skipped?: string }> {
    const result = await this.requestWithConsent(
      context,
      (endpoint, checkSession) =>
        this.runSerializedLifecycle(() => this.performSyncRules(context, rules, endpoint, checkSession)),
      true
    );
    return result ?? { synced: 0, skipped: 'disabled' };
  }

  private async performSyncRules(
    context: RuleSyncContext,
    rules: AlertRule[],
    endpoint: string,
    checkSession: () => RemoteAlertPreferences
  ): Promise<{ synced: number; skipped?: string }> {
    const { snapshotRevision, registrationId, incompleteWatchCategories } = context;
    const checkRequest = () => {
      const live = checkSession();
      if (snapshotRevision === undefined) return live;
      const { preferences } = context;
      if (
        live.burnerWatchOptIn !== preferences.burnerWatchOptIn ||
        live.noteTagWakeupOptIn !== preferences.noteTagWakeupOptIn ||
        live.categories?.perps !== preferences.categories?.perps ||
        live.categories?.predictions !== preferences.categories?.predictions ||
        live.categories?.wallet !== preferences.categories?.wallet
      ) {
        throw new AlertsRequestCancelled();
      }
      return preferences;
    };
    try {
      checkRequest();
      const deviceId = await registeredAlertsDeviceId();
      checkRequest();
      const watchRevision =
        snapshotRevision ??
        (rules.some(rule => rule.id.startsWith('watch_')) ? await reserveWatchRevision(deviceId) : undefined);
      checkRequest();
      const syncTimestamp = Math.max(1, this.now(), this.lastRuleSyncAt + 1);
      this.lastRuleSyncAt = syncTimestamp;
      const accountRefs = new Map<string, string>();
      let synced = 0;
      const result = await this.requestAuthed<{ skipped?: string }>(
        endpoint,
        'PUT',
        '/v1/rules/sync',
        () => {
          const preferences = checkRequest();
          const latestRules = scopeWatchRulesForDevice(
            rules.filter(rule => syncableKindSet.has(rule.kind) && isRuleAllowedByPreferences(rule, preferences)),
            deviceId
          ).map(rule => serializeRemoteRule(rule, syncTimestamp, accountRefs, watchRevision));
          synced = latestRules.length;
          return {
            deviceId,
            rules: latestRules,
            ...(snapshotRevision === undefined ? {} : { snapshotRevision }),
            ...(registrationId ? { registrationId } : {}),
            ...(incompleteWatchCategories
              ? { watchSnapshotComplete: incompleteWatchCategories.length === 0, incompleteWatchCategories }
              : {})
          };
        },
        undefined,
        checkRequest
      );
      checkRequest();
      if (result?.skipped === 'stale_registration') {
        throw new AlertsApiError(400, 'invalid_device_id', 'Alert registration changed');
      }
      const current = useAlertsStore.getState().remoteSyncState;
      if (current.registeredEndpoint && current.registeredEndpoint !== endpoint) {
        return { synced: 0, skipped: 'superseded' };
      }
      if (current.deviceId && current.deviceId !== deviceId && current.registeredEndpoint === endpoint) {
        return { synced: 0, skipped: 'superseded' };
      }
      useAlertsStore.getState().setRemoteSyncState({
        profileRegistered: true,
        deviceId,
        lastSyncAt: syncTimestamp,
        lastError: null
      });
      return { synced };
    } catch (err) {
      if (err instanceof AlertsRequestCancelled) return { synced: 0, skipped: 'disabled' };
      if (snapshotRevision !== undefined && err instanceof AlertsApiError && err.code === 'invalid_device_id') {
        const store = useAlertsStore.getState();
        if (
          store.remoteSyncState.registrationId === registrationId &&
          (!store.remoteSyncState.registeredEndpoint || store.remoteSyncState.registeredEndpoint === endpoint)
        ) {
          store.setRemoteSyncState({
            profileRegistered: false,
            registrationId: undefined,
            registeredEndpoint: undefined
          });
        }
        return { synced: 0, skipped: 'stale_registration' };
      }
      throw err;
    }
  }

  private liveContext(context: RemoteAlertsEligibilityInput): RemoteAlertsEligibilityInput {
    return {
      ...context,
      resolveCurrentRemoteConfig: context.resolveCurrentRemoteConfig ?? this.deps.resolveCurrentRemoteConfig,
      resolveCurrentPreferences: context.resolveCurrentPreferences ?? this.deps.resolveCurrentPreferences
    };
  }

  private async requestWithConsent<T>(
    captured: RemoteAlertsEligibilityInput,
    send: (baseUrl: string, checkRequest: () => RemoteAlertPreferences) => Promise<T>,
    requireBinding = false
  ): Promise<T | undefined> {
    const getCurrentAccount = this.deps.getCurrentAccountPublicKey;
    const accountPublicKey = getCurrentAccount?.();
    const context = this.liveContext({
      ...captured,
      isCurrentWalletScope: () =>
        captured.isCurrentWalletScope?.() !== false && getCurrentAccount?.() === accountPublicKey
    });
    const platform = context.platform ?? detectPerpsPlatform();
    const snapshot = context.resolveCurrentRemoteConfig?.() ?? context.remoteConfig;
    const baseUrl = resolveAlertsApiUrl(snapshot, platform, context.envOverride);
    if (!baseUrl) return undefined;
    try {
      const expectedEndpoint = normalizeAlertsEndpoint(baseUrl);
      const { endpoint, checkSession } = this.bindRequestToSession(baseUrl, () =>
        allowedPreferences(context, platform, expectedEndpoint, snapshot?.network)
      );
      const owner = useAlertsStore.getState().remoteSyncState;
      const checkBound = () => {
        if (
          requireBinding &&
          (owner.registeredEndpoint || (owner.profileRegistered && owner.registrationId !== undefined))
        ) {
          const current = useAlertsStore.getState().remoteSyncState;
          if (
            owner.registeredEndpoint !== endpoint ||
            current.registeredEndpoint !== endpoint ||
            current.profileRegistered !== owner.profileRegistered ||
            current.deviceId !== owner.deviceId ||
            current.registrationId !== owner.registrationId ||
            current.registeredAccountPublicKey !== owner.registeredAccountPublicKey
          ) {
            throw new AlertsRequestCancelled();
          }
        }
        return checkSession();
      };
      const result = await send(endpoint, checkBound);
      checkBound();
      return result;
    } catch (error) {
      if (error instanceof AlertsRequestCancelled) return undefined;
      throw error;
    }
  }

  async pauseRule(
    context: RemoteAlertsEligibilityInput,
    ruleId: string,
    binding: { deviceId: string; registrationId: string; clientRevision: number }
  ): Promise<{ applied: boolean } | undefined> {
    return this.requestWithConsent(
      context,
      (baseUrl, checkRequest) => {
        const checkBinding = () => {
          const preferences = checkRequest();
          const registration = useAlertsStore.getState().remoteSyncState;
          if (
            registration.deviceId !== binding.deviceId ||
            registration.registrationId !== binding.registrationId ||
            registration.registeredEndpoint !== normalizeAlertsEndpoint(baseUrl)
          ) {
            throw new AlertsRequestCancelled();
          }
          return preferences;
        };
        return this.requestAuthed<{ applied: boolean }>(
          baseUrl,
          'POST',
          `/v1/rules/${encodeURIComponent(ruleId)}/pause`,
          binding,
          undefined,
          checkBinding
        );
      },
      true
    );
  }

  async deleteRule(context: RemoteAlertsEligibilityInput, ruleId: string, clientRevision?: number): Promise<boolean> {
    const result = await this.requestWithConsent(
      context,
      (baseUrl, checkRequest) =>
        this.requestAuthed(
          baseUrl,
          'DELETE',
          `/v1/rules/${encodeURIComponent(ruleId)}`,
          clientRevision === undefined ? undefined : { clientRevision },
          undefined,
          checkRequest
        ),
      true
    );
    return result !== undefined;
  }

  async snoozeRule(
    context: RemoteAlertsEligibilityInput,
    ruleId: string,
    durationMs: number,
    clientRevision?: number,
    expectedArmRevision?: number,
    expectedClientRevision?: number
  ): Promise<boolean> {
    return (
      (await this.snoozeRuleOutcome(
        context,
        ruleId,
        durationMs,
        clientRevision,
        expectedArmRevision,
        expectedClientRevision
      )) === 'applied'
    );
  }

  async snoozeRuleOutcome(
    context: RemoteAlertsEligibilityInput,
    ruleId: string,
    durationMs: number,
    clientRevision?: number,
    expectedArmRevision?: number,
    expectedClientRevision?: number,
    snoozedUntil?: number
  ): Promise<'applied' | 'rejected' | 'cancelled'> {
    const result = await this.requestWithConsent(
      context,
      (baseUrl, checkRequest) =>
        this.requestAuthed<{ applied?: boolean }>(
          baseUrl,
          'POST',
          `/v1/rules/${encodeURIComponent(ruleId)}/snooze`,
          {
            durationMs,
            ...(snoozedUntil === undefined ? {} : { snoozedUntil }),
            ...(clientRevision === undefined ? {} : { clientRevision }),
            ...(expectedArmRevision === undefined ? {} : { expectedArmRevision }),
            ...(expectedClientRevision === undefined ? {} : { expectedClientRevision })
          },
          undefined,
          checkRequest
        ),
      true
    );
    if (result === undefined) return 'cancelled';
    return result.applied === false ? 'rejected' : 'applied';
  }

  async reactivateRule(
    context: RemoteAlertsEligibilityInput,
    ruleId: string,
    reactivatedAt?: number,
    revision?: Pick<AlertRule, 'clientRevision' | 'armRevision'>,
    expectedSyncedClientRevision?: number
  ): Promise<boolean> {
    const result = await this.requestWithConsent(
      context,
      (baseUrl, checkRequest) =>
        this.requestAuthed(
          baseUrl,
          'POST',
          `/v1/rules/${encodeURIComponent(ruleId)}/reactivate`,
          {
            ...(typeof reactivatedAt === 'number' && Number.isFinite(reactivatedAt) && reactivatedAt > 0
              ? { reactivatedAt }
              : {}),
            ...(revision?.clientRevision === undefined ? {} : { clientRevision: revision.clientRevision }),
            ...(revision?.armRevision === undefined ? {} : { armRevision: revision.armRevision }),
            ...(expectedSyncedClientRevision === undefined ? {} : { expectedSyncedClientRevision })
          },
          undefined,
          checkRequest
        ),
      true
    );
    return result !== undefined;
  }

  async fetchInbox(
    context: RemoteAlertsEligibilityInput,
    since?: number,
    before?: RemoteInboxCursor
  ): Promise<RemoteInboxPage> {
    const result = await this.requestWithConsent(
      context,
      async (baseUrl, checkRequest) => {
        const deviceId = await registeredAlertsDeviceId();
        const registration = useAlertsStore.getState().remoteSyncState;
        const qsParams = new URLSearchParams({ deviceId });
        if (
          registration.deviceId === deviceId &&
          registration.registeredEndpoint === baseUrl &&
          registration.registrationId
        ) {
          qsParams.set('registrationId', registration.registrationId);
        }
        if (typeof since === 'number') qsParams.set('since', String(Math.floor(since)));
        if (before) {
          qsParams.set('beforeCreatedAt', String(before.beforeCreatedAt));
          qsParams.set('beforeEventId', before.beforeEventId);
        }
        const inbox = await this.requestAuthed<RemoteInboxPage>(
          baseUrl,
          'GET',
          `/v1/inbox?${qsParams.toString()}`,
          undefined,
          undefined,
          checkRequest
        );
        checkRequest();
        return {
          items: inbox.items,
          profileId: inbox.profileId || (Array.isArray(inbox.items) && inbox.items.length > 0 ? this.profileId : null)
        };
      },
      true
    );
    return {
      items: Array.isArray(result?.items) ? result.items : [],
      ...(result?.profileId ? { profileId: result.profileId } : {})
    };
  }

  async ackInbox(context: RemoteAlertsEligibilityInput, ids: string[]): Promise<boolean> {
    if (ids.length === 0) return true;
    const result = await this.requestWithConsent(
      context,
      async (baseUrl, checkRequest) => {
        const deviceId = await registeredAlertsDeviceId();
        const registration = useAlertsStore.getState().remoteSyncState;
        const registrationId =
          registration.deviceId === deviceId && registration.registeredEndpoint === baseUrl
            ? registration.registrationId
            : undefined;
        return this.requestAuthed(
          baseUrl,
          'POST',
          '/v1/inbox/ack',
          { ids, deviceId, ...(registrationId ? { registrationId } : {}) },
          undefined,
          checkRequest
        );
      },
      true
    );
    return result !== undefined;
  }

  async sendTestPush(
    context: RemoteAlertsEligibilityInput,
    target?: string | { accountPublicKey: string; network: string }
  ): Promise<RemoteTestPushResult> {
    const result = await this.requestWithConsent(
      context,
      async (baseUrl, checkRequest) => {
        if (typeof target !== 'object') {
          return this.requestAuthed<RemoteTestPushResult>(
            baseUrl,
            'POST',
            '/v1/profile/test-push',
            { deviceId: target ?? (await registeredAlertsDeviceId()) },
            undefined,
            checkRequest
          );
        }
        const { deviceId, registrationId, registeredVaultPublicKey } = useAlertsStore.getState().remoteSyncState;
        if (!deviceId || !registrationId || !registeredVaultPublicKey) throw new AlertsRequestCancelled();
        const checkBinding = () => {
          checkRequest();
          const current = useAlertsStore.getState().remoteSyncState;
          if (
            !current.profileRegistered ||
            !current.registeredScopeConfirmed ||
            current.registeredEndpoint !== baseUrl ||
            current.registeredAccountPublicKey !== target.accountPublicKey ||
            current.registeredNetwork !== target.network ||
            current.deviceId !== deviceId ||
            current.registrationId !== registrationId ||
            current.registeredVaultPublicKey !== registeredVaultPublicKey
          ) {
            throw new AlertsRequestCancelled();
          }
        };
        checkBinding();
        return this.requestAuthed<RemoteTestPushResult>(
          baseUrl,
          'POST',
          '/v1/profile/test-push',
          {
            deviceId,
            registrationId,
            accountRef: accountRefForPublicKey(target.accountPublicKey),
            network: target.network
          },
          undefined,
          checkBinding,
          true,
          registeredVaultPublicKey
        );
      },
      true
    );
    return result ?? { sent: false, delivered: 0 };
  }

  async deleteRemoteProfileBestEffort(
    _remoteConfig: BridgeConfigSnapshot | null | undefined,
    options: { platform?: PerpsPlatform; envOverride?: string; timeoutMs?: number } = {}
  ): Promise<boolean> {
    const recorded = useAlertsStore.getState().remoteSyncState;
    const { registeredEndpoint, registeredVaultPublicKey } = recorded;
    const activeEndpoint =
      registeredVaultPublicKey && registeredEndpoint && isValidAlertsServiceUrl(registeredEndpoint, true)
        ? registeredEndpoint
        : undefined;
    if (!activeEndpoint && !recorded.retiredDevices?.length) return false;

    const timeoutMs = options.timeoutMs ?? 800;
    const abortCtrl = new AbortController();
    const { signal } = abortCtrl;
    const timedOut = new Promise<false>(resolve =>
      signal.addEventListener('abort', () => resolve(false), { once: true })
    );
    const timer =
      timeoutMs > 0 ? setTimeout(() => abortCtrl.abort(new Error('reset cleanup timeout')), timeoutMs) : null;

    const cleanup = async () => {
      if (signal.aborted) return false;
      const vaultPublicKey = await this.signer.getPublicKey();
      if (signal.aborted || !vaultPublicKey) return false;
      const endpoint = recorded.registeredVaultPublicKey === vaultPublicKey ? activeEndpoint : undefined;
      const deletes = endpoint ? [this.deleteActiveProfile(endpoint, vaultPublicKey, recorded, signal)] : [];
      for (const retirement of recorded.retiredDevices ?? []) {
        // An active profile deletion already includes devices at that endpoint.
        if (retirement.vaultPublicKey === vaultPublicKey && retirement.endpoint !== endpoint) {
          deletes.push(this.deleteRetiredDevice(retirement, undefined, signal));
        }
      }
      const results = await Promise.all(deletes.map(deletion => deletion.catch(() => false)));
      return results.length > 0 && results.every(Boolean);
    };

    try {
      return await Promise.race([timedOut, this.runSerializedLifecycle(() => Promise.race([timedOut, cleanup()]))]);
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private deleteActiveProfile(
    endpoint: string,
    vaultPublicKey: string,
    recorded: AlertsRemoteSyncState,
    signal: AbortSignal
  ): Promise<boolean> {
    const checkBinding = (current = useAlertsStore.getState().remoteSyncState) => {
      if (
        signal.aborted ||
        current.registeredEndpoint !== endpoint ||
        current.registeredVaultPublicKey !== vaultPublicKey ||
        current.registrationId !== recorded.registrationId ||
        current.deviceId !== recorded.deviceId
      ) {
        throw new AlertsRequestCancelled();
      }
    };

    return inAlertsEndpointTurn(endpoint, async () => {
      if (signal.aborted) return false;
      await useAlertsStore.getState().hydrate();
      checkBinding();
      if ((await this.signer.getPublicKey()) !== vaultPublicKey) return false;
      checkBinding();
      const cleanupClient = this.sessionEndpoint === endpoint ? this : new AlertsApiClient(this.deps);
      const response = await cleanupClient.requestAuthed<{ deleted?: boolean }>(
        endpoint,
        'DELETE',
        '/v1/profile',
        undefined,
        signal,
        checkBinding,
        true,
        vaultPublicKey
      );
      if (response?.deleted !== true) return false;
      if (this.sessionEndpoint === endpoint) this.clearSession();
      const cleared = await updateDurableAlertsRemoteSyncState(state => {
        checkBinding(state);
        return {
          profileRegistered: false,
          registeredEndpoint: undefined,
          registeredAccountPublicKey: undefined,
          registeredNetwork: undefined,
          registeredScopeConfirmed: undefined,
          registeredVaultPublicKey: undefined,
          retiredDevices: state.retiredDevices?.filter(
            record => record.endpoint !== endpoint || record.vaultPublicKey !== vaultPublicKey
          ),
          deviceId: undefined,
          registrationId: undefined,
          pushTokenHash: undefined,
          lastSyncedPrivacyMode: undefined,
          lastSyncedQuietHoursJson: undefined,
          lastSyncedCategoriesJson: undefined,
          lastError: null
        };
      });
      if (!cleared) return false;
      await getStorageProvider()
        .remove([ALERTS_DEVICE_ID_KEY])
        .catch(() => {});
      return true;
    });
  }
}

export const sharedAlertsApiClient = new AlertsApiClient({
  resolveCurrentRemoteConfig: getBridgeConfigSnapshot,
  resolveCurrentPreferences: () => useAlertsStore.getState().preferences,
  getCurrentAccountPublicKey: () => useWalletStore.getState().currentAccount?.publicKey ?? undefined
});

export async function decryptRemoteAlertPayload(
  envelopeB64Url: string,
  context: { profileId: string; deviceId: string; eventId: string }
): Promise<Record<string, unknown> | null> {
  return sharedAlertsApiClient.decryptInboxEnvelope(envelopeB64Url, context);
}
