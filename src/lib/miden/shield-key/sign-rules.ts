import { hexToBytes, zeroAddress, type Address, type Hex } from 'viem';
import { hashAuthorization } from 'viem/utils';

import { batchDigest, isSupportedBatchNonce, type BatchCall } from 'lib/evm-relay/batch';
import type { RelayChainConfig } from 'lib/remote-config/schema';
import { isRecord } from 'lib/update/guards';

import { normalizeShieldOrigin } from './derive';

/** Most user + fee calls allowed in one Shield Calibur batch. */
export const MAX_SHIELD_CALLS = 16;
/** Most user calls allowed in a pre-fee quote request (fee call occupies slot 16). */
export const MAX_SHIELD_QUOTE_CALLS = MAX_SHIELD_CALLS - 1;

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;
const EVEN_HEX = /^0x(?:[0-9a-fA-F]{2})*$/;
const DECIMAL_UINT = /^(0|[1-9][0-9]{0,77})$/;
const UINT256_LIMIT = 1n << 256n;
const MAX_DEADLINE_SECONDS = 24 * 60 * 60;
const MAX_CALLDATA_BYTES = 64 * 1024;
const CALIBUR_EXECUTE_SELECTOR = '0xc3c16ee4';

export class ShieldSignRuleError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(`shield-sign[${code}]: ${message}`);
    this.name = 'ShieldSignRuleError';
  }
}

export type ShieldEvmSignPlan =
  | {
      op: 'authorization';
      digest: Hex;
      authorization: { address: Address; chainId: number; nonce: number };
    }
  | {
      op: 'batch';
      digest: Hex;
    };

export interface ShieldEvmSignContext {
  burnerAddress: Address;
  chain: RelayChainConfig;
  nowSeconds: number;
}

function lower(value: string): string {
  return value.toLowerCase();
}

function parseAddress(value: unknown, code: string): Address {
  if (typeof value !== 'string' || !EVM_ADDRESS.test(value)) {
    throw new ShieldSignRuleError(code, 'Invalid EVM address');
  }
  return lower(value) as Address;
}

function parseUint256(value: unknown, code: string): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n || value >= UINT256_LIMIT) throw new ShieldSignRuleError(code, 'uint256 out of range');
    return value;
  }
  if (typeof value === 'string' && DECIMAL_UINT.test(value)) {
    const n = BigInt(value);
    if (n >= UINT256_LIMIT) throw new ShieldSignRuleError(code, 'uint256 out of range');
    return n;
  }
  throw new ShieldSignRuleError(code, 'Expected uint256');
}

function parseSalt(saltRaw: unknown, caliburAddress: Address): Hex {
  if (
    typeof saltRaw !== 'string' ||
    !BYTES32.test(saltRaw) ||
    lower(saltRaw).slice(-40) !== lower(caliburAddress).slice(2)
  ) {
    throw new ShieldSignRuleError('salt', 'Salt does not match pinned Calibur implementation');
  }
  return lower(saltRaw) as Hex;
}

/**
 * Validates a Burner Shield EIP-7702 authorization or Calibur batch before Vault signs.
 * Allows up to 16 calls, inner non-zero ETH values, and Calibur nonceKey `0n` or `RELAY_NONCE_KEY`,
 * while blocking self-calls (`to === burnerAddress`), zeroAddress targets, and nested Calibur execute calls.
 */
