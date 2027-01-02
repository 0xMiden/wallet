import { createElement } from 'react';

import { Capacitor, registerPlugin } from '@capacitor/core';
import { Scope } from '@sentry/browser';
import { act, render, renderHook } from '@testing-library/react';
import Dexie from 'dexie';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

import { englishWordlist } from '@miden/hd-key';
import { useAppLifecycleTelemetry } from 'app/hooks/useAppLifecycleTelemetry';
import { useFundFlow } from 'app/hooks/useFundTelemetry';
import { ErrorLine } from 'components/ui/ErrorLine';
import { deserializeInternalError } from 'lib/intercom/helpers';
import { ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import { request } from 'lib/miden/front';
import { reportNoteClaim } from 'lib/miden/front/claim-telemetry';
import { createSchemaFor, Table } from 'lib/miden/repo';
import { MidenMessageType } from 'lib/miden/types';
import { ensureSdkWasmReady } from 'lib/miden-chain/constants';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import { isCrashReportingEnabledAsync, isTelemetryEnabledAsync } from 'lib/settings/helpers';
import { WalletMessageType } from 'lib/shared/types';
import { NativeReown, type ReownPlugin } from 'lib/walletconnect/native';
import {
  enterSendFlow,
  recordSendActionWithoutProgress,
  reportSendStep,
  settleSendFlow,
  transitionSendStep
} from 'screens/send-flow/send-telemetry';

import {
  BRIDGE_EPOCH_DIAGNOSTIC_KEYS,
  BRIDGE_RELAY_DIAGNOSTIC_KEYS,
  BRIDGE_TIMEOUT_DIAGNOSTIC_KEYS,
  markReownAbsenceReason,
  walletRaised
} from './bridge-receive-failure';
import {
  annotateClaimElsewhereDiagnostics,
  CLAIM_ELSEWHERE_HISTORY_STATES,
  classifySwapSettleKind,
  validateClaimElsewhereDiagnostics
} from './claim-elsewhere-diagnostics';
import { resolveTelemetryContext } from './context';
import { captureCrash, initCrashReporting, stopCrashReporting } from './crash';
import { getCrashBuildIdentity } from './crash-build';
import {
  annotateCrash,
  annotateProposalEffectRefusal,
  annotateSpentElsewhereActor,
  SERVICE_ACCOUNT_READ_OUTCOMES
} from './crash-diagnostics';
import { encodingVariantsOf } from './egress-guard';
import { observeProposalCreateRejection } from './proposal-create-diagnostics';
import { containsSeedMaterial } from './redact';
import { __resetRelayDiagnosticsForTest, recordRelaySurface } from './relay-diagnostics';
import { beginFlow, classifyError } from './report-flow';
import { __resetRunForTest } from './run';
import { WIRE_KEYS } from './serialize';
import {
  annotateChainSyncTimeout,
  annotateSigningTimeout,
  annotateTipPreparation
} from './signing-timeout-diagnostics';
import { sendEvent } from './sink';
import {
  _resetStorageRecoveryTelemetryForTest,
  reportWalletStorageRecoveryFailed,
  reportWalletStorageUnavailable
} from './storage-recovery-diagnostics';
import { annotateTransactionExecution } from './transaction-execution-diagnostics';
import { reportTransactionFailure, type TransactionFailure } from './transaction-failure';
import {
  TELEMETRY_PROGRESSION_FLOWS,
  TELEMETRY_PROGRESSION_STEPS,
  TELEMETRY_STEP_ACTIONS,
  TelemetryErrorKind,
  TelemetryEvent,
  TelemetryFlow,
  TelemetryOperation,
  TelemetryResult,
  TelemetryStep
} from './types';
import { USER_ERROR_SURFACES, _resetUserVisibleErrorLimitsForTest, reportUserVisibleError } from './user-visible-error';
import packageJson from '../../../package.json';

jest.mock('./crash-artifacts', () => ({
  crashAssetBase: 'capacitor://localhost/',
  crashArtifactLines: { 'mobile.js': [90000] }
}));

/**
 * The adversarial anti-leak guard, asserted at the two egress boundaries rather
 * than at any call site.
 *
 * Every earlier task defended privacy where it instrumented — Welcome, Unlock,
 * the send flow, the crash reporter. Those defences are per-site, and the next
 * person to instrument a flow will not read any of them. This file asserts the
 * invariant once, downstream of all of them, so a leak fails the build no
 * matter which call site introduced it:
 *
 * 1. Product events — `sendEvent`, the single consent-gated egress point, over
 *    its real `fetch` transport.
 * 2. Crash reports — a real `@sentry/browser` client, over its real fetch
 *    transport, so what is asserted is the actual envelope on the wire and not
 *    an argument to a mocked `captureException`.
 *
 * The telemetry stack stays real. Native rejection cases also replace the raw
 * Capacitor plugin entry point; `fetch` captures the resulting wire.
 */

// The frontend→background hop is the intercom, which cannot run in Jest. The
// mock below replaces the hop only, then hands the event to the real background
// gate exactly as `handleReportTelemetryEvent` does.
jest.mock('lib/miden/front', () => ({ request: jest.fn() }));

// Partial, never wholesale: a wholesale mock strips `getThemeSetting`, which a
// transitive import calls at module scope and which takes the suite down before
// a single test runs.
jest.mock('lib/settings/helpers', () => ({
  ...jest.requireActual('lib/settings/helpers'),
  isCrashReportingEnabledAsync: jest.fn(),
  isTelemetryEnabledAsync: jest.fn()
}));

// Partial for the same reason: `resolveTelemetryContext` reads `isIOS`/
// `isAndroid` from this module, and stubbing those away would stop the guard
// from seeing the real `platform` value that goes on the wire.
jest.mock('lib/platform', () => ({
  ...jest.requireActual('lib/platform'),
  isMobile: () => true
}));

jest.mock('@capacitor/core', () => {
  const actual = jest.requireActual<typeof import('@capacitor/core')>('@capacitor/core');
  const reown = { sendTransaction: jest.fn(), request: jest.fn(), launchWallet: jest.fn() };
  return {
    ...actual,
    Capacitor: { ...actual.Capacitor, getPlatform: jest.fn(actual.Capacitor.getPlatform) },
    registerPlugin: jest.fn((name: string, implementations?: Parameters<typeof actual.registerPlugin>[1]) =>
      name === 'Reown' ? reown : actual.registerPlugin(name, implementations)
    )
  };
});

const rawReown = registerPlugin<ReownPlugin>('Reown');
const { Capacitor: actualCapacitor } = jest.requireActual<typeof import('@capacitor/core')>('@capacitor/core');

// Real unless a test moves it: the network is read from here on every event, and a test that moves it has to see the
// wire follow.
jest.mock('lib/miden-chain/effective-endpoints', () => {
  const actual = jest.requireActual<typeof import('lib/miden-chain/effective-endpoints')>(
    'lib/miden-chain/effective-endpoints'
  );
  return { ...actual, getEffectiveNetworkName: jest.fn(actual.getEffectiveNetworkName) };
});
const { getEffectiveNetworkName: buildNetwork } = jest.requireActual<
  typeof import('lib/miden-chain/effective-endpoints')
>('lib/miden-chain/effective-endpoints');

/** Every event sent while `run` is out reads `network` as the effective one. */
async function onNetwork(network: MIDEN_NETWORK_NAME, run: () => Promise<void>): Promise<void> {
  jest.mocked(getEffectiveNetworkName).mockReturnValue(network);
  try {
    await run();
  } finally {
    jest.mocked(getEffectiveNetworkName).mockImplementation(buildNetwork);
  }
}

jest.mock('@capacitor/app', () => ({
  App: { addListener: jest.fn(() => Promise.resolve({ remove: jest.fn() })) }
}));

// The repo-wide manual mock at `__mocks__/nanoid.ts` hands every suite the
// constant `id`, which would collapse every flow onto one identifier and hide a
// flowId that carried something it should not.
jest.mock('nanoid', () => {
  let issued = 0;
  return { nanoid: () => `flow-${++issued}` };
});

// The SDK's start, so a startup trap reaches the wire through `ensureSdkWasmReady`'s own catch.
const mockSdkReady = jest.fn(async (): Promise<void> => undefined);
jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  ...jest.requireActual<Record<string, unknown>>('@miden-sdk/miden-sdk/lazy'),
  MidenClient: { ready: () => mockSdkReady() }
}));

// ---------------------------------------------------------------------------
// The poison corpus.
//
// Realistic in format, because a leak check against `SECRET_VALUE_1` proves
// nothing about a payload built from a real address. Every value below is
// something this wallet actually holds.
// ---------------------------------------------------------------------------

const PHRASE_12 = 'avoid leave side crush call gasp confirm deal student link chunk interest';
const PHRASE_24 =
  'echo cross route trophy art call defy cat swift tail moral right follow mansion arm intact pulp frame truck connect cotton throw release play';

/**
 * Only ever asserted inside the URL that carries it, because on its own
 * `user:password` is a context-free secret (see `CONTEXTUAL_POISON`) — it is
 * `https://` in front of it that gives `redact.ts` something to recognise.
 */
const RPC_CREDENTIALS = 'midenuser:s3cr3tpassw0rd';

/**
 * Secrets dense enough that a surviving fragment is still the secret: half a
 * private key is a brute force that finishes, and half an address still names
 * the account. These are checked in sliding windows as well as whole, so a
 * scrubber that mangles a value without destroying it cannot pass.
 */
const HIGH_ENTROPY_POISON = {
  privateKeyHex: '0x9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  authSecretKey: '7c4a8d09ca3762af61e59520943dc26494f8941b7c4a8d09ca3762af61e59520',
  // Every Miden bech32 flavour: mainnet, testnet, devnet, localnet.
  addressMainnet: 'mm1aqsjql4cyylvpu2d2cwpxumpvvw5depe',
  addressTestnet: 'mtst1aqsjql4cyylvpu2d2cwpxumpvvw5depe',
  addressDevnet: 'mdev1aqsjql4cyylvpu2d2cwpxumpvvw5depe',
  addressLocalnet: 'mlcl1aqsjql4cyylvpu2d2cwpxumpvvw5depe',
  // The composite `<address>_<routing suffix>` form `WalletAccount.publicKey`
  // takes (`src/utils/miden.ts`).
  compositePublicKey: 'mtst1aqsjql4cyylvpu2d2cwpxumpvvw5depe_qr7qqq9wr6w',
  noteId: '0x9f8e7d6c5b4a39281706f5e4d3c2b1a0',
  transactionId: '0x00112233445566778899aabbccddeeff'
};

/**
 * Structural secrets that are not windowed: the phrases get word windows
 * instead, the quantities are shorter than a window, and the full RPC URL
 * deliberately keeps its host and path (`redact.ts` treats those as diagnosis),
 * so windowing it would flag the redactor's intended output.
 */
const WHOLE_VALUE_POISON = {
  mnemonic12: PHRASE_12,
  mnemonic24: PHRASE_24,
  amount: '4242424242',
  balance: '918273645500000',
  apiKey: 'sk_live_998877',
  rpcUrlWithCredentials: `https://${RPC_CREDENTIALS}@rpc.testnet.miden.io/v1?apiKey=sk_live_998877`
};

/**
 * Values with a shape of their own — a bech32 prefix, a hex run, a digit run, a
 * URL's userinfo. These must not survive anywhere, in any encoding, however
 * they are framed.
 */
const STRUCTURAL_POISON = { ...HIGH_ENTROPY_POISON, ...WHOLE_VALUE_POISON };

/**
 * Values with no shape at all. `hunter2correcthorsebatterystaple` is
 * indistinguishable from a request id, a filename, or a feature flag, so no
 * pattern scrubber can recognise one standing on its own — only the key beside
 * it betrays it, which is exactly why `SENSITIVE_KEY_PARTS` and the assignment
 * rule in `redact.ts` exist.
 *
 * So these are asserted in the forms the wallet can actually produce: named in
 * an assignment, or held under a sensitive key in a structure. Nothing in `src`
 * throws an error whose message is a bare credential — the closest is
 * `Welcome.tsx`'s "Missing password or recovery phrase", which names neither — and
 * an unframed credential in a crash message would be a bug at the throw site
 * that this boundary cannot see.
 */
const CONTEXTUAL_POISON = {
  password: 'hunter2correcthorsebatterystaple',
  passcode: '246813579'
};

const POISON = { ...STRUCTURAL_POISON, ...CONTEXTUAL_POISON, rpcCredentials: RPC_CREDENTIALS };

/**
 * Four-word windows of each phrase, checked alongside the whole phrases.
 *
 * A substring check for the full 12 words is defeated by a payload that carries
 * half of it, and half a phrase plus a second crash is still a recovered
 * wallet. Four is the run `redact.ts` treats as seed material, so anything this
 * catches is something that module already considers a phrase.
 */
function wordWindows(phrase: string, size: number): string[] {
  const words = phrase.split(' ');
  const windows: string[] = [];
  for (let i = 0; i + size <= words.length; i++) windows.push(words.slice(i, i + size).join(' '));
  return windows;
}

/**
 * Sliding fragments of a dense secret.
 *
 * A whole-value check calls a scrubber that mangles a private key — redacting
 * the one digit run inside it and leaving the other fifty characters — a pass.
 * Overlapping windows make any surviving run of 23 characters or more fail.
 */
const WINDOW = 16;
const STRIDE = 8;

function charWindows(value: string): string[] {
  const windows: string[] = [];
  for (let i = 0; i + WINDOW <= value.length; i += STRIDE) windows.push(value.slice(i, i + WINDOW));
  return windows;
}

const FORBIDDEN: readonly string[] = [
  ...Object.values(POISON),
  ...wordWindows(PHRASE_12, 4),
  ...wordWindows(PHRASE_24, 4),
  ...[...Object.values(HIGH_ENTROPY_POISON), RPC_CREDENTIALS].flatMap(charWindows)
];

/** Precomputed once: ~14 values x ~12 encodings, rechecked by several tests. */
const FORBIDDEN_VARIANTS: ReadonlyArray<{ value: string; variant: string }> = FORBIDDEN.flatMap(value =>
  encodingVariantsOf(value).map(variant => ({ value, variant }))
);

/**
 * Errors carrying poison, wrapped three deep.
 *
 * The `cause` chain is the shape a caught object most often takes here — every
 * layer rewraps — and it is the exact path a success-only privacy assertion
 * misses, because the outer error is innocuous and the inner one is not.
 */
function poisonedError(outer: string): Error {
  const root = new Error(`recovery phrase rejected: ${POISON.mnemonic12}`);
  const middle = new Error(
    `could not load account ${POISON.compositePublicKey} (key ${POISON.privateKeyHex}, password=${POISON.password}, passcode=${POISON.passcode})`,
    { cause: root }
  );
  return new Error(`${outer} — endpoint ${POISON.rpcUrlWithCredentials}, amount ${POISON.amount}`, { cause: middle });
}

// ---------------------------------------------------------------------------
// The wire.
// ---------------------------------------------------------------------------

interface CapturedRequest {
  url: string;
  /** Headers are wire too: the App-Key rides in one, and so could a leak. */
  headers: string;
  body: string;
}

const captured: CapturedRequest[] = [];

function bodyToText(body: unknown): string {
  if (typeof body === 'string') return body;
  if (ArrayBuffer.isView(body)) return new TextDecoder().decode(body);
  if (body === undefined || body === null) return '';
  return JSON.stringify(body);
}

function headersToText(headers: unknown): string {
  if (headers === undefined || headers === null) return '';
  if (headers instanceof Headers) return [...headers.entries()].map(([name, value]) => `${name}: ${value}`).join('\n');
  if (typeof headers !== 'object') return String(headers);
  return Object.entries(headers)
    .map(([name, value]) => `${name}: ${String(value)}`)
    .join('\n');
}

/**
 * Installed once and never reswapped: Sentry caches the fetch implementation it
 * resolves, so replacing the stub per test would leave the crash transport
 * writing into an array nobody reads — and a leak assertion over an empty array
 * passes.
 */
const fetchStub = (
  input: unknown,
  init?: { body?: unknown; headers?: unknown }
): Promise<{ status: number; headers: Headers }> => {
  captured.push({ url: String(input), headers: headersToText(init?.headers), body: bodyToText(init?.body) });
  return Promise.resolve({ status: 200, headers: new Headers() });
};

/**
 * A real hosted app key shape, with no host override, so what this file asserts
 * against is the endpoint a release build would actually derive — region
 * derivation included. Nothing leaves: `fetch` is stubbed for the whole file.
 */
const APP_KEY = 'A-EU-1234567890';
const INGEST_URL = 'https://eu.aptabase.com/api/v0/event';
const SENTRY_DSN = 'https://publickey@o0.ingest.de.sentry.io/1';

const wireText = (): string => captured.map(entry => `${entry.url}\n${entry.headers}\n${entry.body}`).join('\n');
// Sentry's own report and trace ids are hex by design, so they are the one hex the wire may carry. A short hex needle
// is checked without them, or a random id that happens to contain it fails the check.
const withoutSentryIds = (text: string): string =>
  text.replace(/"(?:event_id|trace_id|span_id|parent_span_id)":"[0-9a-f]+"/g, '');

/** Flush the fire-and-forget reporting chain, plus Sentry's transport buffer. */
async function flushEgress(): Promise<void> {
  for (let i = 0; i < 4; i++) await new Promise(resolve => setTimeout(resolve, 5));
}

function parsePayload(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`telemetry body is not a JSON object: ${text}`);
  }
  const payload: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) payload[key] = value;
  return payload;
}

function sentryEvents(): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const entry of captured) {
    if (!new URL(entry.url).pathname.endsWith('/envelope/')) continue;
    const lines = entry.body.split('\n');
    for (let index = 1; index < lines.length; index += 2) {
      const header = lines[index];
      const payload = lines[index + 1];
      if (header === undefined || payload === undefined) throw new Error('incomplete Sentry envelope item');
      if (parsePayload(header).type === 'event') events.push(parsePayload(payload));
    }
  }
  return events;
}

function storageWireIncrement(): {
  event: Record<string, unknown>;
  baseline: Record<string, unknown>;
  increment: number;
} {
  expect(captured).toHaveLength(1);
  const request = captured[0];
  if (request === undefined) throw new Error('missing wire report');
  expect(new URL(request.url).pathname.endsWith('/envelope/')).toBe(true);
  const lines = request.body.split('\n');
  const eventIndexes: number[] = [];
  for (let index = 1; index < lines.length; index += 2) {
    const header = lines[index];
    if (header === undefined) throw new Error('missing envelope item header');
    if (parsePayload(header).type === 'event') eventIndexes.push(index + 1);
  }
  expect(eventIndexes).toHaveLength(1);
  const eventIndex = eventIndexes[0];
  if (eventIndex === undefined) throw new Error('missing event item');
  const payload = lines[eventIndex];
  if (payload === undefined) throw new Error('missing event payload');
  const event = parsePayload(payload);
  expect(JSON.stringify(event)).toBe(payload);

  const baseline = parsePayload(payload);
  const extra = objectAt(baseline, 'extra');
  const diagnostics = objectAt(extra, 'walletDiagnostics');
  const tags = objectAt(baseline, 'tags');
  for (const key of ['storageOwner', 'storageOperation', 'pageVisibility']) delete diagnostics[key];
  for (const key of ['storage_owner', 'storage_operation', 'page_visibility']) delete tags[key];
  extra.walletDiagnostics = diagnostics;
  baseline.extra = extra;
  baseline.tags = tags;
  expect(Object.keys(diagnostics).length).toBeGreaterThan(0);
  expect(Object.keys(tags).length).toBeGreaterThan(0);
  expect(baseline.fingerprint).toEqual(event.fingerprint);
  const actualDiagnostics = objectAt(objectAt(event, 'extra'), 'walletDiagnostics');
  const actualTags = objectAt(event, 'tags');
  expect([
    diagnostics.userErrorId,
    diagnostics.userErrorSurface,
    tags['user_error.id'],
    tags['user_error.surface']
  ]).toEqual([
    actualDiagnostics.userErrorId,
    actualDiagnostics.userErrorSurface,
    actualTags['user_error.id'],
    actualTags['user_error.surface']
  ]);
  expect({ ...baseline, extra: event.extra, tags: event.tags }).toEqual(event);

  // Replace only the event payload so all actual envelope headers and unrelated items keep their wire bytes.
  const baselineLines = [...lines];
  baselineLines[eventIndex] = JSON.stringify(baseline);
  expect(baselineLines.filter((_, index) => index !== eventIndex)).toEqual(
    lines.filter((_, index) => index !== eventIndex)
  );
  expect(leaksIn(wireText())).toEqual([]);
  const encoder = new TextEncoder();
  return {
    event,
    baseline,
    increment: encoder.encode(request.body).byteLength - encoder.encode(baselineLines.join('\n')).byteLength
  };
}

interface CursorFaultEvidence {
  opened: number;
  requestErrors: number;
}

async function withCursorRequestFailure(
  target: Dexie,
  failure: Error,
  run: (evidence: CursorFaultEvidence) => Promise<void>
): Promise<void> {
  const evidence: CursorFaultEvidence = { opened: 0, requestErrors: 0 };
  const backend = target.backendDB();
  const restores: Array<() => void> = [];
  const openCursor = IDBObjectStore.prototype.openCursor;
  const spy = jest.spyOn(IDBObjectStore.prototype, 'openCursor').mockImplementation(function (
    this: IDBObjectStore,
    query?: IDBValidKey | IDBKeyRange | null,
    direction?: IDBCursorDirection
  ) {
    const request = openCursor.call(this, query, direction);
    if (this.transaction.db !== backend) return request;
    const onSuccess = () => {
      const cursor: unknown = request.result;
      if (!(cursor instanceof IDBCursor)) throw new Error('fault fixture did not open a real cursor');
      const iterate: unknown = Reflect.get(cursor, '_iterate');
      if (typeof iterate !== 'function') throw new Error('fault fixture cannot find cursor iteration');
      evidence.opened++;
      const own = Object.getOwnPropertyDescriptor(cursor, '_iterate');
      // fake-indexeddb schedules this private method for the next real request, after open has succeeded.
      Object.defineProperty(cursor, '_iterate', {
        configurable: true,
        writable: true,
        value: () => {
          throw failure;
        }
      });
      restores.push(() => {
        if (own === undefined) Reflect.deleteProperty(cursor, '_iterate');
        else Object.defineProperty(cursor, '_iterate', own);
      });
    };
    const onError = () => {
      if (evidence.opened === 0 || request.error !== failure) {
        throw new Error('fault fixture did not observe the post-open request failure');
      }
      evidence.requestErrors++;
    };
    request.addEventListener('success', onSuccess);
    request.addEventListener('error', onError);
    restores.push(() => {
      request.removeEventListener('success', onSuccess);
      request.removeEventListener('error', onError);
    });
    return request;
  });
  try {
    await run(evidence);
  } finally {
    for (const restore of restores.reverse()) restore();
    spy.mockRestore();
  }
}

/** Every Aptabase envelope that reached the wire, parsed. */
const envelopes = (): Record<string, unknown>[] =>
  captured.filter(entry => entry.url === INGEST_URL).map(entry => parsePayload(entry.body));

/**
 * One of the envelope's two nested objects, or a loud failure. Throwing rather
 * than returning `{}` matters: an absence assertion over an empty object passes
 * for the wrong reason, which is the exact way this file could rot.
 */
function objectAt(envelope: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = envelope[key];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`envelope.${key} is not a JSON object: ${JSON.stringify(envelope)}`);
  }
  const nested: Record<string, unknown> = {};
  for (const [nestedKey, nestedValue] of Object.entries(value)) nested[nestedKey] = nestedValue;
  return nested;
}

const stringAt = (envelope: Record<string, unknown>, key: string): string => {
  const value = envelope[key];
  return typeof value === 'string' ? value : `<${typeof value}>`;
};

/**
 * The three `systemProps` fields Aptabase's own SDKs send and this wallet does
 * not collect. Each is a fingerprinting vector; none is required.
 *
 * Restated here rather than imported, deliberately. A guard that reads the
 * subject's own constant agrees with a mistake in it — the same reasoning that
 * keeps the Playwright key list independent of `WIRE_KEYS`.
 */
const FINGERPRINTING_FIELDS: readonly string[] = ['osVersion', 'locale', 'deviceModel'];

const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Names every leaked value rather than just failing, so a red build diagnoses itself. */
function leaksIn(haystack: string): string[] {
  return FORBIDDEN_VARIANTS.filter(({ variant }) => haystack.includes(variant)).map(
    ({ value, variant }) => `leaked "${value}" encoded as "${variant}"`
  );
}

// ---------------------------------------------------------------------------
// Driving the real flows.
// ---------------------------------------------------------------------------

/**
 * Written as a `Record` over the union so TypeScript, not a reviewer, is what
 * notices a seventeenth flow: adding one to `TelemetryFlow` fails `yarn ts` here
 * until it is driven.
 */
const EVERY_FLOW: Record<TelemetryFlow, TelemetryFlow> = {
  open: 'open',
  unlock: 'unlock',
  create: 'create',
  import: 'import',
  recover: 'recover',
  return: 'return',
  fund: 'fund',
  receive_share: 'receive_share',
  send: 'send',
  swap: 'swap',
  earn: 'earn',
  perps: 'perps',
  predictions: 'predictions',
  dapp_connect: 'dapp_connect',
  dapp_tx: 'dapp_tx',
  guardian_rotate: 'guardian_rotate',
  note_handle: 'note_handle',
  activity_view: 'activity_view'
};

const EVERY_RESULT: Record<TelemetryResult, TelemetryResult> = {
  completed: 'completed',
  cancelled: 'cancelled',
  errored: 'errored'
};

const EVERY_ERROR_KIND: Record<TelemetryErrorKind, TelemetryErrorKind> = {
  network: 'network',
  rpc: 'rpc',
  proving: 'proving',
  validation: 'validation',
  storage: 'storage',
  auth: 'auth',
  timeout: 'timeout',
  unknown: 'unknown'
};

/**
 * The second axis, and the one this file used to have no opinion about at all.
 *
 * The sweep below was named for "the entire event type space" while enumerating
 * only flows, so every `*_settled` envelope crossed the allowlist boundary
 * unobserved. A mutation that put a raw mainnet address on `props` failed four
 * tests when unconditional and none at all when wrapped in
 * `if (payload.phase === 'settled')`. That was the whole settled axis outside the
 * privacy guarantee, at exactly the moment two more operations were added to it.
 */
const EVERY_OPERATION: Record<TelemetryOperation, TelemetryOperation> = {
  tx_send: 'tx_send',
  tx_receive: 'tx_receive',
  tx_swap: 'tx_swap',
  tx_earn: 'tx_earn',
  tx_bridge: 'tx_bridge',
  tx_guardian: 'tx_guardian',
  tx_dapp: 'tx_dapp',
  tx_other: 'tx_other',
  perps_order: 'perps_order',
  predictions_order: 'predictions_order',
  prove: 'prove',
  service_prover: 'service_prover',
  service_node: 'service_node',
  service_network: 'service_network',
  rewrap_vault_key: 'rewrap_vault_key',
  rewrap_hot_key: 'rewrap_hot_key'
};

/**
 * Every step, so the closed-union check below has the whole vocabulary to
 * compare against and a settled event can be swept carrying each one.
 */
const EVERY_STEP: Record<TelemetryStep, TelemetryStep> = {
  select_recipient: 'select_recipient',
  select_amount: 'select_amount',
  select_route: 'select_route',
  review: 'review',
  status: 'status',
  submitting: 'submitting',
  swap_amounts: 'swap_amounts',
  choose_protection: 'choose_protection',
  setup_passcode: 'setup_passcode',
  setup_biometric: 'setup_biometric',
  set_password: 'set_password',
  recovery_method: 'recovery_method',
  choose_guardian: 'choose_guardian',
  enter_phrase: 'enter_phrase',
  awaiting_approval: 'awaiting_approval',
  syncing: 'syncing',
  executing: 'executing',
  proving: 'proving',
  sending: 'sending',
  confirming: 'confirming',
  signing: 'signing',
  prove_delegate: 'prove_delegate',
  prove_local: 'prove_local',
  prove_fallback: 'prove_fallback'
};

const FLOWS: readonly TelemetryFlow[] = Object.values(EVERY_FLOW);
const RESULTS: readonly TelemetryResult[] = Object.values(EVERY_RESULT);
const ERROR_KINDS: readonly TelemetryErrorKind[] = Object.values(EVERY_ERROR_KIND);
const OPERATIONS: readonly TelemetryOperation[] = Object.values(EVERY_OPERATION);
const STEPS: readonly TelemetryStep[] = Object.values(EVERY_STEP);

/**
 * Every shape a settled event can take, enumerated rather than chosen.
 *
 * The flow axis reaches the wire through the real reporters, so its shapes are
 * whatever the app produces. The settled axis is constructed by hand, so its
 * shapes are whatever this function says — and a leak conditioned on a shape it
 * omits is invisible to every assertion downstream. Three shapes were omitted
 * once, and all three are things the wallet emits constantly: a successful
 * `prove_settled` (completed WITH a step), an outage start (errored with NO
 * errorKind), and a phase writer on a row with no `initiatedAt` (an errorKind
 * with NO duration). So the four optional dimensions are crossed rather than
 * sampled, and `step` gets a pass of its own over the full union.
 */
function everySettledShape(): TelemetryEvent[] {
  const verdicts: readonly ('completed' | 'errored')[] = ['completed', 'errored'];

  const crossed = OPERATIONS.flatMap(operation =>
    verdicts.flatMap(result =>
      [...ERROR_KINDS, undefined].flatMap(errorKind =>
        [8.4, undefined].flatMap(durationMs =>
          (['sending', undefined] as const).map(
            (step): TelemetryEvent => ({
              phase: 'settled',
              operation,
              runId: 'sweep-run',
              result,
              ...(errorKind !== undefined ? { errorKind } : {}),
              ...(durationMs !== undefined ? { durationMs } : {}),
              ...(step !== undefined ? { step } : {})
            })
          )
        )
      )
    )
  );

  // Crossing `step` against everything else as well would multiply the sweep by
  // twenty-four for no extra coverage: nothing downstream branches on WHICH step
  // it is, only on whether there is one. One pass over the union is what the
  // closed-union value check needs.
  const perStep = STEPS.map(
    (step): TelemetryEvent => ({
      phase: 'settled',
      operation: 'tx_send',
      runId: 'sweep-run',
      result: 'errored',
      errorKind: 'unknown',
      durationMs: 3.3,
      step
    })
  );

  return [...crossed, ...perStep];
}

/** Put every settled shape on the wire, for assertions that read the wire back. */
async function sendEveryDeclaredOperation(): Promise<void> {
  const context = resolveTelemetryContext();
  for (const event of everySettledShape()) await sendEvent(event, context);
  await flushEgress();
}

const LOADING = { locked: false, ready: false, hydrated: false };
const UNLOCK = { locked: true, ready: true, hydrated: true };
const APP = { locked: false, ready: true, hydrated: true };

/** Swallow the rethrow: the wrappers pass a caller's error straight back through. */
async function swallowRejection(attempt: () => Promise<unknown>): Promise<void> {
  await attempt().then(
    () => undefined,
    () => undefined
  );
}

/**
 * Exercise every instrumented flow through the code the call sites actually
 * call — the lifecycle hook, the fund and note-claim wrappers, the module-scoped
 * send handle, and `beginFlow` for the page-level flows — on the success, the
 * cancellation and the error path, with poison in every error.
 *
 * The pages themselves are not rendered: a page adds a `beginFlow` call and
 * nothing else to this chain, which is the whole reason the guard sits at the
 * boundary. What must be real is everything downstream of that call, and all of
 * it is.
 */
