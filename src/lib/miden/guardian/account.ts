import { Account, AuthSecretKey, MidenClient } from '@miden-sdk/miden-sdk/lazy';
import { GuardianHttpClient, type Signer } from '@openzeppelin/guardian-client';
import { AccountInspector, EcdsaSigner, MultisigClient } from '@openzeppelin/miden-multisig-client';
import { Buffer } from 'buffer';

import { syncAndRecordFeeFaucet } from 'lib/miden/sdk/sync-and-record-fee-faucet';
import { monotonicNowMs } from 'lib/miden/sync-backoff';
import {
  getEffectiveDefaultGuardianEndpoint,
  getEffectiveNetworkName,
  getEffectiveRpcUrl
} from 'lib/miden-chain/effective-endpoints';
import { getNetworkGuardians } from 'lib/miden-chain/guardian-registry';
import { isExtension } from 'lib/platform';
import * as secureHotKey from 'lib/secure-hot-key';
import { commitmentFromPublicKeyHex, sameCommitment } from 'lib/secure-hot-key/commitment';
import { sameGuardianEndpoint } from 'lib/settings/helpers';
import { u8ToB64 } from 'lib/shared/helpers';
import type { GuardianProvider } from 'lib/shared/types';

import { deriveGuardianAccountSeed, guardianAccountConfig } from './account-recipe';
import { configureGuardianAccount, type GuardianRegistration } from './configure';
import { GuardianProbeTimeoutError, isGuardianAccountAlreadyRegistered, withTimeout } from './discover';
import { isGuardianKeyCommitment } from './key-commitment';
import { withGuardianProbe } from './native-http';
import { guardianRegisterBackoffMs, withGuardianRateLimitRetry } from './serialize';
import { walletSignerScheme } from './signer';
import type { AssertLive } from '../sdk/miden-client-interface';
import { rethrowTrapOrKill } from '../sdk/sdk-error-code';
import { isWasmClientPoisonedError } from '../sdk/wasm-client-poison';

export { GUARDIAN_ACCOUNT_SEED_DOMAIN, deriveGuardianAccountSeed } from './account-recipe';

/**
 * Resolve the guardian operator endpoint for a Guardian account: its own
 * `guardianEndpoint` (set at create/recovery time and on switch-guardian), so
 * accounts on different operators don't collide, else the effective network's
 * default guardian.
 */
export function resolveGuardianEndpoint(account: { guardianEndpoint?: string }): string {
  return account.guardianEndpoint || getEffectiveDefaultGuardianEndpoint();
}

/**
 * The guardian pointer this account actually CHOSE (its own field), with the
 * network default deliberately excluded, so an account with no pointer answers
 * `undefined` rather than a guess.
 *
 * Callers that merely need somewhere to talk to want the default
 * (`resolveGuardianEndpoint`). Callers about to make an ACCUSATION or a WRITE
 * must not have it: the drift reconciler treats a denial from the default as no
 * evidence, and the missing-registration self-heal POSTs this device's
 * serialized private account state as an operator's authoritative
 * `initialState`, which must never go to an endpoint the wallet guessed rather
 * than one the account named.
 */
export function resolveChosenGuardianEndpoint(account: { guardianEndpoint?: string }): string | undefined {
  return account.guardianEndpoint || undefined;
}

/**
 * Adopt a guardian-served account snapshot locally, refusing any write that
 * would move the account's state BACKWARDS.
 *
 * Guardian snapshots are not ordered, and one recovery adopts the same account
 * more than once: `recoverGuardianAccountsBySeed` matches an account at more
 * than one HD index and inserted each match with `overwrite: true`, so whichever
 * snapshot arrived last won. That is fine while the snapshots agree (both at the
 * account's current nonce, the common case) and silently corrupting when they
 * don't: a creation-time snapshot (nonce 0) landing last leaves the account
 * locally UNCOMMITTED, so the next hot-key rotation is built as an account
 * CREATION and the node rejects it —
 *
 *   initial account commitment 0x0000…0000 does not match the current
 *   commitment 0x41978d… for account 0x2cb3bb1e…
 *
 * — which is the intermittent `guardian-recovery` failure seen on main. Ordering
 * decides the outcome, hence a flake rather than a hard break.
 *
 * Nonce is the ordering key because it increments once per committed
 * state-changing transaction, so a lower nonce is by definition a staler view of
 * the same account. Equal nonces still overwrite: same committed state, and the
 * incoming snapshot may carry detail the stored record lacks.
 *
 * Monotonic account state is already an invariant one layer down — the client's
 * own store rejects the mirror image of this write with "replace_account_header:
 * new nonce 1 is less than old nonce 2" (observed in the same failing run, on a
 * second account). This upholds it before the write instead of discovering it
 * afterwards, and it belongs on the wallet side because the guardian is an
 * untrusted remote: `importAccountFromGuardian` already refuses a snapshot whose
 * account ID doesn't match, for the same reason.
 *
 * Callers MUST already hold the WASM client lock — this issues client calls and
 * does not acquire it, so acquiring here would deadlock the existing
 * `withWasmClientLock` scopes both call sites run inside.
 */
