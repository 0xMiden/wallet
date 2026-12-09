import { encode as encodeMsgpack } from '@msgpack/msgpack';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import {
  hashTypedData,
  keccak256,
  parseSignature,
  recoverTypedDataAddress,
  zeroAddress,
  type Address,
  type Hex
} from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';

export type HyperliquidNetwork = 'mainnet' | 'testnet';

export interface HyperliquidWireSignature {
  r: Hex;
  s: Hex;
  v: 27 | 28;
}

export const HYPERLIQUID_L1_DOMAIN = {
  name: 'Exchange',
  version: '1',
  chainId: 1337,
  verifyingContract: zeroAddress
} as const;

export const HYPERLIQUID_L1_TYPES = {
  Agent: [
    { name: 'source', type: 'string' },
    { name: 'connectionId', type: 'bytes32' }
  ]
} as const;

export const HYPERLIQUID_USER_TYPES = {
  'HyperliquidTransaction:ApproveAgent': [
    { name: 'hyperliquidChain', type: 'string' },
    { name: 'agentAddress', type: 'address' },
    { name: 'agentName', type: 'string' },
    { name: 'nonce', type: 'uint64' }
  ],
  'HyperliquidTransaction:UsdClassTransfer': [
    { name: 'hyperliquidChain', type: 'string' },
    { name: 'amount', type: 'string' },
    { name: 'toPerp', type: 'bool' },
    { name: 'nonce', type: 'uint64' }
  ],
  'HyperliquidTransaction:Withdraw': [
    { name: 'hyperliquidChain', type: 'string' },
    { name: 'destination', type: 'string' },
    { name: 'amount', type: 'string' },
    { name: 'time', type: 'uint64' }
  ],
  'HyperliquidTransaction:SpotSend': [
    { name: 'hyperliquidChain', type: 'string' },
    { name: 'destination', type: 'string' },
    { name: 'token', type: 'string' },
    { name: 'amount', type: 'string' },
    { name: 'time', type: 'uint64' }
  ],
  'HyperliquidTransaction:ApproveBuilderFee': [
    { name: 'hyperliquidChain', type: 'string' },
    { name: 'maxFeeRate', type: 'string' },
    { name: 'builder', type: 'address' },
    { name: 'nonce', type: 'uint64' }
  ]
} as const;

export type HyperliquidUserActionPayload =
  | {
      type: 'approveAgent';
      hyperliquidChain?: 'Mainnet' | 'Testnet';
      signatureChainId?: Hex;
      agentAddress: Address;
      agentName?: string;
      nonce: number;
    }
  | {
      type: 'usdClassTransfer';
      hyperliquidChain?: 'Mainnet' | 'Testnet';
      signatureChainId?: Hex;
      amount: string;
      toPerp: boolean;
      nonce: number;
    }
  | {
      type: 'withdraw3';
      hyperliquidChain?: 'Mainnet' | 'Testnet';
      signatureChainId?: Hex;
      destination: Address;
      amount: string;
      time: number;
    }
  | {
      type: 'spotSend';
      hyperliquidChain?: 'Mainnet' | 'Testnet';
      signatureChainId?: Hex;
      destination: Address;
      token: string;
      amount: string;
      time: number;
    }
  | {
      type: 'approveBuilderFee';
      hyperliquidChain?: 'Mainnet' | 'Testnet';
      signatureChainId?: Hex;
      maxFeeRate: string;
      builder: Address;
      nonce: number;
    };

function uint64BigEndian(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`Invalid Hyperliquid uint64 timestamp/nonce: ${String(value)}`);
  }
  const buf = new ArrayBuffer(8);
  new DataView(buf).setBigUint64(0, BigInt(value), false);
  return new Uint8Array(buf);
}

/**
 * Computes Hyperliquid's L1 `connectionId` hash:
 * keccak256(msgpack(action) || uint64BE(nonce) || (vaultAddress ? 0x01 || addr20 : 0x00) || (expiresAfter ? 0x00 || uint64BE(expiresAfter) : empty)).
 */