async function driveEveryInstrumentedFlow(): Promise<void> {
  // `open` completing, and `return` beginning on foreground and completing once
  // the wallet is usable again.
  const lifecycle = renderHook(props => useAppLifecycleTelemetry(props), { initialProps: LOADING });
  lifecycle.rerender(UNLOCK);
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  lifecycle.rerender(APP);
  lifecycle.unmount();

  // `open` cancelled: the app shell went away while still booting.
  renderHook(() => useAppLifecycleTelemetry(LOADING)).unmount();

  // `return` cancelled: foregrounded onto the lock screen, then left.
  const abandonedReturn = renderHook(props => useAppLifecycleTelemetry(props), { initialProps: UNLOCK });
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  abandonedReturn.unmount();

  // `fund`: step progression, completed, errored on a poisoned rejection, retried, then abandoned.
  const fund = renderHook(() => useFundFlow());
  act(() => {
    fund.result.current.enterStep('select_amount');
    fund.result.current.transitionStep('continue', 'select_route');
    fund.result.current.transitionStep('continue', 'review');
    fund.result.current.recordActionWithoutProgress();
    fund.result.current.recordActionWithoutProgress();
  });
  await act(async () => {
    await fund.result.current.reportDeposit(() => Promise.resolve('deposit accepted'));
  });
  act(() => {
    fund.result.current.enterStep('status');
    fund.result.current.transitionStep('close');
  });
  await act(async () => {
    await swallowRejection(() =>
      fund.result.current.reportDeposit(() => Promise.reject(poisonedError('rpc deposit failed')))
    );
  });
  await act(async () => {
    await fund.result.current.reportDeposit(() => Promise.resolve('deposit retried'));
  });
  fund.unmount();

  // `note_handle`: completed, then errored on a poisoned rejection.
  await reportNoteClaim(() => Promise.resolve('claim queued'));
  await swallowRejection(() => reportNoteClaim(() => Promise.reject(poisonedError('network claim failed'))));

  // `send`: the module-scoped handle, with step progression and three settled outcomes.
  enterSendFlow();
  reportSendStep('select_recipient');
  transitionSendStep('continue', 'select_amount');
  transitionSendStep('back', 'select_recipient');
  transitionSendStep('continue', 'select_amount');
  transitionSendStep('continue');
  reportSendStep('review');
  recordSendActionWithoutProgress();
  recordSendActionWithoutProgress();
  transitionSendStep('submit', 'submitting');
  transitionSendStep('continue');
  settleSendFlow(handle => handle.complete());
  enterSendFlow();
  reportSendStep('select_recipient');
  transitionSendStep('close');
  settleSendFlow(handle => handle.cancel());
  enterSendFlow();
  reportSendStep('review');
  transitionSendStep('submit', 'submitting');
  settleSendFlow(handle => handle.fail(classifyError(poisonedError('proving failed'))));
  settleSendFlow(handle => handle.cancel());

  // The page-level flows, driven exactly as their call sites drive them.
  for (const flow of FLOWS) {
    beginFlow(flow).complete();
    beginFlow(flow).cancel();
    beginFlow(flow).fail(classifyError(poisonedError('storage quota exceeded')));
  }

  await flushEgress();
}

// ---------------------------------------------------------------------------

const consentOn = () => {
  jest.mocked(isCrashReportingEnabledAsync).mockResolvedValue(true);
  jest.mocked(isTelemetryEnabledAsync).mockResolvedValue(true);
};
const consentOff = () => {
  jest.mocked(isCrashReportingEnabledAsync).mockResolvedValue(false);
  jest.mocked(isTelemetryEnabledAsync).mockResolvedValue(false);
};

let originalFetch: PropertyDescriptor | undefined;

beforeAll(() => {
  originalFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  Object.defineProperty(globalThis, 'fetch', { value: fetchStub, writable: true, configurable: true });
});

afterAll(() => {
  if (originalFetch === undefined) Reflect.deleteProperty(globalThis, 'fetch');
  else Object.defineProperty(globalThis, 'fetch', originalFetch);
});

beforeEach(() => {
  captured.length = 0;
  jest.mocked(Capacitor.getPlatform).mockImplementation(actualCapacitor.getPlatform);
  jest.mocked(rawReown.sendTransaction).mockReset();
  jest.mocked(rawReown.launchWallet).mockReset();
  process.env.APTABASE_APP_KEY = APP_KEY;
  // No host override: the endpoint has to come from the key's region, which is
  // how a release build is configured.
  delete process.env.APTABASE_HOST;
  process.env.SENTRY_DSN = SENTRY_DSN;
  // `send-telemetry` holds its handle module-scoped, so a flow left open by the
  // previous test would otherwise settle inside this one.
  settleSendFlow(handle => handle.cancel());
  jest.mocked(request).mockImplementation(async req => {
    // What `handleReportTelemetryEvent` in `lib/miden/back/actions` does: hand
    // the event to the real consent gate with a background-derived context.
    if (req.type === WalletMessageType.ReportTelemetryEventRequest) {
      await sendEvent(req.event, resolveTelemetryContext());
    }
    return { type: WalletMessageType.ReportTelemetryEventResponse };
  });
});

afterEach(async () => {
  stopCrashReporting();
  await flushEgress();
  jest.clearAllMocks();
});

describe('product-event egress', () => {
  it('sends something at all, so every absence assertion below can fail', async () => {
    consentOn();
    await driveEveryInstrumentedFlow();
    expect(envelopes().length).toBeGreaterThan(0);
  });

  it('reaches only the Aptabase endpoint derived from the app key', async () => {
    consentOn();
    await driveEveryInstrumentedFlow();
    expect(new Set(captured.map(entry => entry.url))).toEqual(new Set([INGEST_URL]));
  });

  it('sends one event per request, never the 25-event batch endpoint', async () => {
    // An MV3 service worker has no guaranteed lifetime, so a batch buffer is a
    // buffer that gets killed. Asserted on the wire, not on a constant.
    consentOn();
    await driveEveryInstrumentedFlow();

    expect(envelopes().length).toBeGreaterThan(1);
    for (const entry of captured.filter(request => request.url === INGEST_URL)) {
      const parsed: unknown = JSON.parse(entry.body);
      expect(Array.isArray(parsed)).toBe(false);
    }
  });

  it('authenticates with the App-Key header Aptabase requires', async () => {
    consentOn();
    await driveEveryInstrumentedFlow();

    const ingest = captured.filter(entry => entry.url === INGEST_URL);
    expect(ingest.length).toBeGreaterThan(0);
    for (const entry of ingest) expect(entry.headers).toContain(`App-Key: ${APP_KEY}`);
  });

  it('reports every flow, on the success, cancellation and error path', async () => {
    consentOn();
    await driveEveryInstrumentedFlow();

    const sent = envelopes();
    // Per flow, not merely across all of them: an error path that stopped being
    // driven would otherwise hide behind some other flow's `errored`, and the
    // error path is where a caught object is most likely to be passed on whole.
    const reported: Record<string, string[]> = {};
    for (const flow of FLOWS) {
      reported[flow] = [
        ...new Set(
          sent.flatMap(envelope => {
            if (envelope.eventName !== `${flow}_ended`) return [];
            const result = objectAt(envelope, 'props').result;
            return typeof result === 'string' ? [result] : [];
          })
        )
      ].sort();
    }

    const expected: Record<string, string[]> = {};
    for (const flow of FLOWS) expected[flow] = [...RESULTS].sort();
    expect(reported).toEqual(expected);
  });

  it('leaks no forbidden value, in any encoding, on any path', async () => {
    consentOn();
    await driveEveryInstrumentedFlow();

    expect(envelopes().length).toBeGreaterThan(0);
    expect(leaksIn(wireText())).toEqual([]);
  });

  it('puts exactly the Aptabase envelope keys on the wire and nothing else', async () => {
    consentOn();
    await driveEveryInstrumentedFlow();

    const sent = envelopes();
    expect(sent.length).toBeGreaterThan(0);
    // Exactly, not merely a subset: a field added to the envelope has to fail
    // here rather than ship silently, and one that stops being emitted has to
    // fail too.
    const observed = new Set(sent.flatMap(envelope => Object.keys(envelope)));
    expect([...observed].sort()).toEqual(['eventName', 'props', 'sessionId', 'systemProps', 'timestamp']);
  });

  it('puts exactly the four systemProps on the wire, and none of the fingerprinting three', async () => {
    consentOn();
    await driveEveryInstrumentedFlow();

    const sent = envelopes();
    expect(sent.length).toBeGreaterThan(0);
    const observed = new Set(sent.flatMap(envelope => Object.keys(objectAt(envelope, 'systemProps'))));
    expect([...observed].sort()).toEqual(['appVersion', 'isDebug', 'osName', 'sdkVersion']);
  });

  it.each(FINGERPRINTING_FIELDS)('never puts %s anywhere in an envelope, on any path', async field => {
    // The assertion that stops someone "completing" systemProps later.
    // `osVersion`, `locale` and `deviceModel` are all data this wallet does not
    // collect and all fingerprinting vectors. Checked against the whole
    // envelope, not just `systemProps`, so relocating one does not evade it.
    consentOn();
    await driveEveryInstrumentedFlow();

    const sent = envelopes();
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.filter(envelope => JSON.stringify(envelope).includes(field))).toEqual([]);
  });

  it('derives every prop key from the allowlist and nothing else', async () => {
    consentOn();
    await driveEveryInstrumentedFlow();

    const sent = envelopes();
    expect(sent.length).toBeGreaterThan(0);
    const observed = new Set(sent.flatMap(envelope => Object.keys(objectAt(envelope, 'props'))));
    expect([...observed].sort()).toEqual([
      'complete',
      'durationMs',
      'errorKind',
      'flowId',
      'network',
      'order',
      'result',
      'step',
      'stepAction'
    ]);
  });

  it('names the effective network on every event, flows and settled operations alike', async () => {
    consentOn();
    await onNetwork(MIDEN_NETWORK_NAME.MAINNET, async () => {
      await driveEveryInstrumentedFlow();
      await sendEveryDeclaredOperation();
    });

    const sent = envelopes();
    expect(sent.some(envelope => stringAt(envelope, 'eventName') === 'tx_send_settled')).toBe(true);
    expect(sent.filter(envelope => objectAt(envelope, 'props').network !== 'mainnet')).toEqual([]);
  });

  it('includes a finite nonnegative duration on every completed product flow', async () => {
    consentOn();
    await driveEveryInstrumentedFlow();
    const ended = envelopes().filter(envelope => stringAt(envelope, 'eventName').endsWith('_ended'));
    expect(ended.length).toBeGreaterThan(0);
    for (const envelope of ended) {
      const duration = objectAt(envelope, 'props').durationMs;
      expect(typeof duration).toBe('number');
      expect(Number.isFinite(duration)).toBe(true);
      expect(duration).toBeGreaterThanOrEqual(0);
    }
  });

  it('retains provided settled-operation durations and leaves absent intervals absent', async () => {
    consentOn();
    const context = resolveTelemetryContext();
    await sendEvent(
      { phase: 'settled', operation: 'service_node', runId: 'duration-probe', result: 'completed', durationMs: 8.4 },
      context
    );
    await sendEvent(
      { phase: 'settled', operation: 'service_node', runId: 'duration-probe', result: 'completed' },
      context
    );
    await flushEgress();
    expect(envelopes().map(envelope => objectAt(envelope, 'props').durationMs)).toEqual([8, undefined]);
  });

  it('carries no nested structure beyond the two objects Aptabase defines', async () => {
    consentOn();
    await driveEveryInstrumentedFlow();

    const sent = envelopes();
    expect(sent.length).toBeGreaterThan(0);

    const nested = sent.flatMap(envelope => [
      // Top level: three strings and the two known objects, nothing else.
      ...Object.entries(envelope).flatMap(([key, value]) =>
        key === 'systemProps' || key === 'props' || typeof value === 'string' ? [] : [`${key} is ${typeof value}`]
      ),
      // Inside them: scalars only. A value cannot hide one level deeper.
      ...['systemProps', 'props'].flatMap(group =>
        Object.entries(objectAt(envelope, group)).flatMap(([key, value]) =>
          typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
            ? []
            : [`${group}.${key} is ${typeof value}`]
        )
      )
    ]);
    expect(nested).toEqual([]);
  });

  it('carries no string value beyond the closed unions, the version, the flow id and two constants', async () => {
    consentOn();
    await driveEveryInstrumentedFlow();
    // The settled axis too, which this assertion never reached. It ran only
    // against the driven flows, so no `*_settled` envelope ever had its prop
    // VALUES checked against the closed unions — only its keys, and only against
    // `WIRE_KEYS`. A leak in a settled prop's value was outside the one
    // assertion written to catch exactly that.
    await sendEveryDeclaredOperation();

    const eventNames = new Set([
      ...FLOWS.flatMap(flow => [`${flow}_started`, `${flow}_ended`]),
      ...TELEMETRY_PROGRESSION_FLOWS.map(flow => `${flow}_step`),
      ...OPERATIONS.map(operation => `${operation}_settled`)
    ]);
    const propValues = new Set<string>([...RESULTS, ...ERROR_KINDS, ...STEPS, ...TELEMETRY_STEP_ACTIONS]);
    const platforms = new Set<string>(['extension', 'ios', 'android']);
    // Restated rather than read from the network enum: the closed set is the claim this checks.
    const networks = new Set<string>(['mainnet', 'testnet', 'devnet', 'localnet']);

    const sent = envelopes();
    expect(sent.length).toBeGreaterThan(0);

    const unexpected = sent.flatMap(envelope => {
      const problems: string[] = [];
      const eventName = stringAt(envelope, 'eventName');
      if (!eventNames.has(eventName)) problems.push(`eventName=${eventName}`);
      // nanoid's alphabet: no spaces, so no phrase; bounded, so no blob.
      const sessionId = stringAt(envelope, 'sessionId');
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(sessionId)) problems.push(`sessionId=${sessionId}`);
      const timestamp = stringAt(envelope, 'timestamp');
      if (!ISO_8601.test(timestamp)) problems.push(`timestamp=${timestamp}`);

      const system = objectAt(envelope, 'systemProps');
      for (const [key, value] of Object.entries(system)) {
        if (typeof value !== 'string') continue;
        if (key === 'appVersion' && value === packageJson.version) continue;
        if (key === 'osName' && platforms.has(value)) continue;
        if (key === 'sdkVersion' && /^[a-z0-9-]+@\d+\.\d+\.\d+$/.test(value)) continue;
        problems.push(`systemProps.${key}=${value}`);
      }

      for (const [key, value] of Object.entries(objectAt(envelope, 'props'))) {
        if (typeof value === 'number' || typeof value === 'boolean') continue;
        // The one prop that is an opaque id rather than a member of a closed
        // union, so it gets the shape check the session id gets instead of
        // being looked up. Same alphabet, same bound: no phrase, no blob.
        if (key === 'flowId') {
          if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(value)) {
            problems.push(`props.flowId=${String(value)}`);
          }
          continue;
        }
        if (key === 'network') {
          if (typeof value !== 'string' || !networks.has(value)) problems.push(`props.network=${String(value)}`);
          continue;
        }
        if (typeof value === 'string' && propValues.has(value)) continue;
        problems.push(`props.${key}=${String(value)}`);
      }
      return problems;
    });
    expect(unexpected).toEqual([]);
  });

  it('groups one run under one session id, and pairs flows by the flow id inside it', async () => {
    // The linkage this design permits, asserted from both ends. Everything a
    // person does in one run of the app shares a session id — that is what makes
    // the data describe a visit rather than a pile of unrelated 0s sessions —
    // and inside it, `props.flowId` is what pairs a started with its ended.
    consentOn();
    await driveEveryInstrumentedFlow();

    const sent = envelopes();
    expect(sent.length).toBeGreaterThan(0);

    // One run, one id. More than one would mean something is minting per flow
    // again, and the dashboard would go back to showing nothing but 0s sessions.
    const sessions = new Set(sent.map(envelope => stringAt(envelope, 'sessionId')));
    expect(sessions.size).toBe(1);

    // A flow id, on the other hand, may pair a started with its ended and never
    // more: it is the join key, so a shared one would fuse two unrelated flows
    // into one funnel entry.
    const perFlow = new Map<string, string[]>();
    for (const envelope of sent) {
      const id = String(objectAt(envelope, 'props').flowId);
      perFlow.set(id, [...(perFlow.get(id) ?? []), stringAt(envelope, 'eventName')]);
    }
    const overlinked = [...perFlow].flatMap(([id, names]) => {
      const flows = new Set(names.map(name => name.replace(/_(started|ended|step)$/, '')));
      if (flows.size > 1) return [`flow ${id} spans flows ${[...flows].sort().join(', ')}`];
      const lifecycleCount = names.filter(name => /_(started|ended)$/.test(name)).length;
      return lifecycleCount > 2 ? [`flow ${id} carries ${lifecycleCount} lifecycle events`] : [];
    });
    expect(overlinked).toEqual([]);

    // The driver runs every flow several times, so the join key has to be far
    // more varied than the session key — this is the assertion that fails if
    // somebody "simplifies" `flowId` into the run id and destroys the pairing.
    expect(perFlow.size).toBeGreaterThan(FLOWS.length);
  });

  it('mints a different session id for a different run, so nothing links across launches', async () => {
    // The whole basis for calling the run id ephemeral. It lives in module scope
    // and is written nowhere, so a fresh page — a reopened popup, a relaunched
    // app — starts again from nothing. `__resetRunForTest` is exactly that:
    // forgetting, not clearing storage, because there is no storage to clear.
    consentOn();
    beginFlow('open').complete();
    await flushEgress();
    const first = envelopes().map(envelope => stringAt(envelope, 'sessionId'));

    __resetRunForTest();
    beginFlow('open').complete();
    await flushEgress();
    const second = envelopes()
      .map(envelope => stringAt(envelope, 'sessionId'))
      .filter(id => !first.includes(id));

    expect(new Set(first).size).toBe(1);
    expect(second.length).toBeGreaterThan(0);
  });

  it('holds the allowlist across the entire event type space, not just the paths driven above', async () => {
    consentOn();
    const context = resolveTelemetryContext();

    const events: TelemetryEvent[] = FLOWS.flatMap(flow => [
      { phase: 'started', flow, flowId: 'sweep', runId: 'sweep-run' },
      ...RESULTS.map(
        (result): TelemetryEvent => ({
          phase: 'ended',
          flow,
          flowId: 'sweep',
          runId: 'sweep-run',
          result,
          durationMs: 12.7
        })
      ),
      ...ERROR_KINDS.map(
        (errorKind): TelemetryEvent => ({
          phase: 'ended',
          flow,
          flowId: 'sweep',
          runId: 'sweep-run',
          result: 'errored',
          errorKind,
          durationMs: 3.2
        })
      )
    ]);

    events.push(...everySettledShape());
    events.push(
      ...TELEMETRY_PROGRESSION_FLOWS.flatMap(flow =>
        TELEMETRY_PROGRESSION_STEPS[flow].flatMap(step =>
          TELEMETRY_STEP_ACTIONS.map(
            (stepAction, index): TelemetryEvent => ({
              phase: 'step',
              flow,
              flowId: 'sweep-step',
              runId: 'sweep-run',
              step,
              stepAction,
              order: index + 1,
              visibleMs: 42.6,
              complete: stepAction !== 'leave'
            })
          )
        )
      )
    );

    for (const event of events) await sendEvent(event, context);
    await flushEgress();

    const sent = envelopes();
    expect(sent).toHaveLength(events.length);
    const outside = sent.flatMap(envelope => [
      ...Object.keys(envelope).filter(
        key => !['timestamp', 'sessionId', 'eventName', 'systemProps', 'props'].includes(key)
      ),
      ...Object.keys(objectAt(envelope, 'systemProps')).filter(
        key => !['isDebug', 'osName', 'appVersion', 'sdkVersion'].includes(key)
      ),
      // The ten-field allowlist has to survive the crossing into an object
      // Aptabase leaves open, where the type system can no longer hold it.
      ...Object.keys(objectAt(envelope, 'props')).filter(key => !WIRE_KEYS.includes(key))
    ]);
    expect(outside).toEqual([]);
    expect(leaksIn(wireText())).toEqual([]);
  });

  it('drops mismatched cross-flow step events before wire egress', async () => {
    consentOn();
    const context = resolveTelemetryContext();

    await sendEvent(
      {
        phase: 'step',
        flow: 'send',
        flowId: 'bad-send-step',
        runId: 'run-step-guard',
        step: 'status',
        stepAction: 'continue',
        order: 1,
        visibleMs: 100,
        complete: true
      },
      context
    );
    await sendEvent(
      {
        phase: 'step',
        flow: 'fund',
        flowId: 'bad-fund-step',
        runId: 'run-step-guard',
        step: 'select_recipient',
        stepAction: 'continue',
        order: 1,
        visibleMs: 100,
        complete: true
      },
      context
    );
    await flushEgress();

    expect(envelopes()).toEqual([]);
  });
});