export async function insertGuardianAccountMonotonically(client: MidenClient, account: Account): Promise<void> {
  const accountId = account.id();
  const incomingNonce = account.nonce().asInt();
  const stored = await client.accounts.get(accountId);

  if (stored && incomingNonce < stored.nonce().asInt()) {
    console.warn(
      `[guardian] ignoring stale account snapshot for ${accountId.toString()}: ` +
        `guardian served nonce ${incomingNonce}, local state is at nonce ${stored.nonce().asInt()}`
    );
    return;
  }

  await client.accounts.insert({ account, overwrite: true });
}

/**
 * Material the wallet must persist after a Guardian account is created.
 * Hot is held outside the SDK keystore (secure-hot-key facade); cold lives
 * inside the SDK keystore *and* is mirrored to a separate vault entry so
 * role-aware signWord (Phase 3) can route by storage entity.
 */
export interface CreatedGuardianKeys {
  hotPublicKey: string; // serialize().slice(1) hex
  coldPublicKey: string; // serialize().slice(1) hex
  hotCiphertext: string; // opaque blob from the secure-hot-key facade
  coldSecretKeyHex: string; // serialized AuthSecretKey hex (for cold-mirror storage)
}

/**
 * The guardian's key for a new account and what's left of its rate-limit
 * budget for registration to spend.
 */
export interface GuardianCreateKey {
  guardianEndpoint: string; // the resolved operator endpoint this key and the account are for
  guardianCommitment: string; // the operator's guardian key commitment
  // Optional because the wire response is (`PubkeyResponse.pubkey?`); `client.create`
  // accepts an absent key, so an absent one is passed through (`MultisigConfig.guardianPublicKey?`).
  guardianPubkey?: string;
  // What this fetch's own waits left of the budget, not a deadline fixed at its start:
  // the wait for the WASM lock and the account build that follow are not guardian
  // waits, and must not be charged against the 429 budget (#1207).
  rateLimitBudgetLeftMs: number;
}

/**
 * A created account's guardian registration, run after the WASM hold ends
 * (#1207). `registration` holds the account id, the state `client.create`
 * returned and its `[hot, cold]` commitments, all read under the hold, so
 * registering needs no client call. `signer` is the standalone cold key the
 * build signed with. `rateLimitBudgetLeftMs` carries forward phase 1's unspent
 * budget (see `GuardianCreateKey`); registration starts its own deadline from it.
 *
 * Holds no `Multisig` on purpose: from multisig-client 0.19 `registerOnGuardian`
 * reads the WASM client store first, which outside the hold is the unmutexed
 * call the lock exists to prevent.
 */
export interface PendingGuardianRegistration {
  guardianEndpoint: string;
  signer: Signer;
  registration: GuardianRegistration;
  rateLimitBudgetLeftMs: number;
}

export interface CreatedGuardianAccount {
  account: Account;
  keys: CreatedGuardianKeys;
  // The guardian operator endpoint this account was registered with — persisted
  // onto the WalletAccount so runtime reads resolve per-account, not globally.
  guardianEndpoint: string;
  registration: PendingGuardianRegistration;
}

/**
 * Both readers below go through `AccountInspector` rather than reading storage
 * slots by name. The wallet used to re-declare the slot names locally, which
 * broke silently when the component moved namespace in multisig-client 0.17
 * (`openzeppelin::multisig::signer_public_keys` →
 * `miden::standards::auth::multisig::approver_public_keys`): every read
 * returned nothing, so a freshly-created Guardian account looked like it had no
 * signers and every proposal failed with "No signer commitment found in account
 * storage". The names are deliberately not exported by the package for exactly
 * this reason — the inspector is the supported, layout-insulated accessor, and
 * it reads by signer index, so it also keeps the by-key (not by-SMT-order)
 * semantics the previous code was careful to preserve.
 */
