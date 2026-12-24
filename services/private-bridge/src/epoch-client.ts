// The HTTP calls to Epoch. They send what the Epoch SDK sends for Miden collateral. The SDK itself is too large here.
import { getAddress } from 'viem/utils';

import type { EpochClient, EpochOrder, EpochSettings, OrderSight, QuoteResult, SubmitOrderResult } from './epoch-types';
import { isRecord } from './http';

/** The chain ID that Epoch uses for Miden. */
const MIDEN_CHAIN_ID = 999999999;
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;

/** The real answers have less than 4 KiB. */
const MAX_ANSWER_BYTES = 64 * 1024;
const READ_LIMIT_MS = 10_000;
/** A quote takes 2 to 5 seconds. */
const QUOTE_LIMIT_MS = 30_000;
/** A real submit took up to 13 seconds, because Epoch reads the note before it answers. */
const SUBMIT_LIMIT_MS = 60_000;
/** The largest order lifetime that is taken from `/health`. The present value is 21 minutes. */
const MAX_LIFETIME_S = 24 * 3600;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const MIDEN_ID = /^0x[0-9a-f]{30}$/;
const HASH = /^0x[0-9a-fA-F]{64}$/;
const DECIMAL = /^[0-9]{1,78}$/;

/** The statuses of a refusal. Epoch also sends errors with status 200. */
const REFUSAL_STATUSES: ReadonlySet<unknown> = new Set([200, 400, 422]);
/** The words of an error that can mean: Epoch has this order, or the same order can succeed later. */
const NOT_A_REFUSAL = /nonce|already|duplicate|not.yet/i;

interface Answer {
  readonly status: number;
  readonly value: unknown;
}

/** The part of `/health` that an order needs. */
interface Service {
  readonly arbiter: string;
  readonly lockTag: bigint;
  readonly lifetimeS: number;
}

/** The body as text, or null when it is missing or too large. */
async function readText(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  while (true) {
    const part = await reader.read();
    if (part.done) return text + decoder.decode();
    size += part.value.byteLength;
    if (size > MAX_ANSWER_BYTES) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(part.value, { stream: true });
  }
}

function isInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function addressOf(addresses: unknown): string | null {
  const address = isRecord(addresses) ? addresses[MIDEN_CHAIN_ID] : null;
  return typeof address === 'string' && ADDRESS.test(address) ? address.toLowerCase() : null;
}

/** The lock tag of The Compact: the scope, the reset period, and the allocator ID with its count of leading zeros. */
function lockTagOf(allocator: string, resetPeriod: number, scope: number): bigint {
  const digits = allocator.slice(2);
  const zeros = digits.length - digits.replace(/^0+/, '').length;
  const flag = Math.min(15, Math.max(0, zeros - 3));
  const id = BigInt(`0x${digits.slice(-22)}`);
  return (BigInt(scope) << 95n) | (BigInt(resetPeriod) << 92n) | (BigInt(flag) << 88n) | id;
}

function readService(answer: Answer | null): Service | null {
  if (answer?.status !== 200 || !isRecord(answer.value)) return null;
  const health = answer.value;
  if (health.status !== 'healthy' || health.midenVirtualChainId !== MIDEN_CHAIN_ID) return null;
  const allocator = addressOf(health.allocatorAddresses);
  const arbiter = addressOf(health.arbiterAddresses);
  if (allocator === null || arbiter === null) return null;
  const { compactLockResetPeriod, compactLockScope, compactExpirySeconds, compactExpiryBufferSeconds } = health;
  if (!isInteger(compactLockResetPeriod, 0, 7) || !isInteger(compactLockScope, 0, 1)) return null;
  if (!isInteger(compactExpirySeconds, 1, MAX_LIFETIME_S)) return null;
  if (!isInteger(compactExpiryBufferSeconds, 1, MAX_LIFETIME_S)) return null;
  return {
    arbiter,
    lockTag: lockTagOf(allocator, compactLockResetPeriod, compactLockScope),
    lifetimeS: compactExpirySeconds + compactExpiryBufferSeconds
  };
}

/** The body of `/checkIfDepositNeeded` and `/compact`. `noteId` is empty in a quote. */
function requestBody(order: EpochOrder, service: Service, nonce: string, noteId: string): object {
  const { sponsor, witnessType, mandate } = order;
  return {
    chainId: String(MIDEN_CHAIN_ID),
    compact: {
      arbiter: getAddress(service.arbiter),
      sponsor: getAddress(sponsor),
      nonce,
      expires: String(Math.floor(Date.now() / 1000) + service.lifetimeS),
      // The ID of the lock: the tag, then the token address, which is zero.
      id: String(service.lockTag << 160n),
      lockTag: `0x${service.lockTag.toString(16).padStart(24, '0')}`,
      token: ZERO_ADDRESS,
      amount: mandate.tokenInAmount,
      mandate: {
        ...mandate,
        // The checksum does not change the hash of the mandate.
        tokenOut: getAddress(String(mandate.tokenOut)),
        recipient: getAddress(String(mandate.recipient)),
        midenNoteId: noteId
      }
    },
    witnessTypeString: witnessType,
    // Epoch takes Miden collateral without a signature.
    sponsorSignature: '0x',
    isRegisteredOnchain: false
  };
}

function fromEnd(value: unknown, position: number): unknown {
  return Array.isArray(value) ? value.at(-position) : undefined;
}

