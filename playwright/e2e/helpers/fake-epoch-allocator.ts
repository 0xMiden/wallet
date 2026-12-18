import type { Mandate } from '@epoch-protocol/epoch-commons-sdk';
import type { HealthCheckResponse } from '@epoch-protocol/epoch-intents-sdk';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';

/**
 * Headless stand-in for the Epoch allocator (the served config document's
 * `epoch.allocatorUrl`, testnet-dev.epochprotocol.xyz in production) for the EARN
 * (Epoch lending) e2e harness.
 *
 * This is the earn-capable sibling of `playwright/e2e/ios/helpers/fake-epoch-allocator.ts`
 * (the bridge-IN fake). The real allocator + solver are hosted-only and watch REAL
 * Sepolia, so the local harness can't drive them — this fake answers every endpoint
 * the SDK hits on BOTH earn paths with canned/programmable responses:
 *
 *   Deposit (open lending position — Miden→Sepolia):
 *     GET  /suggested-nonce/{chainId}/{address}  → { success, nonce }
 *     POST /checkIfDepositNeeded                 → quote w/ resourceLockRequired:true
 *     GET  /miden-recipient                      → allocator Miden collateral config
 *     POST /compact                              → allocation ack
 *     GET  /intentStatus/{address}/{nonce}       → programmable per-leg status array
 *
 *   Withdraw (gasless redeem + bridge back — Sepolia→Miden, phase 2):
 *     GET  /gasless-status                       → relayer address (see caveat below)
 *     GET  /health                               → HealthCheckResponse (service configuration, availability, relayer fallback)
 *     POST /relay-enable-delegation              -> { ok } (or 202 { intentNonce } in async mode)
 *     POST /relay-execute                        -> { nonce } (or 202 { intentNonce } in async mode)
 *     GET  /relay-status/:intentNonce            -> 202 pending | terminal payload (async mode)
 *
 * The app fetches these cross-origin, so every response carries permissive CORS
 * headers and OPTIONS preflights are answered.
 *
 * The EVM side matches the served config document (helpers/fake-bridge-config.ts):
 * the deposit's lending leg is on `evm.chainId` (Sepolia) in `epoch.evmUsdc`, which
 * the Anvil MockUsdc stands in for at the same address.
 */

/** Ethereum Sepolia, the served document's `evm.chainId` (the deposit/lending leg). */
const SEPOLIA_CHAIN_ID = 11155111;
/** Epoch's virtual Miden chain id (the withdraw/bridge leg). */
const MIDEN_DESTINATION_CHAIN_ID = 999999999;
/** Epoch's virtual Miden mainnet chain id, which `/health` names beside the testnet one. */
const MIDEN_MAINNET_VIRTUAL_CHAIN_ID = 123456789;
/** An allocator address `/health` advertises per chain, as testnet-dev does. */
const FAKE_ALLOCATOR_ADDRESS = '0x00000000000000000000000000000000000a110c';
/** The relay signer the gasless withdraw resolves from `/gasless-status` or `/health`. */
const RELAYER_ADDRESS = '0x0000000000000000000000000000000000000001';

/** The Compact's address on every network, where the harness installs its MockCompact. */
const COMPACT_ADDRESS = '0x00000000000000171ede64904551eeDF3C6C9788';
/** The Epoch arbiter the SDK's commons table names for Sepolia and the virtual Miden chain. */
const ARBITER_ADDRESS: Record<number, string> = {
  [SEPOLIA_CHAIN_ID]: '0x2F5eA866716A04e91a55099620F2e1B423eC7011',
  [MIDEN_DESTINATION_CHAIN_ID]: '0xff065285a18c4608901004788540bb83a2e29ad8'
};

/**
 * `/health` in the SDK's `HealthCheckResponse` shape. Since epoch-intents-sdk 2.0 the SDK
 * reads its whole service configuration here before every compact build, deposit and
 * withdraw: the allocator, arbiter and Compact address per chain, the lock tag, the
 * compact expiry and the Miden recall buffer. The values mirror the constants the SDK
 * compiled in before 2.0 (lock tag 4/0, 600 s expiry plus 60 s buffer, 1000 recall
 * blocks). The wallet's availability check reads `status`, and the SDK reads
 * `signingAddress` as the gasless relayer when `/gasless-status` is unavailable.
 */