const stripHexPrefix = (hex: string): string => (hex.startsWith('0x') ? hex.slice(2) : hex);

/** An absent map entry reads back as the empty word (all zeros) in some SDK builds. */
const isEmptyWordHex = (unprefixed: string): boolean => /^0*$/.test(unprefixed);

/**
 * Read a signer's commitment from a Guardian account by POSITION: index 0, or
 * with `getCold` index 1 (`[hot, cold]`, the order `createGuardianAccount`
 * registers them in).
 *
 * The slot order is only a creation convention. It breaks after a membership
 * change: a device that adds a hot key appends it at the end, and a removal
 * re-packs the slots. Use this function only as a fallback for a caller that
 * holds no public key. A caller that knows a public key must use
 * `findOwnSignerCommitment`, which checks membership.
 */
export async function getSignerDetailsFromAccount(account: Account, getCold = false): Promise<{ commitment: string }> {
  const noSigner = new Error('No signer commitment found in account storage');

  // The inspector throws when the account isn't a guarded multisig or any
  // signer entry is unreadable; both mean the same thing to callers here.
  let commitments: string[];
  try {
    commitments = AccountInspector.getSignerPublicKeyCommitments(account);
  } catch (error) {
    rethrowTrapOrKill(error);
    throw noSigner;
  }

  const raw = getCold ? commitments[1] : commitments[0];
  if (raw === undefined) throw noSigner;

  const commitment = stripHexPrefix(raw);
  if (isEmptyWordHex(commitment)) throw noSigner;

  return { commitment };
}

/** The account's signer commitments in storage order, else undefined when they cannot be read. A trap or a kill leaves as itself. */
function readSignerCommitments(account: Account): string[] | undefined {
  try {
    return AccountInspector.getSignerPublicKeyCommitments(account).map(String);
  } catch (error) {
    rethrowTrapOrKill(error);
    return undefined;
  }
}

/**
 * Every signer commitment the account holds on chain, in storage order, or none
 * when they cannot be read. A WebAssembly trap or a pipeline kill is not "cannot
 * be read": it leaves as itself, so the lock around the caller retires the client.
 */
export function getSignerCommitmentsFromAccount(account: Account): string[] {
  return readSignerCommitments(account) ?? [];
}

/**
 * The on-chain signer commitment that the given public key commits to, as the
 * account stores it (hex), else undefined.
 *
 * This checks MEMBERSHIP, not position: the signer set can hold more than one
 * hot key (`[hot_dev1, cold, hot_dev2, ...]`), and a membership change moves
 * slots. A device identifies its own signer only with this function. A key that
 * does not decode, or an account whose signers cannot be read, gives undefined.
 */
export async function findOwnSignerCommitment(account: Account, publicKeyHex: string): Promise<string | undefined> {
  const onChain = getSignerCommitmentsFromAccount(account);
  if (onChain.length === 0) return undefined;
  let own: string;
  try {
    own =
      walletSignerScheme(publicKeyHex) === 'falcon'
        ? await commitmentFromPublicKeyHex(publicKeyHex, 'falcon')
        : await commitmentFromPublicKeyHex(publicKeyHex);
  } catch (error) {
    rethrowTrapOrKill(error);
    return undefined;
  }
  return onChain.find(commitment => !isEmptyWordHex(stripHexPrefix(commitment)) && sameCommitment(commitment, own));
}

/**
 * True when the account's signer set holds the given commitment, in any slot.
 * Throws when the set cannot be read: that is not "not a member", and a caller
 * that answered it as one would tell the user a key or phrase is wrong.
 */
export function hasSignerCommitment(account: Account, commitmentHex: string): boolean {
  const onChain = readSignerCommitments(account);
  if (onChain === undefined) throw new Error('The account signer set cannot be read');
  return onChain.some(commitment => sameCommitment(commitment, commitmentHex));
}