describe('crash-report egress', () => {
  it.each(['request_construction_error', 'request_call_error'])(
    'reports only the closed iOS per-call diagnostic %s on the real Sentry wire',
    async origin => {
      consentOn();
      jest.mocked(Capacitor.getPlatform).mockReturnValue('ios');
      const address = `0x${'a1'.repeat(20)}`;
      const poison = ['private-topic-123', address, '1234.5678', 'https://private.example.invalid/path'];
      const code = `REOWN_IOS_REQUEST_FAILURE:${origin}`;
      const original = Object.assign(new Error(poison.join(' ')), { code, data: { privateData: poison } });
      jest.mocked(rawReown.sendTransaction).mockRejectedValueOnce(original);
      let caught: unknown;
      try {
        await NativeReown.sendTransaction({ chainId: 1, to: address });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(original);
      reportTransactionFailure({
        type: 'bridged-receive',
        point: 'bridge_receive_settlement',
        bridgeReceive: { route: 'usdcx', step: 'wallet_deposit', cause: caught },
        error: caught
      });
      await flushEgress();
      const events = sentryEvents();
      expect(events).toHaveLength(1);
      const event = events[0];
      if (event === undefined) throw new Error('Expected one Sentry event');
      expect(objectAt(objectAt(event, 'extra'), 'walletDiagnostics')).toMatchObject({
        reownNativeOrigin: origin,
        reownRequestAge: 'unknown',
        reownPublished: 'unobserved'
      });
      expect(objectAt(event, 'tags')).toMatchObject({
        reown_native_origin: origin,
        reown_request_age: 'unknown',
        reown_published: 'unobserved'
      });
      for (const text of [...poison, code, 'REOWN_IOS_REQUEST_FAILURE:']) {
        for (const variant of encodingVariantsOf(text)) expect(wireText()).not.toContain(variant);
      }
      expect(leaksIn(wireText())).toEqual([]);
    }
  );

  it.each(['internal_error', 'provider_unauthorized', 'rpc_limited', 'execution_reverted', 'rpc_server_error'])(
    'real native rejection sends only closed diagnostics for %s',
    async category => {
      consentOn();
      jest.mocked(Capacitor.getPlatform).mockReturnValue('android');
      const address = `0x${'a1'.repeat(20)}`;
      const poison = {
        requestId: 'request-private-123',
        topic: 'topic-private-456',
        address,
        amount: '1234.5678',
        url: 'https://native-poison.example.invalid/private',
        hostname: 'native-poison.example.invalid',
        walletCode: '-32603',
        requestAge: '123456',
        text: 'native-private-free-text'
      };
      const privateText = Object.values(poison).join(' ');
      const code =
        'REOWN_NATIVE_REQUEST_FAILURE:' +
        JSON.stringify({
          nativeOrigin: 'wallet_error',
          walletResponseCode: category,
          requestAge: '120_to_300s',
          published: 'confirmed',
          backgrounded: 'yes'
        });
      const rawError = Object.assign(new Error(`Request expired\n${privateText}`, { cause: new Error(privateText) }), {
        code,
        details: `Request expired\n${privateText}`,
        data: poison
      });
      rawError.stack = `Error: ${privateText}\n    at nativeRequest (${poison.url}:123456:1)`;
      jest.mocked(rawReown.sendTransaction).mockRejectedValueOnce(rawError);
      let caught: unknown;
      try {
        await NativeReown.sendTransaction({ chainId: 1, to: address });
      } catch (rejection) {
        caught = rejection;
      }
      expect(rawReown.sendTransaction).toHaveBeenCalledTimes(1);
      expect(caught).toBe(rawError);

      reportTransactionFailure({
        type: 'bridged-receive',
        point: 'bridge_receive_settlement',
        bridgeReceive: { route: 'usdcx', step: 'wallet_approve', cause: caught },
        error: caught
      });
      await flushEgress();

      expect(captured).toHaveLength(1);
      const events = sentryEvents();
      expect(events).toHaveLength(1);
      const event = events[0];
      if (event === undefined) throw new Error('Expected one Sentry event');
      expect(objectAt(objectAt(event, 'extra'), 'walletDiagnostics')).toMatchObject({
        reownNativeOrigin: 'wallet_error',
        reownWalletResponseCode: category,
        reownRequestAge: '120_to_300s',
        reownPublished: 'confirmed',
        reownBackgrounded: 'yes'
      });
      expect(objectAt(event, 'tags')).toMatchObject({
        reown_native_origin: 'wallet_error',
        reown_wallet_response_code: category,
        reown_request_age: '120_to_300s',
        reown_published: 'confirmed',
        reown_backgrounded: 'yes'
      });
      const exception = objectAt(event, 'exception');
      expect(exception.values).toHaveLength(1);
      if (!Array.isArray(exception.values)) throw new Error('Expected exception values');
      const value: unknown = exception.values[0];
      if (typeof value !== 'object' || value === null) throw new Error('Expected a synthetic exception');
      expect(Reflect.get(value, 'type')).toBe('WalletTransactionFailure');
      expect(Reflect.get(value, 'value')).toContain('via usdcx; failed at wallet_approve; evm error request_expired');
      expect(value).not.toHaveProperty('cause');
      const stacktrace: unknown = Reflect.get(value, 'stacktrace');
      const frames: unknown =
        typeof stacktrace === 'object' && stacktrace !== null ? Reflect.get(stacktrace, 'frames') : stacktrace;
      expect(frames ?? []).toEqual([]);
      expect(event.fingerprint).toBeUndefined();
      for (const text of [...Object.values(poison), 'REOWN_NATIVE_REQUEST_FAILURE:', code]) {
        for (const variant of encodingVariantsOf(text)) expect(wireText()).not.toContain(variant);
      }
      expect(leaksIn(wireText())).toEqual([]);
    }
  );

  describe('native request diagnostic omissions', () => {
    const closedCode =
      'REOWN_NATIVE_REQUEST_FAILURE:' +
      JSON.stringify({
        nativeOrigin: 'wallet_error',
        walletResponseCode: 'internal_error',
        requestAge: '120_to_300s',
        published: 'confirmed',
        backgrounded: 'yes'
      });
    const expectedDiagnostics = {
      reownNativeOrigin: 'wallet_error',
      reownWalletResponseCode: 'internal_error',
      reownRequestAge: '120_to_300s',
      reownPublished: 'confirmed',
      reownBackgrounded: 'yes'
    };
    const expectedTags = {
      reown_native_origin: 'wallet_error',
      reown_wallet_response_code: 'internal_error',
      reown_request_age: '120_to_300s',
      reown_published: 'confirmed',
      reown_backgrounded: 'yes'
    };

    function expectNoNativeDiagnostics(event: Record<string, unknown>): void {
      const diagnostics = objectAt(objectAt(event, 'extra'), 'walletDiagnostics');
      const tags = objectAt(event, 'tags');
      for (const field of Object.keys(expectedDiagnostics)) expect(diagnostics).not.toHaveProperty(field);
      for (const tag of Object.keys(expectedTags)) expect(tags).not.toHaveProperty(tag);
    }

    it.each(['ios', 'web', 'legacy code', 'invalid envelope', 'auxiliary native method', 'text-flattened cause'])(
      'unsupportedNativePathsStillSendWithoutNativeDiagnostics: %s',
      async path => {
        consentOn();
        jest.mocked(Capacitor.getPlatform).mockReturnValue(path === 'ios' || path === 'web' ? path : 'android');
        const code =
          path === 'legacy code'
            ? 'LEGACY_REOWN_FAILURE'
            : path === 'invalid envelope'
              ? 'REOWN_NATIVE_REQUEST_FAILURE:{"nativeOrigin":"wallet_error","requestAge":123456,"published":"confirmed"}'
              : closedCode;
        const rawError = Object.assign(new Error('Request expired'), { code });
        const rawMethod = path === 'auxiliary native method' ? rawReown.launchWallet : rawReown.sendTransaction;
        jest.mocked(rawMethod).mockRejectedValueOnce(rawError);
        let caught: unknown;
        try {
          if (path === 'auxiliary native method') await NativeReown.launchWallet();
          else await NativeReown.sendTransaction({ chainId: 1, to: `0x${'a1'.repeat(20)}` });
        } catch (rejection) {
          caught = rejection;
        }
        expect(rawMethod).toHaveBeenCalledTimes(1);
        expect(caught).toBe(rawError);
        if (!(caught instanceof Error)) throw new Error('Expected a native rejection');
        const cause = path === 'text-flattened cause' ? new Error(caught.message) : caught;
        reportTransactionFailure({
          type: 'bridged-receive',
          point: 'bridge_receive_settlement',
          bridgeReceive: { route: 'usdcx', step: 'wallet_approve', cause },
          error: cause
        });
        await flushEgress();

        expect(captured).toHaveLength(1);
        const events = sentryEvents();
        expect(events).toHaveLength(1);
        const event = events[0];
        if (event === undefined) throw new Error('Expected a Sentry event for an unsupported native path');
        expect(JSON.stringify(objectAt(event, 'exception'))).toContain('WalletTransactionFailure');
        expectNoNativeDiagnostics(event);
        expect(leaksIn(wireText())).toEqual([]);
      }
    );

    it('followingUnrelatedEventDoesNotInheritNativeDiagnostics', async () => {
      consentOn();
      jest.mocked(Capacitor.getPlatform).mockReturnValue('android');
      const rawError = Object.assign(new Error('Request expired'), { code: closedCode });
      jest.mocked(rawReown.sendTransaction).mockRejectedValueOnce(rawError);
      let caught: unknown;
      try {
        await NativeReown.sendTransaction({ chainId: 1, to: `0x${'a1'.repeat(20)}` });
      } catch (rejection) {
        caught = rejection;
      }
      expect(rawReown.sendTransaction).toHaveBeenCalledTimes(1);
      expect(caught).toBe(rawError);
      reportTransactionFailure({
        type: 'bridged-receive',
        point: 'bridge_receive_settlement',
        bridgeReceive: { route: 'usdcx', step: 'wallet_approve', cause: caught },
        error: caught
      });
      await flushEgress();
      reportTransactionFailure({ type: 'execute', stage: 'executing', error: 'advice stack read failed' });
      await flushEgress();

      expect(captured).toHaveLength(2);
      const events = sentryEvents();
      expect(events).toHaveLength(2);
      const [native, unrelated] = events;
      if (native === undefined || unrelated === undefined) throw new Error('Expected two Sentry events');
      expect(objectAt(objectAt(native, 'extra'), 'walletDiagnostics')).toMatchObject(expectedDiagnostics);
      expect(objectAt(native, 'tags')).toMatchObject(expectedTags);
      expect(JSON.stringify(objectAt(unrelated, 'exception'))).toContain('WalletTransactionFailure');
      expect(JSON.stringify(objectAt(unrelated, 'exception'))).toContain('advice_stack_read_failed');
      expectNoNativeDiagnostics(unrelated);
    });
  });

  it('reports a startup-interrupted claim by its fixed startup facts within 192 added wire bytes', async () => {
    consentOn();
    const failure = (startup?: TransactionFailure['startup']): TransactionFailure => ({
      type: 'consume',
      stage: 'signing-proposal',
      entryPoint: 'claim',
      reason: 'interrupted_on_startup',
      error: poisonedError('interrupted on startup'),
      startup
    });
    reportTransactionFailure(failure());
    await flushEgress();
    reportTransactionFailure(
      failure({ selection: 'before_session', stageAge: 'under_1d', submit: 'no_submit_recorded' })
    );
    await flushEgress();

    expect(captured).toHaveLength(2);
    const [without, withFacts] = captured.map(entry => entry.body);
    expect(withFacts).toContain(
      '; startup selection before_session; stored stage age under_1d; submit no_submit_recorded; point pipeline; interrupted_on_startup.'
    );
    expect(without).toContain(
      '; startup selection unavailable; stored stage age unavailable; submit unavailable; point pipeline; interrupted_on_startup.'
    );
    // The whole added segment, measured as sent: the report carries it in its exception value, once.
    const segment = /; startup selection [a-z_0-9]+; stored stage age [a-z_0-9]+; submit [a-z_]+/.exec(withFacts ?? '');
    expect(segment).not.toBeNull();
    expect(new TextEncoder().encode(segment?.[0] ?? '').length).toBeLessThanOrEqual(192);
    expect((withFacts ?? '').split('startup selection').length - 1).toBe(1);
    expect(leaksIn(wireText())).toEqual([]);
  });

  it('reports a handled offscreen assertion without raw transaction data or a frontend scope', async () => {
    consentOn();
    reportTransactionFailure({
      type: 'execute',
      stage: 'executing',
      delegateTransaction: true,
      error: poisonedError(
        "Offscreen call 'newTransaction' failed: assertion failed with error code: 15404814807981965102"
      ),
      diagnostics: { authPreparation: 'provided', authLayout: 'guardian', commitmentMatch: 'guardian' }
    });
    await flushEgress();
    expect(captured).toHaveLength(1);
    expect(wireText()).toContain('ERR_FEE_CONVERSION_INFO_COMMITMENT_MISMATCH');
    expect(wireText()).toContain('WalletTransactionFailure');
    expect(wireText()).toContain('executing');
    expect(wireText()).toContain('offscreen');
    expect(leaksIn(wireText())).toEqual([]);
  });

  it.each(['hold_check', 'request_deserialize', 'auth_observation', 'request_rebuild'] as const)(
    'sends the closed authentication preparation failure phase %s without private details',
    async phase => {
      consentOn();
      const phaseObservation = { authPreparationFailurePhase: phase };
      reportTransactionFailure({
        type: 'execute',
        stage: 'creating-proposal',
        error: poisonedError('synthetic preparation error'),
        diagnostics: {
          authPreparation: 'failed',
          authLayout: 'unavailable',
          commitmentMatch: 'unavailable',
          ...phaseObservation
        }
      });
      await flushEgress();

      expect(captured).toHaveLength(1);
      expect(wireText()).toContain(`authentication preparation failed; failure phase ${phase}; layout unavailable`);
      expect(wireText()).not.toContain('synthetic preparation error');
      expect(leaksIn(wireText())).toEqual([]);
    }
  );

  it.each([
    ['unrecognized phase', 'failed', POISON.compositePublicKey],
    ['missing phase', 'failed', undefined],
    ['successful preparation', 'provided', 'request_rebuild']
  ] as const)('omits the authentication preparation failure phase for %s', async (_label, preparation, phase) => {
    consentOn();
    const diagnostics: NonNullable<TransactionFailure['diagnostics']> = {
      authPreparation: preparation,
      authLayout: 'unavailable',
      commitmentMatch: 'unavailable'
    };
    if (phase !== undefined) Reflect.set(diagnostics, 'authPreparationFailurePhase', phase);
    reportTransactionFailure({ type: 'execute', stage: 'creating-proposal', diagnostics });
    await flushEgress();

    expect(captured).toHaveLength(1);
    expect(wireText()).toContain(`authentication preparation ${preparation}; layout unavailable`);
    expect(wireText()).not.toContain('failure phase');
    expect(leaksIn(wireText())).toEqual([]);
  });

  // The text an Android Fast deposit stores when the wallet refuses: viem's flattened message, which names the RPC
  // endpoint, the sender, the transaction and the amount, and hands over as its cause. Only the fixed values may cross
  // the wire.
  it('reports a failed inbound bridge by its route, step and library error, and nothing its text says', async () => {
    consentOn();
    const host = 'rpc.walletconnect.org';
    const sender = `0x${'a1'.repeat(20)}`;
    const amount = '1234.5678';
    const stored = [
      'An unknown RPC error occurred.',
      '',
      `URL: https://${host}/v1/?chainId=eip155:11155111&projectId=0123456789abcdef`,
      'Request Arguments:',
      `  from:   ${sender}`,
      `  value:  ${amount} USDC`,
      `  data:   ${POISON.privateKeyHex}`,
      '',
      'Details: User rejected the request.',
      'Version: viem@2.55.4'
    ].join('\n');

    reportTransactionFailure({
      type: 'bridged-receive',
      point: 'bridge_receive_settlement',
      error: stored,
      bridgeReceive: { route: 'epoch', step: 'epoch_solve', cause: stored }
    });
    await flushEgress();

    expect(captured).toHaveLength(1);
    const values = captured
      .flatMap(entry => entry.body.split('\n'))
      .flatMap(line => {
        try {
          const item: unknown = JSON.parse(line);
          const exception: unknown = typeof item === 'object' && item !== null ? Reflect.get(item, 'exception') : null;
          const listed: unknown =
            typeof exception === 'object' && exception !== null ? Reflect.get(exception, 'values') : null;
          return Array.isArray(listed)
            ? listed.map((value: unknown) => String(Reflect.get(Object(value), 'value')))
            : [];
        } catch {
          return [];
        }
      });
    const versionLabel = (dependency: string) => (dependency.startsWith('file:') ? 'unavailable' : dependency);
    const sdk = versionLabel(packageJson.dependencies['@miden-sdk/miden-sdk']);
    const guardian = versionLabel(packageJson.dependencies['@openzeppelin/miden-multisig-client']);
    const suffix = ` SDK ${sdk}; Guardian client ${guardian}`;
    expect(values).toHaveLength(1);
    const message = values[0]!;
    expect(message.endsWith(suffix)).toBe(true);
    expect(message.slice(0, -suffix.length)).toMatch(
      /^Transaction failed: tx_bridge; stage unknown; realm unknown; proving preference unknown; platform [a-z]+; point bridge_receive_settlement; rpc; via epoch; failed at epoch_solve; evm error user_rejected\. authentication preparation unavailable; layout unavailable; commitment match unavailable; account code unavailable\.$/
    );
    for (const text of [
      host,
      'eip155',
      '0123456789abcdef',
      sender,
      'a1a1',
      amount,
      'viem',
      'User rejected',
      'Request Arguments'
    ]) {
      expect(withoutSentryIds(wireText())).not.toContain(text);
    }
    expect(leaksIn(wireText())).toEqual([]);
  });

  it('retains each separate terminal failure even when their diagnostic facts match', async () => {
    consentOn();
    for (let attempt = 0; attempt < 2; attempt++) {
      reportTransactionFailure({ type: 'execute', stage: 'executing', error: 'advice stack read failed' });
      await flushEgress();
    }
    expect(captured).toHaveLength(2);
  });

  it('sends an envelope at all, so every absence assertion below can fail', async () => {
    consentOn();
    initCrashReporting();
    captureCrash(new Error('rpc endpoint returned status'));
    await flushEgress();

    expect(captured).toHaveLength(1);
    expect(wireText()).toContain('rpc endpoint returned status');
  });

  it('leaks no forbidden value from a wrapped-error cause chain, in any encoding', async () => {
    consentOn();
    initCrashReporting();
    captureCrash(poisonedError('send failed'));
    await flushEgress();

    expect(captured.length).toBeGreaterThan(0);
    expect(leaksIn(wireText())).toEqual([]);
  });

  it('leaks no forbidden value from a poisoned stack', async () => {
    consentOn();
    initCrashReporting();
    const error = new Error('sync failed');
    error.name = `Error${POISON.compositePublicKey}`;
    error.stack = [
      `Error: sync failed for ${POISON.addressMainnet}`,
      `    at load (chrome-extension://abc/accounts/${POISON.addressTestnet}/index.js:1:2)`,
      `    at restore (file:///${PHRASE_12.split(' ').join('/')}/index.js:3:4)`
    ].join('\n');
    captureCrash(error);
    await flushEgress();

    expect(captured.length).toBeGreaterThan(0);
    expect(leaksIn(wireText())).toEqual([]);
  });

  it.each(Object.entries(STRUCTURAL_POISON))(
    'leaks no forbidden value when %s is the whole message, raw or encoded',
    async (_name, value) => {
      consentOn();
      initCrashReporting();
      captureCrash(new Error(value));
      // Base64 and percent-encoded forms of the same value, since a caught
      // network error routinely carries an encoded request body or path.
      captureCrash(new Error(`request body ${btoa(value)}`));
      captureCrash(new Error(`request path ${encodeURIComponent(value)}`));
      captureCrash(new Error(`response ${JSON.stringify({ detail: value })}`));
      await flushEgress();

      expect(captured.length).toBeGreaterThan(0);
      expect(leaksIn(wireText())).toEqual([]);
    }
  );

  it.each(Object.entries(CONTEXTUAL_POISON))('leaks no %s when it is named, raw or encoded', async (name, value) => {
    consentOn();
    initCrashReporting();
    captureCrash(new Error(`unlock rejected: ${name}=${value}`));
    captureCrash(new Error(`unlock rejected: "${name}": "${value}"`));
    captureCrash(new Error(`unlock rejected: ${name}=${btoa(value)}`));
    captureCrash(new Error(`unlock rejected: ${name}=${encodeURIComponent(value)}`));
    await flushEgress();

    expect(captured.length).toBeGreaterThan(0);
    expect(leaksIn(wireText())).toEqual([]);
  });

  it('leaks no credentials out of an RPC URL, raw or encoded', async () => {
    consentOn();
    initCrashReporting();
    const url = POISON.rpcUrlWithCredentials;
    captureCrash(new Error(`GET ${url} failed`));
    captureCrash(new Error(`GET ${btoa(url)} failed`));
    captureCrash(new Error(`GET ${encodeURIComponent(url)} failed`));
    await flushEgress();

    expect(captured.length).toBeGreaterThan(0);
    // Not just the whole URL: the userinfo has to go even though the host and
    // path deliberately stay, so this is where the credentials are checked.
    expect(leaksIn(wireText())).toEqual([]);
  });

  it('sends exact source-bound diagnostics and scrubbed causes on the real Sentry wire', async () => {
    consentOn();
    initCrashReporting();
    const failure = new Error('approval failed', { cause: new Error(`network failed password=${POISON.password}`) });
    annotateCrash(failure, {
      operation: 'confirm_payload',
      confirmationId: 'empty',
      payload: POISON.mnemonic12,
      stage: POISON.mnemonic12
    });
    captureCrash(failure, 'react');
    captureCrash(new Error('unrelated failure'));
    await flushEgress();
    const text = wireText();
    expect(captured.length).toBeGreaterThan(0);
    expect(text).toContain('network failed');
    expect(text).toContain('"type":"react","handled":true');
    expect(text).toContain('"confirmationId":"empty"');
    expect(text).toContain(`"appVersion":"${packageJson.version}"`);
    expect(leaksIn(text)).toEqual([]);
    expect(text.match(/"confirmationId":"empty"/g)).toHaveLength(1);
    expect(text).not.toContain('"payload"');
  });

  describe('storage rejection egress', () => {
    const poison = {
      database: 'wire-poison-database-hazel',
      firstPrimaryKey: 'wire-poison-primary-a',
      secondPrimaryKey: 'wire-poison-primary-b',
      indexedQueryKey: 'wire-poison-primary-',
      accountId: 'wire-poison-account-opaque',
      transactionId: HIGH_ENTROPY_POISON.transactionId,
      noteId: HIGH_ENTROPY_POISON.noteId,
      address: HIGH_ENTROPY_POISON.addressTestnet,
      amount: '715326498217',
      fieldName: 'wirePoisonOpaqueField',
      fieldValue: 'wire-poison-row-field-value',
      nestedFieldName: 'wirePoisonNestedField',
      nestedFieldValue: 'wire-poison-nested-field-value',
      errorCredential: 'wire-poison-credential',
      causeCredential: 'wire-poison-cause',
      invalidOwner: 'wire-poison-owner',
      invalidOperation: 'wire-poison-operation'
    };
    let target: Dexie;
    let injectedFailure: Error;
    let visibility: PropertyDescriptor | undefined;

    beforeEach(async () => {
      visibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      target = createSchemaFor(poison.database);
      await target.open();
      const rows: Array<ITransaction & Record<string, unknown>> = [poison.firstPrimaryKey, poison.secondPrimaryKey].map(
        id => ({
          id,
          type: 'send',
          accountId: poison.accountId,
          transactionId: poison.transactionId,
          noteId: poison.noteId,
          secondaryAccountId: poison.address,
          amount: BigInt(poison.amount),
          status: ITransactionStatus.Queued,
          initiatedAt: 1,
          displayIcon: 'SEND',
          [poison.fieldName]: poison.fieldValue,
          extraInputs: { [poison.nestedFieldName]: poison.nestedFieldValue }
        })
      );
      await target.table<ITransaction, string>(Table.Transactions).bulkAdd(rows);
      // An existing Dexie class preserves this exact Error and its cause through request-error mapping.
      injectedFailure = new Dexie.UnknownError('cursor request failed password=wire-poison-credential');
      injectedFailure.cause = new Error('continuation failed password=wire-poison-cause');
    });

    afterEach(async () => {
      stopCrashReporting();
      target.close();
      try {
        await target.delete();
      } finally {
        if (visibility === undefined) Reflect.deleteProperty(document, 'visibilityState');
        else Object.defineProperty(document, 'visibilityState', visibility);
      }
    });

    function scanFailure(): Promise<unknown> {
      // A filter forces cursor iteration instead of Dexie's getAll fast path; the range poisons an actual query key.
      return target
        .table<ITransaction, string>(Table.Transactions)
        .where(':id')
        .aboveOrEqual(poison.indexedQueryKey)
        .filter(() => true)
        .toArray()
        .then(
          () => undefined,
          (failure: unknown) => failure
        );
    }

    function expectNoStoragePoison(text: string): void {
      for (const sentinel of Object.values(poison)) {
        for (const variant of encodingVariantsOf(sentinel)) expect(text).not.toContain(variant);
      }
      expect(leaksIn(text)).toEqual([]);
    }

    function expectOriginalExceptions(event: Record<string, unknown>): void {
      expect(objectAt(event, 'exception').values).toEqual([
        expect.objectContaining({ type: 'Error', value: expect.stringContaining('continuation failed') }),
        expect.objectContaining({ type: 'UnknownError', value: expect.stringContaining('cursor request failed') })
      ]);
      expect(event).not.toHaveProperty('title');
      expect(event).not.toHaveProperty('message');
      expect(event).not.toHaveProperty('fingerprint');
      expect(JSON.stringify(objectAt(event, 'exception'))).not.toMatch(
        /wallet_transactions|storageOwner|storageOperation/
      );
    }

    it('keeps the maximum storage diagnostic increment within192 wire bytes', async () => {
      const previousTarget = process.env.WALLET_BUILD_TARGET;
      process.env.WALLET_BUILD_TARGET = 'mobile';
      try {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'prerender' });
        consentOn();
        initCrashReporting();
        const failure = new Error(`storage operation failed password=${POISON.password}`);
        failure.name = 'WalletUserVisibleError';
        annotateCrash(failure, {
          storageOwner: 'wallet_transactions',
          storageOperation: 'transaction',
          userErrorId: 'usdcxFaucetUnavailable',
          userErrorSurface: 'review'
        });
        captureCrash(failure);
        await flushEgress();

        const { event, baseline, increment } = storageWireIncrement();
        expect(objectAt(objectAt(event, 'extra'), 'walletDiagnostics')).toMatchObject({
          appVersion: packageJson.version,
          network: 'testnet',
          target: 'mobile',
          storageOwner: 'wallet_transactions',
          storageOperation: 'transaction',
          pageVisibility: 'unknown',
          userErrorId: 'usdcxFaucetUnavailable',
          userErrorSurface: 'review'
        });
        expect(objectAt(event, 'exception').values).toEqual([
          expect.objectContaining({
            type: 'WalletUserVisibleError',
            value: expect.stringContaining('storage operation failed')
          })
        ]);
        expect(event.fingerprint).toEqual(['WalletUserVisibleError', 'usdcxFaucetUnavailable', 'review']);
        expect(objectAt(objectAt(baseline, 'extra'), 'walletDiagnostics')).toMatchObject({
          appVersion: packageJson.version,
          network: 'testnet',
          target: 'mobile',
          userErrorId: 'usdcxFaucetUnavailable',
          userErrorSurface: 'review'
        });
        expect(increment).toBeLessThanOrEqual(192);
        expect(event.tags).toEqual({
          network: 'testnet',
          storage_owner: 'wallet_transactions',
          storage_operation: 'transaction',
          'user_error.id': 'usdcxFaucetUnavailable',
          'user_error.surface': 'review'
        });
        expect(event.tags).not.toHaveProperty('page_visibility');
      } finally {
        if (previousTarget === undefined) delete process.env.WALLET_BUILD_TARGET;
        else process.env.WALLET_BUILD_TARGET = previousTarget;
      }
    });

    it('keeps a real cursor diagnostic increment within192 wire bytes', async () => {
      consentOn();
      initCrashReporting();
      await withCursorRequestFailure(target, injectedFailure, async evidence => {
        const publicFailure = await scanFailure();
        expect(publicFailure).toBe(injectedFailure);
        globalThis.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: publicFailure }));
        await flushEgress();

        const { event, increment } = storageWireIncrement();
        expect(evidence.opened).toBeGreaterThan(0);
        expect(evidence.requestErrors).toBe(1);
        expect(objectAt(objectAt(event, 'extra'), 'walletDiagnostics')).toMatchObject({
          storageOwner: 'wallet_transactions',
          storageOperation: 'cursor_iteration',
          pageVisibility: 'hidden'
        });
        expect(event.tags).toEqual({
          network: 'testnet',
          storage_owner: 'wallet_transactions',
          storage_operation: 'cursor_iteration'
        });
        expect(event.tags).not.toHaveProperty('page_visibility');
        expect(increment).toBeGreaterThan(0);
        expect(increment).toBeLessThanOrEqual(192);
      });
    });

    it('keeps an unannotated report within192 added wire bytes without storage attribution', async () => {
      consentOn();
      initCrashReporting();
      captureCrash(new Error('unannotated wire budget control'));
      await flushEgress();

      const { event, increment } = storageWireIncrement();
      const diagnostics = objectAt(objectAt(event, 'extra'), 'walletDiagnostics');
      expect(diagnostics).not.toHaveProperty('storageOwner');
      expect(diagnostics).not.toHaveProperty('storageOperation');
      expect(diagnostics.pageVisibility).toBe('hidden');
      expect(event.tags).toEqual({ network: 'testnet' });
      expect(event.tags).not.toHaveProperty('page_visibility');
      expect(event).not.toHaveProperty('fingerprint');
      expect(increment).toBeGreaterThan(0);
      expect(increment).toBeLessThanOrEqual(192);
    });

    it('sends only closed storage values from a real post-open cursor rejection', async () => {
      consentOn();
      initCrashReporting();
      await withCursorRequestFailure(target, injectedFailure, async evidence => {
        const publicFailure = await scanFailure();
        if (!(publicFailure instanceof Error)) throw new Error('cursor scan did not reject with an Error');
        globalThis.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: publicFailure }));
        await flushEgress();

        expect(evidence.opened).toBeGreaterThan(0);
        expect(evidence.requestErrors).toBe(1);
        expect(publicFailure).toBe(injectedFailure);
        expect(publicFailure.name).toBe('UnknownError');
        expect(captured).toHaveLength(1);
        expect(sentryEvents()).toHaveLength(1);
        expect(wireText()).toContain('continuation failed');
        expect(wireText()).toContain('"type":"onunhandledrejection","handled":false');
        expect(wireText()).toContain('"pageVisibility":"hidden"');
        expect(wireText()).not.toContain('"page_visibility"');
        expect(wireText()).toContain('"storageOwner":"wallet_transactions"');
        expect(wireText()).toContain('"storageOperation":"cursor_iteration"');
        expect(wireText()).toContain('"storage_owner":"wallet_transactions"');
        expect(wireText()).toContain('"storage_operation":"cursor_iteration"');
        expectNoStoragePoison(wireText());
        const event = sentryEvents()[0];
        if (event === undefined) throw new Error('missing cursor report');
        expectOriginalExceptions(event);
      });
    });

    it('sends nothing when the same cursor failure is consumed', async () => {
      consentOn();
      initCrashReporting();
      await withCursorRequestFailure(target, injectedFailure, async evidence => {
        expect(await scanFailure()).toBe(injectedFailure);
        await flushEgress();
        expect(evidence.opened).toBeGreaterThan(0);
        expect(evidence.requestErrors).toBe(1);
        expect(captured).toHaveLength(0);
      });
    });

    it('sends nothing for a real cursor failure when consent is denied', async () => {
      consentOff();
      initCrashReporting();
      await withCursorRequestFailure(target, injectedFailure, async evidence => {
        const publicFailure = await scanFailure();
        expect(publicFailure).toBe(injectedFailure);
        globalThis.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: publicFailure }));
        await flushEgress();
        expect(evidence.opened).toBeGreaterThan(0);
        expect(evidence.requestErrors).toBe(1);
        expect(captured).toHaveLength(0);
      });
    });

    it('drops unlisted storage labels on the real wire', async () => {
      consentOn();
      initCrashReporting();
      const publicFailure = new Error('unlisted storage annotation');
      // This adversarial annotation is separate from every genuine cursor rejection above.
      annotateCrash(publicFailure, { storageOwner: poison.invalidOwner, storageOperation: poison.invalidOperation });
      globalThis.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: publicFailure }));
      await flushEgress();
      expect(captured).toHaveLength(1);
      const events = sentryEvents();
      expect(events).toHaveLength(1);
      const event = events[0];
      if (event === undefined) throw new Error('missing adversarial report');
      const diagnostics = objectAt(objectAt(event, 'extra'), 'walletDiagnostics');
      expect(diagnostics).not.toHaveProperty('storageOwner');
      expect(diagnostics).not.toHaveProperty('storageOperation');
      expect(diagnostics.pageVisibility).toBe('hidden');
      const tags = objectAt(event, 'tags');
      expect(tags).not.toHaveProperty('storage_owner');
      expect(tags).not.toHaveProperty('storage_operation');
      expect(tags).not.toHaveProperty('page_visibility');
      expectNoStoragePoison(wireText());
    });

    it("does not attach a cursor failure's storage labels to the next event", async () => {
      consentOn();
      initCrashReporting();
      await withCursorRequestFailure(target, injectedFailure, async evidence => {
        const publicFailure = await scanFailure();
        expect(publicFailure).toBe(injectedFailure);
        globalThis.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: publicFailure }));
        await flushEgress();
        expect(evidence.opened).toBeGreaterThan(0);
        expect(evidence.requestErrors).toBe(1);
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
        globalThis.dispatchEvent(
          Object.assign(new Event('unhandledrejection'), { reason: new Error('unrelated storage control') })
        );
        await flushEgress();
        expect(captured).toHaveLength(2);
        const events = sentryEvents();
        expect(events).toHaveLength(2);
        const [first, second] = events;
        if (first === undefined || second === undefined) throw new Error('missing sequential reports');
        expect(objectAt(objectAt(first, 'extra'), 'walletDiagnostics').pageVisibility).toBe('hidden');
        expect(objectAt(first, 'tags')).not.toHaveProperty('page_visibility');
        const diagnostics = objectAt(objectAt(second, 'extra'), 'walletDiagnostics');
        expect(diagnostics).not.toHaveProperty('storageOwner');
        expect(diagnostics).not.toHaveProperty('storageOperation');
        expect(diagnostics.pageVisibility).toBe('visible');
        const tags = objectAt(second, 'tags');
        expect(tags).not.toHaveProperty('storage_owner');
        expect(tags).not.toHaveProperty('storage_operation');
        expect(tags).not.toHaveProperty('page_visibility');
        expectNoStoragePoison(wireText());
      });
    });
  });

  it('retains exact validated local compiled positions and source build identity only', async () => {
    process.env.WALLET_BUILD_TARGET = 'mobile';
    process.env.WALLET_BUILD_REVISION = '0123456789abcdef0123456789abcdef01234567';
    process.env.WALLET_BUILD_DIRTY = 'false';
    try {
      consentOn();
      initCrashReporting();
      const cause = new Error('wasm init failed');
      cause.stack = 'Error: wasm init failed\n    at startup (capacitor://localhost/mobile.js:1:5000)';
      const failure = new Error('sdk failed', { cause });
      failure.stack = 'Error: sdk failed\n    at caller (capacitor://localhost/mobile.js:1:87000)';
      captureCrash(failure);
      await flushEgress();
      const text = wireText();
      expect(text).toContain('"filename":"app:///mobile.js","lineno":1,"colno":5000');
      expect(text).toContain('"filename":"app:///mobile.js","lineno":1,"colno":87000');
      expect(text).toContain('"revision":"0123456789abcdef0123456789abcdef01234567"');
      expect(text).toContain('"target":"mobile","revision"');
      expect(text).not.toContain('capacitor://localhost');
      expect(leaksIn(text)).toEqual([]);
    } finally {
      delete process.env.WALLET_BUILD_TARGET;
      delete process.env.WALLET_BUILD_REVISION;
      delete process.env.WALLET_BUILD_DIRTY;
    }
  });

  it('retains ordinary scrubbed WASM frames beside validated local frames without their raw offsets', async () => {
    consentOn();
    initCrashReporting();
    const failure = new Error('initialization failed');
    failure.stack =
      'Error: initialization failed\n    at __wbindgen_malloc (wasm://wasm/app.wasm:777:888)\n    at startup (capacitor://localhost/mobile.js:1:5000)';
    captureCrash(failure);
    await flushEgress();
    const text = wireText();
    expect(text).toContain('__wbindgen_malloc');
    expect(text).toContain('"filename":"app:///mobile.js","lineno":1,"colno":5000');
    expect(text).not.toContain('"lineno":777');
    expect(text).not.toContain('"colno":888');
    expect(leaksIn(text)).toEqual([]);
  });

  describe('closed values for a startup trap and an unanswered dApp approval', () => {
    // Chrome's extension ids are 32 letters from a to p.
    const EXTENSION_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
    const CONFIRMATION_ID = 'V1StGXR8_Z5jdHi6B-myT';
    const NOTE_ID = `0x${'a1b2c3d4e5f60718'.repeat(4)}`;
    // The approval window's own address carries its confirmation id.
    const CONFIRM_FRAME = `    at load (${EXTENSION_ORIGIN}/confirm.html#?id=${CONFIRMATION_ID}:1:2)`;

    const restores: Array<() => void> = [];
    const replace = (target: object, key: string, value: unknown) => {
      const own = Object.getOwnPropertyDescriptor(target, key);
      Object.defineProperty(target, key, { value, configurable: true, writable: true });
      restores.push(() => {
        if (own === undefined) Reflect.deleteProperty(target, key);
        else Object.defineProperty(target, key, own);
      });
    };
    afterEach(() => {
      for (const restore of restores.splice(0).reverse()) restore();
    });

    const expectNothingIdentifying = (text: string) => {
      expect(text).not.toMatch(/0x[0-9a-f]/i);
      expect(text).not.toContain(CONFIRMATION_ID);
      expect(text).not.toContain('chrome-extension://');
      expect(leaksIn(text)).toEqual([]);
    };

    function startupTrap(): Error {
      const trap = new WebAssembly.RuntimeError('unreachable');
      const wasm = `${EXTENSION_ORIGIN}/static/wasm/miden_client_web.hMHvbzfs.wasm`;
      trap.stack = [
        'RuntimeError: unreachable',
        `    at miden_client_web.wasm.__wbindgen_malloc (${wasm}:wasm-function[11015]:0x18e0a2c)`,
        `    at miden_client_web.wasm.__wbindgen_start (${wasm}:wasm-function[10922]:0x18dc693)`,
        `    at xl (${EXTENSION_ORIGIN}/chunks/Cargo-B2P22_Kp.CjbEv7yQ.js:9:24623)`,
        CONFIRM_FRAME
      ].join('\n');
      trap.cause = new Error(`note ${NOTE_ID} could not be read`);
      return trap;
    }

    async function captureStartupFailure(failure: Error): Promise<string> {
      consentOn();
      initCrashReporting();
      mockSdkReady.mockRejectedValueOnce(failure);
      const caught = await ensureSdkWasmReady().then(
        () => undefined,
        (error: unknown) => error
      );
      expect(caught).toBe(failure);
      captureCrash(caught, 'onunhandledrejection');
      await flushEgress();
      expect(captured).toHaveLength(1);
      return wireText();
    }

    it("names a startup trap's memory probes and view context, and nothing that identifies it", async () => {
      replace(globalThis, 'crossOriginIsolated', true);
      replace(
        WebAssembly,
        'Memory',
        jest.fn((descriptor: WebAssembly.MemoryDescriptor) => ({
          grow: () => {
            if (descriptor.shared && descriptor.maximum === 65536) {
              throw new RangeError('WebAssembly.Memory.grow(): Maximum memory size exceeded');
            }
            return 1;
          }
        }))
      );
      const previousPath = `${globalThis.location.pathname}${globalThis.location.search}${globalThis.location.hash}`;
      globalThis.history.replaceState(null, '', '/sidepanel.html');
      restores.push(() => {
        globalThis.history.replaceState(null, '', previousPath);
      });
      replace(chrome.extension, 'getViews', () => [
        { location: { pathname: '/sidepanel.html' } },
        { location: { pathname: '/popup.html' } },
        { location: { pathname: '/fullpage.html' } },
        { location: { pathname: '/options.html' } },
        { location: { pathname: '/offscreen.html' } }
      ]);
      const text = await captureStartupFailure(startupTrap());
      expect(text).toContain('"sharedMemoryProbe":"refused"');
      expect(text).toContain('"nonSharedMemoryProbe":"grew"');
      expect(text).toContain('"sharedSmallMemoryProbe":"grew"');
      expect(text).toContain('"extensionViews":"4+"');
      expect(text).toContain('"currentExtensionView":"sidepanel"');
      expect(text).toContain('"offscreenViewOpen":"yes"');
      expect(text).toContain('"stage":"wasm_ready"');
      expect(text).toContain('"type":"onunhandledrejection","handled":false');
      expect(text).toContain('__wbindgen_malloc');
      expect(text).not.toContain('wasm-function[');
      expectNothingIdentifying(text);
    });

    it('names a shared memory that still grows beside a lone window', async () => {
      replace(globalThis, 'crossOriginIsolated', true);
      replace(
        WebAssembly,
        'Memory',
        jest.fn(() => ({ grow: () => 1 }))
      );
      const previousPath = `${globalThis.location.pathname}${globalThis.location.search}${globalThis.location.hash}`;
      globalThis.history.replaceState(null, '', '/popup.html');
      restores.push(() => {
        globalThis.history.replaceState(null, '', previousPath);
      });
      replace(chrome.extension, 'getViews', () => [{ location: { pathname: '/popup.html' } }]);
      const text = await captureStartupFailure(startupTrap());
      expect(text).toContain('"sharedMemoryProbe":"grew"');
      expect(text).toContain('"nonSharedMemoryProbe":"grew"');
      expect(text).toContain('"sharedSmallMemoryProbe":"grew"');
      expect(text).toContain('"extensionViews":"1"');
      expect(text).toContain('"currentExtensionView":"popup"');
      expect(text).toContain('"offscreenViewOpen":"no"');
      expectNothingIdentifying(text);
    });

    it('drops hostile values for memory probes and view context before egress', async () => {
      consentOn();
      initCrashReporting();
      const failure = new Error('unreachable');
      failure.stack = ['Error: unreachable', CONFIRM_FRAME].join('\n');
      annotateCrash(failure, {
        operation: 'sdk_initialize',
        stage: 'client_create',
        sharedMemoryProbe: NOTE_ID,
        nonSharedMemoryProbe: `chrome-extension://id/${CONFIRMATION_ID}`,
        sharedSmallMemoryProbe: 'REFUSED',
        extensionViews: '5',
        currentExtensionView: `/popup.html?id=${CONFIRMATION_ID}`,
        offscreenViewOpen: 'true'
      });
      captureCrash(failure, 'onunhandledrejection');
      await flushEgress();
      expect(captured).toHaveLength(1);
      const text = wireText();
      expect(text).not.toContain('sharedMemoryProbe');
      expect(text).not.toContain('nonSharedMemoryProbe');
      expect(text).not.toContain('sharedSmallMemoryProbe');
      expect(text).not.toContain('extensionViews');
      expect(text).not.toContain('currentExtensionView');
      expect(text).not.toContain('offscreenViewOpen');
      expectNothingIdentifying(text);
    });

    it('adds no memory evidence to a startup failure that is not a WebAssembly trap', async () => {
      replace(globalThis, 'crossOriginIsolated', true);
      replace(chrome.extension, 'getViews', () => [globalThis]);
      const failure = new Error(`wasm fetch failed for note ${NOTE_ID}`);
      failure.stack = [`Error: ${failure.message}`, CONFIRM_FRAME].join('\n');
      const text = await captureStartupFailure(failure);
      expect(text).toContain('"stage":"wasm_ready"');
      expect(text).not.toContain('sharedMemoryProbe');
      expect(text).not.toContain('nonSharedMemoryProbe');
      expect(text).not.toContain('sharedSmallMemoryProbe');
      expect(text).not.toContain('extensionViews');
      expect(text).not.toContain('currentExtensionView');
      expect(text).not.toContain('offscreenViewOpen');
      expectNothingIdentifying(text);
    });

    it("names the background's state for an unanswered dApp approval, and nothing that identifies it", async () => {
      consentOn();
      initCrashReporting();
      // As the approval window's intercom client receives the background's Not Found.
      const failure = deserializeInternalError([
        'Not Found',
        undefined,
        'Error',
        undefined,
        { code: 'confirmation_unknown:array_with_string:pruned:over_300s' }
      ]);
      failure.stack = [
        'Error: Not Found',
        `    at s (${EXTENSION_ORIGIN}/chunks/front.BXR4C5cr.js:1:41768)`,
        CONFIRM_FRAME
      ].join('\n');
      failure.cause = new Error(`no handler for note ${NOTE_ID}`);
      annotateCrash(failure, {
        operation: 'intercom_request',
        requestType: MidenMessageType.DAppGetPayloadRequest,
        confirmationHandler: failure.code,
        pageNavigation: 'reload',
        portReconnected: true,
        confirmationId: CONFIRMATION_ID,
        approval: NOTE_ID
      });
      captureCrash(failure, 'react');
      // A code that is not exactly one of the background's names carries no state.
      const hostileCodes = [
        `0x${'ab'.repeat(32)}`,
        `confirmation_unknown ${NOTE_ID}`,
        `confirmation_${CONFIRMATION_ID}`,
        `confirmation_unknown:${CONFIRMATION_ID}:empty:under_10s`,
        `confirmation_unknown:array_with_string:empty:${NOTE_ID}`
      ];
      hostileCodes.forEach((code, index) => {
        const hostile = deserializeInternalError(['Not Found', undefined, 'Error', undefined, { code }]);
        // Its own frame, so deduplication cannot drop it and pass this test for the wrong reason.
        hostile.stack = `Error: Not Found\n    at attempt (capacitor://localhost/mobile.js:1:${index + 1})`;
        annotateCrash(hostile, {
          operation: 'intercom_request',
          confirmationHandler: hostile.code,
          pageNavigation: EXTENSION_ORIGIN,
          portReconnected: 'true'
        });
        captureCrash(hostile, 'react');
      });
      await flushEgress();
      const text = wireText();
      expect(captured).toHaveLength(1 + hostileCodes.length);
      expect(text).toContain('"confirmationHandler":"unknown"');
      expect(text).toContain('"portReconnected":true');
      expect(text).toContain(`"requestType":"${MidenMessageType.DAppGetPayloadRequest}"`);
      expect(text).toContain('"confirmationRequestShape":"array_with_string"');
      expect(text).toContain('"confirmationRegistry":"pruned"');
      expect(text).toContain('"backgroundAge":"over_300s"');
      expect(text).toContain('"pageNavigation":"reload"');
      expect(text.match(/"confirmationHandler"/g)).toHaveLength(1);
      expect(text.match(/"confirmationRequestShape"/g)).toHaveLength(1);
      expect(text.match(/"pageNavigation"/g)).toHaveLength(1);
      expect(text.match(/"portReconnected"/g)).toHaveLength(1);
      expect(text).not.toContain('"confirmationId"');
      expect(text).not.toContain('"approval"');
      expectNothingIdentifying(text);
    });
  });

  it('replaces unknown URLs with a static filename while retaining scrubbed frame symbols', async () => {
    consentOn();
    initCrashReporting();
    const failure = new Error('initialization failed');
    failure.stack =
      'Error: initialization failed\n    at __wbindgen_malloc (https://private-user:private-password@private-host.example/private-path?token=private-query:777:888)\n    at startup (capacitor://localhost/mobile.js:1:5000)';
    captureCrash(failure);
    await flushEgress();
    const text = wireText();
    expect(text).toContain('__wbindgen_malloc');
    expect(text).toContain('"filename":"[unvalidated]"');
    for (const value of ['private-user', 'private-password', 'private-host.example', 'private-path', 'private-query']) {
      expect(text).not.toContain(value);
    }
    expect(text).not.toContain('"lineno":777');
    expect(text).not.toContain('"colno":888');
  });

  it('never promotes frame-looking multiline message data into compiled positions', async () => {
    consentOn();
    initCrashReporting();
    const message = 'request failed\n    at userData (capacitor://localhost/mobile.js:1:4242)';
    const failure = new Error(message);
    failure.stack = `Error: ${message}\n    at actual (capacitor://localhost/mobile.js:1:5000)`;
    captureCrash(failure);
    await flushEgress();
    expect(wireText()).not.toContain('"colno":4242');
    expect(wireText()).toContain('"colno":5000');
  });

  it('fails closed when a header-shaped stack disagrees with the captured error', async () => {
    consentOn();
    initCrashReporting();
    const failure = new Error('actual message');
    failure.stack = 'Error: unrelated header\n    at userData (capacitor://localhost/mobile.js:1:4242)';
    captureCrash(failure);
    await flushEgress();
    expect(wireText()).not.toContain('"colno":4242');
  });

  it.each([
    '    at initialize (capacitor://localhost/mobile.js:1:5000)',
    'initialize@capacitor://localhost/mobile.js:1:5000',
    '@capacitor://localhost/mobile.js:1:5000'
  ])('accepts a legitimate headerless frame stack: %s', async stack => {
    consentOn();
    initCrashReporting();
    const failure = new Error('initialization failed');
    failure.stack = stack;
    captureCrash(failure);
    await flushEgress();
    expect(wireText()).toContain('"filename":"app:///mobile.js","lineno":1,"colno":5000');
  });

  it.each([
    { location: 'root', label: 'missing', stack: undefined },
    { location: 'root', label: 'empty', stack: '' },
    { location: 'root', label: 'rejected', stack: 'Error: unrelated header' },
    { location: 'cause', label: 'missing', stack: undefined },
    { location: 'cause', label: 'empty', stack: '' },
    { location: 'cause', label: 'rejected', stack: 'Error: unrelated header' }
  ])('enforces the authoritative empty frame snapshot for $location/$label stacks', async ({ location, stack }) => {
    consentOn();
    initCrashReporting();
    const injected = new Error('zxywvu\n    at zzzqqq (https://qxzyw.example/qxzyw:7:777)');
    injected.stack = stack;
    const failure = location === 'root' ? injected : new Error('outer failure', { cause: injected });
    if (location === 'cause') {
      failure.stack = 'Error: outer failure\n    at actual (capacitor://localhost/mobile.js:1:5000)';
    }
    captureCrash(failure);
    await flushEgress();
    const text = wireText();
    expect(captured.length).toBeGreaterThan(0);
    expect(text).toContain('zxywvu');
    expect(text).toContain('"stacktrace":{"frames":[]}');
    expect(text).not.toContain('"filename":"https://qxzyw.example/qxzyw"');
    expect(text).not.toContain('"lineno":7');
    expect(text).not.toContain('"colno":777');
    expect(text.includes('"colno":5000')).toBe(location === 'cause');
  });

  it('names the network the crash happened on, as a tag and in the diagnostics', async () => {
    // Browser permission answers once the network is back on the build's, so the report is sent from there.
    let allow = (_granted: boolean) => {};
    jest.mocked(isCrashReportingEnabledAsync).mockReturnValue(
      new Promise<boolean>(resolve => {
        allow = resolve;
      })
    );
    initCrashReporting();
    await onNetwork(MIDEN_NETWORK_NAME.MAINNET, async () => captureCrash(poisonedError('send failed')));
    allow(true);
    await flushEgress();

    const text = wireText();
    expect(captured.length).toBeGreaterThan(0);
    expect(text).toContain('"tags":{"network":"mainnet"}');
    expect(text).not.toContain('"page_visibility"');
    expect(text).toMatch(/"walletDiagnostics":\{[^}]*"network":"mainnet"/);
    expect(leaksIn(text)).toEqual([]);
  });

  it('reaches only the configured Sentry host', async () => {
    consentOn();
    initCrashReporting();
    captureCrash(poisonedError('send failed'));
    await flushEgress();

    const hosts = new Set(captured.map(entry => new URL(entry.url).host));
    expect(hosts).toEqual(new Set(['o0.ingest.de.sentry.io']));
  });
});