export function allocatorHealthResponse(signingAddress: string = RELAYER_ADDRESS): HealthCheckResponse {
  return {
    status: 'healthy',
    allocatorAddresses: {
      [SEPOLIA_CHAIN_ID]: FAKE_ALLOCATOR_ADDRESS,
      [MIDEN_DESTINATION_CHAIN_ID]: FAKE_ALLOCATOR_ADDRESS
    },
    arbiterAddresses: ARBITER_ADDRESS,
    compactAddresses: {
      [SEPOLIA_CHAIN_ID]: COMPACT_ADDRESS,
      [MIDEN_DESTINATION_CHAIN_ID]: COMPACT_ADDRESS
    },
    midenVirtualChainId: MIDEN_DESTINATION_CHAIN_ID,
    midenTestnetVirtualChainId: MIDEN_DESTINATION_CHAIN_ID,
    midenMainnetVirtualChainId: MIDEN_MAINNET_VIRTUAL_CHAIN_ID,
    compactLockResetPeriod: 4,
    compactLockScope: 0,
    compactExpirySeconds: 600,
    compactExpiryBufferSeconds: 60,
    midenRecallBufferBlocks: 1000,
    signingAddress,
    timestamp: new Date().toISOString(),
    supportedChains: [
      { chainId: String(SEPOLIA_CHAIN_ID), allocatorId: FAKE_ALLOCATOR_ADDRESS, finalizationThresholdSeconds: 0 },
      {
        chainId: String(MIDEN_DESTINATION_CHAIN_ID),
        allocatorId: FAKE_ALLOCATOR_ADDRESS,
        finalizationThresholdSeconds: 0
      }
    ]
  };
}

/**
 * Default allocator Miden collateral recipient — the account the P2IDE collateral
 * note is addressed to. Programmable via `setMidenRecipient`; the e2e harness
 * overrides this with the real allocator account minted at test time. Shape is a
 * Miden account id (hex `0x…` or bech32); `createEarnP2IDNote` runs it through
 * `ifHextoBech32`, so a `0x` hex id is converted to bech32 before minting.
 */
const DEFAULT_MIDEN_RECIPIENT = '0x537c15a622074e91188aa894456c52';

/** Default reclaim minimum the allocator advertises (`midenMinReclaimBlocks`). */
const DEFAULT_MIN_RECLAIM_BLOCKS = 100;

export function allocatorRecipientResponse(midenRecipient = DEFAULT_MIDEN_RECIPIENT) {
  return {
    success: true,
    midenP2IDRecipientAccountId: midenRecipient,
    midenMinReclaimBlocks: DEFAULT_MIN_RECLAIM_BLOCKS
  };
}

export interface AllocatorRequestLog {
  method: string;
  path: string;
  body?: unknown;
  receivedAt: number;
}

export interface AllocatorIntentLeg {
  status: string;
  chainId: number;
  transactionHash: string;
  midenNoteId?: string;
}

type AllocationOutcome = 'accept' | 'reject' | 'accept-response-loss';

/** Terminal status the deposit poller accepts on the Sepolia leg (`EARN_DONE_STATUSES`). */
export type EarnDepositStatus = 'completed' | 'finalized' | 'success' | 'filled' | 'settled';

/**
 * Reads the attachment felts of the note `noteId` as the WALLET submitted it
 * (decimal strings). Return `[]` for a note with no attachment and `null` when
 * the note can't be found. Specs wire this to the SW hook
 * `__TEST_NOTE_ATTACHMENT_FELTS__` (see `earn-test-hooks.ts`).
 */
export type NoteAttachmentInspector = (noteId: string) => Promise<string[] | null>;

/** Mandate shape POST /compact carries — the commons-SDK Mandate plus the Miden collateral note id. */
type CompactMandate = Mandate & { midenNoteId?: string };

interface CompactRequestBody {
  compact?: { mandate?: CompactMandate };
  witnessTypeString?: string;
}

// ── Mandate-binding felts (ported from @epoch-protocol/epoch-intents-sdk) ────
//
// `dist/miden.js` in the intents SDK can't be imported here: its compiled ESM
// uses EXTENSIONLESS relative imports (`./types`), which bundlers resolve but
// plain Node — this server's runtime — rejects with ERR_MODULE_NOT_FOUND. The
// substance (the EIP-712 witness hash) still comes from the REAL
// `@epoch-protocol/epoch-commons-sdk` `getSimpleWitnessHash` — the exact
// function the wallet's SDK delegates to when minting the felts — so only this
// trivial fixed-width felt packing is duplicated. Keep the widths in sync with
// `BINDING_FELT_BYTE_WIDTHS` in the intents SDK's `dist/miden.js`.