export function computeHyperliquidActionHash(
  action: unknown,
  nonce: number,
  vaultAddress?: Address,
  expiresAfter?: number
): Hex {
  const encoded = encodeMsgpack(action);
  const msgpackBytes = new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength);
  const nonceBytes = uint64BigEndian(nonce);
  const vaultBytes =
    vaultAddress !== undefined
      ? (() => {
          const clean = hexToBytes(vaultAddress.replace(/^0x/i, ''));
          if (clean.length !== 20) throw new Error('Invalid vaultAddress length');
          const out = new Uint8Array(21);
          out[0] = 1;
          out.set(clean, 1);
          return out;
        })()
      : new Uint8Array([0]);
  const expiresBytes =
    expiresAfter !== undefined
      ? (() => {
          const out = new Uint8Array(9);
          out[0] = 0;
          out.set(uint64BigEndian(expiresAfter), 1);
          return out;
        })()
      : new Uint8Array(0);

  const combined = new Uint8Array(msgpackBytes.length + nonceBytes.length + vaultBytes.length + expiresBytes.length);
  let offset = 0;
  combined.set(msgpackBytes, offset);
  offset += msgpackBytes.length;
  combined.set(nonceBytes, offset);
  offset += nonceBytes.length;
  combined.set(vaultBytes, offset);
  offset += vaultBytes.length;
  combined.set(expiresBytes, offset);

  return keccak256(`0x${bytesToHex(combined)}`);
}

export function hashPerpsL1Action(
  network: HyperliquidNetwork,
  action: unknown,
  nonce: number,
  vaultAddress?: Address,
  expiresAfter?: number
) {
  const connectionId = computeHyperliquidActionHash(action, nonce, vaultAddress, expiresAfter);
  const typedData = {
    domain: HYPERLIQUID_L1_DOMAIN,
    types: HYPERLIQUID_L1_TYPES,
    primaryType: 'Agent' as const,
    message: {
      source: network === 'mainnet' ? ('a' as const) : ('b' as const),
      connectionId
    }
  };
  return {
    typedData,
    digest: hashTypedData(typedData)
  };
}

const CANONICAL_SIGNATURE_CHAIN_IDS = {
  '0x66eee': 421614,
  '0xa4b1': 42161
} as const;

export type CanonicalSignatureChainId = keyof typeof CANONICAL_SIGNATURE_CHAIN_IDS;

export function hyperliquidChainForNetwork(network: HyperliquidNetwork): 'Mainnet' | 'Testnet' {
  return network === 'mainnet' ? 'Mainnet' : 'Testnet';
}

function resolveCanonicalSignatureChain(
  signatureChainId: unknown,
  network?: HyperliquidNetwork
): { signatureChainId: CanonicalSignatureChainId; chainId: 421614 | 42161 } {
  if (signatureChainId === '0x66eee') {
    return { signatureChainId: '0x66eee', chainId: CANONICAL_SIGNATURE_CHAIN_IDS['0x66eee'] };
  }
  if (signatureChainId === '0xa4b1') {
    if (network === 'testnet') {
      throw new Error(`Unsupported Hyperliquid signatureChainId for testnet: ${signatureChainId}`);
    }
    return { signatureChainId: '0xa4b1', chainId: CANONICAL_SIGNATURE_CHAIN_IDS['0xa4b1'] };
  }
  throw new Error(`Unsupported Hyperliquid signatureChainId: ${String(signatureChainId)}`);
}

export function resolveHyperliquidUserChain(
  network: HyperliquidNetwork,
  action: { hyperliquidChain?: unknown; signatureChainId?: unknown }
): { hyperliquidChain: 'Mainnet' | 'Testnet'; signatureChainId: CanonicalSignatureChainId } {
  const hyperliquidChain = hyperliquidChainForNetwork(network);
  if (action.hyperliquidChain !== undefined && action.hyperliquidChain !== hyperliquidChain) {
    throw new Error(
      `Invalid hyperliquidChain for ${network}: expected ${hyperliquidChain}, got ${String(action.hyperliquidChain)}`
    );
  }
  const { signatureChainId } = resolveCanonicalSignatureChain(
    action.signatureChainId === undefined ? '0x66eee' : action.signatureChainId,
    network
  );
  return { hyperliquidChain, signatureChainId };
}

export function hyperliquidUserDomain(signatureChainId: Hex = '0x66eee', network?: HyperliquidNetwork) {
  const { chainId } = resolveCanonicalSignatureChain(signatureChainId, network);
  return {
    name: 'HyperliquidSignTransaction',
    version: '1',
    chainId,
    verifyingContract: zeroAddress
  } as const;
}

