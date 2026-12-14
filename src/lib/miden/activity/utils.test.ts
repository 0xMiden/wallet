import { AccountId, Address } from '@miden-sdk/miden-sdk/lazy';

import { compareAccountIds } from './utils';
import { _resetCanonicalWalletAccountIdsForTest } from '../sdk/helpers';

const mockNormalizeMidenAddress = jest.fn<void, [string]>();
jest.mock('../sdk/normalize-miden-address', () => {
  const actual = jest.requireActual<typeof import('../sdk/normalize-miden-address')>('../sdk/normalize-miden-address');
  return {
    ...actual,
    normalizeMidenAddress: (address: string) => {
      mockNormalizeMidenAddress(address);
      return actual.normalizeMidenAddress(address);
    }
  };
});

jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  AccountId: {
    fromHex: jest.fn((hex: string) => ({
      toString: () => (hex === '0x817edea77acc5d71616e493afecea3' ? 'canonical-account-id' : `accountId-${hex}`)
    }))
  },
  Address: {
    fromBech32: jest.fn((bech32: string) => ({
      accountId: () =>
        bech32 === 'mtst1azqhah480tx96utpdeyn4lkw5v5fsdmw' ? 'canonical-account-id' : `accountId-${bech32}`
    }))
  }
}));

describe('compareAccountIds', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    _resetCanonicalWalletAccountIdsForTest();
  });

  it('matches a valid hex ID with its equivalent bech32 form through canonical account comparison', () => {
    expect(
      compareAccountIds('0x817edea77acc5d71616e493afecea3', 'mtst1azqhah480tx96utpdeyn4lkw5v5fsdmw_qr7qqq9wr6w')
    ).toBe(true);
    expect(AccountId.fromHex).toHaveBeenCalledTimes(1);
    expect(Address.fromBech32).toHaveBeenCalledTimes(1);
  });

  it('skips SDK parsing when stripped prefixes match non-empty bases', () => {
    expect(compareAccountIds('acc1_tag1', 'acc1_tag2')).toBe(true);
    expect(compareAccountIds('acc1', 'acc1_tag')).toBe(true);
    expect(
      compareAccountIds('mtst1azqhah480tx96utpdeyn4lkw5v5fsdmw', 'mtst1azqhah480tx96utpdeyn4lkw5v5fsdmw_qr7qqq9wr6w')
    ).toBe(true);
    expect(compareAccountIds('0x817edea77acc5d71616e493afecea3', '0x817edea77acc5d71616e493afecea3')).toBe(true);
    expect(Address.fromBech32).not.toHaveBeenCalled();
    expect(AccountId.fromHex).not.toHaveBeenCalled();
  });

  it('refuses empty base prefixes before the underscore without SDK parsing', () => {
    expect(compareAccountIds('_tag1', '_tag2')).toBe(false);
    expect(compareAccountIds('_tag1', 'acc1')).toBe(false);
    expect(compareAccountIds(' _tag1', ' _tag2')).toBe(false);
    expect(Address.fromBech32).not.toHaveBeenCalled();
    expect(AccountId.fromHex).not.toHaveBeenCalled();
  });

  it('normalizes uniform-uppercase Miden tags on the prefix fast path without SDK parsing', () => {
    expect(compareAccountIds('MTST1AZ_tag1', 'mtst1az_tag2')).toBe(true);
    expect(compareAccountIds('  MTST1AZ_QR7  ', 'mtst1az')).toBe(true);
    expect(Address.fromBech32).not.toHaveBeenCalled();
    expect(AccountId.fromHex).not.toHaveBeenCalled();
  });

  it('normalizes each account id once when delegating compareAccountIds to sameWalletAccountId', () => {
    mockNormalizeMidenAddress.mockClear();
    expect(compareAccountIds('MTST1ONE_tag', '0x817e')).toBe(false);
    expect(mockNormalizeMidenAddress).toHaveBeenCalledTimes(2);
  });

  it('returns true for identical IDs without tags', () => {
    expect(compareAccountIds('acc1', 'acc1')).toBe(true);
  });

  it('returns true for identical IDs with matching tags', () => {
    expect(compareAccountIds('acc1_tag', 'acc1_tag')).toBe(true);
  });

  it('returns true for same base ID with different tags', () => {
    expect(compareAccountIds('acc1_tag1', 'acc1_tag2')).toBe(true);
  });

  it('returns true when one ID has tag and other does not', () => {
    expect(compareAccountIds('acc1', 'acc1_tag')).toBe(true);
    expect(compareAccountIds('acc1_tag', 'acc1')).toBe(true);
  });

  it('returns false for different base IDs', () => {
    expect(compareAccountIds('acc1', 'acc2')).toBe(false);
    expect(compareAccountIds('acc1_tag', 'acc2_tag')).toBe(false);
  });

  it('returns false when first ID is empty', () => {
    expect(compareAccountIds('', 'acc1')).toBe(false);
  });

  it('returns false when second ID is empty', () => {
    expect(compareAccountIds('acc1', '')).toBe(false);
  });

  it('returns false when both IDs are empty', () => {
    expect(compareAccountIds('', '')).toBe(false);
  });

  it('returns false when first ID is null or undefined', () => {
    expect(compareAccountIds(null as unknown as string, 'acc1')).toBe(false);
    expect(compareAccountIds(undefined as unknown as string, 'acc1')).toBe(false);
  });

  it('returns false when second ID is null or undefined', () => {
    expect(compareAccountIds('acc1', null as unknown as string)).toBe(false);
    expect(compareAccountIds('acc1', undefined as unknown as string)).toBe(false);
  });

  it('handles IDs with multiple underscores correctly', () => {
    expect(compareAccountIds('acc1_tag_extra', 'acc1_other')).toBe(true);
    expect(compareAccountIds('acc1_tag_extra', 'acc1')).toBe(true);
  });
});