/** Fixed felt widths (bytes) for a 32-byte hash: 7+7+7+7+4 = 32. */
const BINDING_FELT_BYTE_WIDTHS = [7, 7, 7, 7, 4];
/** Number of felts the mandate-binding hash occupies (`MIDEN_MANDATE_BINDING_FELT_COUNT`). */
const MIDEN_MANDATE_BINDING_FELT_COUNT = BINDING_FELT_BYTE_WIDTHS.length;

/**
 * Inverse of the SDK's `encodeBindingHashToFelts`: unpack big-endian fixed-width
 * felts back into the 32-byte hash. Extra felts (word padding) beyond the fixed
 * count are ignored, matching how the Miden SDK pads attachment words. Throws on
 * a felt out of range for its width — the caller treats that as "not bound".
 */
function decodeFeltsToBindingHash(felts: bigint[]): string {
  if (felts.length < MIDEN_MANDATE_BINDING_FELT_COUNT) {
    throw new Error(`expected at least ${MIDEN_MANDATE_BINDING_FELT_COUNT} felts, got ${felts.length}`);
  }
  let hex = '';
  BINDING_FELT_BYTE_WIDTHS.forEach((width, i) => {
    const felt = felts[i];
    if (felt === undefined || felt < 0n || felt >= 1n << BigInt(width * 8)) {
      throw new Error(`felt[${i}] out of range for a ${width}-byte chunk`);
    }
    hex += felt.toString(16).padStart(width * 2, '0');
  });
  return `0x${hex}`;
}

function allocationIdentity(body: unknown): { owner: string; nonce: string; destinationChainId: number } | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const compact: unknown = Reflect.get(body, 'compact');
  if (!compact || typeof compact !== 'object') return undefined;
  const owner: unknown = Reflect.get(compact, 'sponsor');
  const nonce: unknown = Reflect.get(compact, 'nonce');
  const mandate: unknown = Reflect.get(compact, 'mandate');
  if (typeof owner !== 'string' || typeof nonce !== 'string' || !mandate || typeof mandate !== 'object') {
    return undefined;
  }
  const destination: unknown = Reflect.get(mandate, 'destinationChainId');
  if (typeof destination !== 'string' || !/^\d+$/.test(destination)) return undefined;
  const destinationChainId = Number(destination);
  if (!Number.isSafeInteger(destinationChainId)) return undefined;
  return { owner, nonce, destinationChainId };
}

/** The base-unit amount a quote request's compact spends (`compact.mandate.tokenInAmount`). */
function compactInputAmount(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const compact: unknown = Reflect.get(body, 'compact');
  if (!compact || typeof compact !== 'object') return undefined;
  const mandate: unknown = Reflect.get(compact, 'mandate');
  if (!mandate || typeof mandate !== 'object') return undefined;
  const amount: unknown = Reflect.get(mandate, 'tokenInAmount');
  return typeof amount === 'string' && /^[1-9]\d*$/.test(amount) ? amount : undefined;
}

const intentKey = (owner: string, nonce: string) => `${owner.toLowerCase()}:${nonce}`;

export interface AsyncRelayModeOptions {
  readonly pendingPolls?: number;
  readonly terminal?: { readonly status: number; readonly body: unknown };
}

interface AsyncRelayJob {
  readonly defaultBody: unknown;
  remainingPendingPolls: number;
  readonly terminal?: { readonly status: number; readonly body: unknown };
  isGateReleased?: () => boolean;
  releaseGate?: () => void;
}

export class FakeEpochAllocator {
  private server?: Server;
  private relayGate?: { accept: () => void; released: Promise<void>; release: () => void; isReleased: () => boolean };
  private asyncRelayMode: AsyncRelayModeOptions | null = null;
  private asyncRelayJobs = new Map<string, AsyncRelayJob>();
  private asyncRelaySeq = 0;
  private suggestedNonces?: string[];
  private allocationOutcomes = new Map<string, AllocationOutcome>();
  private intentStatuses = new Map<string, readonly AllocatorIntentLeg[]>();
  private acceptedAllocations = new Map<string, { requestJson: string; destinationChainId: number }>();
  /** Withdraw / Miden leg — the delivered bridged-note id, once programmed. */
  private midenNoteId: string | null = null;
  /** Deposit / Sepolia leg — the lending-fill status, once programmed. */
  private earnDepositStatus: EarnDepositStatus | null = null;
  /** Allocator Miden collateral recipient account id. */
  private midenRecipient: string = DEFAULT_MIDEN_RECIPIENT;
  /** Nonce echoed back from POST /relay-execute (the gasless withdraw submit). */
  private withdrawNonce: string = 'earn-withdraw-nonce-1';
  /** When set, POST /compact validates the note's mandate-binding attachment. */
  private noteInspector: NoteAttachmentInspector | null = null;
  /** Every request served, for assertions. */
  readonly requests: AllocatorRequestLog[] = [];