/**
 * Read the on-chain guardian operator key commitment — a SEPARATE storage slot
 * from the multisig signer keys read by `getSignerDetailsFromAccount`.
 * Returns unprefixed hex, or undefined if absent / the empty (all-zero) word.
 * WASM traps and pipeline kills are rethrown rather than hidden as `undefined`.
 *
 * The type check is not redundant with the `catch`. The declared return type is
 * the library's promise, not a guarantee; a slot read that yields no string
 * returns rather than throwing, and `stripHexPrefix` would then call `.startsWith`
 * on it and throw a bare TypeError PAST the catch — out of a function whose whole
 * contract is `string | undefined`. Callers act on that undefined (refusing a
 * registration, skipping a drift verdict), so it has to be produced rather than
 * escaped.
 */
export function getGuardianCommitmentFromAccount(account: Account): string | undefined {
  let raw: unknown;
  try {
    raw = AccountInspector.getGuardianPublicKeyCommitment(account);
  } catch (error) {
    rethrowTrapOrKill(error);
    return undefined;
  }
  if (typeof raw !== 'string') return undefined;
  const unprefixed = stripHexPrefix(raw);
  return isEmptyWordHex(unprefixed) ? undefined : unprefixed;
}

/**
 * Validate a guardian key commitment that came off the WIRE (`GET /pubkey`),
 * returning it 0x-prefixed and lowercased.
 *
 * `GuardianHttpClient.getPubkey` returns `(await response.json()).commitment`
 * with no runtime check, so this value is whatever the endpoint chose to send —
 * and the switch-guardian paths feed it to
 * `buildUpdateGuardianTransactionRequest`, which interpolates it into MASM
 * SOURCE (`push.${keyLiteral}` in the SDK's `updateGuardian.ts`) after only
 * `normalizeHexWord`, a lowercase + `padStart(64, '0')` that validates neither
 * the charset nor the length. A commitment longer than 64 characters therefore
 * passes through untouched, newlines included, and the wallet compiles and
 * signs whatever instructions followed it — with BOTH the hot and cold keys,
 * against an account whose script the rotation UI never shows. A non-string
 * (`null`, a number, an object) instead reaches `.startsWith` and throws a bare
 * TypeError from inside the SDK.
 *
 * So this is the trust boundary for the one guardian response that becomes
 * code: exactly one word of hex, nothing else. Every legitimate operator serves
 * a 32-byte word, and the mismatch case is already covered downstream by the
 * on-chain commitment comparison.
 */
export function assertGuardianKeyCommitment(commitment: unknown, endpoint: string): string {
  if (!isGuardianKeyCommitment(commitment)) {
    throw new Error(
      `Guardian endpoint ${endpoint} returned a malformed key commitment; expected a 32-byte hex word (64 hex digits)`
    );
  }
  return `0x${stripHexPrefix(commitment).toLowerCase()}`;
}

const PROVIDER_ID_MAP: Record<string, GuardianProvider> = {
  'open-zeppelin': 'open-zeppelin',
  gateway: 'gateway',
  'lambda-class': 'lambda-class'
};

/**
 * Reverse-map an endpoint URL to the provider id of the operator the wallet's
 * configuration names for it on the effective network (`getNetworkGuardians`);
 * 'custom' if the endpoint doesn't match any known provider, or matches one
 * whose id is not a `GuardianProvider`; null if the endpoint itself is null
 * (account has no guardian).
 */
export function guardianProviderFromEndpoint(endpoint: string | null): GuardianProvider | null {
  if (!endpoint) return null;
  // Only the effective network's endpoint identifies a built-in, as in guardianOptionForEndpoint.
  const option = getNetworkGuardians(getEffectiveNetworkName()).find(known =>
    sameGuardianEndpoint(known.endpoint, endpoint)
  );
  return (
    (option && Object.prototype.hasOwnProperty.call(PROVIDER_ID_MAP, option.id)
      ? PROVIDER_ID_MAP[option.id]
      : undefined) ?? 'custom'
  );
}

/**
 * How long a Guardian account creation may spend waiting out guardian 429s,
 * across both of its guardian calls (the key fetch and the registration).
 * Both waits run outside the WASM client lock (#1207); this bounds the
 * onboarding spinner and covers one full per-minute cooldown.
 */
const GUARDIAN_CREATE_RATE_LIMIT_BUDGET_MS = 90_000;