describe('user-visible error reports', () => {
  it.each(['preflight', 'open_position'] as const)('sends the closed Earn deposit submit origin %s', async origin => {
    consentOn();
    reportUserVisibleError('raw_earn_deposit_submit_failed', 'notice', {
      kind: 'earn_deposit_submit',
      earnDepositSubmitOrigin: origin
    });
    await flushEgress();
    expect(captured).toHaveLength(1);
    const event = parsePayload(captured[0]?.body.split('\n')[2] ?? '');
    const diagnostics = objectAt(objectAt(event, 'extra'), 'walletDiagnostics');
    expect(diagnostics).toMatchObject({
      userErrorId: 'raw_earn_deposit_submit_failed',
      userErrorSurface: 'notice',
      earnDepositSubmitOrigin: origin
    });
    expect(diagnostics).not.toHaveProperty('kind');
    expect(leaksIn(wireText())).toEqual([]);
  });

  it.each([
    ['unknown origin', 'raw_earn_deposit_submit_failed', 'notice', { earnDepositSubmitOrigin: POISON.amount }],
    [
      'private extra',
      'raw_earn_deposit_submit_failed',
      'notice',
      { earnDepositSubmitOrigin: 'preflight', rawError: POISON.addressTestnet }
    ],
    ['wrong surface', 'raw_earn_deposit_submit_failed', 'inline', { earnDepositSubmitOrigin: 'preflight' }],
    ['wrong id', 'earnPositionsLoadError', 'notice', { earnDepositSubmitOrigin: 'preflight' }]
  ] as const)('drops Earn deposit submit evidence with %s', async (_label, id, surface, evidence) => {
    consentOn();
    Reflect.apply(reportUserVisibleError, undefined, [id, surface, { kind: 'earn_deposit_submit', ...evidence }]);
    await flushEgress();
    expect(captured).toHaveLength(1);
    const event = parsePayload(captured[0]?.body.split('\n')[2] ?? '');
    const diagnostics = objectAt(objectAt(event, 'extra'), 'walletDiagnostics');
    expect(diagnostics).toMatchObject({ userErrorId: id, userErrorSurface: surface });
    expect(diagnostics).not.toHaveProperty('earnDepositSubmitOrigin');
    expect(diagnostics).not.toHaveProperty('rawError');
    expect(leaksIn(wireText())).toEqual([]);
  });

  it.each(['review_submit_catch', 'run_swap_catch'] as const)(
    'sends the closed Swap submit origin %s',
    async origin => {
      consentOn();
      reportUserVisibleError('raw_swap_submit_failed', 'review', {
        kind: 'swap_submit_failure',
        swapSubmitFailureOrigin: origin
      });
      await flushEgress();
      expect(captured).toHaveLength(1);
      const event = parsePayload(captured[0]?.body.split('\n')[2] ?? '');
      const diagnostics = objectAt(objectAt(event, 'extra'), 'walletDiagnostics');
      expect(diagnostics).toMatchObject({
        userErrorId: 'raw_swap_submit_failed',
        userErrorSurface: 'review',
        swapSubmitFailureOrigin: origin
      });
      expect(diagnostics).not.toHaveProperty('kind');
      expect(leaksIn(wireText())).toEqual([]);
    }
  );

  it.each([
    ['unknown origin', 'raw_swap_submit_failed', 'review', { swapSubmitFailureOrigin: POISON.amount }],
    [
      'private extra',
      'raw_swap_submit_failed',
      'review',
      { swapSubmitFailureOrigin: 'run_swap_catch', rawError: POISON.addressTestnet }
    ],
    ['wrong surface', 'raw_swap_submit_failed', 'notice', { swapSubmitFailureOrigin: 'run_swap_catch' }],
    ['wrong id', 'swapPriceUnavailable', 'review', { swapSubmitFailureOrigin: 'run_swap_catch' }]
  ] as const)('drops Swap submit evidence with %s', async (_label, id, surface, evidence) => {
    consentOn();
    Reflect.apply(reportUserVisibleError, undefined, [id, surface, { kind: 'swap_submit_failure', ...evidence }]);
    await flushEgress();
    expect(captured).toHaveLength(1);
    const event = parsePayload(captured[0]?.body.split('\n')[2] ?? '');
    const diagnostics = objectAt(objectAt(event, 'extra'), 'walletDiagnostics');
    expect(diagnostics).toMatchObject({ userErrorId: id, userErrorSurface: surface });
    expect(diagnostics).not.toHaveProperty('swapSubmitFailureOrigin');
    expect(diagnostics).not.toHaveProperty('rawError');
    expect(leaksIn(wireText())).toEqual([]);
  });

  it.each([
    ['closed phase', { faucetFailurePhase: 'definitive_refusal' }, 'definitive_refusal'],
    ['unrecognized phase', { faucetFailurePhase: POISON.amount }, undefined],
    ['private text', { faucetFailurePhase: 'definitive_refusal', rawError: POISON.addressTestnet }, undefined]
  ] as const)('reports only the closed Home faucet evidence for %s', async (_label, evidence, expected) => {
    consentOn();
    Reflect.apply(reportUserVisibleError, undefined, [
      'raw_home_faucet_failed',
      'prompt',
      { kind: 'faucet_failure', ...evidence }
    ]);
    await flushEgress();
    expect(captured).toHaveLength(1);
    const event = parsePayload(captured[0]?.body.split('\n')[2] ?? '');
    const diagnostics = objectAt(objectAt(event, 'extra'), 'walletDiagnostics');
    expect(diagnostics.faucetFailurePhase).toBe(expected);
    expect(diagnostics).not.toHaveProperty('rawError');
    expect(leaksIn(wireText())).toEqual([]);
  });

  it.each(['send_step', 'command_send'] as const)('sends the closed invalid amount producer %s', async producer => {
    consentOn();
    reportUserVisibleError('invalidAmount', 'field', { kind: 'invalid_amount', invalidAmountProducer: producer });
    await flushEgress();
    expect(captured).toHaveLength(1);
    const event = parsePayload(captured[0]?.body.split('\n')[2] ?? '');
    const diagnostics = objectAt(objectAt(event, 'extra'), 'walletDiagnostics');
    expect(diagnostics).toMatchObject({
      userErrorId: 'invalidAmount',
      userErrorSurface: 'field',
      invalidAmountProducer: producer
    });
    expect(diagnostics).not.toHaveProperty('kind');
    expect(leaksIn(wireText())).toEqual([]);
  });

  it.each([
    ['private producer', 'invalidAmount', 'field', { invalidAmountProducer: POISON.amount }],
    [
      'private extra',
      'invalidAmount',
      'field',
      { invalidAmountProducer: 'send_step', rawError: POISON.addressTestnet }
    ],
    ['wrong surface', 'invalidAmount', 'inline', { invalidAmountProducer: 'send_step' }],
    ['wrong id', 'raw_bridge_balance_failed', 'field', { invalidAmountProducer: 'send_step' }]
  ] as const)('drops invalid amount evidence with %s', async (_label, id, surface, evidence) => {
    consentOn();
    Reflect.apply(reportUserVisibleError, undefined, [id, surface, { kind: 'invalid_amount', ...evidence }]);
    await flushEgress();
    expect(captured).toHaveLength(1);
    const event = parsePayload(captured[0]?.body.split('\n')[2] ?? '');
    const diagnostics = objectAt(objectAt(event, 'extra'), 'walletDiagnostics');
    expect(diagnostics).toMatchObject({ userErrorId: id, userErrorSurface: surface });
    expect(diagnostics).not.toHaveProperty('invalidAmountProducer');
    expect(diagnostics).not.toHaveProperty('rawError');
    expect(leaksIn(wireText())).toEqual([]);
  });

  const retryCases = [
    ['raw_history_retry_failed', 'inline', 'history_retry', 'history_primary'],
    ['raw_history_retry_failed', 'notice', 'history_payback_retry', 'history_payback'],
    ['raw_transaction_retry_failed', 'inline', 'transaction_retry', 'status_screen']
  ] as const;

  it.each(retryCases)('sends only closed retry notice evidence for %s/%s', async (id, surface, kind, origin) => {
    consentOn();
    Reflect.apply(reportUserVisibleError, undefined, [
      id,
      surface,
      { kind, retryNoticeOrigin: origin, pendingRetryReason: 'guardian_hold' }
    ]);
    await flushEgress();
    expect(captured).toHaveLength(1);
    const event = parsePayload(captured[0]?.body.split('\n')[2] ?? '');
    expect(objectAt(objectAt(event, 'extra'), 'walletDiagnostics')).toMatchObject({
      retryNoticeOrigin: origin,
      pendingRetryReason: 'guardian_hold'
    });
    expect(objectAt(objectAt(event, 'extra'), 'walletDiagnostics')).not.toHaveProperty('kind');
    expect(leaksIn(wireText())).toEqual([]);
  });

  it.each(retryCases)('rejects private retry extras for %s/%s', async (id, surface, kind, origin) => {
    consentOn();
    Reflect.apply(reportUserVisibleError, undefined, [
      id,
      surface,
      { kind, retryNoticeOrigin: origin, pendingRetryReason: 'guardian_hold', detail: POISON.mnemonic12 }
    ]);
    await flushEgress();
    expect(captured).toHaveLength(1);
    const event = parsePayload(captured[0]?.body.split('\n')[2] ?? '');
    const diagnostics = objectAt(objectAt(event, 'extra'), 'walletDiagnostics');
    expect(diagnostics).not.toHaveProperty('retryNoticeOrigin');
    expect(diagnostics).not.toHaveProperty('pendingRetryReason');
    expect(leaksIn(wireText())).toEqual([]);
  });

  it('sends only closed bridge balance evidence through the real crash wire', async () => {
    consentOn();
    Reflect.apply(reportUserVisibleError, undefined, [
      'raw_bridge_balance_failed',
      'field',
      { kind: 'bridge_balance_read', bridgeBalanceBranch: 'registered_erc20', bridgeBalanceStage: 'value_decode' }
    ]);
    await flushEgress();
    expect(captured).toHaveLength(1);
    const event = parsePayload(captured[0]?.body.split('\n')[2] ?? '');
    expect(objectAt(objectAt(event, 'extra'), 'walletDiagnostics')).toMatchObject({
      userErrorId: 'raw_bridge_balance_failed',
      userErrorSurface: 'field',
      bridgeBalanceBranch: 'registered_erc20',
      bridgeBalanceStage: 'value_decode'
    });
    expect(leaksIn(wireText())).toEqual([]);
  });

  it('drops bridge evidence containing private extras before reaching the crash wire', async () => {
    consentOn();
    Reflect.apply(reportUserVisibleError, undefined, [
      'raw_bridge_balance_failed',
      'field',
      {
        kind: 'bridge_balance_read',
        bridgeBalanceBranch: 'native',
        bridgeBalanceStage: 'request',
        rawError: POISON.mnemonic12,
        address: POISON.addressTestnet
      }
    ]);
    await flushEgress();
    expect(captured).toHaveLength(1);
    const event = parsePayload(captured[0]?.body.split('\n')[2] ?? '');
    const diagnostics = objectAt(objectAt(event, 'extra'), 'walletDiagnostics');
    expect(diagnostics).not.toHaveProperty('bridgeBalanceBranch');
    expect(diagnostics).not.toHaveProperty('bridgeBalanceStage');
    expect(diagnostics).not.toHaveProperty('rawError');
    expect(diagnostics).not.toHaveProperty('address');
    expect(leaksIn(wireText())).toEqual([]);
  });

  it('sends only the closed startup attempt evidence through the real crash wire', async () => {
    consentOn();
    const reporter = reportUserVisibleError as (...args: unknown[]) => void;
    reporter('walletAccessUnavailableBody', 'startup', {
      startupEligibilityStage: 'eligibility_retry',
      startupEligibilityReason: 'request_failed',
      startupEligibilityRetry: 'retry_failed',
      startupEligibilityRequestFailure: 'timeout',
      raw: POISON.mnemonic12,
      account: POISON.compositePublicKey
    });
    await flushEgress();
    expect(captured).toHaveLength(1);
    const event = parsePayload(captured[0]?.body.split('\n')[2] ?? '');
    expect(objectAt(objectAt(event, 'extra'), 'walletDiagnostics')).toMatchObject({
      startupEligibilityStage: 'eligibility_retry',
      startupEligibilityReason: 'request_failed',
      startupEligibilityRetry: 'retry_failed',
      startupEligibilityRequestFailure: 'timeout'
    });
    expect(objectAt(objectAt(event, 'extra'), 'walletDiagnostics')).not.toHaveProperty('raw');
    expect(objectAt(objectAt(event, 'extra'), 'walletDiagnostics')).not.toHaveProperty('account');
    expect(leaksIn(wireText())).toEqual([]);
  });

  beforeEach(() => {
    _resetUserVisibleErrorLimitsForTest();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('a raw display leaks none of its text', async () => {
    consentOn();
    jest.useFakeTimers();
    try {
      render(
        createElement(
          ErrorLine,
          { errorId: 'raw_send_submit_failed' },
          `Unable to send ${POISON.amount} to ${POISON.addressTestnet}: ${PHRASE_12}`
        )
      );
      act(() => jest.advanceTimersByTime(1000));
    } finally {
      jest.useRealTimers();
    }
    await flushEgress();

    expect(captured).toHaveLength(1);
    const event = parsePayload(captured[0]?.body.split('\n')[2] ?? '');
    expect(event.tags).toEqual({
      network: 'testnet',
      'user_error.id': 'raw_send_submit_failed',
      'user_error.surface': 'inline'
    });
    expect(event.tags).not.toHaveProperty('page_visibility');
    expect(event.fingerprint).toEqual(['WalletUserVisibleError', 'raw_send_submit_failed', 'inline']);
    expect(wireText()).toContain('raw_send_submit_failed');
    expect(leaksIn(wireText())).toEqual([]);
  });

  it.each(['complete_failure', 'partial_failure'])(
    'retains only the closed Earn load %s evidence on actual outgoing envelopes',
    async outcome => {
      consentOn();
      Reflect.apply(reportUserVisibleError, undefined, [
        'earnPositionsLoadError',
        'notice',
        {
          kind: 'earn_positions_load',
          earnPositionsLoadStage: 'response_decode',
          earnPositionsLoadOutcome: outcome
        }
      ]);
      await flushEgress();
      expect(captured).toHaveLength(1);
      const event = parsePayload(captured[0]?.body.split('\n')[2] ?? '');
      const diagnostics = objectAt(objectAt(event, 'extra'), 'walletDiagnostics');
      expect(diagnostics).toMatchObject({
        earnPositionsLoadStage: 'response_decode',
        earnPositionsLoadOutcome: outcome
      });
      const baseline = { ...diagnostics };
      delete baseline.earnPositionsLoadStage;
      delete baseline.earnPositionsLoadOutcome;
      expect(
        new TextEncoder().encode(JSON.stringify(diagnostics)).length -
          new TextEncoder().encode(JSON.stringify(baseline)).length
      ).toBeLessThanOrEqual(192);
      expect(leaksIn(wireText())).toEqual([]);
    }
  );

  it('drops arbitrary Earn load values and private fields at the actual SDK boundary', async () => {
    consentOn();
    Reflect.apply(reportUserVisibleError, undefined, [
      'earnPositionsLoadError',
      'notice',
      {
        kind: 'earn_positions_load',
        earnPositionsLoadStage: POISON.addressTestnet,
        earnPositionsLoadOutcome: 'complete_failure',
        raw: POISON.amount,
        password: PHRASE_12
      }
    ]);
    await flushEgress();
    expect(captured).toHaveLength(1);
    const event = parsePayload(captured[0]?.body.split('\n')[2] ?? '');
    const diagnostics = objectAt(objectAt(event, 'extra'), 'walletDiagnostics');
    expect(diagnostics).not.toHaveProperty('earnPositionsLoadStage');
    expect(diagnostics).not.toHaveProperty('earnPositionsLoadOutcome');
    expect(diagnostics).not.toHaveProperty('raw');
    expect(leaksIn(wireText())).toEqual([]);
  });

  it('puts only the closed id and surface on the wire', async () => {
    consentOn();
    reportUserVisibleError('usdcxFaucetUnavailable', 'review');
    await flushEgress();

    expect(captured).toHaveLength(1);
    const event = parsePayload(captured[0]?.body.split('\n')[2] ?? '');
    expect(objectAt(event, 'exception').values).toEqual([
      expect.objectContaining({
        type: 'WalletUserVisibleError',
        value: 'User-visible error: usdcxFaucetUnavailable; surface review',
        stacktrace: { frames: [] },
        mechanism: expect.objectContaining({ handled: true })
      })
    ]);
    expect(event.level).toBe('warning');
    expect(event.tags).toEqual({
      network: 'testnet',
      'user_error.id': 'usdcxFaucetUnavailable',
      'user_error.surface': 'review'
    });
    expect(event.tags).not.toHaveProperty('page_visibility');
    expect(event.fingerprint).toEqual(['WalletUserVisibleError', 'usdcxFaucetUnavailable', 'review']);
    expect(objectAt(objectAt(event, 'extra'), 'walletDiagnostics')).toEqual({
      ...resolveTelemetryContext(),
      ...getCrashBuildIdentity(),
      pageVisibility: 'visible',
      userErrorId: 'usdcxFaucetUnavailable',
      userErrorSurface: 'review'
    });
    expect(wireText()).not.toContain('"filename"');
    expect(wireText()).not.toContain('"cause"');
    expect(leaksIn(wireText())).toEqual([]);
  });

  it('preserves every closed surface through crash scrubbing', async () => {
    consentOn();
    for (const surface of USER_ERROR_SURFACES) {
      reportUserVisibleError('usdcxFaucetUnavailable', surface);
      await flushEgress();
    }
    expect(captured).toHaveLength(12);
    for (const [index, surface] of USER_ERROR_SURFACES.entries()) {
      const event = parsePayload(captured[index]?.body.split('\n')[2] ?? '');
      expect(objectAt(event, 'tags')['user_error.surface']).toBe(surface);
      expect(event.fingerprint).toEqual(['WalletUserVisibleError', 'usdcxFaucetUnavailable', surface]);
    }
    expect(leaksIn(wireText())).toEqual([]);
  });

  it.each([
    ['identifier fragments in a breadcrumb', 'breadcrumb', 'account', 'key', 'seed'],
    ['identifier fragments in extra data', 'extra', 'account', 'key', 'seed'],
    ['a closed surface in a breadcrumb', 'breadcrumb', 'review', 'review', 'review'],
    ['a closed surface in extra data', 'extra', 'review', 'review', 'review']
  ] as const)('drops a contaminated report despite %s', async (_name, location, first, second, third) => {
    const syntheticWords = [
      'abandon',
      'ability',
      'able',
      first,
      'about',
      'above',
      'absent',
      second,
      'absorb',
      'abstract',
      'absurd',
      third
    ];
    const text = syntheticWords.join(' ');
    expect(syntheticWords.every(word => englishWordlist.includes(word))).toBe(true);
    expect(containsSeedMaterial(text, englishWordlist)).toBe(true);
    consentOn();
    const policyInputs: unknown[] = [];
    const stopObservers: Array<() => void> = [];
    const captureException = Scope.prototype.captureException;
    const capture = jest.spyOn(Scope.prototype, 'captureException').mockImplementationOnce(function (
      this: Scope,
      error,
      hint
    ) {
      if (location === 'breadcrumb') this.addBreadcrumb({ category: 'fixture', message: text });
      else this.setExtra('fixture', text);
      const reportingClient = this.getClient();
      if (!reportingClient) throw new Error('Missing reporting client');
      stopObservers.push(
        reportingClient.on('postprocessEvent', event => {
          policyInputs.push(
            location === 'breadcrumb'
              ? event.breadcrumbs?.find(breadcrumb => breadcrumb.category === 'fixture')?.message
              : event.extra?.fixture
          );
        })
      );
      return captureException.call(this, error, hint);
    });

    try {
      reportUserVisibleError('raw_account_export_failed', 'review');
      await flushEgress();
    } finally {
      stopObservers.forEach(stop => stop());
    }

    expect(capture).toHaveBeenCalledTimes(1);
    expect(policyInputs).toEqual([text]);
    expect(captured).toHaveLength(0);
    expect(wireText()).not.toContain(text);
  });

  it('preserves canonical closed data with harmless free-text fields', async () => {
    consentOn();
    const captureException = Scope.prototype.captureException;
    const capture = jest.spyOn(Scope.prototype, 'captureException').mockImplementationOnce(function (
      this: Scope,
      error,
      hint
    ) {
      this.addBreadcrumb({ category: 'fixture', message: 'fallback unavailable' });
      this.setExtra('fixture', 'fallback unavailable');
      return captureException.call(this, error, hint);
    });

    reportUserVisibleError('raw_account_export_failed', 'review');
    await flushEgress();

    expect(capture).toHaveBeenCalledTimes(1);
    expect(captured).toHaveLength(1);
    const event = parsePayload(captured[0]?.body.split('\n')[2] ?? '');
    expect(event.tags).toEqual({
      network: 'testnet',
      'user_error.id': 'raw_account_export_failed',
      'user_error.surface': 'review'
    });
    expect(event.tags).not.toHaveProperty('page_visibility');
    expect(event.fingerprint).toEqual(['WalletUserVisibleError', 'raw_account_export_failed', 'review']);
    expect(objectAt(event, 'exception').values).toEqual([
      expect.objectContaining({
        type: 'WalletUserVisibleError',
        value: 'User-visible error: raw_account_export_failed; surface review'
      })
    ]);
    expect(event.breadcrumbs).toEqual([
      expect.objectContaining({ category: 'fixture', message: 'fallback unavailable' })
    ]);
    expect(objectAt(event, 'extra')).toEqual({
      walletDiagnostics: {
        ...resolveTelemetryContext(),
        ...getCrashBuildIdentity(),
        pageVisibility: 'visible',
        userErrorId: 'raw_account_export_failed',
        userErrorSurface: 'review'
      }
    });
  });

  it('retains a repeated report after the minute instead of letting Sentry deduplicate it', async () => {
    consentOn();
    const clock = jest.spyOn(performance, 'now').mockReturnValue(0);
    reportUserVisibleError('usdcxFaucetUnavailable', 'review');
    await flushEgress();
    clock.mockReturnValue(59_999);
    reportUserVisibleError('usdcxFaucetUnavailable', 'review');
    await flushEgress();
    expect(captured).toHaveLength(1);
    clock.mockReturnValue(60_000);
    reportUserVisibleError('usdcxFaucetUnavailable', 'review');
    await flushEgress();
    expect(captured).toHaveLength(2);
  });

  it('drops raw text containing an address, amount and recovery phrase before capture', async () => {
    consentOn();
    const report: unknown = reportUserVisibleError;
    if (typeof report !== 'function') throw new Error('Missing reporter');
    report(`Unable to send ${POISON.amount} to ${POISON.addressTestnet}: ${PHRASE_12}`, 'review');
    report('usdcxFaucetUnavailable', `toast ${POISON.addressTestnet}`);
    await flushEgress();
    expect(captured).toHaveLength(0);
    reportUserVisibleError('usdcxFaucetUnavailable', 'review');
    await flushEgress();
    expect(captured).toHaveLength(1);
    expect(leaksIn(wireText())).toEqual([]);
  });

  it('sends nothing without crash-report permission', async () => {
    consentOff();
    reportUserVisibleError('usdcxFaucetUnavailable', 'review');
    await flushEgress();
    expect(captured).toEqual([]);
  });
});

describe('WalletConnect relay failure reports', () => {
  const PREFIX = 'WebSocket connection failed for host: ';
  const PROJECT_ID = '3f8a2c1d9e7b6a5f4c3d2e1f0a9b8c7d';
  // Shaped like the relay's JWT: header, claims and signature.
  const RELAY_AUTH =
    'eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJkaWQ6a2V5Ono2TWtvZFRQNTJ4Z3BZOHRGbXJhRmlqUTlCMXpjSGUxbXZxYlMifQ.bW9jay1zaWduYXR1cmUtbW9jay1zaWduYXR1cmU';
  const TOPIC = `0x${'7c4a8d09ca3762af'.repeat(4)}`;

  const relayFailure = (host = 'relay.walletconnect.org'): Error =>
    new Error(`${PREFIX}wss://${host}?projectId=${PROJECT_ID}&auth=${RELAY_AUTH}`, {
      cause: new Error(`Subscribing to ${TOPIC} failed, please try again`)
    });

  /** The failure range of each report on the wire, in the order sent. */
  const relayRanges = (): Array<string | undefined> =>
    captured.map(entry => /"relayFailures":"([^"]+)"/.exec(entry.body)?.[1]);

  /** The event item of a Sentry envelope: its header, the item's header, then the event. */
  const sentryEvent = (entry: CapturedRequest | undefined): Record<string, unknown> =>
    parsePayload(entry?.body.split('\n')[2] ?? '');

  // Fields every crash report carries, whatever it is.
  const EVERY_REPORT_KEYS = ['appVersion', 'platform', 'network', 'target', 'revision', 'dirty'];

  const restores: Array<() => void> = [];
  const replace = (target: object, key: string, value: unknown) => {
    const own = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { value, configurable: true, writable: true });
    restores.push(() => {
      if (own === undefined) Reflect.deleteProperty(target, key);
      else Object.defineProperty(target, key, own);
    });
  };

  beforeEach(() => {
    __resetRelayDiagnosticsForTest();
    recordRelaySurface('confirm');
  });

  afterEach(() => {
    for (const restore of restores.splice(0).reverse()) restore();
  });

  it('names the relay and only its closed context, at warning level, with none of the failure text', async () => {
    consentOn();
    initCrashReporting();
    captureCrash(relayFailure(), 'onunhandledrejection');
    await flushEgress();

    expect(captured).toHaveLength(1);
    const text = wireText();
    expect(text).toContain('"service":"walletconnect_relay"');
    expect(text).toContain('"level":"warning"');
    expect(text).toContain('"surface":"confirm"');
    expect(text).toContain('"relayFailures":"1"');
    expect(text).toContain('"connectivity":"steady"');
    expect(text).toContain('"type":"onunhandledrejection","handled":false');
    expect(text).not.toMatch(/0x[0-9a-f]/i);
    expect(withoutSentryIds(text)).not.toMatch(/[0-9a-f]{32,}/i);
    expect(text).not.toContain('projectId');
    expect(text).not.toContain(PROJECT_ID);
    expect(text).not.toContain('eyJ');
    expect(text).not.toContain('Subscribing');
    expect(leaksIn(text)).toEqual([]);

    const event = sentryEvent(captured[0]);
    expect(objectAt(event, 'tags')).toEqual({
      network: resolveTelemetryContext().network,
      service: 'walletconnect_relay'
    });
    expect(objectAt(event, 'tags')).not.toHaveProperty('page_visibility');
    const diagnostics = objectAt(objectAt(event, 'extra'), 'walletDiagnostics');
    expect(Object.fromEntries(Object.entries(diagnostics).filter(([key]) => !EVERY_REPORT_KEYS.includes(key)))).toEqual(
      {
        service: 'walletconnect_relay',
        connectivity: 'steady',
        pageVisibility: 'visible',
        visibility: 'visible',
        surface: 'confirm',
        relayTrigger: 'no_connect_modal',
        relayEverConnected: false,
        relayFailures: '1'
      }
    );
    // The title the issue already has, and no cause.
    expect(objectAt(event, 'exception').values).toEqual([
      expect.objectContaining({ type: 'Error', value: `${PREFIX}wss://relay.walletconnect.org` })
    ]);
  });

  it('names the report Error whatever the failure called itself, under the fixed text and its own frames', async () => {
    consentOn();
    initCrashReporting();
    const failure = relayFailure();
    failure.name = 'UpstreamRelayError';
    failure.stack = `UpstreamRelayError: ${failure.message}\n    at openRelaySocket (capacitor://localhost/mobile.js:1:5000)`;
    captureCrash(failure, 'onunhandledrejection');
    await flushEgress();

    expect(captured).toHaveLength(1);
    const text = wireText();
    expect(text).not.toContain('UpstreamRelayError');
    expect(text).toContain('"filename":"app:///mobile.js","lineno":1,"colno":5000,"function":"openRelaySocket"');
    expect(objectAt(sentryEvent(captured[0]), 'exception').values).toEqual([
      expect.objectContaining({ type: 'Error', value: `${PREFIX}wss://relay.walletconnect.org` })
    ]);
  });

  it('labels no host outside the relay allowlist, and leaves its level alone', async () => {
    consentOn();
    initCrashReporting();
    captureCrash(new Error(`${PREFIX}wss://relay.example.invalid`), 'onunhandledrejection');
    captureCrash(new Error(`${PREFIX}wss://relay.walletconnect.org.example.invalid`), 'onunhandledrejection');
    await flushEgress();

    expect(captured).toHaveLength(2);
    const text = wireText();
    expect(text.match(/"level":"error"/g)).toHaveLength(2);
    expect(text).not.toContain('"level":"warning"');
    expect(text).not.toContain('walletconnect_relay');
    expect(text).not.toContain('relayFailures');
  });

  it('sends a stuck relay once per failure bucket: three reports for seven failures', async () => {
    consentOn();
    initCrashReporting();
    for (let attempt = 0; attempt < 7; attempt++) captureCrash(relayFailure(), 'onunhandledrejection');
    await flushEgress();

    expect(captured).toHaveLength(3);
    expect(captured.map(entry => /"relayFailures":"([^"]+)"/.exec(entry.body)?.[1]).sort()).toEqual(['1', '2-5', '6+']);
  });

  it('sends nothing while the device is offline, and still counts the failure', async () => {
    consentOn();
    initCrashReporting();
    replace(navigator, 'onLine', false);
    captureCrash(relayFailure(), 'onunhandledrejection');
    await flushEgress();
    expect(captured).toEqual([]);

    restores.pop()?.();
    captureCrash(relayFailure(), 'onunhandledrejection');
    await flushEgress();
    expect(captured).toHaveLength(1);
    expect(wireText()).toContain('"relayFailures":"2-5"');
  });

  it('drops an offline failure before browser permission answers, and sends the next range', async () => {
    consentOn();
    initCrashReporting();
    captureCrash(relayFailure(), 'onunhandledrejection');
    await flushEgress();
    expect(relayRanges()).toEqual(['1']);

    let allow = (_granted: boolean) => {};
    jest.mocked(isCrashReportingEnabledAsync).mockReturnValueOnce(
      new Promise<boolean>(resolve => {
        allow = resolve;
      })
    );
    captureCrash(relayFailure(), 'onunhandledrejection');
    replace(navigator, 'onLine', false);
    allow(true);
    await flushEgress();
    expect(relayRanges()).toEqual(['1']);

    restores.pop()?.();
    captureCrash(relayFailure(), 'onunhandledrejection');
    await flushEgress();
    expect(relayRanges()).toEqual(['1', '2-5']);
  });

  it.each<[string, (capture: () => void) => void, () => void]>([
    [
      'browser permission is denied',
      capture => {
        jest.mocked(isCrashReportingEnabledAsync).mockResolvedValue(false);
        capture();
      },
      consentOn
    ],
    [
      'reporting stopped before its permission check answered',
      capture => {
        capture();
        stopCrashReporting();
      },
      () => initCrashReporting()
    ],
    [
      'there was no client to capture it',
      capture => {
        stopCrashReporting();
        capture();
      },
      () => initCrashReporting()
    ]
  ])('sends nothing for a failure dropped because %s, and the range of the next one', async (_label, drop, restore) => {
    consentOn();
    initCrashReporting();
    captureCrash(relayFailure(), 'onunhandledrejection');
    await flushEgress();
    drop(() => captureCrash(relayFailure(), 'onunhandledrejection'));
    await flushEgress();
    expect(relayRanges()).toEqual(['1']);

    restore();
    captureCrash(relayFailure(), 'onunhandledrejection');
    await flushEgress();
    expect(relayRanges()).toEqual(['1', '2-5']);
  });

  it('sends one report for two failures of one range captured before either is sent', async () => {
    consentOn();
    initCrashReporting();
    captureCrash(relayFailure(), 'onunhandledrejection');
    await flushEgress();
    captureCrash(relayFailure(), 'onunhandledrejection');
    captureCrash(relayFailure(), 'onunhandledrejection');
    await flushEgress();
    expect(relayRanges()).toEqual(['1', '2-5']);
  });

  it('counts an Error captured by every path as one failure, and a new Error with the same text as the next', async () => {
    consentOn();
    initCrashReporting();
    const failure = relayFailure();
    captureCrash(failure, 'onunhandledrejection');
    captureCrash(failure, 'onerror');
    captureCrash(failure, 'react');
    captureCrash(failure);
    await flushEgress();
    expect(relayRanges()).toEqual(['1']);

    captureCrash(relayFailure(), 'onunhandledrejection');
    await flushEgress();
    expect(relayRanges()).toEqual(['1', '2-5']);
  });

  it('names a network change the crash listeners saw in the 30 seconds before, and none once they stopped', async () => {
    consentOn();
    initCrashReporting();
    globalThis.dispatchEvent(new Event('online'));
    captureCrash(relayFailure(), 'onunhandledrejection');
    await flushEgress();
    expect(wireText()).toContain('"connectivity":"just_changed"');

    stopCrashReporting();
    __resetRelayDiagnosticsForTest();
    globalThis.dispatchEvent(new Event('offline'));
    initCrashReporting();
    captured.length = 0;
    captureCrash(relayFailure(), 'onunhandledrejection');
    await flushEgress();
    expect(captured).toHaveLength(1);
    expect(wireText()).toContain('"connectivity":"steady"');
  });
});