  constructor(private readonly port: number = 8548) {}

  get baseUrl(): string {
    const address = this.server?.address();
    const port = address && typeof address === 'object' ? address.port : this.port;
    return `http://127.0.0.1:${port}`;
  }

  /**
   * Program the delivered note id the /intentStatus poll reports on the Miden
   * (withdraw destination) leg. Setting it makes the withdraw poll resolve `done`
   * and lets the wallet's note-id reconcile complete.
   */
  setMidenNoteId(noteId: string, intent?: { owner: string; nonce: string }): void {
    if (intent) {
      this.setIntentStatus(intent.owner, intent.nonce, [
        {
          status: 'success',
          chainId: MIDEN_DESTINATION_CHAIN_ID,
          transactionHash: '',
          midenNoteId: noteId
        }
      ]);
      return;
    }
    this.midenNoteId = noteId;
  }

  parkRelayResponse(): { accepted: Promise<void>; release: () => void } {
    if (this.relayGate) throw new Error('A relay response gate is already installed');
    let accept = () => {};
    let releasePromise = () => {};
    let releasedFlag = false;
    const accepted = new Promise<void>(resolve => {
      accept = resolve;
    });
    const released = new Promise<void>(resolve => {
      releasePromise = resolve;
    });
    const release = () => {
      releasedFlag = true;
      releasePromise();
    };
    this.relayGate = { accept, released, release, isReleased: () => releasedFlag };
    return { accepted, release };
  }

  /** Enable or clear async 202 + GET /relay-status/:intentNonce mode on relay endpoints. */
  setAsyncRelayMode(options: AsyncRelayModeOptions | null): void {
    this.asyncRelayMode = options ? { ...options } : null;
  }

  private resolveAsyncIntentNonce(body: unknown): string {
    const rawKey = body && typeof body === 'object' ? Reflect.get(body, 'idempotencyKey') : undefined;
    return typeof rawKey === 'string' && rawKey.length > 0 ? rawKey : `relay-async-${++this.asyncRelaySeq}`;
  }

  setSuggestedNonces(nonces: readonly string[]): void {
    this.suggestedNonces = [...nonces];
  }

  setAllocationOutcome(owner: string, nonce: string, outcome: AllocationOutcome): void {
    this.allocationOutcomes.set(intentKey(owner, nonce), outcome);
  }

  setIntentStatus(owner: string, nonce: string, legs: readonly AllocatorIntentLeg[]): void {
    this.intentStatuses.set(
      intentKey(owner, nonce),
      legs.map(leg => ({ ...leg }))
    );
  }

  /**
   * Program the lending-fill status the /intentStatus poll reports on the Sepolia
   * (deposit destination) leg. Setting it (default `'completed'`) makes the
   * deposit poll resolve `done` (`resolveEarnIntentOutcome` gates on chainId
   * 11155111 with a status in {completed,finalized,success,filled,settled}).
   */
  setEarnDepositOutcome(status: EarnDepositStatus = 'completed'): void {
    this.earnDepositStatus = status;
  }

  /** Program the allocator Miden collateral recipient (GET /miden-recipient). */
  setMidenRecipient(recipient: string): void {
    this.midenRecipient = recipient;
  }

  /** Program the nonce POST /relay-execute echoes back for the gasless withdraw. */
  setWithdrawNonce(nonce: string): void {
    this.withdrawNonce = nonce;
  }

