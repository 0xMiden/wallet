import { TelemetryErrorKind } from './types';

// prove, prover, proven, proving, re-prove, proveInWorker. Not approve or approval
// (nor Portuguese aprovar), which put an `a` or `p` before `prov`, and not provide,
// provider or provision, which put neither `e` nor `ing` after it. A character
// class rather than a lookbehind, which older WebKit cannot parse.
const PROVING = /(?:^|[^ap])prov(?:e|ing)/;

// quota, IndexedDB, object store, IDBObjectStore and any word that starts with
// `store`. Not keystore, restore or restored, which put a letter before `store`.
// A character class rather than a lookbehind, as for PROVING.
const STORAGE = /quota|indexeddb|objectstore|(?:^|[^a-z])store/;

// @openzeppelin/miden-multisig-client mentions "local store" in three fixed
// consume_notes messages that report missing note state or unverified/unpinned
// proofs, not browser storage failures (noteAuthentication.js:73,
// consumeNotes.js:62, consumeNotesErrors.js:53). Leave trailing text intact so
// co-occurring storage errors still classify as storage.
const NON_STORAGE_CONSUME_NOTES =
  /consume_notes: note [^\s:]+ could not be authenticated: (?:its inclusion proof was imported but the local store could not verify it against the chain even after a sync|the local store holds no inclusion proof to pin it with)|consume_notes legacy verification: note not found in local store:/g;

// SubmitCrossingUnrecordedError embeds a closed gate-failure code such as
// "(retain_network_changed)" in its message, which would otherwise match
// keyword checks like "network". Strip only that closed parenthetical so
// surrounding error text still classifies normally.
const SUBMIT_CROSSING_REASON = /(could not record its submit crossing) \([a-z_]+\)(, so it stopped before its submit)/g;

/**
 * Map an error to a broad category. The message is inspected but NEVER
 * returned — the return type is a closed union, so no caught text can reach
 * the wire through this function.
 *
 * Its own module so the transaction pipeline can reach it. The pipeline runs
 * inside the service worker on the extension, and `report-flow.ts` — where this
 * used to live — imports the intercom client and through it React, which the
 * worker cannot load.
 *
 * The order is deliberate: `timeout` precedes `network` because a timeout
 * message routinely contains both words, and `validation` comes last because
 * `invalid` appears inside many more specific messages.
 */
export function classifyError(error: unknown): TelemetryErrorKind {
  const rawMessage = messageOf(error);
  if (rawMessage === null) return 'unknown';
  const message = rawMessage.replace(SUBMIT_CROSSING_REASON, '$1$2');

  if (message.includes('timed out') || message.includes('timeout')) return 'timeout';
  if (message.includes('failed to fetch') || message.includes('network')) return 'network';
  if (message.includes('rpc')) return 'rpc';
  if (PROVING.test(message)) return 'proving';
  if (STORAGE.test(message.replace(NON_STORAGE_CONSUME_NOTES, ' '))) return 'storage';
  if (message.includes('password') || message.includes('unauthor') || message.includes('biometric')) return 'auth';
  if (message.includes('invalid') || message.includes('must be') || message.includes('required')) return 'validation';
  return 'unknown';
}

/**
 * The text to classify, lowercased, or `null` when there is nothing to read.
 *
 * A bare `string` is accepted as well as an `Error` because the transaction
 * pipeline stores its failure reason as a string on the row and classifies it
 * later, by which point the `Error` it came from is long gone. Everything else —
 * a thrown object, a number, `undefined` — is `unknown` rather than coerced,
 * since `String(value)` on an arbitrary throw is exactly the kind of free-form
 * text this module exists to keep off the wire.
 */
function messageOf(error: unknown): string | null {
  if (typeof error === 'string') return error.toLowerCase();
  if (error instanceof Error) return error.message.toLowerCase();
  return null;
}