type UserTypedDataMap = {
  approveAgent: {
    typedData: {
      domain: ReturnType<typeof hyperliquidUserDomain>;
      types: {
        'HyperliquidTransaction:ApproveAgent': (typeof HYPERLIQUID_USER_TYPES)['HyperliquidTransaction:ApproveAgent'];
      };
      primaryType: 'HyperliquidTransaction:ApproveAgent';
      message: {
        hyperliquidChain: 'Mainnet' | 'Testnet';
        agentAddress: Address;
        agentName: string;
        nonce: bigint;
      };
    };
    digest: Hex;
  };
  usdClassTransfer: {
    typedData: {
      domain: ReturnType<typeof hyperliquidUserDomain>;
      types: {
        'HyperliquidTransaction:UsdClassTransfer': (typeof HYPERLIQUID_USER_TYPES)['HyperliquidTransaction:UsdClassTransfer'];
      };
      primaryType: 'HyperliquidTransaction:UsdClassTransfer';
      message: {
        hyperliquidChain: 'Mainnet' | 'Testnet';
        amount: string;
        toPerp: boolean;
        nonce: bigint;
      };
    };
    digest: Hex;
  };
  withdraw3: {
    typedData: {
      domain: ReturnType<typeof hyperliquidUserDomain>;
      types: {
        'HyperliquidTransaction:Withdraw': (typeof HYPERLIQUID_USER_TYPES)['HyperliquidTransaction:Withdraw'];
      };
      primaryType: 'HyperliquidTransaction:Withdraw';
      message: {
        hyperliquidChain: 'Mainnet' | 'Testnet';
        destination: string;
        amount: string;
        time: bigint;
      };
    };
    digest: Hex;
  };
  spotSend: {
    typedData: {
      domain: ReturnType<typeof hyperliquidUserDomain>;
      types: {
        'HyperliquidTransaction:SpotSend': (typeof HYPERLIQUID_USER_TYPES)['HyperliquidTransaction:SpotSend'];
      };
      primaryType: 'HyperliquidTransaction:SpotSend';
      message: {
        hyperliquidChain: 'Mainnet' | 'Testnet';
        destination: string;
        token: string;
        amount: string;
        time: bigint;
      };
    };
    digest: Hex;
  };
  approveBuilderFee: {
    typedData: {
      domain: ReturnType<typeof hyperliquidUserDomain>;
      types: {
        'HyperliquidTransaction:ApproveBuilderFee': (typeof HYPERLIQUID_USER_TYPES)['HyperliquidTransaction:ApproveBuilderFee'];
      };
      primaryType: 'HyperliquidTransaction:ApproveBuilderFee';
      message: {
        hyperliquidChain: 'Mainnet' | 'Testnet';
        maxFeeRate: string;
        builder: Address;
        nonce: bigint;
      };
    };
    digest: Hex;
  };
};