  /**
   * Enable smallocator PR #38 note↔mandate binding validation on POST /compact.
   * With an inspector wired, the fake fetches the submitted note's attachment
   * felts, recomputes the mandate's binding hash with the REAL Epoch SDK
   * helpers, and rejects (400, the production error string) any collateral note
   * that is missing, attachment-less, or bound to a different mandate — so a
   * wallet regression in the binding attachment fails the e2e instead of
   * passing silently against a blind ack.
   */
  setNoteInspector(inspector: NoteAttachmentInspector): void {
    this.noteInspector = inspector;
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.port, '127.0.0.1', () => resolve());
    });
  }

  async stop(): Promise<void> {
    this.relayGate?.release();
    this.relayGate = undefined;
    for (const job of this.asyncRelayJobs.values()) {
      job.releaseGate?.();
    }
    this.asyncRelayJobs.clear();
    this.asyncRelayMode = null;
    if (!this.server) return;
    await new Promise<void>(resolve => this.server!.close(() => resolve()));
    this.server = undefined;
  }

  private cors(res: ServerResponse): void {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }

  private send(res: ServerResponse, status: number, body: unknown): void {
    this.cors(res);
    res.setHeader('Content-Type', 'application/json');
    res.statusCode = status;
    res.end(JSON.stringify(body));
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const method = req.method ?? 'GET';
    const path = (req.url ?? '').split('?')[0] ?? '';

    if (method === 'OPTIONS') {
      this.cors(res);
      res.statusCode = 204;
      res.end();
      return;
    }

    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
    });
    req.on('end', () => {
      let body: unknown;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        body = raw;
      }
      this.requests.push({ method, path, body, receivedAt: Date.now() });

      // ── Deposit path ────────────────────────────────────────────────────────

      // GET /suggested-nonce/{chainId}/{address}
      if (method === 'GET' && path.startsWith('/suggested-nonce/')) {
        const nonce = this.suggestedNonces ? this.suggestedNonces.shift() : '1';
        if (nonce === undefined) {
          this.send(res, 500, { success: false, error: 'suggested nonce sequence exhausted' });
          return;
        }
        this.send(res, 200, { success: true, nonce });
        return;
      }

      // POST /checkIfDepositNeeded — resourceLockRequired:true routes the on-chain
      // deposit branch; tokenIn/tokenInDecimals present so no path-parsing runs.
      // Every Chrome suite quotes forward, so tokenIn is the posted input amount in
      // base units, as the live allocator answers and the withdrawal review checks.
      if (method === 'POST' && path === '/checkIfDepositNeeded') {
        const tokenIn = compactInputAmount(body);
        if (tokenIn === undefined) {
          this.send(res, 400, { success: false, error: 'a forward quote needs a positive compact input amount' });
          return;
        }
        this.send(res, 200, {
          success: true,
          resourceLockRequired: true,
          transactions: [],
          path: [],
          tokenIn,
          tokenOut: '1000000',
          tokenInDecimals: 18,
          tokenInSymbol: 'USDC'
        });
        return;
      }

      // GET /miden-recipient — allocator collateral config. Field names match what
      // the SDK's `getMidenCollateralConfig` reads: `midenP2IDRecipientAccountId`
      // (required — throws if absent) and `midenMinReclaimBlocks` (optional).
      if (method === 'GET' && path === '/miden-recipient') {
        this.send(res, 200, allocatorRecipientResponse(this.midenRecipient));
        return;
      }

      // POST /compact — allocation ack (the wallet reads nothing meaningful off
      // this). With a note inspector wired, first replays smallocator PR #38's
      // note↔mandate binding validation and 400s like the real allocator.
      if (method === 'POST' && path === '/compact') {
        this.validateCompact(body)
          .then(rejection => {
            if (rejection) {
              this.send(res, 400, { success: false, error: rejection });
              return;
            }
            const identity = allocationIdentity(body);
            if (identity) {
              const key = intentKey(identity.owner, identity.nonce);
              const requestJson = JSON.stringify(body);
              const accepted = this.acceptedAllocations.get(key);
              if (accepted && accepted.requestJson !== requestJson) {
                this.send(res, 400, { success: false, error: 'allocation payload changed for an accepted identity' });
                return;
              }
              const outcome = this.allocationOutcomes.get(key) ?? 'accept';
              if (outcome === 'reject') {
                this.send(res, 503, { success: false, error: 'allocation temporarily unavailable' });
                return;
              }
              this.acceptedAllocations.set(key, { requestJson, destinationChainId: identity.destinationChainId });
              if (outcome === 'accept-response-loss') {
                this.send(res, 503, { success: false, error: 'allocation response unavailable after acceptance' });
                return;
              }
            }
            this.send(res, 200, { hash: '0x00', signature: '0x00', digest: '0x00', nonce: identity?.nonce ?? '1' });
          })
          .catch((err: unknown) => {
            this.send(res, 500, { success: false, error: `compact validation crashed: ${String(err)}` });
          });
        return;
      }

      // GET /intentStatus/{address}/{nonce} — returns the array of whichever legs
      // are programmed. Deposit gates 'done' on the Sepolia leg (11155111); withdraw
      // gates on the Miden leg (999999999) and reads `midenNoteId`. Returns [] until
      // at least one leg is programmed (pending), both entries if both are set.
      if (method === 'GET' && path.startsWith('/intentStatus/')) {
        const [, , owner, nonce] = path.split('/');
        const key = intentKey(decodeURIComponent(owner ?? ''), decodeURIComponent(nonce ?? ''));
        const programmed = this.intentStatuses.get(key);
        if (programmed) {
          this.send(res, 200, programmed);
          return;
        }
        const accepted = this.acceptedAllocations.get(key);
        const legs: AllocatorIntentLeg[] = [];
        if (this.earnDepositStatus && (!accepted || accepted.destinationChainId === SEPOLIA_CHAIN_ID)) {
          legs.push({
            status: this.earnDepositStatus,
            chainId: SEPOLIA_CHAIN_ID,
            transactionHash: '0x00'
          });
        }
        if (this.midenNoteId && (!accepted || accepted.destinationChainId === MIDEN_DESTINATION_CHAIN_ID)) {
          legs.push({
            status: 'success',
            chainId: MIDEN_DESTINATION_CHAIN_ID,
            transactionHash: '',
            midenNoteId: this.midenNoteId
          });
        }
        if (!legs.length && accepted) {
          legs.push({ status: 'pending', chainId: accepted.destinationChainId, transactionHash: '' });
        }
        this.send(res, 200, legs);
        return;
      }

      // ── Withdraw (gasless) path ───────────────────────────────────────────────
      // CAVEAT (see API-reference notes): the SDK's is7702Capable / needsSetup are
      // NOT derived from this endpoint. `getWalletGaslessStatus` computes them from
      // the walletClient + ON-CHAIN delegation state (readDelegationState / getCode).
      // /gasless-status only supplies `relayerAddress` (relay signer). We return
      // generous flags too in case a future SDK reads them, but the 7702 gating is
      // controlled by the EVM double / walletClient, not here.

      if (method === 'GET' && path === '/gasless-status') {
        this.send(res, 200, {
          ok: true,
          relayerAddress: RELAYER_ADDRESS,
          is7702Capable: true,
          needsSetup: false,
          gaslessEnabled: true,
          supported: true
        });
        return;
      }

      if (method === 'GET' && path === '/health') {
        this.send(res, 200, allocatorHealthResponse());
        return;
      }

      // GET /relay-status/:intentNonce - async relay job polling when async mode is enabled.
      if (method === 'GET' && path.startsWith('/relay-status/')) {
        const intentNonce = decodeURIComponent(path.slice('/relay-status/'.length));
        const job = this.asyncRelayJobs.get(intentNonce);
        if (!job) {
          this.send(res, 404, { success: false, error: `unknown relay intentNonce ${intentNonce}` });
          return;
        }
        if (job.isGateReleased && !job.isGateReleased()) {
          this.send(res, 202, { intentNonce, status: 'pending' });
          return;
        }
        if (job.remainingPendingPolls > 0) {
          job.remainingPendingPolls -= 1;
          this.send(res, 202, { intentNonce, status: 'pending' });
          return;
        }
        if (job.terminal) {
          this.send(res, job.terminal.status, job.terminal.body);
          return;
        }
        this.send(res, 200, job.defaultBody);
        return;
      }

      // POST /relay-enable-delegation — 7702 delegation enablement ack.
      if (method === 'POST' && path === '/relay-enable-delegation') {
        if (this.asyncRelayMode) {
          const intentNonce = this.resolveAsyncIntentNonce(body);
          this.asyncRelayJobs.set(intentNonce, {
            defaultBody: { ok: true, txHash: `0x${'11'.repeat(32)}` },
            remainingPendingPolls: this.asyncRelayMode.pendingPolls ?? 0,
            terminal: this.asyncRelayMode.terminal
          });
          this.send(res, 202, { intentNonce });
          return;
        }
        this.send(res, 200, { ok: true });
        return;
      }

      // POST /relay-execute — the gasless withdraw submit. The SDK's
      // gaslessWithdrawViaRelay throws "Gasless withdraw relay failed" unless
      // `result.success === true`, and reads `result.txHash` (zeroHash fallback).
      // `ok`/`nonce` are ignored by the current SDK; `nonce` kept for older SDKs +
      // setWithdrawNonce.
      if (method === 'POST' && path === '/relay-execute') {
        if (this.asyncRelayMode) {
          const intentNonce = this.resolveAsyncIntentNonce(body);
          const job: AsyncRelayJob = {
            defaultBody: {
              success: true,
              txHash: `0x${'11'.repeat(32)}`,
              ok: true,
              nonce: this.withdrawNonce
            },
            remainingPendingPolls: this.asyncRelayMode.pendingPolls ?? 0,
            terminal: this.asyncRelayMode.terminal
          };
          if (this.relayGate) {
            const gate = this.relayGate;
            this.relayGate = undefined;
            gate.accept();
            job.isGateReleased = gate.isReleased;
            job.releaseGate = gate.release;
          }
          this.asyncRelayJobs.set(intentNonce, job);
          this.send(res, 202, { intentNonce });
          return;
        }
        const reply = () => {
          if (!res.destroyed)
            this.send(res, 200, {
              success: true,
              txHash: `0x${'11'.repeat(32)}`,
              ok: true,
              nonce: this.withdrawNonce
            });
        };
        if (this.relayGate) {
          this.relayGate.accept();
          void this.relayGate.released.then(reply);
        } else reply();
        return;
      }

      this.send(res, 404, { success: false, error: `unhandled ${method} ${path}` });
    });
  }

  /**
   * smallocator PR #38 stand-in: validate that the Miden collateral note named
   * by the mandate is bound to THIS mandate. Returns the rejection message
   * (production error strings) or `null` to accept. A no-op — like the old
   * blind ack — when no inspector is wired or the request carries no Miden
   * collateral (EVM-collateral intents have no `midenNoteId`).
   *
   * The expected hash is computed by the REAL `@epoch-protocol/epoch-commons-sdk`
   * `getSimpleWitnessHash` — the exact code the wallet's intents SDK delegates to
   * when minting the felts — with `midenNoteId` neutralized to `""` identically
   * on both sides (the note id derives from the attachment, so it can't be
   * committed). Felt unpacking is the local port above (the intents SDK's
   * compiled ESM can't be loaded by plain Node); word-padding felts past the
   * fixed binding count are ignored.
   */
  private async validateCompact(body: unknown): Promise<string | null> {
    if (!this.noteInspector) return null;
    const request = (body ?? {}) as CompactRequestBody;
    const mandate = request.compact?.mandate;
    const witnessTypeString = request.witnessTypeString;
    const noteId = mandate?.midenNoteId;
    if (!mandate || !noteId) return null;
    if (!witnessTypeString) return 'compact request is missing witnessTypeString';

    const felts = await this.noteInspector(noteId);
    if (felts === null) {
      return `Miden collateral note not found on-chain (${noteId})`;
    }

    const { getSimpleWitnessHash } = await import('@epoch-protocol/epoch-commons-sdk');

    const recipient = typeof mandate.recipient === 'string' ? mandate.recipient : 'unknown';
    if (felts.length < MIDEN_MANDATE_BINDING_FELT_COUNT) {
      return `Miden note is not bound to the intent mandate (recipient ${recipient})`;
    }

    // `getSimpleWitnessHash` THROWS when the mandate lacks a field the
    // witnessTypeString names. Unwrapped, that escapes to the request handler
    // and answers 500 "compact validation crashed" — which reads as a broken
    // harness rather than the malformed request it is, and is not what the real
    // allocator does. Report it as a rejection with the offending reason.
    let expected: string;
    try {
      expected = getSimpleWitnessHash({ ...mandate, midenNoteId: '' }, witnessTypeString);
    } catch (err) {
      return `compact mandate does not satisfy witnessTypeString: ${err instanceof Error ? err.message : String(err)}`;
    }
    let actual: string;
    try {
      actual = decodeFeltsToBindingHash(felts.map(f => BigInt(f)));
    } catch {
      return `Miden note is not bound to the intent mandate (recipient ${recipient})`;
    }
    if (actual.toLowerCase() !== expected.toLowerCase()) {
      return `Miden note is not bound to the intent mandate (recipient ${recipient})`;
    }
    return null;
  }
}