// Bounds each guardian request of a creation: no WASM watchdog covers a request outside the hold,
// and unlock waits behind creation on the accounts queue (#1207).
const GUARDIAN_CREATE_REQUEST_TIMEOUT_MS = 30_000;

// Registration attempts before a timeout fails creation: a timed-out request may land, and a retry tells if it did.
const GUARDIAN_CREATE_REGISTER_ATTEMPTS = 3;

const GUARDIAN_WAIT_KEEPALIVE_ALARM = 'miden-guardian-wait-keepalive';

/**
 * Sleep for a guardian 429 wait, or for the backoff before a timed-out registration
 * is retried. Chrome stops an idle MV3 service worker after ~30 s and a 429 wait can
 * last up to GUARDIAN_CREATE_RATE_LIMIT_BUDGET_MS, so on the extension a repeating
 * alarm keeps the worker alive for the wait, as the transaction processor's does for
 * its loop, and is cleared when the wait ends. The polyfill is loaded only there: it
 * throws at load outside an extension, and this module is in the mobile bundle.
 */
async function sleepKeepingWorkerAlive(ms: number): Promise<void> {
  const browser = isExtension() ? await import('webextension-polyfill').then(m => m.default) : undefined;
  await browser?.alarms.create(GUARDIAN_WAIT_KEEPALIVE_ALARM, { periodInMinutes: 0.4 });
  try {
    await new Promise(resolve => setTimeout(resolve, ms));
  } finally {
    await browser?.alarms.clear(GUARDIAN_WAIT_KEEPALIVE_ALARM);
  }
}

/**
 * The guardian's key for a new account, fetched with no WASM client hold: its 429 waits
 * (#906) must not block the realm's other client work (#1207). Hands on what's left of
 * the rate-limit budget after this fetch's own waits, not a deadline fixed at this call's
 * start, so the wait for the WASM lock and the account build that follow this
 * function are not themselves charged against the registration's budget.
 *
 * @param assertLive - Run after each 429 wait, so a caller whose wallet a lock can retire
 *   refuses there; its refusal leaves here unwrapped, as the poison error leaves
 *   `createGuardianAccount`, so the caller still sees why.
 */
export async function fetchGuardianCreateKey(
  guardianEndpointOverride?: string,
  assertLive: () => void = () => {}
): Promise<GuardianCreateKey> {
  // Onboarding always threads the picked endpoint (stage 1 of #408); with no override, the
  // effective network default.
  const guardianEndpoint = guardianEndpointOverride ?? getEffectiveDefaultGuardianEndpoint();
  const startMs = monotonicNowMs();
  // Set while `assertLive` runs, so its refusal is told apart from a guardian failure.
  let checkingLive = false;
  try {
    // Not yet bound to an account: on mobile its origin routes through native HTTP while
    // its key is read, and for the session only once that key is a Guardian's. An absent
    // `pubkey` passes (see GuardianCreateKey); a commitment that is not a Guardian's is refused.
    const { commitment, pubkey } = await withGuardianProbe(guardianEndpoint, async () => {
      const answer = await withGuardianRateLimitRetry(
        () =>
          withTimeout(
            new GuardianHttpClient(guardianEndpoint).getPubkey('ecdsa'),
            GUARDIAN_CREATE_REQUEST_TIMEOUT_MS,
            'Guardian key fetch'
          ),
        {
          deadlineMs: startMs + GUARDIAN_CREATE_RATE_LIMIT_BUDGET_MS,
          sleepFn: sleepKeepingWorkerAlive,
          afterWait: () => {
            checkingLive = true;
            assertLive();
            checkingLive = false;
          }
        }
      );
      return { ...answer, commitment: assertGuardianKeyCommitment(answer.commitment, guardianEndpoint) };
    });
    const rateLimitBudgetLeftMs = GUARDIAN_CREATE_RATE_LIMIT_BUDGET_MS - (monotonicNowMs() - startMs);
    return { guardianEndpoint, guardianCommitment: commitment, guardianPubkey: pubkey, rateLimitBudgetLeftMs };
  } catch (e) {
    if (checkingLive) throw e;
    console.error('Error creating Guardian account:', e);
    throw new Error('Failed to create Guardian account', { cause: e });
  }
}