describe('the boundary is the only way out', () => {
  // Everything above asserts what leaves through the two egress points. This
  // asserts that there are only two — a call site that opened a third would be
  // invisible to every assertion in this file, and no amount of scrubbing at
  // the boundary helps if the payload never passes through it.
  const SRC = resolve(__dirname, '..', '..');

  function sourceFiles(directory: string): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) return entry.name === '__mocks__' ? [] : sourceFiles(path);
      if (!/\.tsx?$/.test(entry.name) || /\.(test|spec)\.tsx?$/.test(entry.name)) return [];
      return [path];
    });
  }

  const importers = (pattern: RegExp): string[] =>
    sourceFiles(SRC)
      .filter(path => pattern.test(readFileSync(path, 'utf8')))
      .map(path => relative(SRC, path).split(sep).join('/'))
      .sort();

  it('has one consent-gated sender, reached from one place outside the telemetry module', () => {
    // Three files, one sender. `sink.ts` defines it. `actions.ts` is the
    // worker's handler for an event a page forwarded. `report-operation.ts` is
    // the worker reporting on its own work, which has no page to forward from —
    // and it calls this only in the worker branch, where it already IS the
    // background. Every one of the three passes through the same consent check
    // inside `sendEvent`, which is what makes this a boundary rather than a
    // convention.
    expect(importers(/\bsendEvent\b/)).toEqual([
      'lib/miden/back/actions.ts',
      'lib/telemetry/report-operation.ts',
      'lib/telemetry/sink.ts'
    ]);
  });

  it('confines the crash-reporting SDK to the module that scrubs before it', () => {
    expect(importers(/from '@sentry\//)).toEqual(['lib/telemetry/crash.ts']);
  });
});

describe('consent boundary', () => {
  it('sends crash reports without product events when usage sharing is off', async () => {
    consentOff();
    jest.mocked(isCrashReportingEnabledAsync).mockResolvedValue(true);
    initCrashReporting();
    captureCrash(poisonedError('send failed'));
    await driveEveryInstrumentedFlow();

    expect(envelopes()).toEqual([]);
    expect(captured.filter(entry => entry.url !== INGEST_URL).length).toBeGreaterThan(0);
  });

  it('sends both when usage consent and browser permission are granted', async () => {
    consentOn();
    initCrashReporting();
    captureCrash(poisonedError('send failed'));
    await driveEveryInstrumentedFlow();

    expect(envelopes().length).toBeGreaterThan(0);
    expect(captured.filter(entry => entry.url !== INGEST_URL).length).toBeGreaterThan(0);
  });

  it('sends nothing when both permission and usage-consent checks fail', async () => {
    jest.mocked(isCrashReportingEnabledAsync).mockRejectedValue(new Error('permissions unavailable'));
    jest.mocked(isTelemetryEnabledAsync).mockRejectedValue(new Error('storage unavailable'));
    initCrashReporting();
    captureCrash(poisonedError('send failed'));
    await driveEveryInstrumentedFlow();

    expect(captured).toEqual([]);
  });
});

it('keeps validated execution diagnostics private on the actual outgoing envelope', async () => {
  consentOn();
  const error = poisonedError('execution failed');
  annotateTransactionExecution(error, {
    executionRoute: 'guardian_signed_request',
    authObservation: 'observed',
    authArgPresence: 'present',
    authLayout: 'guardian',
    commitmentMatch: 'guardian',
    accountAuthCode: 'current_guardian'
  });
  reportTransactionFailure({ type: 'consume', stage: 'executing', error });
  await flushEgress();
  expect(captured).toHaveLength(1);
  const executionWire = captured[0]?.body ?? '';
  for (const entry of [
    '"executionObservation":"observed"',
    '"executionArguments":"present"',
    '"executionLayout":"guardian"',
    '"accountCodeFamily":"current_guardian"'
  ]) {
    expect(executionWire).toContain(entry);
  }
  for (const key of ['authObservation', 'authArgPresence', 'authLayout', 'accountAuthCode']) {
    expect(executionWire).not.toContain(`"${key}":`);
  }
  const oldWire = executionWire
    .replace('"executionObservation":', '"authObservation":')
    .replace('"executionArguments":', '"authArgPresence":')
    .replace('"executionLayout":', '"authLayout":')
    .replace('"accountCodeFamily":', '"accountAuthCode":');
  expect(new TextEncoder().encode(executionWire).length - new TextEncoder().encode(oldWire).length).toBeLessThanOrEqual(
    192
  );
  expect(leaksIn(wireText())).toEqual([]);
});

it('keeps the current burn-fee reason private on the actual outgoing envelope', async () => {
  consentOn();
  Reflect.apply(reportUserVisibleError, undefined, [
    'usdcxBurnFeeUnavailable',
    'field',
    { kind: 'burn_fee', burnFeeFailure: 'dry_run_failed' }
  ]);
  await flushEgress();
  expect(captured).toHaveLength(1);
  const burnWire = captured[0]?.body ?? '';
  expect(burnWire).toContain('"burnFeeFailure":"dry_run_failed"');
  const without = burnWire.replace(/,"burnFeeFailure":"dry_run_failed"/, '');
  expect(new TextEncoder().encode(burnWire).length - new TextEncoder().encode(without).length).toBeLessThanOrEqual(192);
  expect(leaksIn(wireText())).toEqual([]);
});

it.each([
  {
    id: 'mainnetAccessCheckFailed',
    surface: 'inline',
    evidence: { kind: 'mainnet_access_check', mainnetAccessCheckFailure: 'invitation_check', uiFailureKind: 'timeout' },
    key: 'mainnetAccessCheckFailure',
    value: 'invitation_check'
  },
  {
    id: 'noteClaimFailedRetry',
    surface: 'notice',
    evidence: { kind: 'note_claim', noteClaimFailureOrigin: 'queue_batch', uiFailureKind: 'storage' },
    key: 'noteClaimFailureOrigin',
    value: 'queue_batch'
  }
])(
  'retains only closed $id evidence on the actual outgoing envelope',
  async ({ id, surface, evidence, key, value }) => {
    consentOn();
    Reflect.apply(reportUserVisibleError, undefined, [id, surface, evidence]);
    await flushEgress();
    expect(captured).toHaveLength(1);
    const wire = captured[0]?.body ?? '';
    const producerField = `,"${key}":"${value}"`;
    const kindField = `,"uiFailureKind":"${evidence.uiFailureKind}"`;
    expect(wire).toContain(producerField);
    expect(wire).toContain(kindField);
    const without = wire.replace(producerField, '').replace(kindField, '');
    expect(new TextEncoder().encode(wire).length - new TextEncoder().encode(without).length).toBeLessThanOrEqual(192);
    expect(leaksIn(wireText())).toEqual([]);
  }
);

it('sends the closed mainnet code rejection origin on the actual outgoing envelope', async () => {
  consentOn();
  reportUserVisibleError('mainnetAccessCodeRejected', 'inline', {
    kind: 'mainnet_access_code_rejection',
    mainnetAccessCodeRejectionOrigin: 'registration_redemption'
  } as never);
  await flushEgress();
  const wire = wireText();
  expect(wire).toContain('"mainnetAccessCodeRejectionOrigin":"registration_redemption"');
  expect(wire).not.toMatch(/ABCDEF123456|0x1234|98\.76/);
  expect(leaksIn(wire)).toEqual([]);
});

it.each(['native_reown', 'wagmi'] as const)(
  'sends only the closed bridge request client %s on the actual Sentry envelope',
  async requestClient => {
    consentOn();
    const privateText = 'private-topic-123 refused 0x1234567890 amount 98.76 https://private.example.invalid/path';
    const bridgeReceive = {
      route: 'agglayer',
      step: 'wallet_deposit',
      requestClient,
      cause: privateText
    } as never;
    reportTransactionFailure({
      type: 'bridged-receive',
      point: 'bridge_receive_settlement',
      bridgeReceive,
      error: privateText
    });
    await flushEgress();

    const events = sentryEvents();
    expect(events).toHaveLength(1);
    const event = events[0];
    if (event === undefined) throw new Error('Expected one Sentry event');
    const exception = objectAt(event, 'exception');
    if (!Array.isArray(exception.values)) throw new Error('Expected exception values');
    const firstException = exception.values[0];
    if (typeof firstException !== 'object' || firstException === null || Array.isArray(firstException)) {
      throw new Error('Expected one Sentry exception object');
    }
    const value = stringAt(firstException as Record<string, unknown>, 'value');
    expect(value).toContain(`wallet request client ${requestClient}`);
    expect(value).toContain('evm error other');
    for (const text of [privateText, 'private-topic-123', '0x1234567890', '98.76', 'private.example.invalid']) {
      expect(wireText()).not.toContain(text);
    }
    expect(leaksIn(wireText())).toEqual([]);
  }
);

it.each(['xreserve', 'cctp_executor', 'unrecorded'] as const)(
  'sends only the closed USDCx source route %s in walletDiagnostics on the actual Sentry envelope',
  async sourceRoute => {
    consentOn();
    const privateText = 'private-source-address 0x1234567890 amount 98.76 https://private.example.invalid/attest';
    const bridgeReceive = {
      route: 'usdcx',
      step: 'wallet_deposit',
      sourceRoute,
      cause: privateText
    } as never;
    reportTransactionFailure({
      type: 'bridged-receive',
      point: 'bridge_receive_settlement',
      bridgeReceive,
      error: privateText
    });
    await flushEgress();

    const events = sentryEvents();
    expect(events).toHaveLength(1);
    const event = events[0];
    if (event === undefined) throw new Error('Expected one Sentry event');
    const walletDiagnostics = objectAt(objectAt(event, 'extra'), 'walletDiagnostics');
    expect(walletDiagnostics.bridgeSourceRoute).toBe(sourceRoute);
    const tags = objectAt(event, 'tags');
    expect(tags).not.toHaveProperty('bridgeSourceRoute');
    expect(tags).not.toHaveProperty('bridge_source_route');
    expect(tags).not.toHaveProperty('sourceRoute');
    const exception = objectAt(event, 'exception');
    if (!Array.isArray(exception.values)) throw new Error('Expected exception values');
    const firstException = exception.values[0];
    if (typeof firstException !== 'object' || firstException === null || Array.isArray(firstException)) {
      throw new Error('Expected one Sentry exception object');
    }
    const value = stringAt(firstException as Record<string, unknown>, 'value');
    expect(value).toContain('via usdcx; failed at wallet_deposit; evm error other');
    expect(value).not.toContain(sourceRoute);
    for (const text of [privateText, 'private-source-address', '0x1234567890', '98.76', 'private.example.invalid']) {
      expect(wireText()).not.toContain(text);
    }
    expect(leaksIn(wireText())).toEqual([]);
  }
);

it('drops an unlisted USDCx source route before the Sentry envelope', async () => {
  consentOn();
  const privateRoute = 'https://private-route.example.invalid/source';
  reportTransactionFailure({
    type: 'bridged-receive',
    point: 'bridge_receive_settlement',
    bridgeReceive: { route: 'usdcx', step: 'wallet_deposit', sourceRoute: privateRoute } as never,
    error: 'Wallet deposit request failed'
  });
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(1);
  const event = events[0];
  if (event === undefined) throw new Error('Expected one Sentry event');
  expect(objectAt(objectAt(event, 'extra'), 'walletDiagnostics')).not.toHaveProperty('bridgeSourceRoute');
  expect(wireText()).not.toContain(privateRoute);
  expect(leaksIn(wireText())).toEqual([]);
});

it('sends only closed delivery_timed_out diagnostics in walletDiagnostics without leaking row data', async () => {
  consentOn();
  const privateText = 'timeout row tx-9988 0x1234567890abcdef mtst1qprivate99 amount 42.5 https://iris.example.invalid';
  const timeout = {
    bridgeTimeoutPhase: 'delivering',
    bridgeTimeoutCutoffBasis: 'initiated_at',
    bridgeTimeoutMintClaim: 'not_checked',
    bridgeTimeoutSourceHash: 'present',
    bridgeTimeoutOwned: 'yes',
    bridgeTimeoutCctpLeg: 'present',
    bridgeTimeoutCctpForwarded: 'yes',
    bridgeTimeoutCctpForwardState: 'complete',
    bridgeTimeoutCctpProof: 'none',
    bridgeTimeoutCctpExecuteHash: 'absent',
    bridgeTimeoutCctpReopened: 'none'
  } as const;
  reportTransactionFailure({
    type: 'bridged-receive',
    point: 'bridge_receive_settlement',
    bridgeReceive: {
      route: 'usdcx',
      step: 'delivery_timed_out',
      sourceRoute: 'cctp_executor',
      cause: privateText,
      timeout: {
        ...timeout,
        extraLeak: privateText
      } as never
    },
    error: privateText
  });
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(1);
  const event = events[0];
  if (event === undefined) throw new Error('Expected one Sentry event');
  const walletDiagnostics = objectAt(objectAt(event, 'extra'), 'walletDiagnostics');
  expect(walletDiagnostics).toMatchObject({ bridgeSourceRoute: 'cctp_executor', ...timeout });
  expect(walletDiagnostics).not.toHaveProperty('extraLeak');
  const tags = objectAt(event, 'tags');
  for (const key of BRIDGE_TIMEOUT_DIAGNOSTIC_KEYS) {
    expect(tags).not.toHaveProperty(key);
    expect(tags).not.toHaveProperty(key.replace(/[A-Z]/g, match => `_${match.toLowerCase()}`));
  }
  for (const text of [
    privateText,
    'tx-9988',
    '0x1234567890abcdef',
    'mtst1qprivate99',
    '42.5',
    'iris.example.invalid'
  ]) {
    expect(wireText()).not.toContain(text);
  }
  expect(leaksIn(wireText())).toEqual([]);
});

it('sends only closed state-conflict, preflight-sync, and tx_guardian subtype diagnostics through the Sentry envelope', async () => {
  consentOn();
  const privateHex = '0x' + 'de'.repeat(32);
  const privateAddress = 'mtst1qprivateconflict000000000000';
  reportTransactionFailure({
    type: 'replace-hot-key',
    stage: 'submitting',
    concurrentActiveTx: 'same_note',
    recentStateConflict: 'same_note',
    accountCommitmentRelation: 'guardian_behind_chain',
    error: new Error(
      `failed to submit proven transaction: grpc request failed for submit_proven_transaction: invalid request parameters (transaction conflicts with current state: initial account commitment ${privateHex} does not match the current commitment ${privateHex} for account ${privateAddress})`
    )
  });
  reportTransactionFailure({
    type: 'switch-guardian',
    stage: 'syncing',
    reason: 'queued_expired',
    lastDeferral: 'preflight_sync_failed',
    preflightSync: 'threw',
    preflightSyncErrorClass: 'wasm_trap'
  });
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(2);
  const first = events[0];
  const second = events[1];
  if (first === undefined || second === undefined) throw new Error('Expected two Sentry events');
  expect(objectAt(objectAt(first, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      stateConflictKind: 'account_state',
      concurrentActiveTx: 'same_note',
      recentStateConflict: 'same_note',
      accountCommitmentRelation: 'guardian_behind_chain',
      securityChange: 'replace-hot-key'
    })
  );
  expect(objectAt(objectAt(second, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      preflightSync: 'threw',
      preflightSyncErrorClass: 'wasm_trap',
      securityChange: 'switch-guardian'
    })
  );
  expect(wireText()).not.toContain(privateHex);
  expect(wireText()).not.toContain(privateAddress);
  expect(leaksIn(wireText())).toEqual([]);
});

it('sends only closed kernel-program subcause and event diagnostics through the Sentry envelope', async () => {
  consentOn();
  const privateHex = '0x' + 'fa'.repeat(32);
  const privateAddress = 'mtst1qprivatekernel0000000000000';
  reportTransactionFailure({
    type: 'execute',
    stage: 'creating-proposal',
    error: new Error(
      `failed to execute transaction: transaction execution failed: failed to execute transaction kernel program:\n  x error during processing of event 'miden::protocol::auth::request' (ID: 999999)\n  \`-> failed to construct transaction summary ${privateHex} ${privateAddress}`
    )
  });
  reportTransactionFailure({
    type: 'send',
    stage: 'executing',
    error: new Error(
      `failed to execute transaction: transaction execution failed: failed to execute transaction kernel program:\n  x assertion failed with error message: private ${privateHex} ${privateAddress}`
    )
  });
  reportTransactionFailure({
    type: 'send',
    stage: 'executing',
    error: new Error(
      `failed to execute transaction: transaction execution failed: failed to execute transaction kernel program:\n  x data store error: private ${privateHex} ${privateAddress}`
    )
  });
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(3);
  const first = events[0];
  const second = events[1];
  const third = events[2];
  if (first === undefined || second === undefined || third === undefined) {
    throw new Error('Expected three Sentry events');
  }
  expect(objectAt(objectAt(first, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      kernelProgramSubcause: 'event_summary_build',
      kernelProgramEvent: 'signer_request'
    })
  );
  expect(objectAt(objectAt(second, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      kernelProgramSubcause: 'assertion_with_message',
      kernelProgramEvent: 'none'
    })
  );
  expect(objectAt(objectAt(third, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      kernelProgramSubcause: 'unknown',
      kernelProgramEvent: 'none',
      kernelProgramUnknownReason: 'truncated_opaque_data_store'
    })
  );
  expect(wireText()).not.toContain(privateHex);
  expect(wireText()).not.toContain(privateAddress);
  expect(wireText()).not.toContain('999999');
  expect(leaksIn(wireText())).toEqual([]);
});

it('sends closed kernelProgramTextShape and earnAction through Sentry without changing tx_earn grouping or leaking text', async () => {
  consentOn();
  const privateHex = '0x' + 'ab'.repeat(32);
  const privateAddress = 'mtst1qfakeearn000000000000000000';
  const privateUrl = 'https://example.invalid/earn/12345';
  const privateAmount = '987654321';
  const rawError = new Error(
    `failed to execute transaction: transaction execution failed: failed to execute transaction kernel program: Error: custom fault ${privateHex} ${privateAddress} ${privateAmount} ${privateUrl}`
  );
  reportTransactionFailure({
    type: 'earn-deposit',
    stage: 'sending',
    error: rawError
  });
  reportTransactionFailure({
    type: 'earn-withdraw',
    stage: 'sending',
    error: rawError
  });
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(2);
  const first = events[0];
  const second = events[1];
  if (first === undefined || second === undefined) throw new Error('Expected two Sentry events');
  expect(first.fingerprint).toEqual(second.fingerprint);
  expect(objectAt(first, 'exception')).toEqual(objectAt(second, 'exception'));
  expect(objectAt(objectAt(first, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      kernelProgramSubcause: 'unknown',
      kernelProgramEvent: 'none',
      kernelProgramUnknownReason: 'unmatched_text',
      kernelProgramTextShape: 'has_error_prefix',
      earnAction: 'deposit'
    })
  );
  expect(objectAt(objectAt(second, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      kernelProgramSubcause: 'unknown',
      kernelProgramEvent: 'none',
      kernelProgramUnknownReason: 'unmatched_text',
      kernelProgramTextShape: 'has_error_prefix',
      earnAction: 'withdraw'
    })
  );
  for (const needle of [privateHex, privateAddress, privateUrl, privateAmount]) {
    expect(wireText()).not.toContain(needle);
  }
  expect(leaksIn(wireText())).toEqual([]);
});

it('sends closed earnSettlement diagnostics through Sentry without changing grouping or leaking secrets', async () => {
  consentOn();
  const privateHex = '0x' + 'ef'.repeat(32);
  const privateAddress = 'mtst1qfakeearnsettle000000000000';
  const privateEvm = '0x1111222233334444555566667777888899990000';
  const privateNonce = '99887766554433221100';
  const privateUrl = 'https://allocator.example.invalid/compact';
  const privateAmount = '555444333';
  const rawError = `Allocation failed for ${privateHex} ${privateAddress} ${privateEvm} nonce ${privateNonce} amount ${privateAmount} at ${privateUrl}`;
  const { buildEarnSettlementDiagnostics } = await import('./earn-settlement-diagnostics');

  reportTransactionFailure({
    point: 'earn_settlement',
    type: 'earn-withdraw',
    error: rawError
  });
  reportTransactionFailure({
    point: 'earn_settlement',
    type: 'earn-withdraw',
    error: rawError,
    earnSettlement: buildEarnSettlementDiagnostics({
      fromPhase: 'delivering',
      submissionState: 'accepted',
      step: 'delivery_poll_destination_failed',
      error: rawError
    })
  });
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(2);
  const first = events[0];
  const second = events[1];
  if (first === undefined || second === undefined) throw new Error('Expected two Sentry events');
  expect(first.fingerprint).toEqual(second.fingerprint);
  expect(objectAt(first, 'exception')).toEqual(objectAt(second, 'exception'));
  expect(objectAt(objectAt(second, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      earnAction: 'withdraw',
      earnSettlementFromPhase: 'delivering',
      earnSettlementSubmissionState: 'accepted',
      earnSettlementStep: 'delivery_poll_destination_failed',
      earnSettlementErrorClass: 'epoch_intent_failed'
    })
  );
  for (const needle of [privateHex, privateAddress, privateEvm, privateNonce, privateUrl, privateAmount]) {
    expect(wireText()).not.toContain(needle);
  }
  expect(leaksIn(wireText())).toEqual([]);
});

it('classifies real APIError status into http_5xx through Sentry egress without leaking message or status', async () => {
  consentOn();
  const privateHex = '0x' + 'cd'.repeat(32);
  const privateAddress = 'mtst1qfakeearnretry0000000000000';
  const privateEvm = '0x2222333344445555666677778888999900001111';
  const privateNonce = '11223344556677889900';
  const privateUrl = 'https://allocator.example.test/compact';
  const privateAmount = '666555444';
  const rawError = `HTTP 503 allocation failed for ${privateHex} ${privateAddress} ${privateEvm} nonce ${privateNonce} amount ${privateAmount} at ${privateUrl}`;
  const { APIError } = await import('@epoch-protocol/epoch-intents-sdk');
  const { buildEarnSettlementDiagnostics } = await import('./earn-settlement-diagnostics');
  const apiError = new APIError(rawError, 503);

  reportTransactionFailure({
    point: 'earn_settlement',
    type: 'earn-withdraw',
    error: apiError.message
  });
  reportTransactionFailure({
    point: 'earn_settlement',
    type: 'earn-withdraw',
    error: apiError.message,
    earnSettlement: buildEarnSettlementDiagnostics({
      fromPhase: 'redeeming',
      submissionState: 'prepared',
      step: 'retry_allocation_solve',
      error: apiError
    })
  });
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(2);
  const first = events[0];
  const second = events[1];
  if (first === undefined || second === undefined) throw new Error('Expected two Sentry events');
  expect(first.fingerprint).toEqual(second.fingerprint);
  expect(objectAt(first, 'exception')).toEqual(objectAt(second, 'exception'));
  expect(objectAt(objectAt(second, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      earnAction: 'withdraw',
      earnSettlementFromPhase: 'redeeming',
      earnSettlementSubmissionState: 'prepared',
      earnSettlementStep: 'retry_allocation_solve',
      earnSettlementErrorClass: 'http_5xx'
    })
  );
  const deterministicPayload = JSON.stringify({
    extra: second.extra,
    tags: second.tags,
    exception: second.exception,
    fingerprint: second.fingerprint,
    message: second.message
  });
  expect(deterministicPayload).not.toContain('503');
  for (const needle of [privateHex, privateAddress, privateEvm, privateNonce, privateUrl, privateAmount]) {
    expect(wireText()).not.toContain(needle);
  }
  expect(leaksIn(wireText())).toEqual([]);
});