export function planShieldEvmSignature(request: unknown, ctx: ShieldEvmSignContext): ShieldEvmSignPlan {
  if (!isRecord(request)) throw new ShieldSignRuleError('request', 'Malformed sign request');
  const burnerAddress = parseAddress(ctx.burnerAddress, 'burner');
  const chainId = request.chainId;
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId !== ctx.chain.chainId) {
    throw new ShieldSignRuleError('chain-id', 'Chain ID mismatch');
  }

  if (request.op === 'authorization') {
    if (typeof request.nonce !== 'number' || !Number.isSafeInteger(request.nonce) || request.nonce < 0) {
      throw new ShieldSignRuleError('nonce', 'Invalid authorization nonce');
    }
    const authorization = { address: ctx.chain.calibur.address, chainId, nonce: request.nonce };
    return { op: 'authorization', digest: hashAuthorization(authorization), authorization };
  }

  if (request.op !== 'batch') {
    throw new ShieldSignRuleError('op', 'Unsupported shield signing op');
  }
  if (!Array.isArray(request.calls) || request.calls.length === 0 || request.calls.length > MAX_SHIELD_CALLS) {
    throw new ShieldSignRuleError('calls', `Batch must contain 1 to ${MAX_SHIELD_CALLS} calls`);
  }

  const caliburAddress = parseAddress(ctx.chain.calibur.address, 'calibur');
  const calls: BatchCall[] = request.calls.map(raw => {
    if (!isRecord(raw)) throw new ShieldSignRuleError('calls', 'Malformed call item');
    const to = parseAddress(raw.to, 'call-to');
    if (to === zeroAddress || to === burnerAddress) {
      throw new ShieldSignRuleError('call-to', 'Refused call target (zeroAddress or burner self-call)');
    }
    const data = raw.data;
    if (typeof data !== 'string' || !EVEN_HEX.test(data) || (data.length - 2) / 2 > MAX_CALLDATA_BYTES) {
      throw new ShieldSignRuleError('call-data', 'Malformed call calldata');
    }
    const normalizedData = lower(data) as Hex;
    if (to === caliburAddress || normalizedData.startsWith(CALIBUR_EXECUTE_SELECTOR)) {
      throw new ShieldSignRuleError('call-data', 'Refused nested Calibur execution call');
    }
    return { to, value: parseUint256(raw.value, 'call-value'), data: normalizedData };
  });

  const batchNonce = parseUint256(request.batchNonce, 'batch-nonce');
  if (!isSupportedBatchNonce(batchNonce)) {
    throw new ShieldSignRuleError('batch-nonce', 'Unsupported Calibur nonce key');
  }

  const salt = parseSalt(request.salt, caliburAddress);
  const dl = request.deadline;
  if (
    typeof dl !== 'number' ||
    !Number.isSafeInteger(dl) ||
    dl <= ctx.nowSeconds ||
    dl > ctx.nowSeconds + MAX_DEADLINE_SECONDS
  ) {
    throw new ShieldSignRuleError('deadline', 'Deadline out of range');
  }

  return {
    op: 'batch',
    digest: batchDigest(
      ctx.chain.calibur,
      {
        chainId,
        evmAddress: burnerAddress,
        executor: ctx.chain.executor,
        batchNonce,
        salt,
        deadline: BigInt(dl)
      },
      calls
    )
  };
}

const isEvenHex = (value: string): value is Hex => EVEN_HEX.test(value);

/**
 * Validates `personal_sign` payloads for a Burner Shield account:
 * - Rejects `0x05` EIP-7702 magic prefix bytes to block off-band authorization forgery.
 * - Enforces SIWE `domain` and `URI` bindings against the caller web `origin`.
 */