/**
 * Create a 3-key Guardian account: a random hot ECDSA key (held outside the
 * WASM keystore, behind the secure-hot-key facade), an HD-derived cold ECDSA
 * key (held inside the keystore, used for rotation/recovery), and the external
 * guardian co-signer. Default threshold 1 — hot OR cold + guardian satisfies
 * routine operations; cold-only routing for rotation procedures is enforced
 * client-side (see Phase 0 in the migration plan).
 *
 * @param webClient - The Miden WebClient instance.
 * @param createKey - The guardian's key and rate-limit budget, from
 *   `fetchGuardianCreateKey`.
 * @param coldSeed - HD-derived seed for the cold key only; the account's own
 *   seed is derived from it and both other keys (`deriveGuardianAccountSeed`). Random if absent
 *   (only appropriate for tests / non-recoverable flows).
 * @param assertLive - The caller's WASM lock hold re-check. Every WASM call
 *   after a parking await runs it first; an evicted flow is abandoned, not
 *   cancelled, so the poison error it throws leaves here unwrapped.
 *   Registration is the caller's, after the hold (see `registerGuardianAccount`).
 */
export async function createGuardianAccount(
  webClient: MidenClient,
  createKey: GuardianCreateKey,
  coldSeed?: Uint8Array,
  assertLive: AssertLive = () => {}
): Promise<CreatedGuardianAccount> {
  if (!coldSeed) {
    coldSeed = crypto.getRandomValues(new Uint8Array(32));
  }

  try {
    // Re-checked before either key exists, so an evicted flow mints nothing.
    assertLive('before the keys');

    // Cold key — HD-derived, lives in SDK keystore, used for cold-routed flows
    // (rotation, recovery). EcdsaSigner gets the cold AuthSecretKey directly so
    // the create-time deploy proposal is signed by cold; the on-chain account
    // therefore binds to the cold commitment via the deploy signature in
    // addition to the storage-slot binding.
    const coldSk = AuthSecretKey.ecdsaWithRNG(coldSeed);
    const coldPublicKeyObj = coldSk.publicKey();
    const coldCommitmentHex = coldPublicKeyObj.toCommitment().toHex();
    const coldPublicKey = Buffer.from(coldPublicKeyObj.serialize().slice(1)).toString('hex');
    const coldSecretKeyHex = Buffer.from(coldSk.serialize()).toString('hex');

    // Hot key — random, held outside the SDK keystore. On extension/desktop
    // this is the JS fallback (serialized AuthSecretKey hex); on mobile it is
    // wrapped under SE (iOS) or Keystore/StrongBox (Android) inside the native
    // plugin and surfaces here only as opaque ciphertext.
    const hot = await secureHotKey.generateHotKey();
    // Bound to the hot and guardian keys the config carries, so it waits for the hot key.
    const accountSeed = await deriveGuardianAccountSeed(coldSeed, hot.commitmentHex, createKey.guardianCommitment);

    const client = new MultisigClient(webClient, {
      guardianEndpoint: createKey.guardianEndpoint,
      midenRpcEndpoint: getEffectiveRpcUrl()
    });
    assertLive('before the account build');
    // Signs the deploy here and the registration after the hold, a standalone key that needs no client.
    const coldSigner = new EcdsaSigner(coldSk);
    // The account starts with the signers in the order [hot, cold], the order
    // guardianAccountConfig builds it with; /configure receives the same list.
    // Downstream code must not rely on this order: a device that adds a hot key
    // appends it at the end, and a removal re-packs the slots. Find a signer by
    // membership (`findOwnSignerCommitment`), not by its index. A seed recovery
    // rebuilds a not-yet-deployed account from this same config to check it.
    const signerCommitments = [hot.commitmentHex, coldCommitmentHex];
    const multisig = await client.create(
      guardianAccountConfig({
        hotCommitment: hot.commitmentHex,
        coldCommitment: coldCommitmentHex,
        guardianCommitment: createKey.guardianCommitment,
        guardianPublicKey: createKey.guardianPubkey,
        initSeed: accountSeed
      }),
      coldSigner
    );

    // The build parks, so an abandoned flow stops here instead of serializing a state nobody registers.
    assertLive('before the account serialize');
    // What /configure receives, read now: registration runs after the hold ends (#1207).
    const registration: GuardianRegistration = {
      accountIdHex: multisig.account.id().toString(),
      stateBase64: u8ToB64(multisig.account.serialize()),
      signers: signerCommitments.map(commitment => ({ commitment, scheme: 'ecdsa' }))
    };

    assertLive('before the sync');
    await syncAndRecordFeeFaucet(webClient, () => webClient.sync(), assertLive);

    // Cold goes through the standard SDK keystore so the WASM client can sign
    // with it on demand; the existing insertKeyCallback wraps it under the
    // vault key and stores it at accAuthSecretKeyStrgKey(<cold commitment>).
    // Hot is intentionally NOT inserted here — vault.ts persists the
    // returned hot ciphertext separately under its own envelope.
    assertLive('before the cold key insert');
    await webClient.keystore.insert(multisig.account.id(), coldSk);

    console.log('Guardian account created:', multisig.account.id().toString());

    return {
      account: multisig.account,
      keys: {
        hotPublicKey: hot.publicKeyHex,
        coldPublicKey,
        hotCiphertext: hot.ciphertext,
        coldSecretKeyHex
      },
      guardianEndpoint: createKey.guardianEndpoint,
      registration: {
        guardianEndpoint: createKey.guardianEndpoint,
        signer: coldSigner,
        registration,
        rateLimitBudgetLeftMs: createKey.rateLimitBudgetLeftMs
      }
    };
  } catch (e) {
    // The lock's kill classifiers read the poison error's identity; wrapped, an
    // abandoned flow would read as a flat failure.
    if (isWasmClientPoisonedError(e)) throw e;
    console.error('Error creating Guardian account:', e);
    // Preserve the original cause so callers can distinguish guardian-unreachable
    // from node/registration/WASM failures.
    throw new Error('Failed to create Guardian account', { cause: e });
  }
}

