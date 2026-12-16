import { hexToBytes, type Address, type Hex } from 'viem';

import { isSupportedBatchNonce } from 'lib/evm-relay/batch';
import { planCaliburSignature, type CaliburSignPlan, type CaliburSignRefusal } from 'lib/evm-relay/calibur-sign-rules';
import type { RelayChainConfig } from 'lib/remote-config/schema';
import { isRecord } from 'lib/update/guards';

import { normalizeShieldOrigin } from './derive';

/** Most user + fee calls allowed in one Shield Calibur batch. */
export const MAX_SHIELD_CALLS = 16;
/** Most user calls allowed in a pre-fee quote request (fee call occupies slot 16). */
export const MAX_SHIELD_QUOTE_CALLS = MAX_SHIELD_CALLS - 1;

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const EVEN_HEX = /^0x(?:[0-9a-fA-F]{2})*$/;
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

export type ShieldEvmSignPlan = CaliburSignPlan;

export interface ShieldEvmSignContext {
  burnerAddress: Address;
  chain: RelayChainConfig;
  nowSeconds: number;
}

function refuseShield(code: CaliburSignRefusal, message: string): never {
  const mappedCode = code === 'evm-address' ? 'burner' : code === 'batch-nonce-key' ? 'batch-nonce' : code;
  throw new ShieldSignRuleError(mappedCode, message);
}

/**
 * Validates a Burner Shield EIP-7702 authorization or Calibur batch before Vault signs.
 * Allows up to 16 calls, inner non-zero ETH values, and Calibur nonceKey `0n` or `RELAY_NONCE_KEY`,
 * while blocking self-calls (`to === burnerAddress`), zeroAddress targets, and nested Calibur execute calls.
 */
export function planShieldEvmSignature(request: unknown, ctx: ShieldEvmSignContext): ShieldEvmSignPlan {
  return planCaliburSignature(
    request,
    { evmAddress: ctx.burnerAddress, chain: ctx.chain, nowSeconds: ctx.nowSeconds },
    {
      maxCalls: MAX_SHIELD_CALLS,
      maxCallDataBytes: MAX_CALLDATA_BYTES,
      maxDeadlineSeconds: MAX_DEADLINE_SECONDS,
      allowBigIntUint256: true,
      isAllowedBatchNonce: isSupportedBatchNonce,
      validateCall: (call, { caliburAddress }) => {
        if (call.to === caliburAddress || call.data.startsWith(CALIBUR_EXECUTE_SELECTOR)) {
          throw new ShieldSignRuleError('call-data', 'Refused nested Calibur execution call');
        }
      },
      refuse: refuseShield
    }
  );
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

function readOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new ShieldSignRuleError('typed-data', `Malformed EIP-712 domain.${field}`);
  }
  return value;
}

function parseTypedDataDomain(raw: Record<string, unknown>): ParsedTypedDataPayload['domain'] {
  const domain: ParsedTypedDataPayload['domain'] = {};
  const name = readOptionalString(raw.name, 'name');
  if (name !== undefined) domain.name = name;
  const version = readOptionalString(raw.version, 'version');
  if (version !== undefined) domain.version = version;
  const verifyingContract = readOptionalString(raw.verifyingContract, 'verifyingContract');
  if (verifyingContract !== undefined) domain.verifyingContract = verifyingContract;
  if (raw.chainId !== undefined) {
    if (typeof raw.chainId !== 'number' && typeof raw.chainId !== 'string' && typeof raw.chainId !== 'bigint') {
      throw new ShieldSignRuleError('typed-data', 'Malformed EIP-712 domain.chainId');
    }
    domain.chainId = raw.chainId;
  }
  if (raw.salt !== undefined) {
    if (typeof raw.salt !== 'string' || !isEvenHex(raw.salt)) {
      throw new ShieldSignRuleError('typed-data', 'Malformed EIP-712 domain.salt');
    }
    domain.salt = raw.salt;
  }
  return domain;
}

function parseTypedDataTypes(raw: Record<string, unknown>): ParsedTypedDataPayload['types'] {
  const types: ParsedTypedDataPayload['types'] = {};
  for (const [typeName, fields] of Object.entries(raw)) {
    if (!Array.isArray(fields)) {
      throw new ShieldSignRuleError('typed-data', 'Malformed EIP-712 types entry');
    }
    types[typeName] = fields.map(field => {
      if (!isRecord(field) || typeof field.name !== 'string' || typeof field.type !== 'string') {
        throw new ShieldSignRuleError('typed-data', 'Malformed EIP-712 type field');
      }
      return { name: field.name, type: field.type };
    });
  }
  return types;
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
    payload.primaryType.length === 0 ||
    !isRecord(payload.message)
  ) {
    throw new ShieldSignRuleError('typed-data', 'Malformed EIP-712 typed data payload');
  }
  const domain = parseTypedDataDomain(payload.domain);
  const types = parseTypedDataTypes(payload.types);
  const primaryType = payload.primaryType;

  if (primaryType === 'SignedBatchedCall' || 'SignedBatchedCall' in types) {
    throw new ShieldSignRuleError(
      'typed-data-calibur',
      'Refused signing Calibur SignedBatchedCall via eth_signTypedData_v4'
    );
  }
  if (domain.name !== undefined && domain.name.toLowerCase() === 'calibur') {
    throw new ShieldSignRuleError('typed-data-calibur', 'Refused signing Calibur EIP-712 domain via dApp typed data');
  }
  if (
    domain.verifyingContract !== undefined &&
    EVM_ADDRESS.test(domain.verifyingContract) &&
    domain.verifyingContract.toLowerCase() === burnerAddress.toLowerCase()
  ) {
    throw new ShieldSignRuleError('typed-data-self', 'Refused typed data whose verifyingContract is the burner itself');
  }
  if (domain.chainId !== undefined) {
    if (typeof domain.chainId === 'string' && domain.chainId.trim() === '') {
      throw new ShieldSignRuleError(
        'typed-data-chain',
        `Typed data chainId ${String(domain.chainId)} mismatches active chain ${activeChainId}`
      );
    }
    const parsedChain = Number(domain.chainId);
    if (!Number.isSafeInteger(parsedChain) || parsedChain !== activeChainId) {
      throw new ShieldSignRuleError(
        'typed-data-chain',
        `Typed data chainId ${String(domain.chainId)} mismatches active chain ${activeChainId}`
      );
    }
  }
  return { domain, types, primaryType, message: payload.message };
}