it('sends only closed timeout_silent proof-freshness diagnostics through the Sentry envelope', async () => {
  consentOn();
  const privateHex = '0x' + 'cd'.repeat(32);
  const privateAddress = 'mtst1qprivatefresh00000000000000';
  const { annotateProofFreshnessUnknown } = await import('./proof-freshness-diagnostics');
  const error = new Error(`Could not establish proof freshness: ${privateHex} ${privateAddress}`);
  annotateProofFreshnessUnknown(error, {
    proofFreshnessReason: 'timeout_silent',
    proofFreshnessPhase: 'before_gate',
    proofFreshnessAttempts: '1',
    proofFreshnessErrorClass: 'none',
    proofFreshnessTimeoutPath: 'timer_fired',
    proofFreshnessElapsedBucket: '5_to_15s',
    proofFreshnessReexecution: '1',
    proofFreshnessUnsettledTipReads: '2'
  });
  reportTransactionFailure({
    type: 'consume',
    stage: 'sending',
    entryPoint: 'auto_consume',
    reason: 'proof_freshness_unknown',
    error
  });
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(1);
  const event = events[0];
  if (event === undefined) throw new Error('Expected one Sentry event');
  expect(objectAt(objectAt(event, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      proofFreshnessReason: 'timeout_silent',
      proofFreshnessPhase: 'before_gate',
      proofFreshnessAttempts: '1',
      proofFreshnessErrorClass: 'none',
      proofFreshnessTimeoutPath: 'timer_fired',
      proofFreshnessElapsedBucket: '5_to_15s',
      proofFreshnessReexecution: '1',
      proofFreshnessUnsettledTipReads: '2'
    })
  );
  expect(wireText()).not.toContain(privateHex);
  expect(wireText()).not.toContain(privateAddress);
  expect(leaksIn(wireText())).toEqual([]);
});

it('sends only closed timeout_after_error proof-freshness diagnostics through the Sentry envelope', async () => {
  consentOn();
  const privateId = 'req-123456789';
  const privateHex = '0x' + 'ef'.repeat(32);
  const privateAddress = 'mtst1qprivateafter0000000000000';
  const privateAmount = '42000.55';
  const { annotateProofFreshnessUnknown } = await import('./proof-freshness-diagnostics');
  const error = new Error(
    `Could not establish proof freshness within 9000 ms: ${privateId} ${privateHex} ${privateAddress} ${privateAmount}`
  );
  annotateProofFreshnessUnknown(error, {
    proofFreshnessReason: 'timeout_after_error',
    proofFreshnessPhase: 'before_gate',
    proofFreshnessAttempts: '2',
    proofFreshnessErrorClass: 'timeout',
    proofFreshnessFirstErrorClass: 'network',
    proofFreshnessTimeoutPath: 'retry_rejected_past_bound',
    proofFreshnessElapsedBucket: '5_to_15s',
    proofFreshnessReexecution: '0',
    proofFreshnessUnsettledTipReads: '1'
  });
  reportTransactionFailure({
    type: 'send',
    stage: 'sending',
    reason: 'proof_freshness_unknown',
    error
  });
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(1);
  const event = events[0];
  if (event === undefined) throw new Error('Expected one Sentry event');
  expect(objectAt(objectAt(event, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      proofFreshnessReason: 'timeout_after_error',
      proofFreshnessPhase: 'before_gate',
      proofFreshnessAttempts: '2',
      proofFreshnessErrorClass: 'timeout',
      proofFreshnessFirstErrorClass: 'network',
      proofFreshnessTimeoutPath: 'retry_rejected_past_bound',
      proofFreshnessElapsedBucket: '5_to_15s',
      proofFreshnessReexecution: '0',
      proofFreshnessUnsettledTipReads: '1'
    })
  );
  for (const needle of [privateId, privateHex, privateAddress, privateAmount]) {
    expect(wireText()).not.toContain(needle);
  }
  expect(leaksIn(wireText())).toEqual([]);
});

it('sends only closed 8-field stale_proof diagnostics through the Sentry envelope', async () => {
  consentOn();
  const privateHex = '0x' + 'ab'.repeat(32);
  const privateAddress = 'mtst1qprivatestale0000000000000';
  const { annotateStaleProof } = await import('./proof-freshness-diagnostics');
  const error = new Error(`Proof stale: ${privateHex} ${privateAddress} 30123ms`);
  annotateStaleProof(error, {
    staleProofReason: 'max_reexecutions',
    staleProofPhase: 'after_gate',
    staleProofReexecutions: '2',
    staleProofPace: 'over_48s',
    staleProofPassProver: 'local_forced',
    staleProofFallbackReason: 'timeout',
    staleProofDominantLeg: 'prove_local',
    staleProofPriorPhase: 'before_gate'
  });
  reportTransactionFailure({
    type: 'consume',
    stage: 'sending',
    entryPoint: 'auto_consume',
    reason: 'stale_proof',
    error
  });
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(1);
  const event = events[0];
  if (event === undefined) throw new Error('Expected one Sentry event');
  expect(objectAt(objectAt(event, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      staleProofReason: 'max_reexecutions',
      staleProofPhase: 'after_gate',
      staleProofReexecutions: '2',
      staleProofPace: 'over_48s',
      staleProofPassProver: 'local_forced',
      staleProofFallbackReason: 'timeout',
      staleProofDominantLeg: 'prove_local',
      staleProofPriorPhase: 'before_gate'
    })
  );
  expect(wireText()).not.toContain(privateHex);
  expect(wireText()).not.toContain(privateAddress);
  expect(wireText()).not.toContain('30123');
  expect(leaksIn(wireText())).toEqual([]);
});

it('sends only closed queued-expired backpressure, head-of-line, and loop-idle diagnostics through the Sentry envelope', async () => {
  consentOn();
  const privateHex = '0x' + 'bc'.repeat(32);
  const privateAddress = 'mtst1qprivatequeue00000000000000';
  reportTransactionFailure({
    type: 'execute',
    stage: 'creating-proposal',
    reason: 'queued_expired',
    lastDeferral: 'guardian_backpressure',
    backpressureReason: 'prior_candidate_settling',
    deferralCount: '4_to_9',
    queueAge: '1h_to_6h',
    queueSighting: 'selected',
    preflightSync: 'returned',
    error: new Error(`expired ${privateHex} ${privateAddress} count 7`)
  });
  reportTransactionFailure({
    type: 'send',
    reason: 'queued_expired',
    queueAge: 'over_24h',
    queueSighting: 'not_reached',
    preflightSync: 'not_entered',
    headOfLine: {
      type: 'tx_swap',
      status: 'generating',
      stage: 'creating_proposal',
      ageBucket: 'over_24h'
    },
    error: new Error(`starved behind ${privateHex} ${privateAddress}`)
  });
  reportTransactionFailure({
    type: 'send',
    reason: 'queued_expired',
    queueAge: '6h_to_24h',
    queueSighting: 'never',
    preflightSync: 'not_entered',
    queueLoopIdleReason: 'storage_unavailable',
    error: new Error(`unsighted ${privateHex} ${privateAddress}`)
  });
  reportTransactionFailure({
    type: 'consume',
    stage: 'creating-proposal',
    reason: 'queued_expired',
    lastDeferral: 'guardian_backpressure',
    backpressureReason: 'conflict_pending_delta',
    candidateAbandonOutcome: 'abandon_succeeded',
    deferralCount: '4_to_9',
    queueAge: '1h_to_6h',
    queueSighting: 'selected',
    preflightSync: 'returned',
    error: new Error(`tx-fake-987 ${privateHex} ${privateAddress} amount=99000`)
  });
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(4);
  const [first, second, third, fourth] = events;
  if (first === undefined || second === undefined || third === undefined || fourth === undefined) {
    throw new Error('Expected four Sentry events');
  }
  expect(objectAt(objectAt(first, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      backpressureReason: 'prior_candidate_settling',
      deferralCount: '4_to_9',
      queueSighting: 'selected',
      preflightSync: 'returned'
    })
  );
  expect(objectAt(objectAt(second, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      queueSighting: 'not_reached',
      headOfLineType: 'tx_swap',
      headOfLineStatus: 'generating',
      headOfLineStage: 'creating_proposal',
      headOfLineAgeBucket: 'over_24h'
    })
  );
  expect(objectAt(objectAt(third, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      queueSighting: 'never',
      queueLoopIdleReason: 'storage_unavailable'
    })
  );
  expect(objectAt(objectAt(fourth, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      backpressureReason: 'conflict_pending_delta',
      candidateAbandonOutcome: 'abandon_succeeded',
      deferralCount: '4_to_9',
      queueSighting: 'selected',
      preflightSync: 'returned'
    })
  );
  expect(wireText()).not.toContain(privateHex);
  expect(wireText()).not.toContain(privateAddress);
  expect(wireText()).not.toContain('count 7');
  expect(wireText()).not.toContain('tx-fake-987');
  expect(wireText()).not.toContain('99000');
  expect(leaksIn(wireText())).toEqual([]);
});

it('sends only closed storage failure and recovery diagnostics through the Sentry envelope', async () => {
  consentOn();
  _resetUserVisibleErrorLimitsForTest();
  _resetStorageRecoveryTelemetryForTest();
  reportWalletStorageUnavailable('generation_mismatch');
  reportWalletStorageRecoveryFailed('account_verify', false);
  reportUserVisibleError('storageRecoveryFailed', 'status_screen');
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(3);
  const [unavailable, recovery, userVisible] = events;
  if (!unavailable || !recovery || !userVisible) throw new Error('Expected three Sentry events');
  expect(objectAt(objectAt(unavailable, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      storageFailureReason: 'generation_mismatch',
      platform: expect.stringMatching(/^(extension|ios|android)$/)
    })
  );
  expect(objectAt(unavailable, 'tags')).toEqual(
    expect.objectContaining({ storage_failure_reason: 'generation_mismatch' })
  );
  expect(unavailable.fingerprint).toEqual(['WalletStorageDiagnostic', 'unavailable', 'generation_mismatch']);
  expect(objectAt(objectAt(recovery, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      storageRecoveryStage: 'account_verify',
      storageRecoveryHasJournal: false,
      platform: expect.stringMatching(/^(extension|ios|android)$/)
    })
  );
  expect(objectAt(recovery, 'tags')).toEqual(
    expect.objectContaining({
      storage_recovery_stage: 'account_verify',
      storage_recovery_has_journal: 'false'
    })
  );
  expect(recovery.fingerprint).toEqual(['WalletStorageDiagnostic', 'recovery_failed', 'account_verify', 'false']);
  expect(objectAt(objectAt(userVisible, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      userErrorId: 'storageRecoveryFailed',
      userErrorSurface: 'status_screen'
    })
  );
  const eventTexts = events.map(event => JSON.stringify(objectAt(event, 'exception')));
  expect(eventTexts.every(text => !text.includes('[redacted]'))).toBe(true);
  expect(leaksIn(wireText())).toEqual([]);
});

it('exports closed storage failure kind, phase, site, owner, and operation tags without changing grouping', async () => {
  consentOn();
  _resetStorageRecoveryTelemetryForTest();
  const rawAccount = 'mtst1aqsjql4cyylvpu2d2cwpxumpvvw5depe';
  const rawDigest = '0x' + 'cd'.repeat(32);
  reportWalletStorageUnavailable('sdk_indexeddb_failure', {
    kind: 'quota',
    phase: 'write',
    site: 'sdk_on_failure'
  });
  reportWalletStorageUnavailable('dexie_storage_error', {
    kind: 'io',
    site: 'dexie_middleware',
    storageOwner: 'wallet_transactions',
    storageOperation: 'mutate'
  });
  reportWalletStorageUnavailable('generation_mismatch', {
    kind: rawAccount as never,
    phase: rawDigest as never,
    site: `${rawAccount}:${rawDigest}` as never,
    storageOwner: rawAccount as never,
    storageOperation: rawDigest as never
  });
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(3);
  const [sdkEvent, dexieEvent, hostileEvent] = events;
  if (!sdkEvent || !dexieEvent || !hostileEvent) throw new Error('Expected three Sentry events');
  expect(objectAt(sdkEvent, 'tags')).toEqual(
    expect.objectContaining({
      storage_failure_reason: 'sdk_indexeddb_failure',
      storage_failure_kind: 'quota',
      storage_failure_phase: 'write',
      storage_failure_site: 'sdk_on_failure'
    })
  );
  expect(objectAt(objectAt(sdkEvent, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      storageFailureReason: 'sdk_indexeddb_failure',
      storageFailureKind: 'quota',
      storageFailurePhase: 'write',
      storageFailureSite: 'sdk_on_failure'
    })
  );
  expect(sdkEvent.fingerprint).toEqual(['WalletStorageDiagnostic', 'unavailable', 'sdk_indexeddb_failure']);
  expect(objectAt(dexieEvent, 'tags')).toEqual(
    expect.objectContaining({
      storage_failure_reason: 'dexie_storage_error',
      storage_failure_kind: 'io',
      storage_failure_site: 'dexie_middleware',
      storage_owner: 'wallet_transactions',
      storage_operation: 'mutate'
    })
  );
  expect(objectAt(objectAt(dexieEvent, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      storageFailureReason: 'dexie_storage_error',
      storageFailureKind: 'io',
      storageFailureSite: 'dexie_middleware',
      storageOwner: 'wallet_transactions',
      storageOperation: 'mutate'
    })
  );
  expect(dexieEvent.fingerprint).toEqual(['WalletStorageDiagnostic', 'unavailable', 'dexie_storage_error']);
  expect(objectAt(hostileEvent, 'tags')).toEqual(
    expect.objectContaining({
      storage_failure_reason: 'generation_mismatch',
      storage_failure_kind: 'unknown',
      storage_failure_phase: 'unknown',
      storage_failure_site: 'unknown'
    })
  );
  expect(objectAt(hostileEvent, 'tags')).not.toHaveProperty('storage_owner');
  expect(objectAt(hostileEvent, 'tags')).not.toHaveProperty('storage_operation');
  expect(wireText()).not.toContain(rawAccount);
  expect(wireText()).not.toContain(rawDigest);
  expect(leaksIn(wireText())).toEqual([]);
});

it('exports closed storageRecoveryCause tag without changing recovery grouping or leaking raw input', async () => {
  consentOn();
  _resetStorageRecoveryTelemetryForTest();
  const rawAccount = 'mtst1aqsjql4cyylvpu2d2cwpxumpvvw5depe';
  const rawDigest = '0x' + 'ef'.repeat(32);
  reportWalletStorageRecoveryFailed('account_fetch', false, 'guardian_denied');
  reportWalletStorageRecoveryFailed('account_verify', true);
  reportWalletStorageRecoveryFailed('chain_read', false, `${rawAccount}:${rawDigest}` as never);
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(3);
  const [deniedEvent, legacyEvent, hostileEvent] = events;
  if (!deniedEvent || !legacyEvent || !hostileEvent) throw new Error('Expected three Sentry events');
  expect(objectAt(deniedEvent, 'tags')).toEqual(
    expect.objectContaining({
      storage_recovery_stage: 'account_fetch',
      storage_recovery_has_journal: 'false',
      storage_recovery_cause: 'guardian_denied'
    })
  );
  expect(objectAt(objectAt(deniedEvent, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      storageRecoveryStage: 'account_fetch',
      storageRecoveryHasJournal: false,
      storageRecoveryCause: 'guardian_denied'
    })
  );
  expect(deniedEvent.fingerprint).toEqual(['WalletStorageDiagnostic', 'recovery_failed', 'account_fetch', 'false']);

  expect(objectAt(legacyEvent, 'tags')).not.toHaveProperty('storage_recovery_cause');
  expect(objectAt(objectAt(legacyEvent, 'extra'), 'walletDiagnostics')).not.toHaveProperty('storageRecoveryCause');
  expect(legacyEvent.fingerprint).toEqual(['WalletStorageDiagnostic', 'recovery_failed', 'account_verify', 'true']);

  expect(objectAt(hostileEvent, 'tags')).toEqual(
    expect.objectContaining({
      storage_recovery_stage: 'chain_read',
      storage_recovery_has_journal: 'false',
      storage_recovery_cause: 'unknown'
    })
  );
  expect(hostileEvent.fingerprint).toEqual(['WalletStorageDiagnostic', 'recovery_failed', 'chain_read', 'false']);
  const eventTexts = events.map(event => JSON.stringify(objectAt(event, 'exception')));
  expect(eventTexts.every(text => !text.includes('[redacted]'))).toBe(true);
  expect(wireText()).not.toContain(rawAccount);
  expect(wireText()).not.toContain(rawDigest);
  expect(leaksIn(wireText())).toEqual([]);
});

it('exports closed storageRecoveryJournalStep only inside walletDiagnostics on journal_write', async () => {
  consentOn();
  _resetStorageRecoveryTelemetryForTest();
  const rawAccount = 'mtst1aqsjql4cyylvpu2d2cwpxumpvvw5depe';
  const rawDigest = '0x' + 'cd'.repeat(32);

  reportWalletStorageRecoveryFailed('journal_write', false, 'storage_error', 'serialize');
  _resetStorageRecoveryTelemetryForTest();
  reportWalletStorageRecoveryFailed('journal_write', true, 'unknown', `${rawAccount}:${rawDigest}:4096` as never);
  reportWalletStorageRecoveryFailed('account_verify', false, 'storage_error', 'serialize');
  _resetStorageRecoveryTelemetryForTest();
  reportWalletStorageRecoveryFailed('journal_write', true);
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(4);
  const [validEvent, hostileEvent, nonJournalEvent, legacyEvent] = events;
  if (!validEvent || !hostileEvent || !nonJournalEvent || !legacyEvent) {
    throw new Error('Expected four Sentry events');
  }

  expect(objectAt(validEvent, 'tags')).not.toHaveProperty('storage_recovery_journal_step');
  expect(objectAt(objectAt(validEvent, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      storageRecoveryStage: 'journal_write',
      storageRecoveryHasJournal: false,
      storageRecoveryCause: 'storage_error',
      storageRecoveryJournalStep: 'serialize'
    })
  );
  expect(validEvent.fingerprint).toEqual(['WalletStorageDiagnostic', 'recovery_failed', 'journal_write', 'false']);

  expect(objectAt(hostileEvent, 'tags')).not.toHaveProperty('storage_recovery_journal_step');
  expect(objectAt(objectAt(hostileEvent, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      storageRecoveryStage: 'journal_write',
      storageRecoveryHasJournal: true,
      storageRecoveryCause: 'unknown',
      storageRecoveryJournalStep: 'unknown'
    })
  );
  expect(hostileEvent.fingerprint).toEqual(['WalletStorageDiagnostic', 'recovery_failed', 'journal_write', 'true']);

  expect(objectAt(nonJournalEvent, 'tags')).not.toHaveProperty('storage_recovery_journal_step');
  expect(objectAt(objectAt(nonJournalEvent, 'extra'), 'walletDiagnostics')).not.toHaveProperty(
    'storageRecoveryJournalStep'
  );
  expect(nonJournalEvent.fingerprint).toEqual([
    'WalletStorageDiagnostic',
    'recovery_failed',
    'account_verify',
    'false'
  ]);

  expect(objectAt(legacyEvent, 'tags')).not.toHaveProperty('storage_recovery_journal_step');
  expect(objectAt(objectAt(legacyEvent, 'extra'), 'walletDiagnostics')).not.toHaveProperty(
    'storageRecoveryJournalStep'
  );
  expect(legacyEvent.fingerprint).toEqual(['WalletStorageDiagnostic', 'recovery_failed', 'journal_write', 'true']);

  expect(wireText()).not.toContain(rawAccount);
  expect(wireText()).not.toContain(rawDigest);
  expect(wireText()).not.toContain('4096');
  expect(leaksIn(wireText())).toEqual([]);
});

it('exports closed generation_mismatch site and kind tags without changing grouping or leaking raw input', async () => {
  consentOn();
  _resetStorageRecoveryTelemetryForTest();
  const rawGen = '9f1c2b3a-4d5e-6f70-8192-a3b4c5d6e7f8';
  const rawAccount = 'mtst1aqsjql4cyylvpu2d2cwpxumpvvw5depe';
  const rawDigest = '0x' + 'ab'.repeat(32);

  reportWalletStorageUnavailable('generation_mismatch', {
    site: 'capture_generation_check',
    generationMismatchKind: 'stored_missing'
  });
  _resetStorageRecoveryTelemetryForTest();
  reportWalletStorageUnavailable('generation_mismatch', {
    site: 'retain_generation_check',
    generationMismatchKind: 'journal_changed_during_retain'
  });
  _resetStorageRecoveryTelemetryForTest();
  reportWalletStorageUnavailable('generation_mismatch', {
    site: 'capture_generation_check',
    generationMismatchKind: `${rawGen}:${rawAccount}:${rawDigest}:42000` as never
  });
  reportWalletStorageUnavailable('dexie_storage_error', {
    site: 'dexie_open',
    generationMismatchKind: 'stored_missing'
  });
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(4);
  const [missingEvent, changedEvent, hostileEvent, dexieEvent] = events;
  if (!missingEvent || !changedEvent || !hostileEvent || !dexieEvent) throw new Error('Expected four Sentry events');

  expect(objectAt(missingEvent, 'tags')).toEqual(
    expect.objectContaining({
      storage_failure_reason: 'generation_mismatch',
      storage_failure_site: 'capture_generation_check',
      storage_generation_mismatch_kind: 'stored_missing'
    })
  );
  expect(objectAt(objectAt(missingEvent, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      storageFailureReason: 'generation_mismatch',
      storageFailureSite: 'capture_generation_check',
      storageGenerationMismatchKind: 'stored_missing'
    })
  );
  expect(missingEvent.fingerprint).toEqual(['WalletStorageDiagnostic', 'unavailable', 'generation_mismatch']);

  expect(objectAt(changedEvent, 'tags')).toEqual(
    expect.objectContaining({
      storage_failure_reason: 'generation_mismatch',
      storage_failure_site: 'retain_generation_check',
      storage_generation_mismatch_kind: 'journal_changed_during_retain'
    })
  );
  expect(changedEvent.fingerprint).toEqual(['WalletStorageDiagnostic', 'unavailable', 'generation_mismatch']);

  expect(objectAt(hostileEvent, 'tags')).toEqual(
    expect.objectContaining({
      storage_failure_reason: 'generation_mismatch',
      storage_failure_site: 'capture_generation_check',
      storage_generation_mismatch_kind: 'unknown'
    })
  );
  expect(objectAt(dexieEvent, 'tags')).not.toHaveProperty('storage_generation_mismatch_kind');
  expect(objectAt(objectAt(dexieEvent, 'extra'), 'walletDiagnostics')).not.toHaveProperty(
    'storageGenerationMismatchKind'
  );
  expect(wireText()).not.toContain(rawGen);
  expect(wireText()).not.toContain(rawAccount);
  expect(wireText()).not.toContain(rawDigest);
  expect(wireText()).not.toContain('42000');
  expect(leaksIn(wireText())).toEqual([]);
});

it('exports only closed perpsOrderSubmitFailed UI producer diagnostics through the Sentry envelope', async () => {
  consentOn();
  _resetUserVisibleErrorLimitsForTest();
  const rawAccount = 'mtst1aqsjql4cyylvpu2d2cwpxumpvvw5depe';
  const rawDigest = '0x' + 'ef'.repeat(32);

  reportUserVisibleError('perpsOrderSubmitFailed', 'inline', {
    kind: 'perps_order_submit',
    perpsOrderSubmitOrigin: 'place_order',
    perpsOrderErrorCode: 'insufficient_margin'
  });
  _resetUserVisibleErrorLimitsForTest();
  reportUserVisibleError('perpsOrderSubmitFailed', 'inline', {
    kind: 'perps_order_submit',
    perpsOrderSubmitOrigin: `${rawAccount}:${rawDigest}` as never,
    perpsOrderErrorCode: '42000 BTC' as never
  });
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(2);
  const [validEvent, hostileEvent] = events;
  if (!validEvent || !hostileEvent) throw new Error('Expected two Sentry events');

  expect(objectAt(objectAt(validEvent, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      userErrorId: 'perpsOrderSubmitFailed',
      userErrorSurface: 'inline',
      perpsOrderSubmitOrigin: 'place_order',
      perpsOrderErrorCode: 'insufficient_margin'
    })
  );
  expect(validEvent.fingerprint).toEqual(['WalletUserVisibleError', 'perpsOrderSubmitFailed', 'inline']);

  expect(objectAt(objectAt(hostileEvent, 'extra'), 'walletDiagnostics')).not.toHaveProperty('perpsOrderSubmitOrigin');
  expect(objectAt(objectAt(hostileEvent, 'extra'), 'walletDiagnostics')).not.toHaveProperty('perpsOrderErrorCode');
  expect(wireText()).not.toContain(rawAccount);
  expect(wireText()).not.toContain(rawDigest);
  expect(wireText()).not.toContain('42000');
  expect(leaksIn(wireText())).toEqual([]);
});

it('sends only closed hot-key hardware diagnostics through the Sentry envelope', async () => {
  consentOn();
  const { markHotKeyFailure } = await import('lib/secure-hot-key/failure');
  const { annotateHotKeyHardware, extractHotKeyHardwareDiagnostics } = await import('./hot-key-diagnostics');
  const privateAlias = 'com.miden.wallet.hot.aes.CANARYALIAS123456';
  const privateError = 'Keymaster HAL error -62 mtst1qprivatehotkey0000000000';
  const hotKeyError = Object.assign(new Error(`Secure hardware unavailable: ${privateError}`), {
    code: 'HARDWARE_UNAVAILABLE',
    data: {
      hotKeyWrapFormat: 'aes_v2',
      hotKeyOpStage: 'cipher_final',
      hotKeyHardwareClass: 'provider_exception',
      hotKeyKeystoreTransient: 'false',
      alias: privateAlias,
      rawMessage: privateError
    }
  });
  markHotKeyFailure(hotKeyError);
  const extracted = extractHotKeyHardwareDiagnostics(hotKeyError);
  if (extracted === undefined) throw new Error('Expected closed hot-key hardware diagnostics');
  annotateHotKeyHardware(hotKeyError, extracted);

  reportTransactionFailure({
    type: 'consume',
    stage: 'signing-proposal',
    error: new Error('outer wrapper', { cause: hotKeyError })
  });
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(1);
  const event = events[0];
  if (!event) throw new Error('Expected one Sentry event');
  expect(objectAt(objectAt(event, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      hotKeyWrapFormat: 'aes_v2',
      hotKeyOpStage: 'cipher_final',
      hotKeyHardwareClass: 'provider_exception',
      hotKeyKeystoreTransient: 'false'
    })
  );
  expect(wireText()).not.toContain(privateAlias);
  expect(wireText()).not.toContain('Keymaster');
  expect(wireText()).not.toContain('mtst1qprivatehotkey');
  expect(leaksIn(wireText())).toEqual([]);
});

it('sends only closed offscreen guardian sign diagnostics through the Sentry envelope', async () => {
  consentOn();
  const { annotateOffscreenGuardian } = await import('./offscreen-guardian-diagnostics');
  const rawAccount = 'mtst1aqsjql4cyylvpu2d2cwpxumpvvw5depe';
  const rawHex = '0x' + 'ab'.repeat(32);
  const rawAmount = '987654321';
  const offscreenError = new Error(
    `Offscreen call 'guardianPipeline' failed: account ${rawAccount} digest ${rawHex} amount ${rawAmount}`
  );
  annotateOffscreenGuardian(offscreenError, {
    offscreenGuardianSubstep: 'execute_request',
    offscreenGuardianPass: 'reexecution',
    offscreenGuardianErrorClass: 'offscreen_sign_failed',
    offscreenGuardianSignReason: 'internal',
    offscreenGuardianSubmitGateReason: 'none'
  });

  reportTransactionFailure({
    type: 'execute',
    stage: 'sending',
    delegateTransaction: true,
    error: offscreenError
  });
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(1);
  const event = events[0];
  if (!event) throw new Error('Expected one Sentry event');
  expect(objectAt(objectAt(event, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      offscreenGuardianSubstep: 'execute_request',
      offscreenGuardianPass: 'reexecution',
      offscreenGuardianErrorClass: 'offscreen_sign_failed',
      offscreenGuardianSignReason: 'internal',
      offscreenGuardianSubmitGateReason: 'none'
    })
  );
  expect(wireText()).not.toContain(rawAccount);
  expect(wireText()).not.toContain(rawHex);
  expect(wireText()).not.toContain(rawAmount);
  expect(leaksIn(wireText())).toEqual([]);
});

it.each([
  'retain_row_unmarked',
  'retain_journal_lock',
  'retain_journal_read',
  'retain_network_changed',
  'retain_dexie_read',
  'retain_serialize',
  'retain_journal_capacity',
  'retain_journal_validate',
  'retain_journal_encrypt',
  'retain_storage_write',
  'retain_readback_mismatch'
] as const)(
  'sends closed offscreen guardian retain sub-reason %s through the Sentry envelope without leaking error data',
  async reason => {
    consentOn();
    const { annotateOffscreenGuardian } = await import('./offscreen-guardian-diagnostics');
    const rawAccount = 'mtst1aqsjql4cyylvpu2d2cwpxumpvvw5depe';
    const rawHex = '0x' + 'ab'.repeat(32);
    const rawAmount = '987654321';
    const pass = reason === 'retain_row_unmarked' ? 'reexecution' : 'initial';
    const offscreenError = new Error(
      `Offscreen call 'guardianPipeline' failed: account ${rawAccount} digest ${rawHex} amount ${rawAmount}`
    );
    annotateOffscreenGuardian(offscreenError, {
      offscreenGuardianSubstep: 'submit_gate',
      offscreenGuardianPass: pass,
      offscreenGuardianErrorClass: 'submit_gate_refused',
      offscreenGuardianSignReason: 'none',
      offscreenGuardianSubmitGateReason: reason
    });

    reportTransactionFailure({
      type: 'execute',
      stage: 'sending',
      delegateTransaction: true,
      error: offscreenError
    });
    await flushEgress();

    const events = sentryEvents();
    expect(events).toHaveLength(1);
    const event = events[0];
    if (!event) throw new Error('Expected one Sentry event');
    expect(objectAt(objectAt(event, 'extra'), 'walletDiagnostics')).toEqual(
      expect.objectContaining({
        offscreenGuardianSubstep: 'submit_gate',
        offscreenGuardianPass: pass,
        offscreenGuardianErrorClass: 'submit_gate_refused',
        offscreenGuardianSignReason: 'none',
        offscreenGuardianSubmitGateReason: reason
      })
    );
    expect(wireText()).not.toContain(rawAccount);
    expect(wireText()).not.toContain(rawHex);
    expect(wireText()).not.toContain(rawAmount);
    expect(leaksIn(wireText())).toEqual([]);
  }
);

it('sends only closed bridge relay diagnostics in walletDiagnostics without leaking revert data', async () => {
  consentOn();
  const { RelayRevertedError } = await import('lib/evm-relay/errors');
  const jobId = `0x${'ab'.repeat(32)}` as const;
  const txHash = `0x${'cd'.repeat(32)}` as const;
  const cause = new RelayRevertedError(jobId, txHash);
  reportTransactionFailure({
    type: 'bridged-receive',
    point: 'bridge_receive_settlement',
    bridgeReceive: {
      route: 'usdcx',
      step: 'wallet_deposit',
      requestClient: 'relay',
      sourceRoute: 'cctp_executor',
      sourceNetwork: 'base',
      origin: 'reconciler',
      cause
    },
    error: `Relay deposit reverted for 0x9a2f6A2C2b5E7D2bC1a0F4b47cCF4d5F1A0dE9b3 amount 1234.5678 job ${jobId} tx ${txHash}`
  });
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(1);
  const event = events[0];
  if (event === undefined) throw new Error('Expected one Sentry event');
  const walletDiagnostics = objectAt(objectAt(event, 'extra'), 'walletDiagnostics');
  expect(walletDiagnostics).toMatchObject({
    bridgeSourceRoute: 'cctp_executor',
    bridgeRelayError: 'relay_reverted',
    bridgeReceiveFailureOrigin: 'reconciler',
    bridgeSourceNetwork: 'base'
  });
  const tags = objectAt(event, 'tags');
  for (const key of BRIDGE_RELAY_DIAGNOSTIC_KEYS) {
    expect(tags).not.toHaveProperty(key);
    expect(tags).not.toHaveProperty(key.replace(/[A-Z]/g, match => `_${match.toLowerCase()}`));
  }
  const exception = objectAt(event, 'exception');
  if (!Array.isArray(exception.values)) throw new Error('Expected exception values');
  const value = stringAt(exception.values[0] as Record<string, unknown>, 'value');
  expect(value).toContain('via usdcx; failed at wallet_deposit; wallet request client relay; evm error reverted.');
  for (const fragment of [jobId, txHash, '0x9a2f', '1234.5678', 'Relay deposit reverted']) {
    expect(wireText()).not.toContain(fragment);
  }
  expect(leaksIn(wireText())).toEqual([]);
});