/**
 * Registers a created account on its guardian, with no WASM client hold: one `/configure` on a
 * Guardian client of its own, carrying what the build read under the hold, so it makes no client
 * call, signed by the standalone cold key the build used. Its 429 waits get their
 * own deadline, anchored to when this call starts, from what phase 1 left of the creation's
 * budget. A timeout cannot cancel the request, so a timed-out attempt may have landed: it is
 * retried with the same state after the switch paths' backoff, and the guardian's
 * `account_already_exists` counts as success, as on those paths (`registerOnGuardianWithRetry`).
 *
 * A failure leaves what `createGuardianAccount` wrote, the account in the SDK store and the cold
 * key the vault's insert-key sink stored, but no entry in the vault's account list, since the
 * caller registers before its own writes. That is harmless: the cold key is HD-derived and a
 * retry rewrites it.
 */
export async function registerGuardianAccount(pending: PendingGuardianRegistration): Promise<void> {
  try {
    const guardian = new GuardianHttpClient(pending.guardianEndpoint);
    guardian.setSigner(pending.signer);
    // Anchored to now, not to phase 1's own start: the wait for the WASM lock and the
    // account build sit between the two and are not guardian waits (#1207). Every attempt
    // shares it, and a timed-out attempt is retried even past it: it bounds only 429 waits.
    // A timed-out attempt's retry waits `guardianRegisterBackoffMs` first, as the switch
    // paths' retries do, so a slow guardian is not sent a second /configure at once.
    const deadlineMs = monotonicNowMs() + pending.rateLimitBudgetLeftMs;
    for (let attempt = 1; ; attempt++) {
      try {
        await withGuardianRateLimitRetry(
          () =>
            withTimeout(
              configureGuardianAccount(guardian, pending.registration),
              GUARDIAN_CREATE_REQUEST_TIMEOUT_MS,
              'Guardian registration'
            ),
          { deadlineMs, sleepFn: sleepKeepingWorkerAlive }
        );
        return;
      } catch (e) {
        if (isGuardianAccountAlreadyRegistered(e)) {
          console.warn('The guardian already holds this account; registration is a no-op.');
          return;
        }
        if (!(e instanceof GuardianProbeTimeoutError) || attempt >= GUARDIAN_CREATE_REGISTER_ATTEMPTS) throw e;
        console.warn(`Guardian registration timed out (attempt ${attempt}/${GUARDIAN_CREATE_REGISTER_ATTEMPTS})`, e);
        await sleepKeepingWorkerAlive(guardianRegisterBackoffMs(e, attempt));
      }
    }
  } catch (e) {
    console.error('Error creating Guardian account:', e);
    throw new Error('Failed to create Guardian account', { cause: e });
  }
}