export function hashPerpsUserAction<K extends HyperliquidUserActionPayload['type']>(
  network: HyperliquidNetwork,
  action: Extract<HyperliquidUserActionPayload, { type: K }>
): UserTypedDataMap[K];
export function hashPerpsUserAction(
  network: HyperliquidNetwork,
  action: HyperliquidUserActionPayload
): UserTypedDataMap[HyperliquidUserActionPayload['type']];
export function hashPerpsUserAction(
  network: HyperliquidNetwork,
  action: HyperliquidUserActionPayload
): UserTypedDataMap[HyperliquidUserActionPayload['type']] {
  const { hyperliquidChain, signatureChainId } = resolveHyperliquidUserChain(network, action);
  const domain = hyperliquidUserDomain(signatureChainId, network);

  switch (action.type) {
    case 'approveAgent': {
      const typedData = {
        domain,
        types: { 'HyperliquidTransaction:ApproveAgent': HYPERLIQUID_USER_TYPES['HyperliquidTransaction:ApproveAgent'] },
        primaryType: 'HyperliquidTransaction:ApproveAgent' as const,
        message: {
          hyperliquidChain,
          agentAddress: action.agentAddress,
          agentName: action.agentName ?? '',
          nonce: BigInt(action.nonce)
        }
      };
      return { typedData, digest: hashTypedData(typedData) };
    }
    case 'usdClassTransfer': {
      const typedData = {
        domain,
        types: {
          'HyperliquidTransaction:UsdClassTransfer': HYPERLIQUID_USER_TYPES['HyperliquidTransaction:UsdClassTransfer']
        },
        primaryType: 'HyperliquidTransaction:UsdClassTransfer' as const,
        message: {
          hyperliquidChain,
          amount: action.amount,
          toPerp: action.toPerp,
          nonce: BigInt(action.nonce)
        }
      };
      return { typedData, digest: hashTypedData(typedData) };
    }
    case 'withdraw3': {
      const typedData = {
        domain,
        types: { 'HyperliquidTransaction:Withdraw': HYPERLIQUID_USER_TYPES['HyperliquidTransaction:Withdraw'] },
        primaryType: 'HyperliquidTransaction:Withdraw' as const,
        message: {
          hyperliquidChain,
          destination: action.destination,
          amount: action.amount,
          time: BigInt(action.time)
        }
      };
      return { typedData, digest: hashTypedData(typedData) };
    }
    case 'spotSend': {
      const typedData = {
        domain,
        types: { 'HyperliquidTransaction:SpotSend': HYPERLIQUID_USER_TYPES['HyperliquidTransaction:SpotSend'] },
        primaryType: 'HyperliquidTransaction:SpotSend' as const,
        message: {
          hyperliquidChain,
          destination: action.destination,
          token: action.token,
          amount: action.amount,
          time: BigInt(action.time)
        }
      };
      return { typedData, digest: hashTypedData(typedData) };
    }
    case 'approveBuilderFee': {
      const typedData = {
        domain,
        types: {
          'HyperliquidTransaction:ApproveBuilderFee': HYPERLIQUID_USER_TYPES['HyperliquidTransaction:ApproveBuilderFee']
        },
        primaryType: 'HyperliquidTransaction:ApproveBuilderFee' as const,
        message: {
          hyperliquidChain,
          maxFeeRate: action.maxFeeRate,
          builder: action.builder,
          nonce: BigInt(action.nonce)
        }
      };
      return { typedData, digest: hashTypedData(typedData) };
    }
  }
}

export async function signPerpsUserActionTypedData(
  account: Pick<PrivateKeyAccount, 'signTypedData'>,
  network: HyperliquidNetwork,
  action: HyperliquidUserActionPayload
): Promise<Hex> {
  switch (action.type) {
    case 'approveAgent':
      return account.signTypedData(hashPerpsUserAction<'approveAgent'>(network, action).typedData);
    case 'usdClassTransfer':
      return account.signTypedData(hashPerpsUserAction<'usdClassTransfer'>(network, action).typedData);
    case 'withdraw3':
      return account.signTypedData(hashPerpsUserAction<'withdraw3'>(network, action).typedData);
    case 'spotSend':
      return account.signTypedData(hashPerpsUserAction<'spotSend'>(network, action).typedData);
    case 'approveBuilderFee':
      return account.signTypedData(hashPerpsUserAction<'approveBuilderFee'>(network, action).typedData);
  }
}

export async function recoverPerpsUserActionAddress(
  network: HyperliquidNetwork,
  action: HyperliquidUserActionPayload,
  signature: Hex
): Promise<Address> {
  switch (action.type) {
    case 'approveAgent':
      return recoverTypedDataAddress({ ...hashPerpsUserAction<'approveAgent'>(network, action).typedData, signature });
    case 'usdClassTransfer':
      return recoverTypedDataAddress({
        ...hashPerpsUserAction<'usdClassTransfer'>(network, action).typedData,
        signature
      });
    case 'withdraw3':
      return recoverTypedDataAddress({ ...hashPerpsUserAction<'withdraw3'>(network, action).typedData, signature });
    case 'spotSend':
      return recoverTypedDataAddress({ ...hashPerpsUserAction<'spotSend'>(network, action).typedData, signature });
    case 'approveBuilderFee':
      return recoverTypedDataAddress({
        ...hashPerpsUserAction<'approveBuilderFee'>(network, action).typedData,
        signature
      });
  }
}

export function signatureToHyperliquidWire(rawHex: Hex): HyperliquidWireSignature {
  const parsed = parseSignature(rawHex);
  const v: 27 | 28 = parsed.v === 28n || parsed.yParity === 1 ? 28 : 27;
  return { r: parsed.r, s: parsed.s, v };
}