export function validateShieldPersonalMessage(message: unknown, callerOrigin: string): { rawBytes: Uint8Array } {
  if (typeof message !== 'string') {
    throw new ShieldSignRuleError('personal-message', 'Expected string personal_sign message');
  }
  const bytes =
    message.startsWith('0x') && isEvenHex(message) ? hexToBytes(message) : new TextEncoder().encode(message);
  if (bytes.length > 0 && bytes[0] === 0x05) {
    throw new ShieldSignRuleError('eip7702-prefix', 'Refused 0x05 EIP-7702 prefixed personal_sign message');
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(normalizeShieldOrigin(callerOrigin));
  } catch {
    throw new ShieldSignRuleError('siwe-origin', `Unsupported or invalid caller origin: ${String(callerOrigin)}`);
  }

  const text = new TextDecoder().decode(bytes).replace(/\r\n?/g, '\n');
  const siweHeader = /^([^\s]+) wants you to sign in with your Ethereum account:[ \t]*\n/.exec(text);
  if (siweHeader) {
    const siweHost = siweHeader[1]?.toLowerCase();
    const expectedHosts = new Set([parsedOrigin.host.toLowerCase(), parsedOrigin.hostname.toLowerCase()]);
    if (!siweHost || !expectedHosts.has(siweHost)) {
      throw new ShieldSignRuleError('siwe-domain', `SIWE domain ${siweHost ?? ''} does not match ${parsedOrigin.host}`);
    }
    const uriLines = text
      .split('\n')
      .slice(1)
      .filter(line => /^URI:/i.test(line));
    if (uriLines.length === 0) {
      throw new ShieldSignRuleError('siwe-uri', 'SIWE message missing URI');
    }
    if (uriLines.length > 1) {
      throw new ShieldSignRuleError('siwe-uri', 'SIWE message contains duplicate URI lines');
    }
    const uriRaw = uriLines[0]!.slice(4).trim();
    if (!uriRaw || /\s/.test(uriRaw)) {
      throw new ShieldSignRuleError('siwe-uri', 'Malformed SIWE URI');
    }
    let siweUriOrigin: string;
    try {
      siweUriOrigin = new URL(uriRaw).origin.toLowerCase();
    } catch {
      throw new ShieldSignRuleError('siwe-uri', 'Malformed SIWE URI');
    }
    if (siweUriOrigin !== parsedOrigin.origin.toLowerCase()) {
      throw new ShieldSignRuleError(
        'siwe-uri',
        `SIWE URI origin ${siweUriOrigin} does not match ${parsedOrigin.origin}`
      );
    }
  }

  return { rawBytes: bytes };
}

export interface ParsedTypedDataPayload {
  domain: {
    name?: string;
    version?: string;
    chainId?: number | string | bigint;
    verifyingContract?: string;
    salt?: Hex;
  };
  types: Record<string, Array<{ name: string; type: string }>>;
  primaryType: string;
  message: Record<string, unknown>;
}

/**
 * Validates `eth_signTypedData_v4` payloads for a Burner Shield account:
 * - Blocks signing Calibur `SignedBatchedCall` or self-verifying Calibur domains to prevent bypass of batch rules.
 * - Enforces `domain.chainId === activeChainId` whenever `domain.chainId` is present.
 */
export function validateShieldTypedData(
  payload: unknown,
  burnerAddress: Address,
  activeChainId: number
): ParsedTypedDataPayload {
  if (
    !isRecord(payload) ||
    !isRecord(payload.domain) ||
    !isRecord(payload.types) ||
    typeof payload.primaryType !== 'string' ||
    !isRecord(payload.message)
  ) {
    throw new ShieldSignRuleError('typed-data', 'Malformed EIP-712 typed data payload');
  }
  const domain = payload.domain as ParsedTypedDataPayload['domain'];
  const primaryType = payload.primaryType;

  if (primaryType === 'SignedBatchedCall' || 'SignedBatchedCall' in payload.types) {
    throw new ShieldSignRuleError(
      'typed-data-calibur',
      'Refused signing Calibur SignedBatchedCall via eth_signTypedData_v4'
    );
  }
  if (typeof domain.name === 'string' && domain.name.toLowerCase() === 'calibur') {
    throw new ShieldSignRuleError('typed-data-calibur', 'Refused signing Calibur EIP-712 domain via dApp typed data');
  }
  if (
    typeof domain.verifyingContract === 'string' &&
    EVM_ADDRESS.test(domain.verifyingContract) &&
    lower(domain.verifyingContract) === lower(burnerAddress)
  ) {
    throw new ShieldSignRuleError('typed-data-self', 'Refused typed data whose verifyingContract is the burner itself');
  }
  if (domain.chainId !== undefined) {
    const parsedChain = Number(domain.chainId);
    if (!Number.isSafeInteger(parsedChain) || parsedChain !== activeChainId) {
      throw new ShieldSignRuleError(
        'typed-data-chain',
        `Typed data chainId ${String(domain.chainId)} mismatches active chain ${activeChainId}`
      );
    }
  }
  return payload as unknown as ParsedTypedDataPayload;
}