it('sends only closed Epoch bridge diagnostics in walletDiagnostics without leaking revert details', async () => {
  consentOn();
  const fakeAddr = `0x${'a1'.repeat(20)}`;
  const fakeHash = `0x${'b2'.repeat(32)}`;
  const fakeSelector = '0x89abcdef';
  const cause = new Error(
    `The contract function "depositERC20AndRegister" reverted with the following signature:\n${fakeSelector}\nfrom ${fakeAddr} tx ${fakeHash} amount 1234.5678`
  );
  reportTransactionFailure({
    type: 'bridged-receive',
    point: 'bridge_receive_settlement',
    bridgeReceive: {
      route: 'epoch',
      step: 'epoch_execute',
      epochExecutePhase: 'build_intent',
      requestClient: 'wagmi',
      origin: 'deposit_screen',
      sourceNetwork: 'sepolia',
      cause
    },
    error: `Fast deposit reverted for ${fakeAddr} amount 1234.5678 tx ${fakeHash} selector ${fakeSelector}`
  });
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(1);
  const event = events[0];
  if (event === undefined) throw new Error('Expected one Sentry event');
  const walletDiagnostics = objectAt(objectAt(event, 'extra'), 'walletDiagnostics');
  expect(walletDiagnostics).toMatchObject({
    epochExecutePhase: 'build_intent',
    epochExecuteTransportError: 'other',
    epochSolveSubstep: 'deposit_tx',
    epochSolveRevertFamily: 'contract_custom_error'
  });
  const tags = objectAt(event, 'tags');
  for (const key of BRIDGE_EPOCH_DIAGNOSTIC_KEYS) {
    expect(tags).not.toHaveProperty(key);
    expect(tags).not.toHaveProperty(key.replace(/[A-Z]/g, match => `_${match.toLowerCase()}`));
  }
  const exception = objectAt(event, 'exception');
  if (!Array.isArray(exception.values)) throw new Error('Expected exception values');
  const value = stringAt(exception.values[0] as Record<string, unknown>, 'value');
  expect(value).toContain('via epoch; failed at epoch_execute; wallet request client wagmi; evm error reverted.');
  for (const fragment of [fakeAddr, fakeHash, fakeSelector, '1234.5678', 'depositERC20AndRegister']) {
    expect(wireText()).not.toContain(fragment);
  }
  expect(leaksIn(wireText())).toEqual([]);
});

it('sends only closed bridge_deposit_notice diagnostics in walletDiagnostics without leaking details', async () => {
  consentOn();
  _resetUserVisibleErrorLimitsForTest();
  reportUserVisibleError('raw_bridge_deposit_failed', 'notice', {
    kind: 'bridge_deposit_notice',
    bridgeDepositNoticeStep: 'amount',
    bridgeDepositNoticeRoute: 'epoch',
    bridgeDepositNoticeReason: 'epoch_quote_failed',
    extraLeak: '0x9a2f6A2C2b5E7D2bC1a0F4b47cCF4d5F1A0dE9b3 420.50 mtst1qprivate'
  } as never);
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(1);
  const event = events[0];
  if (event === undefined) throw new Error('Expected one Sentry event');
  const walletDiagnostics = objectAt(objectAt(event, 'extra'), 'walletDiagnostics');
  expect(walletDiagnostics).toEqual(
    expect.objectContaining({
      userErrorId: 'raw_bridge_deposit_failed',
      userErrorSurface: 'notice'
    })
  );
  // Extra property causes strict validation to drop the entire evidence payload.
  expect(walletDiagnostics).not.toHaveProperty('bridgeDepositNoticeReason');
  expect(wireText()).not.toContain('0x9a2f');
  expect(wireText()).not.toContain('420.50');
  expect(wireText()).not.toContain('mtst1qprivate');

  captured.length = 0;
  _resetUserVisibleErrorLimitsForTest();
  reportUserVisibleError('raw_bridge_deposit_failed', 'notice', {
    kind: 'bridge_deposit_notice',
    bridgeDepositNoticeStep: 'amount',
    bridgeDepositNoticeRoute: 'epoch',
    bridgeDepositNoticeReason: 'epoch_quote_failed'
  });
  await flushEgress();

  const validEvent = sentryEvents()[0];
  if (validEvent === undefined) throw new Error('Expected valid Sentry event');
  const validDiagnostics = objectAt(objectAt(validEvent, 'extra'), 'walletDiagnostics');
  expect(validDiagnostics).toMatchObject({
    userErrorId: 'raw_bridge_deposit_failed',
    userErrorSurface: 'notice',
    bridgeDepositNoticeStep: 'amount',
    bridgeDepositNoticeRoute: 'epoch',
    bridgeDepositNoticeReason: 'epoch_quote_failed'
  });
  const validTags = objectAt(validEvent, 'tags');
  for (const key of ['bridgeDepositNoticeStep', 'bridgeDepositNoticeRoute', 'bridgeDepositNoticeReason']) {
    expect(validTags).not.toHaveProperty(key);
    expect(validTags).not.toHaveProperty(key.replace(/[A-Z]/g, match => `_${match.toLowerCase()}`));
  }
  expect(leaksIn(wireText())).toEqual([]);
});

it('sends only closed bridge_deposit_reserve_unavailable diagnostics in walletDiagnostics without leaking details', async () => {
  consentOn();
  _resetUserVisibleErrorLimitsForTest();
  reportUserVisibleError('raw_bridge_deposit_failed', 'notice', {
    kind: 'bridge_deposit_reserve_unavailable',
    bridgeDepositNoticeStep: 'amount',
    bridgeDepositNoticeRoute: 'agglayer',
    bridgeDepositNoticeReason: 'reserve_unavailable',
    bridgeDepositReserveCause: 'agglayer_registry_miss',
    extraLeak: '0x9a2f6A2C2b5E7D2bC1a0F4b47cCF4d5F1A0dE9b3 420.50 mtst1qprivate'
  } as never);
  await flushEgress();

  const droppedEvent = sentryEvents()[0];
  if (droppedEvent === undefined) throw new Error('Expected one Sentry event');
  const droppedDiagnostics = objectAt(objectAt(droppedEvent, 'extra'), 'walletDiagnostics');
  expect(droppedDiagnostics).toEqual(
    expect.objectContaining({
      userErrorId: 'raw_bridge_deposit_failed',
      userErrorSurface: 'notice'
    })
  );
  expect(droppedDiagnostics).not.toHaveProperty('bridgeDepositReserveCause');
  expect(wireText()).not.toContain('0x9a2f');
  expect(wireText()).not.toContain('420.50');
  expect(wireText()).not.toContain('mtst1qprivate');

  captured.length = 0;
  _resetUserVisibleErrorLimitsForTest();
  reportUserVisibleError('raw_bridge_deposit_failed', 'notice', {
    kind: 'bridge_deposit_reserve_unavailable',
    bridgeDepositNoticeStep: 'amount',
    bridgeDepositNoticeRoute: 'agglayer',
    bridgeDepositNoticeReason: 'reserve_unavailable',
    bridgeDepositReserveCause: 'agglayer_registry_miss'
  });
  await flushEgress();

  const validEvent = sentryEvents()[0];
  if (validEvent === undefined) throw new Error('Expected valid Sentry event');
  const validDiagnostics = objectAt(objectAt(validEvent, 'extra'), 'walletDiagnostics');
  expect(validDiagnostics).toMatchObject({
    userErrorId: 'raw_bridge_deposit_failed',
    userErrorSurface: 'notice',
    bridgeDepositNoticeStep: 'amount',
    bridgeDepositNoticeRoute: 'agglayer',
    bridgeDepositNoticeReason: 'reserve_unavailable',
    bridgeDepositReserveCause: 'agglayer_registry_miss'
  });
  const validTags = objectAt(validEvent, 'tags');
  expect(validTags).not.toHaveProperty('bridgeDepositReserveCause');
  expect(validTags).not.toHaveProperty('bridge_deposit_reserve_cause');
  expect(leaksIn(wireText())).toEqual([]);
});

it('sends only closed red_packet_copy_failed diagnostics in walletDiagnostics without leaking details', async () => {
  consentOn();
  _resetUserVisibleErrorLimitsForTest();
  reportUserVisibleError('redPacketsCopyFailed', 'notice', {
    kind: 'red_packet_copy_failed',
    copyMethod: 'copy_fallback',
    copyFailureReason: 'not_allowed',
    documentFocused: 'no',
    extraLeak: 'https://bread.miden.xyz/claim#v=1&p=secret 0x9a2f6A2C2b5E7D2bC1a0F4b47cCF4d5F1A0dE9b3 420.50 pack-99'
  } as never);
  await flushEgress();

  const droppedEvent = sentryEvents()[0];
  if (droppedEvent === undefined) throw new Error('Expected one Sentry event');
  const droppedDiagnostics = objectAt(objectAt(droppedEvent, 'extra'), 'walletDiagnostics');
  expect(droppedDiagnostics).toEqual(
    expect.objectContaining({
      userErrorId: 'redPacketsCopyFailed',
      userErrorSurface: 'notice'
    })
  );
  expect(droppedDiagnostics).not.toHaveProperty('copyMethod');
  expect(droppedDiagnostics).not.toHaveProperty('copyFailureReason');
  expect(droppedDiagnostics).not.toHaveProperty('documentFocused');
  expect(wireText()).not.toContain('v=1&p=secret');
  expect(wireText()).not.toContain('0x9a2f');
  expect(wireText()).not.toContain('420.50');
  expect(wireText()).not.toContain('pack-99');

  captured.length = 0;
  _resetUserVisibleErrorLimitsForTest();
  reportUserVisibleError('redPacketsCopyFailed', 'notice', {
    kind: 'red_packet_copy_failed',
    copyMethod: 'copy_fallback',
    copyFailureReason: 'not_allowed',
    documentFocused: 'no'
  });
  await flushEgress();

  const validEvent = sentryEvents()[0];
  if (validEvent === undefined) throw new Error('Expected valid Sentry event');
  const validDiagnostics = objectAt(objectAt(validEvent, 'extra'), 'walletDiagnostics');
  expect(validDiagnostics).toMatchObject({
    userErrorId: 'redPacketsCopyFailed',
    userErrorSurface: 'notice',
    copyMethod: 'copy_fallback',
    copyFailureReason: 'not_allowed',
    documentFocused: 'no'
  });
  const validTags = objectAt(validEvent, 'tags');
  expect(validTags).not.toHaveProperty('copyMethod');
  expect(validTags).not.toHaveProperty('copyFailureReason');
  expect(validTags).not.toHaveProperty('documentFocused');
  expect(validTags).not.toHaveProperty('copy_method');
  expect(validTags).not.toHaveProperty('copy_failure_reason');
  expect(validTags).not.toHaveProperty('document_focused');
  expect(leaksIn(wireText())).toEqual([]);
});

it('sends only closed swapSettleKind and claimElsewhere diagnostics with zero PII or accessor leaks', async () => {
  consentOn();
  const noteId = '0x' + 'ab'.repeat(32);
  const orderId = 'swap-order-secret-999';
  const getter = jest.fn(() => {
    throw new Error('poison getter');
  });
  expect(classifySwapSettleKind({ extraInputs: { swapSettleKind: 'settle', swapOrderTxId: orderId } })).toBe('settle');
  expect(classifySwapSettleKind({ extraInputs: { swapSettleKind: 'reclaim' } })).toBe('reclaim');
  expect(classifySwapSettleKind({})).toBe('none');
  expect(classifySwapSettleKind({ extraInputs: {} })).toBe('none');
  expect(classifySwapSettleKind({ extraInputs: { swapSettleKind: 'other' } })).toBe('unavailable');
  expect(classifySwapSettleKind({ extraInputs: null })).toBe('unavailable');
  expect(classifySwapSettleKind(Object.defineProperty({}, 'extraInputs', { get: getter }))).toBe('unavailable');
  expect(classifySwapSettleKind({ extraInputs: Object.defineProperty({}, 'swapSettleKind', { get: getter }) })).toBe(
    'unavailable'
  );
  expect(classifySwapSettleKind({ extraInputs: Object.create({ swapSettleKind: 'reclaim' }) })).toBe('none');
  expect(getter).not.toHaveBeenCalled();

  expect(validateClaimElsewhereDiagnostics({ claimElsewhereExit: 'not_consumed_external' })).toBeUndefined();
  expect(validateClaimElsewhereDiagnostics({ claimElsewhereExit: 'poisoned_pipeline' })).toEqual({
    claimElsewhereExit: 'poisoned_pipeline'
  });
  expect(
    validateClaimElsewhereDiagnostics({
      claimElsewhereExit: 'read_error',
      claimElsewhereNoteState: 'committed'
    })
  ).toBeUndefined();
  expect(
    validateClaimElsewhereDiagnostics({
      claimElsewhereExit: 'not_consumed_external',
      claimElsewhereNoteState: 'committed',
      noteId
    })
  ).toBeUndefined();
  expect(
    validateClaimElsewhereDiagnostics(Object.defineProperty({}, 'claimElsewhereExit', { get: getter }))
  ).toBeUndefined();
  let exitReads = 0;
  const flippingProxy = new Proxy(
    { claimElsewhereExit: 'not_consumed_external', claimElsewhereNoteState: 'committed' },
    {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === 'claimElsewhereExit') {
          exitReads += 1;
          return {
            configurable: true,
            enumerable: true,
            writable: false,
            value: exitReads === 1 ? 'not_consumed_external' : 'read_error'
          };
        }
        return Object.getOwnPropertyDescriptor(target, prop);
      }
    }
  );
  expect(validateClaimElsewhereDiagnostics(flippingProxy)).toBeUndefined();
  expect(exitReads).toBe(2);
  expect(getter).not.toHaveBeenCalled();

  const err = new Error(
    `failed to execute transaction: invalid transaction request: note with details commitment ${noteId} has already been consumed`
  );
  annotateClaimElsewhereDiagnostics(err, {
    claimElsewhereExit: 'not_consumed_external',
    claimElsewhereNoteState: 'consumed_local'
  });
  reportTransactionFailure({
    type: 'consume',
    stage: 'creating-proposal',
    entryPoint: 'swap_settlement',
    swapSettleKind: 'settle',
    error: err
  });
  // Non-swap_settlement and non-consume rows drop swapSettleKind / claimElsewhere*.
  const wrapped = new Error('outer', { cause: err });
  reportTransactionFailure({
    type: 'consume',
    stage: 'creating-proposal',
    entryPoint: 'auto_consume',
    swapSettleKind: 'reclaim',
    error: wrapped
  });
  reportTransactionFailure({
    type: 'send',
    stage: 'creating-proposal',
    swapSettleKind: 'reclaim',
    error: err
  });
  reportTransactionFailure({
    type: 'consume',
    stage: 'confirming',
    entryPoint: 'swap_settlement',
    swapSettleKind: 'reclaim',
    outcome: 'unconfirmed',
    error: err
  });
  reportTransactionFailure({
    type: 'consume',
    stage: 'confirming',
    entryPoint: 'swap_settlement',
    swapSettleKind: 'settle',
    outcome: 'landed',
    error: err
  });
  reportTransactionFailure({
    type: 'consume',
    stage: 'creating-proposal',
    entryPoint: 'swap_settlement',
    point: 'node_verdict',
    reason: 'never_committed',
    error: err
  });
  reportTransactionFailure({
    type: 'consume',
    stage: 'creating-proposal',
    entryPoint: 'swap_settlement',
    reason: 'stuck_reaped',
    error: err
  });
  reportTransactionFailure({
    type: 'consume',
    stage: 'confirming',
    entryPoint: 'swap_settlement',
    outcome: 'failed',
    error: err
  });
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(8);
  const [first, second, third, fourth, fifth, sixth, seventh, eighth] = events;
  if (!first || !second || !third || !fourth || !fifth || !sixth || !seventh || !eighth) {
    throw new Error('Expected eight Sentry events');
  }
  expect(objectAt(objectAt(first, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      swapSettleKind: 'settle',
      claimElsewhereExit: 'not_consumed_external',
      claimElsewhereNoteState: 'consumed_local'
    })
  );
  const secondDiag = objectAt(objectAt(second, 'extra'), 'walletDiagnostics');
  expect(secondDiag).not.toHaveProperty('swapSettleKind');
  expect(secondDiag).not.toHaveProperty('claimElsewhereExit');
  expect(secondDiag).not.toHaveProperty('claimElsewhereNoteState');
  const thirdDiag = objectAt(objectAt(third, 'extra'), 'walletDiagnostics');
  expect(thirdDiag).not.toHaveProperty('swapSettleKind');
  expect(thirdDiag).not.toHaveProperty('claimElsewhereExit');
  expect(thirdDiag).not.toHaveProperty('claimElsewhereNoteState');
  for (const event of [fourth, fifth, sixth, seventh, eighth]) {
    const diag = objectAt(objectAt(event, 'extra'), 'walletDiagnostics');
    expect(diag).not.toHaveProperty('claimElsewhereExit');
    expect(diag).not.toHaveProperty('claimElsewhereNoteState');
  }
  expect(objectAt(objectAt(fourth, 'extra'), 'walletDiagnostics')).not.toHaveProperty('swapSettleKind');
  expect(objectAt(objectAt(fifth, 'extra'), 'walletDiagnostics')).not.toHaveProperty('swapSettleKind');
  expect(wireText()).not.toContain(noteId);
  expect(wireText()).not.toContain(orderId);
  expect(leaksIn(wireText())).toEqual([]);
});

it('sends only closed claimElsewhereHistoryState values on deadline_exhausted with zero PII or accessor leaks', async () => {
  consentOn();
  const noteId = '0x' + 'cd'.repeat(32);
  const cursor = 'opaque-cursor-secret-42';
  const getter = jest.fn(() => {
    throw new Error('poison getter');
  });

  expect(validateClaimElsewhereDiagnostics({ claimElsewhereExit: 'deadline_exhausted' })).toBeUndefined();
  for (const state of CLAIM_ELSEWHERE_HISTORY_STATES) {
    expect(
      validateClaimElsewhereDiagnostics({
        claimElsewhereExit: 'deadline_exhausted',
        claimElsewhereHistoryState: state
      })
    ).toEqual({
      claimElsewhereExit: 'deadline_exhausted',
      claimElsewhereHistoryState: state
    });
  }
  expect(
    validateClaimElsewhereDiagnostics({
      claimElsewhereExit: 'read_error',
      claimElsewhereHistoryState: 'read_timeout'
    })
  ).toBeUndefined();
  expect(
    validateClaimElsewhereDiagnostics({
      claimElsewhereExit: 'not_consumed_external',
      claimElsewhereHistoryState: 'complete_unlisted'
    })
  ).toBeUndefined();
  expect(
    validateClaimElsewhereDiagnostics({
      claimElsewhereExit: 'deadline_exhausted',
      claimElsewhereNoteState: 'committed',
      claimElsewhereHistoryState: 'complete_unlisted'
    })
  ).toBeUndefined();
  expect(
    validateClaimElsewhereDiagnostics({
      claimElsewhereExit: 'not_consumed_external',
      claimElsewhereNoteState: 'committed',
      claimElsewhereHistoryState: 'complete_unlisted'
    })
  ).toBeUndefined();
  expect(
    validateClaimElsewhereDiagnostics({
      claimElsewhereExit: 'deadline_exhausted',
      claimElsewhereHistoryState: 'page_truncated_unlisted',
      noteId
    })
  ).toBeUndefined();
  expect(
    validateClaimElsewhereDiagnostics(
      Object.defineProperty({ claimElsewhereExit: 'deadline_exhausted' }, 'claimElsewhereHistoryState', {
        get: getter
      })
    )
  ).toBeUndefined();
  let exitReads = 0;
  const flippingProxy = new Proxy(
    { claimElsewhereExit: 'deadline_exhausted', claimElsewhereHistoryState: 'read_timeout' },
    {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === 'claimElsewhereExit') {
          exitReads += 1;
          return {
            configurable: true,
            enumerable: true,
            writable: false,
            value: exitReads === 1 ? 'deadline_exhausted' : 'read_error'
          };
        }
        return Object.getOwnPropertyDescriptor(target, prop);
      }
    }
  );
  expect(validateClaimElsewhereDiagnostics(flippingProxy)).toBeUndefined();
  expect(exitReads).toBe(2);
  expect(getter).not.toHaveBeenCalled();

  const err = new Error(
    `failed to execute transaction: invalid transaction request: note with details commitment ${noteId} has already been consumed ${cursor}`
  );
  annotateClaimElsewhereDiagnostics(err, {
    claimElsewhereExit: 'deadline_exhausted',
    claimElsewhereHistoryState: 'page_truncated_unlisted'
  });
  reportTransactionFailure({
    type: 'consume',
    stage: 'creating-proposal',
    entryPoint: 'auto_consume',
    error: err
  });
  reportTransactionFailure({
    type: 'send',
    stage: 'creating-proposal',
    error: err
  });
  reportTransactionFailure({
    type: 'consume',
    stage: 'creating-proposal',
    entryPoint: 'auto_consume',
    reason: 'stuck_reaped',
    error: err
  });
  reportTransactionFailure({
    type: 'consume',
    stage: 'confirming',
    entryPoint: 'auto_consume',
    outcome: 'failed',
    error: err
  });
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(4);
  const [eligible, nonConsume, withReason, wrongStage] = events;
  if (!eligible || !nonConsume || !withReason || !wrongStage) {
    throw new Error('Expected four Sentry events');
  }
  expect(objectAt(objectAt(eligible, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      claimElsewhereExit: 'deadline_exhausted',
      claimElsewhereHistoryState: 'page_truncated_unlisted'
    })
  );
  for (const event of [nonConsume, withReason, wrongStage]) {
    const diag = objectAt(objectAt(event, 'extra'), 'walletDiagnostics');
    expect(diag).not.toHaveProperty('claimElsewhereExit');
    expect(diag).not.toHaveProperty('claimElsewhereHistoryState');
  }
  expect(wireText()).not.toContain(noteId);
  expect(wireText()).not.toContain(cursor);
  expect(leaksIn(wireText())).toEqual([]);
});

it('emits closed proposalCreateApi and proposalCreateFamily diagnostics for custom proposal rejections without leaks', async () => {
  const cases = [
    {
      api: 'pswap_cancel' as const,
      error: new Error(
        `validation failed for ${POISON.noteId} ${POISON.addressMainnet} amount=${POISON.amount} ${POISON.rpcUrlWithCredentials}`
      ),
      family: 'unmatched'
    },
    {
      api: 'pswap_consume' as const,
      error: new Error(
        `failed to build transaction request: ${POISON.noteId} ${POISON.addressMainnet} amount=${POISON.amount}`
      ),
      family: 'sdk_request_build'
    },
    {
      api: 'claim_packet_consume' as const,
      error: new Error(
        `failed to execute transaction: invalid transaction request: note with details commitment ${POISON.noteId} has already been consumed`
      ),
      family: 'request_note_consumed'
    },
    {
      api: 'claim_packet_reclaim' as const,
      error: Object.assign(
        new Error('No valid input notes remain to consume; all input notes were already spent or invalid'),
        { name: 'EmptyIgnoredInputNotesError' }
      ),
      family: 'empty_ignored_input_notes'
    }
  ];

  for (const item of cases) {
    observeProposalCreateRejection(item.error, item.api);
    annotateCrash(item.error, { proposalStep: 'proposal_create' });
    reportTransactionFailure({
      type: 'consume',
      stage: 'creating-proposal',
      error: item.error
    });
  }
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(cases.length);
  cases.forEach((item, index) => {
    const event = events[index];
    if (!event) throw new Error('Expected Sentry event');
    expect(objectAt(objectAt(event, 'extra'), 'walletDiagnostics')).toEqual(
      expect.objectContaining({
        proposalStep: 'proposal_create',
        proposalCreateApi: item.api,
        proposalCreateFamily: item.family
      })
    );
  });
  expect(leaksIn(wireText())).toEqual([]);
});

it('sends only closed deadletterNoteReason diagnostics in walletDiagnostics without changing tags or grouping', async () => {
  consentOn();
  _resetUserVisibleErrorLimitsForTest();
  reportUserVisibleError('deadletteredNotesBodyOne', 'inline', {
    kind: 'deadletter_notes',
    deadletterNoteReason: 'rejected',
    noteId: POISON.noteId,
    address: POISON.addressMainnet,
    amount: POISON.amount
  } as never);
  await flushEgress();

  const rejectedEvents = sentryEvents();
  expect(rejectedEvents).toHaveLength(1);
  const rejectedEvent = rejectedEvents[0];
  if (rejectedEvent === undefined) throw new Error('Expected one Sentry event');
  const rejectedDiagnostics = objectAt(objectAt(rejectedEvent, 'extra'), 'walletDiagnostics');
  expect(rejectedDiagnostics).toEqual(
    expect.objectContaining({
      userErrorId: 'deadletteredNotesBodyOne',
      userErrorSurface: 'inline'
    })
  );
  expect(rejectedDiagnostics).not.toHaveProperty('deadletterNoteReason');
  expect(wireText()).not.toContain(POISON.noteId);
  expect(wireText()).not.toContain(POISON.addressMainnet);
  expect(wireText()).not.toContain(POISON.amount);
  expect(leaksIn(wireText())).toEqual([]);

  for (const [id, surface, payload, expectedReason] of [
    [
      'deadletteredNotesBodyOne',
      'inline',
      { kind: 'deadletter_notes', deadletterNoteReason: 'malformed' },
      'malformed'
    ],
    ['deadletteredNotesBody', 'inline', { kind: 'deadletter_notes', deadletterNoteReason: 'mixed' }, 'mixed']
  ] as const) {
    captured.length = 0;
    _resetUserVisibleErrorLimitsForTest();
    reportUserVisibleError(id, surface, payload);
    await flushEgress();

    const validEvent = sentryEvents()[0];
    if (validEvent === undefined) throw new Error('Expected valid Sentry event');
    const validDiagnostics = objectAt(objectAt(validEvent, 'extra'), 'walletDiagnostics');
    expect(validDiagnostics).toMatchObject({
      userErrorId: id,
      userErrorSurface: surface,
      deadletterNoteReason: expectedReason
    });
    const validTags = objectAt(validEvent, 'tags');
    expect(validTags).not.toHaveProperty('deadletterNoteReason');
    expect(validTags).not.toHaveProperty('deadletter_note_reason');
    expect(validEvent.fingerprint).toEqual(['WalletUserVisibleError', id, surface]);
    const exception = objectAt(validEvent, 'exception');
    if (!Array.isArray(exception.values)) throw new Error('Expected exception values');
    expect(stringAt(exception.values[0] as Record<string, unknown>, 'value')).toBe(
      `User-visible error: ${id}; surface ${surface}`
    );
    expect(leaksIn(wireText())).toEqual([]);
  }
});

it('sends closed signingTimeoutSource and signingStepWaitBucket diagnostics without changing grouping or leaking text', async () => {
  consentOn();
  const baseError = new Error(
    `Guardian request timed out for ${POISON.noteId} ${POISON.addressMainnet} amount=${POISON.amount} ${POISON.rpcUrlWithCredentials}`
  );
  const plainError = new Error(
    `Guardian request timed out for ${POISON.noteId} ${POISON.addressMainnet} amount=${POISON.amount} ${POISON.rpcUrlWithCredentials}`
  );
  const createError = new Error(
    `Guardian request timed out for ${POISON.noteId} ${POISON.addressMainnet} amount=${POISON.amount} ${POISON.rpcUrlWithCredentials}`
  );
  const completedCause = new Error(
    `Guardian request timed out for ${POISON.noteId} ${POISON.addressMainnet} amount=${POISON.amount} ${POISON.rpcUrlWithCredentials}`
  );
  annotateCrash(completedCause, { proposalStep: 'proposal_sign' });
  const completedError = new Error(
    `Guardian request timed out for ${POISON.noteId} ${POISON.addressMainnet} amount=${POISON.amount} ${POISON.rpcUrlWithCredentials}`,
    { cause: completedCause }
  );

  annotateCrash(baseError, { proposalStep: 'proposal_sign' });
  annotateSigningTimeout(baseError, {
    signingTimeoutSource: 'guardian_request_timeout',
    signingStepWaitBucket: '60_to_120s'
  });
  annotateCrash(plainError, { proposalStep: 'proposal_sign' });
  annotateCrash(createError, { proposalStep: 'proposal_create' });
  annotateSigningTimeout(createError, {
    signingTimeoutSource: 'guardian_request_timeout',
    signingStepWaitBucket: '60_to_120s'
  });
  annotateCrash(completedError, { completionStep: 'result_read' });
  annotateSigningTimeout(completedError, {
    signingTimeoutSource: 'guardian_request_timeout',
    signingStepWaitBucket: '60_to_120s'
  });

  reportTransactionFailure({
    type: 'execute',
    stage: 'signing-proposal',
    delegateTransaction: true,
    error: baseError
  });
  reportTransactionFailure({
    type: 'execute',
    stage: 'signing-proposal',
    delegateTransaction: true,
    error: plainError
  });
  reportTransactionFailure({
    type: 'execute',
    stage: 'creating-proposal',
    delegateTransaction: true,
    error: createError
  });
  reportTransactionFailure({
    type: 'execute',
    stage: 'confirming',
    outcome: 'landed',
    delegateTransaction: true,
    error: completedError
  });
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(4);
  const [withTimeout, withoutTimeout, wrongStep, completedStep] = events;
  if (!withTimeout || !withoutTimeout || !wrongStep || !completedStep) throw new Error('Expected four Sentry events');

  expect(withTimeout.fingerprint).toEqual(withoutTimeout.fingerprint);
  expect(objectAt(withTimeout, 'exception')).toEqual(objectAt(withoutTimeout, 'exception'));
  expect(objectAt(withTimeout, 'tags')).toEqual(objectAt(withoutTimeout, 'tags'));
  expect(objectAt(objectAt(withTimeout, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      proposalStep: 'proposal_sign',
      signingTimeoutSource: 'guardian_request_timeout',
      signingStepWaitBucket: '60_to_120s'
    })
  );
  expect(objectAt(objectAt(withoutTimeout, 'extra'), 'walletDiagnostics')).not.toHaveProperty('signingTimeoutSource');
  expect(objectAt(objectAt(withoutTimeout, 'extra'), 'walletDiagnostics')).not.toHaveProperty('signingStepWaitBucket');
  expect(objectAt(objectAt(wrongStep, 'extra'), 'walletDiagnostics')).not.toHaveProperty('signingTimeoutSource');
  expect(objectAt(objectAt(wrongStep, 'extra'), 'walletDiagnostics')).not.toHaveProperty('signingStepWaitBucket');
  expect(objectAt(objectAt(completedStep, 'extra'), 'walletDiagnostics')).not.toHaveProperty('signingTimeoutSource');
  expect(objectAt(objectAt(completedStep, 'extra'), 'walletDiagnostics')).not.toHaveProperty('signingStepWaitBucket');

  for (const needle of [POISON.noteId, POISON.addressMainnet, POISON.amount, POISON.rpcUrlWithCredentials]) {
    expect(wireText()).not.toContain(needle);
  }
  expect(leaksIn(wireText())).toEqual([]);
});

it('sends closed chainSyncTimeoutOwner and tipPreparation diagnostics without changing grouping or leaking text', async () => {
  consentOn();
  const secretSuffix = `${POISON.noteId} ${POISON.addressMainnet} amount=${POISON.amount} ${POISON.rpcUrlWithCredentials}`;
  const chainWithOwner = new Error(`chain sync before the proposal failed: request timed out ${secretSuffix}`);
  const chainPlain = new Error(`chain sync before the proposal failed: request timed out ${secretSuffix}`);
  const tipWithDiag = new Error(
    `grpc request failed for sync_chain_mmr: request to Miden node timed out; the node may be under heavy load ${secretSuffix}`
  );
  const tipPlain = new Error(
    `grpc request failed for sync_chain_mmr: request to Miden node timed out; the node may be under heavy load ${secretSuffix}`
  );

  annotateCrash(chainWithOwner, { proposalStep: 'chain_sync' });
  annotateChainSyncTimeout(chainWithOwner, { chainSyncTimeoutOwner: 'proposal_sync_chain' });
  annotateCrash(chainPlain, { proposalStep: 'chain_sync' });
  annotateTipPreparation(tipWithDiag, {
    tipPreparationSubstep: 'sync_chain',
    tipPreparationTimeoutSource: 'node_deadline'
  });

  reportTransactionFailure({
    type: 'execute',
    stage: 'creating-proposal',
    delegateTransaction: true,
    error: chainWithOwner
  });
  reportTransactionFailure({
    type: 'execute',
    stage: 'creating-proposal',
    delegateTransaction: true,
    error: chainPlain
  });
  reportTransactionFailure({
    type: 'execute',
    stage: 'executing',
    delegateTransaction: true,
    error: tipWithDiag
  });
  reportTransactionFailure({
    type: 'execute',
    stage: 'executing',
    delegateTransaction: true,
    error: tipPlain
  });
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(4);
  const [chainDiag, chainNoDiag, tipDiag, tipNoDiag] = events;
  if (!chainDiag || !chainNoDiag || !tipDiag || !tipNoDiag) throw new Error('Expected four Sentry events');

  expect(chainDiag.fingerprint).toEqual(chainNoDiag.fingerprint);
  expect(objectAt(chainDiag, 'exception')).toEqual(objectAt(chainNoDiag, 'exception'));
  expect(objectAt(chainDiag, 'tags')).toEqual(objectAt(chainNoDiag, 'tags'));
  expect(objectAt(objectAt(chainDiag, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      proposalStep: 'chain_sync',
      chainSyncTimeoutOwner: 'proposal_sync_chain'
    })
  );
  expect(objectAt(objectAt(chainNoDiag, 'extra'), 'walletDiagnostics')).not.toHaveProperty('chainSyncTimeoutOwner');

  expect(tipDiag.fingerprint).toEqual(tipNoDiag.fingerprint);
  expect(objectAt(tipDiag, 'exception')).toEqual(objectAt(tipNoDiag, 'exception'));
  expect(objectAt(tipDiag, 'tags')).toEqual(objectAt(tipNoDiag, 'tags'));
  expect(objectAt(objectAt(tipDiag, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      tipPreparationSubstep: 'sync_chain',
      tipPreparationTimeoutSource: 'node_deadline'
    })
  );
  expect(objectAt(objectAt(tipNoDiag, 'extra'), 'walletDiagnostics')).not.toHaveProperty('tipPreparationSubstep');
  expect(objectAt(objectAt(tipNoDiag, 'extra'), 'walletDiagnostics')).not.toHaveProperty('tipPreparationTimeoutSource');

  for (const needle of [POISON.noteId, POISON.addressMainnet, POISON.amount, POISON.rpcUrlWithCredentials]) {
    expect(wireText()).not.toContain(needle);
  }
  expect(leaksIn(wireText())).toEqual([]);
});

