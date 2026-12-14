/* eslint-disable import/first */
const mockAccountRefToSdk = jest.fn(() => {
  throw new Error('WASM not initialized');
});
const mockGetBech32AddressFromAccountId = jest.fn(() => 'mtst1faucetcanonical');
jest.mock('lib/miden/sdk/helpers', () => ({
  accountRefToSdk: (...args: unknown[]) => mockAccountRefToSdk(...(args as [])),
  getBech32AddressFromAccountId: (...args: unknown[]) => mockGetBech32AddressFromAccountId(...(args as []))
}));

import type { ParsedClaimLinkPayload } from 'lib/miden/claim-links/types';

import * as formatModule from './format';
import {
  expiryBlocksFromHours,
  formatBlocksDuration,
  isPacketNetworkMismatch,
  normalizeClaimPacketNetwork,
  resolvePacketRecordAmountDisplay,
  resolvePayloadAmountDisplay,
  summarizePacketProgress,
  utf8ByteLength
} from './format';

describe('red-packets format helpers', () => {
  it('verifies deprecated formatting wrappers are removed and computes UTF-8/expiry estimates', () => {
    expect((formatModule as Record<string, unknown>).formatPacketBaseUnits).toBeUndefined();
    expect((formatModule as Record<string, unknown>).formatSanitizedMemo).toBeUndefined();
    expect(utf8ByteLength('abc')).toBe(3);
    expect(utf8ByteLength('🧧')).toBe(4);
    expect(expiryBlocksFromHours(24)).toBe(17_280);
    expect(expiryBlocksFromHours(72)).toBe(51_840);
    expect(expiryBlocksFromHours(0)).toBe(17_280);
  });

  it('summarizes packet slot progress and normalizes networks', () => {
    expect(
      summarizePacketProgress([
        {
          index: 0,
          noteId: 'a',
          nullifier: 'n',
          serialHex: 's',
          digestHex: 'd',
          tag: 1,
          amount: '1',
          status: 'claimed'
        },
        {
          index: 1,
          noteId: 'b',
          nullifier: 'n',
          serialHex: 's',
          digestHex: 'd',
          tag: 2,
          amount: '1',
          status: 'unclaimed'
        },
        {
          index: 2,
          noteId: 'c',
          nullifier: 'n',
          serialHex: 's',
          digestHex: 'd',
          tag: 3,
          amount: '1',
          status: 'expired'
        },
        {
          index: 3,
          noteId: 'd',
          nullifier: 'n',
          serialHex: 's',
          digestHex: 'd',
          tag: 4,
          amount: '1',
          status: 'pending'
        },
        {
          index: 4,
          noteId: 'e',
          nullifier: 'n',
          serialHex: 's',
          digestHex: 'd',
          tag: 5,
          amount: '1',
          status: 'reclaimed'
        }
      ])
    ).toEqual({ total: 5, pending: 1, unclaimed: 1, claimed: 1, reclaimed: 1, expired: 1 });

    expect(normalizeClaimPacketNetwork('MAINNET')).toBe('mainnet');
    expect(normalizeClaimPacketNetwork('testnet')).toBe('testnet');
    expect(normalizeClaimPacketNetwork('devnet')).toBe('devnet');
    expect(normalizeClaimPacketNetwork('localnet')).toBe('local');
    expect(normalizeClaimPacketNetwork('localhost')).toBe('local');
    expect(normalizeClaimPacketNetwork('unknown')).toBeNull();

    expect(isPacketNetworkMismatch('testnet', 'testnet')).toBe(false);
    expect(isPacketNetworkMismatch('local', 'localnet')).toBe(false);
    expect(isPacketNetworkMismatch('mainnet', 'testnet')).toBe(true);
    expect(isPacketNetworkMismatch('testnet', 'custom')).toBe(true);
  });

  it('resolves payload and packet amount displays without inventing fallback decimals', () => {
    const base: ParsedClaimLinkPayload = {
      version: 1,
      mode: 'group',
      network: 'testnet',
      equalSplit: true,
      slotCount: 2,
      slotIndex: 0,
      createdAtBlock: 1,
      reclaimHeight: 100,
      senderAccountIdHex: '0x1122',
      faucetIdHex: '0x3344',
      amounts: [2_500_000n, 2_500_000n],
      keyBytes: new Uint8Array(16)
    };
    expect(resolvePayloadAmountDisplay(base)).toBeNull();
    expect(resolvePayloadAmountDisplay({ ...base, previewSymbol: 'USDCx', previewDecimals: 6 })).toEqual({
      amount: 5_000_000n,
      decimals: 6,
      symbol: 'USDCx',
      unverified: true
    });
    expect(
      resolvePayloadAmountDisplay(
        { ...base, previewSymbol: 'Preview' },
        { '0x3344': { decimals: 8, symbol: 'TST', name: 'Test' } },
        null
      )
    ).toEqual({ amount: 5_000_000n, decimals: 8, symbol: 'TST' });
    expect(
      resolvePacketRecordAmountDisplay(
        {
          faucetId: '0xunknown',
          totalAmount: '5000000',
          displaySymbol: 'MYST',
          displayDecimals: undefined
        },
        { '0xunknown': { decimals: 6, symbol: 'Unknown', name: 'Unknown', scaleIsUnknown: true } },
        null
      )
    ).toEqual({
      amount: 5_000_000n,
      decimals: undefined,
      symbol: 'MYST'
    });
    expect(formatBlocksDuration(0)).toBe('<1m');
    expect(formatBlocksDuration(6)).toBe('<1m');
    expect(formatBlocksDuration(24)).toBe('2m');
    expect(formatBlocksDuration(1440)).toBe('2h');
    expect(formatBlocksDuration(17280)).toBe('1d');
    expect(formatBlocksDuration(18720)).toBe('1d 2h');
  });

  it('canonicalizes hex faucet IDs against bech32 token metadata and nativeFaucetId without throwing when SDK is unavailable', () => {
    const base: ParsedClaimLinkPayload = {
      version: 1,
      mode: 'group',
      network: 'testnet',
      equalSplit: true,
      slotCount: 1,
      slotIndex: 0,
      createdAtBlock: 1,
      reclaimHeight: 100,
      senderAccountIdHex: '0x1122',
      faucetIdHex: '0x33445566778899001122334455667788',
      amounts: [5_000_000n],
      keyBytes: new Uint8Array(16)
    };
    mockAccountRefToSdk.mockReturnValueOnce({ toString: () => '0x33445566778899001122334455667788' } as never);
    mockGetBech32AddressFromAccountId.mockReturnValueOnce('mtst1faucetcanonical');

    const bech32Metadata = {
      mtst1faucetcanonical: { decimals: 6, symbol: 'USDCx', name: 'USD Coin' }
    };
    expect(
      resolvePayloadAmountDisplay(
        { ...base, previewSymbol: 'Preview', previewDecimals: 8 },
        bech32Metadata,
        'mtst1faucetcanonical'
      )
    ).toEqual({ amount: 5_000_000n, decimals: 6, symbol: 'USDCx' });

    mockAccountRefToSdk.mockReturnValueOnce({ toString: () => '0x33445566778899001122334455667788' } as never);
    mockGetBech32AddressFromAccountId.mockReturnValueOnce('mtst1faucetcanonical');
    expect(
      resolvePacketRecordAmountDisplay(
        { faucetId: '0x33445566778899001122334455667788', totalAmount: '5000000' },
        bech32Metadata,
        'mtst1faucetcanonical'
      )
    ).toEqual({
      amount: 5_000_000n,
      decimals: 6,
      symbol: 'USDCx'
    });

    expect(resolvePayloadAmountDisplay(base, bech32Metadata, 'mtst1faucetcanonical')).toBeNull();
    expect(
      resolvePacketRecordAmountDisplay(
        { faucetId: '0x33445566778899001122334455667788', totalAmount: '5000000' },
        bech32Metadata,
        'mtst1faucetcanonical'
      )
    ).toEqual({
      amount: 5_000_000n,
      decimals: undefined,
      symbol: undefined
    });
  });

  it('finds verified metadata under the lowercase hex identity when the Bech32 alias is uncached', () => {
    const hex = '0x334455667788990011223344556677aa';
    mockAccountRefToSdk.mockReturnValueOnce({ toString: () => hex } as never);

    expect(
      resolvePacketRecordAmountDisplay(
        { faucetId: hex.toUpperCase(), totalAmount: '5000000', displaySymbol: 'Preview', displayDecimals: 8 },
        { [hex]: { decimals: 6, symbol: 'TST', name: 'Test' } }
      )
    ).toEqual({ amount: 5_000_000n, decimals: 6, symbol: 'TST' });
  });

  it('keeps historical display hints when an uppercase hex faucet has no verified metadata', () => {
    const hex = '0x334455667788990011223344556677aa';
    mockAccountRefToSdk.mockReturnValueOnce({ toString: () => hex } as never);

    expect(
      resolvePacketRecordAmountDisplay(
        { faucetId: hex.toUpperCase(), totalAmount: '5000000', displaySymbol: 'Preview', displayDecimals: 8 },
        {}
      )
    ).toEqual({ amount: 5_000_000n, decimals: 8, symbol: 'Preview' });
  });

  it('does not substitute stale hex metadata for the canonical native Bech32 faucet', () => {
    const hex = '0x334455667788990011223344556677aa';
    mockAccountRefToSdk.mockReturnValueOnce({ toString: () => hex } as never);

    expect(
      resolvePacketRecordAmountDisplay(
        { faucetId: hex.toUpperCase(), totalAmount: '5000000' },
        { [hex]: { decimals: 8, symbol: 'Stale', name: 'Old metadata' } },
        'mtst1faucetcanonical'
      )
    ).toEqual({ amount: 5_000_000n, decimals: undefined, symbol: undefined });
  });

  it('prefers known token metadata to historical packet display hints', () => {
    expect(
      resolvePacketRecordAmountDisplay(
        { faucetId: '0x3344', totalAmount: '5000000', displaySymbol: 'Preview', displayDecimals: 8 },
        { '0x3344': { decimals: 6, symbol: 'TST', name: 'Test' } }
      )
    ).toEqual({ amount: 5_000_000n, decimals: 6, symbol: 'TST' });
  });
});