/** The amount that Epoch offers. In the path, it is in the last token row, which is before the row of the calldata. */
function offeredOutput(quote: Record<string, unknown>): bigint | null {
  const route: unknown = Array.isArray(quote.path) ? quote.path[0] : undefined;
  const last = fromEnd(fromEnd(fromEnd(route, 1), 2), 1);
  const token = isRecord(last) ? last.token : undefined;
  const amount = quote.tokenOut ?? (isRecord(token) ? token.amount : undefined);
  return typeof amount === 'string' && DECIMAL.test(amount) ? BigInt(amount) : null;
}

function readQuote(answer: Answer | null, minimum: bigint): QuoteResult {
  if (answer?.status !== 200 || !isRecord(answer.value)) return 'unavailable';
  const quote = answer.value;
  // Epoch gives the same answer when the minimum is too high and when no solver runs.
  if (quote.success === false) return quote.code === 'NO_QUOTE_AVAILABLE' ? 'low' : 'unavailable';
  const offered = offeredOutput(quote);
  // Without a resource lock, Epoch wants transactions from the user and not a note.
  if (quote.resourceLockRequired !== true || offered === null) return 'unavailable';
  return offered >= minimum ? 'good' : 'low';
}

/** A nonce starts with the address of its sponsor. */
function readNonce(answer: Answer | null, sponsor: string): string | null {
  if (answer?.status !== 200 || !isRecord(answer.value)) return null;
  const { nonce } = answer.value;
  if (typeof nonce !== 'string' || !HASH.test(nonce) || !nonce.toLowerCase().startsWith(sponsor)) return null;
  return String(BigInt(nonce));
}

/** Any doubt gives `unavailable`: after `taken`, the caller sends the order again with a new nonce. */
function readSight(answer: Answer | null, noteId: string): OrderSight {
  if (answer?.status !== 200 || !Array.isArray(answer.value)) return 'unavailable';
  if (answer.value.length === 0) return 'absent';
  const ids = answer.value.map((row: unknown) => {
    const id = isRecord(row) ? row.midenNoteId : null;
    return typeof id === 'string' && HASH.test(id) ? id.toLowerCase() : null;
  });
  if (ids.includes(noteId.toLowerCase())) return 'present';
  return ids.includes(null) ? 'unavailable' : 'taken';
}

/** True for an error about the order. The body can have its own status, for example 502 in an answer with 200. */
function isRefusal({ status, value }: Answer): boolean {
  if (!isRecord(value) || typeof value.error !== 'string' || value.hash !== undefined) return false;
  if (!REFUSAL_STATUSES.has(status) || !REFUSAL_STATUSES.has(value.status ?? status)) return false;
  return !NOT_A_REFUSAL.test(`${String(value.code)} ${value.error}`);
}

export function makeEpochClient(baseUrl: string, fetcher: typeof fetch = fetch): EpochClient {
  const base = baseUrl.replace(/\/+$/, '');

  /** Null when there is no readable answer. An error can contain the URL and thus the sponsor, so it stops here. */
  async function call(path: string, limitMs: number, body?: object): Promise<Answer | null> {
    try {
      const response = await fetcher(`${base}${path}`, {
        // The Workers runtime refuses `error`. The status of a redirect is not a usable answer.
        redirect: 'manual',
        signal: AbortSignal.timeout(limitMs),
        ...(body && {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        })
      });
      const text = await readText(response);
      return text === null ? null : { status: response.status, value: JSON.parse(text) };
    } catch {
      return null;
    }
  }

  const service = async (): Promise<Service | null> => readService(await call('/health', READ_LIMIT_MS));

  const nonce = async ({ sponsor }: EpochOrder): Promise<string | null> =>
    readNonce(await call(`/suggested-nonce/${MIDEN_CHAIN_ID}/${sponsor}`, READ_LIMIT_MS), sponsor);

  const look = async ({ sponsor }: EpochOrder, noteId: string, used: string): Promise<OrderSight> =>
    readSight(await call(`/intentStatus/${sponsor}/${used}`, READ_LIMIT_MS), noteId);

  return {
    nonce,
    look,

    async settings(): Promise<EpochSettings | null> {
      const answer = await call('/miden-recipient', READ_LIMIT_MS);
      if (answer?.status !== 200 || !isRecord(answer.value)) return null;
      const { midenP2IDRecipientAccountId: allocatorId, midenMinReclaimBlocks: minReclaimBlocks } = answer.value;
      if (typeof allocatorId !== 'string' || !MIDEN_ID.test(allocatorId)) return null;
      return isInteger(minReclaimBlocks, 0, 2 ** 32 - 1) ? { allocatorId, minReclaimBlocks } : null;
    },

    async quote(order: EpochOrder): Promise<QuoteResult> {
      const [current, next] = await Promise.all([service(), nonce(order)]);
      if (current === null || next === null) return 'unavailable';
      const answer = await call('/checkIfDepositNeeded', QUOTE_LIMIT_MS, requestBody(order, current, next, ''));
      return readQuote(answer, BigInt(String(order.mandate.minTokenOut)));
    },

    async submit(order: EpochOrder, noteId: string, used: string): Promise<SubmitOrderResult> {
      const current = await service();
      if (current === null) return 'unknown';
      const answer = await call('/compact', SUBMIT_LIMIT_MS, requestBody(order, current, used, noteId));
      if (answer === null) return 'unknown';
      // The answer does not name the note, and Epoch can store an order and then fail. Thus its records decide.
      switch (await look(order, noteId, used)) {
        case 'present':
          return 'accepted';
        case 'absent':
          return isRefusal(answer) ? 'refused' : 'unknown';
        default:
          return 'unknown';
      }
    }
  };
}