it('sends closed send_request_build, send_request_persist, and send_p2id diagnostics without changing grouping or leaking text', async () => {
  consentOn();
  const secretSuffix = `${POISON.noteId} ${POISON.addressMainnet} amount=${POISON.amount} ${POISON.rpcUrlWithCredentials}`;
  const buildError = new Error(`invalid send request ${secretSuffix}`);
  const buildPlain = new Error(`invalid send request ${secretSuffix}`);
  const persistError = new Error(`invalid persist request ${secretSuffix}`);
  const sendProposalError = new Error(`invalid proposal ${secretSuffix}`);
  const sendProposalPlain = new Error(`invalid proposal ${secretSuffix}`);

  annotateCrash(buildError, { proposalStep: 'send_request_build' });
  annotateCrash(persistError, { proposalStep: 'send_request_persist' });
  observeProposalCreateRejection(sendProposalError, 'send_p2id');
  annotateCrash(sendProposalError, { proposalStep: 'proposal_create' });

  for (const error of [buildError, buildPlain, persistError, sendProposalError, sendProposalPlain]) {
    reportTransactionFailure({
      type: 'send',
      stage: 'creating-proposal',
      delegateTransaction: true,
      error
    });
  }
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(5);
  const [buildEvent, buildPlainEvent, persistEvent, sendPropEvent, sendPropPlainEvent] = events;
  if (!buildEvent || !buildPlainEvent || !persistEvent || !sendPropEvent || !sendPropPlainEvent) {
    throw new Error('Expected five Sentry events');
  }

  expect(buildEvent.fingerprint).toEqual(buildPlainEvent.fingerprint);
  expect(objectAt(buildEvent, 'exception')).toEqual(objectAt(buildPlainEvent, 'exception'));
  expect(objectAt(buildEvent, 'tags')).toEqual(objectAt(buildPlainEvent, 'tags'));
  expect(objectAt(objectAt(buildEvent, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({ proposalStep: 'send_request_build' })
  );
  expect(objectAt(objectAt(persistEvent, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({ proposalStep: 'send_request_persist' })
  );

  expect(sendPropEvent.fingerprint).toEqual(sendPropPlainEvent.fingerprint);
  expect(objectAt(sendPropEvent, 'exception')).toEqual(objectAt(sendPropPlainEvent, 'exception'));
  expect(objectAt(sendPropEvent, 'tags')).toEqual(objectAt(sendPropPlainEvent, 'tags'));
  expect(objectAt(objectAt(sendPropEvent, 'extra'), 'walletDiagnostics')).toEqual(
    expect.objectContaining({
      proposalStep: 'proposal_create',
      proposalCreateApi: 'send_p2id',
      proposalCreateFamily: 'unmatched'
    })
  );

  for (const needle of [POISON.noteId, POISON.addressMainnet, POISON.amount, POISON.rpcUrlWithCredentials]) {
    expect(wireText()).not.toContain(needle);
  }
  expect(leaksIn(wireText())).toEqual([]);
});
it('sends only closed spentElsewhereActor in walletDiagnostics without changing tags, message, or grouping', async () => {
  consentOn();
  const baseFailure: TransactionFailure = {
    type: 'consume',
    stage: 'submitting',
    entryPoint: 'arcade_gc_purchase',
    point: 'node_verdict',
    reason: 'never_committed',
    neverCommittedRule: 'spent_elsewhere',
    error: `synthetic error ${POISON.noteId} ${POISON.addressMainnet} ${POISON.amount}`
  };
  reportTransactionFailure(baseFailure);
  await flushEgress();
  const baseline = sentryEvents()[0];
  if (baseline === undefined) throw new Error('Expected baseline Sentry event');
  const baselineException = objectAt(baseline, 'exception');
  if (!Array.isArray(baselineException.values)) throw new Error('Expected baseline exception values');
  const baselineMessage = stringAt(baselineException.values[0] as Record<string, unknown>, 'value');
  const baselineTags = objectAt(baseline, 'tags');

  for (const actor of ['self_canonical_history', 'external_or_unlisted', 'read_failed'] as const) {
    captured.length = 0;
    const failure: TransactionFailure = { ...baseFailure };
    annotateSpentElsewhereActor(failure, actor);
    reportTransactionFailure(failure);
    await flushEgress();

    const event = sentryEvents()[0];
    if (event === undefined) throw new Error('Expected Sentry event');
    const diagnostics = objectAt(objectAt(event, 'extra'), 'walletDiagnostics');
    expect(diagnostics).toMatchObject({ spentElsewhereActor: actor });
    const tags = objectAt(event, 'tags');
    expect(tags).toEqual(baselineTags);
    expect(tags).not.toHaveProperty('spentElsewhereActor');
    expect(tags).not.toHaveProperty('spent_elsewhere_actor');
    expect(event.fingerprint).toEqual(baseline.fingerprint);
    const exception = objectAt(event, 'exception');
    if (!Array.isArray(exception.values)) throw new Error('Expected exception values');
    expect(stringAt(exception.values[0] as Record<string, unknown>, 'value')).toBe(baselineMessage);
    expect(wireText()).not.toContain(POISON.noteId);
    expect(wireText()).not.toContain(POISON.addressMainnet);
    expect(wireText()).not.toContain(POISON.amount);
    expect(leaksIn(wireText())).toEqual([]);
  }

  captured.length = 0;
  const forged: TransactionFailure = { ...baseFailure };
  annotateSpentElsewhereActor(forged, POISON.noteId);
  Object.defineProperty(forged, 'spentElsewhereActor', { value: 'self_canonical_history', enumerable: true });
  reportTransactionFailure(forged);
  await flushEgress();
  const forgedEvent = sentryEvents()[0];
  if (forgedEvent === undefined) throw new Error('Expected forged Sentry event');
  const forgedDiag = objectAt(objectAt(forgedEvent, 'extra'), 'walletDiagnostics');
  expect(forgedDiag).not.toHaveProperty('spentElsewhereActor');
  expect(wireText()).not.toContain(POISON.noteId);
  expect(leaksIn(wireText())).toEqual([]);
});
it.each([
  ['terms_changed', (): unknown => markReownAbsenceReason(walletRaised(new Error('terms changed')), 'terms_changed')],
  ['invalid_tx_hash', (): unknown => markReownAbsenceReason(walletRaised(new Error('no hash')), 'invalid_tx_hash')],
  ['wallet_raised', (): unknown => walletRaised(new Error('other wallet error'))],
  [
    'string_rejection',
    (): unknown =>
      `REOWN_NATIVE_REQUEST_FAILURE:{"nativeOrigin":"wallet_error","walletResponseCode":"internal_error","requestAge":"unknown","published":"unobserved"} 0x${'c3'.repeat(20)} 1234.5678`
  ],
  ['non_object_rejection', (): unknown => undefined],
  ['unmarked_object', (): unknown => new Error(`unmarked 0x${'d4'.repeat(20)} 99.5`)]
] as const)(
  'sends closed reownAbsenceReason=%s in walletDiagnostics without leaking secrets or adding tags',
  async (expectedReason, makeCause) => {
    consentOn();
    jest.mocked(Capacitor.getPlatform).mockReturnValue('android');
    const fakeAddr = `0x${'e5'.repeat(20)}`;
    const fakeHash = `0x${'f6'.repeat(32)}`;
    captured.length = 0;
    reportTransactionFailure({
      type: 'bridged-receive',
      point: 'bridge_receive_settlement',
      bridgeReceive: {
        route: 'usdcx',
        step: 'wallet_deposit',
        sourceRoute: 'cctp_executor',
        requestClient: 'native_reown',
        cause: makeCause()
      },
      error: `Failed for ${fakeAddr} tx ${fakeHash} amount 1234.5678 req-987654`
    });
    await flushEgress();

    const events = sentryEvents();
    expect(events).toHaveLength(1);
    const event = events[0];
    if (event === undefined) throw new Error('Expected one Sentry event');
    const walletDiagnostics = objectAt(objectAt(event, 'extra'), 'walletDiagnostics');
    expect(walletDiagnostics).toMatchObject({
      bridgeSourceRoute: 'cctp_executor',
      reownAbsenceReason: expectedReason
    });
    expect(walletDiagnostics).not.toHaveProperty('reownNativeOrigin');
    const tags = objectAt(event, 'tags');
    expect(tags).not.toHaveProperty('reownAbsenceReason');
    expect(tags).not.toHaveProperty('reown_absence_reason');
    for (const secret of [
      fakeAddr,
      fakeHash,
      `0x${'c3'.repeat(20)}`,
      `0x${'d4'.repeat(20)}`,
      '1234.5678',
      'req-987654'
    ]) {
      for (const variant of encodingVariantsOf(secret)) expect(wireText()).not.toContain(variant);
    }
    expect(leaksIn(wireText())).toEqual([]);
  }
);
it('sends only closed proposalEffectRefusalReason in walletDiagnostics without changing tags, message, or grouping', async () => {
  consentOn();
  const baseFailure: TransactionFailure = {
    type: 'send',
    stage: 'creating-proposal',
    point: 'pipeline',
    reason: 'proposal_effect_refused',
    error: new Error(`Refused ${POISON.noteId} ${POISON.addressMainnet} ${POISON.amount}`)
  };
  captured.length = 0;
  reportTransactionFailure(baseFailure);
  await flushEgress();
  const baseline = sentryEvents()[0];
  if (baseline === undefined) throw new Error('Expected baseline Sentry event');
  const baselineDiagnostics = objectAt(objectAt(baseline, 'extra'), 'walletDiagnostics');
  expect(baselineDiagnostics).toMatchObject({ proposalEffectRefusalReason: 'unavailable' });
  const baselineException = objectAt(baseline, 'exception');
  if (!Array.isArray(baselineException.values)) throw new Error('Expected baseline exception values');
  const baselineMessage = stringAt(baselineException.values[0] as Record<string, unknown>, 'value');
  const baselineTags = objectAt(baseline, 'tags');

  captured.length = 0;
  const taggedError = new Error(`Refused ${POISON.noteId} ${POISON.addressMainnet} ${POISON.amount}`);
  annotateProposalEffectRefusal(taggedError, 'missing_summary');
  reportTransactionFailure({ ...baseFailure, error: taggedError });
  await flushEgress();
  const event = sentryEvents()[0];
  if (event === undefined) throw new Error('Expected tagged Sentry event');
  const diagnostics = objectAt(objectAt(event, 'extra'), 'walletDiagnostics');
  expect(diagnostics).toMatchObject({ proposalEffectRefusalReason: 'missing_summary' });
  const tags = objectAt(event, 'tags');
  expect(tags).toEqual(baselineTags);
  expect(tags).not.toHaveProperty('proposalEffectRefusalReason');
  expect(tags).not.toHaveProperty('proposal_effect_refusal_reason');
  expect(event.fingerprint).toEqual(baseline.fingerprint);
  const exception = objectAt(event, 'exception');
  if (!Array.isArray(exception.values)) throw new Error('Expected exception values');
  expect(stringAt(exception.values[0] as Record<string, unknown>, 'value')).toBe(baselineMessage);
  expect(wireText()).not.toContain(POISON.noteId);
  expect(wireText()).not.toContain(POISON.addressMainnet);
  expect(wireText()).not.toContain(POISON.amount);
  expect(leaksIn(wireText())).toEqual([]);

  captured.length = 0;
  const forged = new Error(`Refused ${POISON.noteId}`);
  annotateProposalEffectRefusal(forged, POISON.noteId);
  Object.defineProperty(forged, 'proposalEffectRefusalReason', { value: 'missing_summary', enumerable: true });
  reportTransactionFailure({ ...baseFailure, error: forged });
  await flushEgress();
  const forgedEvent = sentryEvents()[0];
  if (forgedEvent === undefined) throw new Error('Expected forged Sentry event');
  expect(objectAt(objectAt(forgedEvent, 'extra'), 'walletDiagnostics')).toMatchObject({
    proposalEffectRefusalReason: 'unavailable'
  });
  expect(wireText()).not.toContain(POISON.noteId);
  expect(leaksIn(wireText())).toEqual([]);
});

it('sends only closed serviceAccountReadOutcome in walletDiagnostics without changing tags, message, or grouping', async () => {
  consentOn();
  const baseError = new Error(`Account not found ${POISON.addressMainnet} ${POISON.noteId} ${POISON.amount}`);
  annotateCrash(baseError, { proposalStep: 'service_account_read' });
  reportTransactionFailure({ type: 'send', stage: 'creating-proposal', error: baseError });
  await flushEgress();

  const baseline = sentryEvents()[0];
  if (baseline === undefined) throw new Error('Expected baseline Sentry event');
  const baselineException = objectAt(baseline, 'exception');
  if (!Array.isArray(baselineException.values)) throw new Error('Expected baseline exception values');
  const baselineMessage = stringAt(baselineException.values[0] as Record<string, unknown>, 'value');
  const baselineTags = objectAt(baseline, 'tags');

  for (const outcome of SERVICE_ACCOUNT_READ_OUTCOMES) {
    captured.length = 0;
    const error = new Error(`Account not found ${POISON.addressMainnet} ${POISON.noteId} ${POISON.amount}`);
    annotateCrash(error, { proposalStep: 'service_account_read', serviceAccountReadOutcome: outcome });
    reportTransactionFailure({ type: 'send', stage: 'creating-proposal', error });
    await flushEgress();

    const event = sentryEvents()[0];
    if (event === undefined) throw new Error('Expected Sentry event');
    const diagnostics = objectAt(objectAt(event, 'extra'), 'walletDiagnostics');
    expect(diagnostics).toMatchObject({
      proposalStep: 'service_account_read',
      serviceAccountReadOutcome: outcome
    });
    const tags = objectAt(event, 'tags');
    expect(tags).toEqual(baselineTags);
    expect(tags).not.toHaveProperty('serviceAccountReadOutcome');
    expect(tags).not.toHaveProperty('service_account_read_outcome');
    expect(event.fingerprint).toEqual(baseline.fingerprint);
    const exception = objectAt(event, 'exception');
    if (!Array.isArray(exception.values)) throw new Error('Expected exception values');
    expect(stringAt(exception.values[0] as Record<string, unknown>, 'value')).toBe(baselineMessage);
    expect(wireText()).not.toContain(POISON.addressMainnet);
    expect(wireText()).not.toContain(POISON.noteId);
    expect(wireText()).not.toContain(POISON.amount);
    expect(leaksIn(wireText())).toEqual([]);
  }

  captured.length = 0;
  const forged = new Error(`forged ${POISON.addressMainnet}`);
  annotateCrash(forged, { proposalStep: 'service_account_read', serviceAccountReadOutcome: POISON.noteId });
  reportTransactionFailure({ type: 'send', stage: 'creating-proposal', error: forged });
  await flushEgress();
  const forgedEvent = sentryEvents()[0];
  if (forgedEvent === undefined) throw new Error('Expected forged Sentry event');
  expect(objectAt(objectAt(forgedEvent, 'extra'), 'walletDiagnostics')).not.toHaveProperty('serviceAccountReadOutcome');
  expect(leaksIn(wireText())).toEqual([]);
});

it('sends only closed offscreen deadline facts, timeoutOrigin, and transport diagnostics without changing message or tags', async () => {
  consentOn();
  const { OperationAbortedError } = await import('lib/miden/back/offscreen-codec');
  const { OFFSCREEN_DEADLINE_EXTRA_KEYS, annotateOffscreenTransport, annotateTimeoutOrigin } =
    await import('./offscreen-deadline-diagnostics');

  captured.length = 0;
  const rawAccount = 'mtst1aqsjql4cyylvpu2d2cwpxumpvvw5depe';
  const rawHex = '0x' + 'ab'.repeat(32);
  const rawAmount = '987654321';

  const collateral = new OperationAbortedError('op-secret-1', 'deadline', {
    started: false,
    deadline: { owner: 'collateral', killer: 'read', timer: 'dispatch' }
  });
  reportTransactionFailure({ type: 'send', stage: 'sending', error: collateral });

  const noKill = new OperationAbortedError('op-secret-1b', 'deadline-no-kill', {
    started: false,
    deadline: { owner: 'own', killer: 'read', timer: 'dispatch' }
  });
  reportTransactionFailure({ type: 'consume', stage: 'sending', entryPoint: 'swap_settlement', error: noKill });

  const rpcTimeout = new Error(
    `Offscreen call 'guardianPipeline' failed: RPC "https://rpc.example/${rawAccount}" timed out after 4000ms amount ${rawAmount} ${rawHex}`
  );
  annotateTimeoutOrigin(rpcTimeout, 'rpc_timeout');
  reportTransactionFailure({ type: 'consume', stage: 'sending', entryPoint: 'swap_settlement', error: rpcTimeout });

  const transport = new OperationAbortedError('op-secret-2', 'transport', {
    started: true,
    transportReason: 'unknown'
  });
  annotateOffscreenTransport(transport, {
    offscreenTransportCallSite: 'async_reject',
    offscreenTransportErrorKind: 'error',
    offscreenTransportMessageShape: 'port_or_channel'
  });
  transport.cause = new Error(`channel closed for ${rawAccount} ${rawHex} amount ${rawAmount}`);
  reportTransactionFailure({ type: 'consume', stage: 'sending', entryPoint: 'arcade_gc_purchase', error: transport });

  await flushEgress();
  const events = sentryEvents();
  expect(events).toHaveLength(4);
  const [deadlineEvent, noKillEvent, timeoutEvent, transportEvent] = events;
  if (!deadlineEvent || !noKillEvent || !timeoutEvent || !transportEvent) {
    throw new Error('Expected four Sentry events');
  }

  const messageOf = (event: Record<string, unknown>): string => {
    const values = objectAt(event, 'exception').values;
    if (!Array.isArray(values) || !values[0] || typeof values[0] !== 'object') {
      throw new Error('Missing exception value');
    }
    return stringAt(values[0] as Record<string, unknown>, 'value');
  };
  const sdkVersion = packageJson.dependencies['@miden-sdk/miden-sdk'];
  const guardianVersion = packageJson.dependencies['@openzeppelin/miden-multisig-client'];
  const suffix = `. authentication preparation unavailable; layout unavailable; commitment match unavailable; account code unavailable. SDK ${sdkVersion}; Guardian client ${guardianVersion}`;
  expect(messageOf(deadlineEvent)).toBe(
    `Transaction failed: tx_send; stage sending; realm unknown; proving preference unknown; platform extension; point pipeline; offscreen_aborted_deadline; deadline owner collateral; deadline timer dispatch; deadline op read; op start reported no${suffix}`
  );
  expect(messageOf(noKillEvent)).toBe(
    `Transaction failed: tx_receive; stage sending; realm unknown; proving preference unknown; platform extension; queued by swap_settlement; last deferral none; claim fee admission unrecorded; point pipeline; offscreen_aborted_deadline_no_kill; deadline owner own; deadline timer dispatch; deadline op read; op start reported no${suffix}`
  );
  expect(messageOf(timeoutEvent)).toBe(
    `Transaction failed: tx_receive; stage sending; realm offscreen; proving preference unknown; platform extension; queued by swap_settlement; last deferral none; claim fee admission unrecorded; point pipeline; timeout${suffix}`
  );
  expect(messageOf(transportEvent)).toBe(
    `Transaction failed: tx_receive; stage sending; realm unknown; proving preference unknown; platform extension; queued by arcade_gc_purchase; last deferral none; claim fee admission unrecorded; point pipeline; offscreen_aborted_transport; op start reported yes; transport reason unknown${suffix}`
  );

  const deadlineDiag = objectAt(objectAt(deadlineEvent, 'extra'), 'walletDiagnostics');
  expect(deadlineDiag).toMatchObject({
    offscreenDeadlineOwner: 'collateral',
    offscreenDeadlineKiller: 'read',
    offscreenDeadlineTimer: 'dispatch'
  });
  for (const key of [
    'offscreenDeadlineMethod',
    'offscreenDeadlineStage',
    'timeoutOrigin',
    'offscreenTransportCallSite',
    'offscreenTransportErrorKind',
    'offscreenTransportMessageShape'
  ]) {
    expect(deadlineDiag).not.toHaveProperty(key);
  }

  const noKillDiag = objectAt(objectAt(noKillEvent, 'extra'), 'walletDiagnostics');
  expect(noKillDiag).toMatchObject({
    offscreenDeadlineOwner: 'own',
    offscreenDeadlineKiller: 'read',
    offscreenDeadlineTimer: 'dispatch'
  });
  expect(noKillDiag).not.toHaveProperty('offscreenDeadlineMethod');
  expect(noKillDiag).not.toHaveProperty('offscreenDeadlineStage');

  const timeoutDiag = objectAt(objectAt(timeoutEvent, 'extra'), 'walletDiagnostics');
  expect(timeoutDiag).toMatchObject({ timeoutOrigin: 'rpc_timeout' });
  for (const key of OFFSCREEN_DEADLINE_EXTRA_KEYS.filter(k => k !== 'timeoutOrigin')) {
    expect(timeoutDiag).not.toHaveProperty(key);
  }

  const transportDiag = objectAt(objectAt(transportEvent, 'extra'), 'walletDiagnostics');
  expect(transportDiag).toMatchObject({
    offscreenTransportCallSite: 'async_reject',
    offscreenTransportErrorKind: 'error',
    offscreenTransportMessageShape: 'port_or_channel'
  });
  for (const key of ['offscreenDeadlineOwner', 'offscreenDeadlineKiller', 'offscreenDeadlineTimer', 'timeoutOrigin']) {
    expect(transportDiag).not.toHaveProperty(key);
  }

  for (const event of events) {
    const tags = objectAt(event, 'tags');
    for (const key of OFFSCREEN_DEADLINE_EXTRA_KEYS) {
      expect(tags).not.toHaveProperty(key);
    }
  }
  for (const secret of [
    rawAccount,
    rawHex,
    rawAmount,
    'op-secret-1',
    'op-secret-1b',
    'op-secret-2',
    'https://rpc.example'
  ]) {
    for (const variant of encodingVariantsOf(secret)) expect(wireText()).not.toContain(variant);
  }
  expect(leaksIn(wireText())).toEqual([]);
});
it.each([
  [
    'raw_miden_name_registration_failed',
    'inline',
    {
      kind: 'miden_name_registration_claim',
      midenNameRegistrationProducer: 'claim',
      midenNameRegistrationFailure: 'short_payment'
    },
    {
      midenNameRegistrationProducer: 'claim',
      midenNameRegistrationFailure: 'short_payment'
    }
  ],
  [
    'raw_miden_name_registration_failed',
    'notice',
    {
      kind: 'miden_name_registration_status',
      midenNameRegistrationProducer: 'status',
      midenNameRegistrationFailure: 'claim_failed'
    },
    {
      midenNameRegistrationProducer: 'status',
      midenNameRegistrationFailure: 'claim_failed'
    }
  ],
  [
    'predictionsWithdrawFailed',
    'inline',
    {
      kind: 'predictions_withdraw',
      predictionsWithdrawProducer: 'execute_withdraw',
      predictionsErrorCode: 'rate_limited'
    },
    {
      predictionsWithdrawProducer: 'execute_withdraw',
      predictionsErrorCode: 'rate_limited'
    }
  ],
  [
    'predictionsWithdrawFailed',
    'passcode',
    {
      kind: 'predictions_withdraw',
      predictionsWithdrawProducer: 'execute_withdraw_sheet',
      predictionsErrorCode: 'network'
    },
    {
      predictionsWithdrawProducer: 'execute_withdraw_sheet',
      predictionsErrorCode: 'network'
    }
  ],
  [
    'perpsFundingQuoteFailed',
    'inline',
    {
      kind: 'perps_funding_quote',
      perpsFundingQuoteProducer: 'deposit_rescue',
      perpsFundingQuoteFailure: 'config_unavailable'
    },
    {
      perpsFundingQuoteProducer: 'deposit_rescue',
      perpsFundingQuoteFailure: 'config_unavailable'
    }
  ],
  [
    'raw_bridge_deposit_submit_failed',
    'review',
    {
      kind: 'bridge_deposit_submit',
      bridgeDepositSubmitProducer: 'handle_confirm_catch',
      bridgeSourceRoute: 'cctp_executor',
      uiFailureKind: 'rpc'
    },
    {
      bridgeDepositSubmitProducer: 'handle_confirm_catch',
      bridgeSourceRoute: 'cctp_executor',
      uiFailureKind: 'rpc'
    }
  ],
  [
    'raw_bridge_deposit_submit_failed',
    'notice',
    {
      kind: 'bridge_deposit_submit',
      bridgeDepositSubmitProducer: 'relay_start_fallback',
      bridgeSourceRoute: 'unrecorded',
      uiFailureKind: 'unavailable'
    },
    {
      bridgeDepositSubmitProducer: 'relay_start_fallback',
      bridgeSourceRoute: 'unrecorded',
      uiFailureKind: 'unavailable'
    }
  ],
  [
    'raw_dapp_approval_failed',
    'notice',
    {
      kind: 'dapp_approval_failure',
      dappApprovalRequestType: 'connect',
      uiFailureKind: 'network'
    },
    {
      dappApprovalRequestType: 'connect',
      uiFailureKind: 'network'
    }
  ],
  [
    'raw_dapp_approval_failed',
    'inline',
    {
      kind: 'dapp_approval_failure',
      dappApprovalRequestType: 'guardian_request',
      uiFailureKind: 'unavailable'
    },
    {
      dappApprovalRequestType: 'guardian_request',
      uiFailureKind: 'unavailable'
    }
  ]
] as const)(
  'sends closed UI error diagnostics for %s on %s without leaking poisoned fields or adding tags',
  async (id, surface, valid, expectedFields) => {
    consentOn();
    captured.length = 0;
    _resetUserVisibleErrorLimitsForTest();
    reportUserVisibleError(id, surface, {
      ...valid,
      extraLeak: '0x9a2f6A2C2b5E7D2bC1a0F4b47cCF4d5F1A0dE9b3 420.50 mtst1qprivate'
    } as never);
    await flushEgress();

    const rejected = sentryEvents()[0];
    if (rejected === undefined) throw new Error('Expected rejected Sentry event');
    const rejectedDiagnostics = objectAt(objectAt(rejected, 'extra'), 'walletDiagnostics');
    for (const key of Object.keys(expectedFields)) {
      expect(rejectedDiagnostics).not.toHaveProperty(key);
    }
    expect(wireText()).not.toContain('0x9a2f');
    expect(wireText()).not.toContain('420.50');
    expect(wireText()).not.toContain('mtst1qprivate');

    captured.length = 0;
    _resetUserVisibleErrorLimitsForTest();
    reportUserVisibleError(id, surface, valid);
    await flushEgress();

    const validEvent = sentryEvents()[0];
    if (validEvent === undefined) throw new Error('Expected valid Sentry event');
    const validDiagnostics = objectAt(objectAt(validEvent, 'extra'), 'walletDiagnostics');
    expect(validDiagnostics).toMatchObject({
      userErrorId: id,
      userErrorSurface: surface,
      ...expectedFields
    });
    const validTags = objectAt(validEvent, 'tags');
    for (const key of Object.keys(expectedFields)) {
      expect(validTags).not.toHaveProperty(key);
      expect(validTags).not.toHaveProperty(key.replace(/[A-Z]/g, match => `_${match.toLowerCase()}`));
    }
    expect(validEvent.fingerprint).toEqual(rejected.fingerprint);
    expect(leaksIn(wireText())).toEqual([]);
  }
);

it('sends closed pre-submit approval-expired diagnostics inside extra.walletDiagnostics without tags, grouping changes, or leaks', async () => {
  consentOn();
  captured.length = 0;
  const { markFailedReexecution } = await import('lib/miden/guardian/proof-freshness');
  const rawAccount = 'mtst1qfakeaccount1234567890';
  const rawHex = '0xdeadbeefcafebabe1234567890abcdef';
  const rawAmount = '987654321';
  const rawUrl = 'https://guardian.example/proposal/42';
  const rawTimestamp = '1800000123456';
  const approvalErr = () =>
    new Error(
      `assertion failed with error code: 14711467048979633531 acct=${rawAccount} hex=${rawHex} amount=${rawAmount} url=${rawUrl} ts=${rawTimestamp}`
    );
  const approvalExpiredContext = {
    preSubmitElapsed: '9m_to_15m',
    preSubmitHidden: 'half_or_more',
    preSubmitDominantPhase: 'executing_to_end',
    proofWindow: 'unavailable'
  } as const;
  const baseFailure = {
    type: 'swap' as const,
    stage: 'proving' as const,
    delegateTransaction: true,
    submitCrossing: 'unavailable' as const
  };

  reportTransactionFailure({ ...baseFailure, error: approvalErr() });
  reportTransactionFailure({
    ...baseFailure,
    error: markFailedReexecution(approvalErr()),
    approvalExpiredContext
  });
  reportTransactionFailure({
    ...baseFailure,
    error: new Error(`opaque failure ${rawAccount} ${rawHex}`),
    approvalExpiredContext
  });
  await flushEgress();

  const events = sentryEvents();
  expect(events).toHaveLength(3);
  const [baseline, instrumented, unrelated] = events;
  if (!baseline || !instrumented || !unrelated) throw new Error('Expected three Sentry events');

  const messageOf = (event: Record<string, unknown>): string => {
    const values = objectAt(event, 'exception').values;
    if (!Array.isArray(values) || !values[0] || typeof values[0] !== 'object') {
      throw new Error('Missing exception value');
    }
    return stringAt(values[0] as Record<string, unknown>, 'value');
  };
  expect(messageOf(instrumented)).toBe(messageOf(baseline));
  expect(instrumented.fingerprint).toEqual(baseline.fingerprint);

  const diagKeys = [
    'preSubmitElapsed',
    'preSubmitHidden',
    'preSubmitDominantPhase',
    'approvalExpiredReexecution',
    'proofWindow'
  ] as const;
  const instrumentedDiag = objectAt(objectAt(instrumented, 'extra'), 'walletDiagnostics');
  expect(instrumentedDiag).toMatchObject({
    ...approvalExpiredContext,
    approvalExpiredReexecution: 'yes'
  });
  const unrelatedDiag = objectAt(objectAt(unrelated, 'extra'), 'walletDiagnostics');
  for (const key of diagKeys) {
    expect(unrelatedDiag).not.toHaveProperty(key);
  }
  for (const event of events) {
    const tags = objectAt(event, 'tags');
    for (const key of diagKeys) {
      expect(tags).not.toHaveProperty(key);
      expect(tags).not.toHaveProperty(key.replace(/[A-Z]/g, match => `_${match.toLowerCase()}`));
    }
  }
  for (const secret of [rawAccount, rawHex, rawAmount, rawUrl, rawTimestamp, '14711467048979633531']) {
    for (const variant of encodingVariantsOf(secret)) expect(wireText()).not.toContain(variant);
  }
  expect(leaksIn(wireText())).toEqual([]);
});
