import { format } from 'date-fns';
import fs from 'fs';
import path from 'path';

import {
  TEST_BRIDGE_CONFIG_SNAPSHOT,
  TEST_EVM_USDC,
  TEST_MIDEN_USDC_FAUCET as MIDEN_USDC_FAUCET,
  TEST_NATIVE_ETH_FAUCET
} from 'lib/epoch/testing/bridge-config';
import { IOneClickTrackingData, ITransaction, ITransactionStatus } from 'lib/miden/db/types';
import { getTokenMetadata } from 'lib/miden/metadata/utils';
import { TEST_TOKEN_IETH, TEST_TOKEN_IMIDEN } from 'lib/miden/swap/testing/registry';
import { getSwapTokenByFaucetId } from 'lib/miden/swap/tokens';
import { getNativeAssetIdSync } from 'lib/miden-chain/native-asset';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import { NEAR_INTENTS_DEPOSIT_EXPIRY_GRACE_MS } from 'lib/one-click/expiry';
import { paymentTracking } from 'lib/one-click/testing/payment-tracking';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { formatAmount } from 'lib/shared/format';

import { HistoryEntryType, IHistoryEntry } from './IHistoryEntry';
import {
  bridgeBadgeStatusOf,
  bridgeOutBadgeStatusOf,
  bridgeInRowDisplay,
  bridgeRowDisplay,
  bridgeStatusOf,
  claimAccentColor,
  creditedAmount,
  earnDepositSettlementOf,
  earnWithdrawAmountFields,
  fontColorForType,
  formatDate,
  formatMoneyAmount,
  hasOwnBridgeBadge,
  historySecondaryAddressOf,
  isBridgeInEntry,
  isCompletedTransaction,
  isEarnWithdrawEntry,
  isFaucetMintTransaction,
  isFaucetRequest,
  loadedActivityOneClickTracking,
  nearIntentsDepositProgressOf,
  networkHasFaucetClaims,
  nextNearIntentsEntryExpiryAt,
  isReceiveEntry,
  labelHistoryEntry,
  MoneyKind,
  resolveConsumeExtraAmounts,
  resolveSwapHistoryFields,
  swapSettlementOf,
  TRANSACTION_COLORS
} from './transactionUtils';

// `lib/i18n` drags in the full i18next runtime. The unit under test only needs
// `getDateFnsLocale`; stub it to `undefined` so date-fns falls back to its
// default (en-US) locale and formatted output is deterministic.
jest.mock('lib/i18n', () => ({
  getDateFnsLocale: jest.fn(() => undefined)
}));

// `getTokenMetadata` reaches into the Miden SDK / metadata store; a steerable
// jest.fn lets each test drive the wallet-metadata fallback branch.
jest.mock('lib/miden/metadata/utils', () => ({
  getTokenMetadata: jest.fn()
}));

// The real constant, not a copy. It carries `scaleIsUnknown`, which is how
// `resolveConsumeExtraAmounts` tells "never looked this faucet up" apart from a
// stored record that genuinely says "Unknown" with real decimals.
const UNKNOWN_METADATA = jest.requireActual('lib/miden/metadata').DEFAULT_TOKEN_METADATA;

// The DEX swap registry pulls in SDK account-id helpers; stub the single lookup
// used here so tests choose between the registry-hit and fallback paths.
jest.mock('lib/miden/swap/tokens', () => ({
  getSwapTokenByFaucetId: jest.fn(),
  normalizedFaucetId: (faucetId: string) => faucetId
}));

// Native-asset resolution instantiates an RpcClient at import time; replace the
// sync accessor with a steerable jest.fn.
// The effective network: Testnet unless a case puts the wallet on Mainnet, which has no faucet.
let mockWalletNetwork = 'testnet';
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual<typeof import('lib/miden-chain/effective-endpoints')>('lib/miden-chain/effective-endpoints'),
  getEffectiveNetworkName: () => mockWalletNetwork
}));
afterEach(() => {
  mockWalletNetwork = 'testnet';
});
jest.mock('lib/miden-chain/native-asset', () => ({
  getNativeAssetIdSync: jest.fn()
}));

// `formatAmount` imports the front barrel (SDK metadata). Replace it with a
// deterministic marker so we can assert exactly which (amount, decimals) pair
// each swap side was formatted with.
jest.mock('lib/shared/format', () => ({
  formatAmount: jest.fn((amount: bigint, decimals: number | undefined) => `fmt(${amount},${decimals})`)
}));

// This realm's bridge config: the real, unloaded one, or the loaded testnet one a case sets.
let mockBridgeSnapshot: BridgeConfigSnapshot | undefined;
jest.mock('lib/remote-config/runtime', () =>
  jest
    .requireActual<typeof import('lib/epoch/testing/bridge-config')>('lib/epoch/testing/bridge-config')
    .remoteConfigRuntimeMock(() => mockBridgeSnapshot)
);
afterEach(() => {
  mockBridgeSnapshot = undefined;
});

// The placeholder a bridge row shows for a token it cannot name (U+2014), built so no dash is typed here.
const NO_TOKEN = String.fromCharCode(0x2014);

// The bridge config as a page holds it before the document loads: nothing is labelled.
const UNLOADED: BridgeConfigSnapshot = {
  network: 'testnet',
  status: 'loading',
  config: null,
  derived: null,
  lastFetch: null
};

const mockGetTokenMetadata = getTokenMetadata as jest.MockedFunction<typeof getTokenMetadata>;
const mockGetSwapTokenByFaucetId = getSwapTokenByFaucetId as jest.MockedFunction<typeof getSwapTokenByFaucetId>;
const mockGetNativeAssetIdSync = getNativeAssetIdSync as jest.MockedFunction<typeof getNativeAssetIdSync>;
const mockFormatAmount = formatAmount as jest.MockedFunction<typeof formatAmount>;

// Minimal shapes — the real ITransaction/SwapToken/IHistoryEntry types are
// erased at runtime, so plain casts are enough for the branches exercised.
const swapToken = (symbol: string, decimals: number): any => ({ symbol, decimals });

beforeEach(() => {
  jest.clearAllMocks();
});

describe('resolveConsumeExtraAmounts', () => {
  const consumeTx = (assetTotals?: { faucetId: string; amount: bigint }[]): any => ({
    type: 'consume',
    faucetId: 'faucet-a',
    amount: 20n,
    assetTotals
  });

  it('returns nothing for a non-consume transaction', async () => {
    await expect(resolveConsumeExtraAmounts({ type: 'send', faucetId: 'faucet-a' } as any)).resolves.toEqual([]);
    expect(mockGetTokenMetadata).not.toHaveBeenCalled();
  });

  it('returns nothing for a legacy consume row without assetTotals', async () => {
    await expect(resolveConsumeExtraAmounts(consumeTx(undefined))).resolves.toEqual([]);
  });

  // The row names it at render (`labelHistoryEntry`), so a stored line never holds a label the config may move off.
  it('keeps the chain symbol of a claimed line of the testnet bridge faucet', async () => {
    mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
    mockGetTokenMetadata.mockResolvedValue({ symbol: 'USDC', name: 'USDC', decimals: 6 });

    await expect(
      resolveConsumeExtraAmounts(
        consumeTx([
          { faucetId: 'faucet-a', amount: 20n },
          { faucetId: MIDEN_USDC_FAUCET, amount: 5n }
        ])
      )
    ).resolves.toEqual([{ faucetId: MIDEN_USDC_FAUCET, amount: 'fmt(5,6)', token: 'USDC' }]);
  });

  it('excludes the primary faucet and formats each secondary with its own decimals', async () => {
    mockGetTokenMetadata.mockImplementation(async (faucetId: string | null) =>
      faucetId === 'faucet-b' ? ({ symbol: 'BBB', decimals: 2 } as any) : ({ symbol: 'CCC', decimals: 8 } as any)
    );

    await expect(
      resolveConsumeExtraAmounts(
        consumeTx([
          { faucetId: 'faucet-a', amount: 20n },
          { faucetId: 'faucet-b', amount: 10n },
          { faucetId: 'faucet-c', amount: 5n }
        ])
      )
    ).resolves.toEqual([
      { faucetId: 'faucet-b', amount: 'fmt(10,2)', token: 'BBB' },
      { faucetId: 'faucet-c', amount: 'fmt(5,8)', token: 'CCC' }
    ]);
  });

  // Every entry on a history page resolves under one Promise.all, so a single
  // unresolvable faucet must not take the whole page down with it — but it must
  // not invent a number either. The unknown-token fallback's 6 decimals is a
  // placeholder, and a batch claim's secondary faucets are precisely the ones the
  // wallet has never held: scaling an 18-decimal token by 6 renders it 10^12 too
  // large, and nothing on screen would distinguish that from a correct total.
  it.each([
    ['the lookup throws', () => mockGetTokenMetadata.mockRejectedValue(new Error('faucet lookup failed'))],
    ['the lookup resolves to the unknown-token default', () => mockGetTokenMetadata.mockResolvedValue(UNKNOWN_METADATA)]
  ])('names the asset but withholds the amount when %s', async (_label, arrange) => {
    arrange();

    const resolved = await resolveConsumeExtraAmounts(
      consumeTx([
        { faucetId: 'faucet-a', amount: 20n },
        { faucetId: 'faucet-b', amount: 10n }
      ])
    );

    expect(resolved).toEqual([{ faucetId: 'faucet-b', amount: undefined, token: 'Unknown' }]);
  });

  // The other half: a faucet the wallet DOES know is still scaled by its own
  // decimals. Withholding here would hide a total the wallet can state exactly.
  it('keeps the amount when the faucet resolves to real metadata', async () => {
    mockGetTokenMetadata.mockResolvedValue({ symbol: 'BBB', decimals: 18 } as any);

    const resolved = await resolveConsumeExtraAmounts(
      consumeTx([
        { faucetId: 'faucet-a', amount: 20n },
        { faucetId: 'faucet-b', amount: 10n }
      ])
    );

    expect(resolved).toEqual([{ faucetId: 'faucet-b', amount: 'fmt(10,18)', token: 'BBB' }]);
  });
});

describe('resolveSwapHistoryFields', () => {
  it('resolves both sides from the DEX registry and formats present amounts', async () => {
    mockGetSwapTokenByFaucetId.mockImplementation((faucetId?: string) => {
      if (faucetId === 'offered-faucet') return swapToken('OFF', 8);
      if (faucetId === 'requested-faucet') return swapToken('REQ', 6);
      return undefined;
    });

    const tx: any = {
      faucetId: 'offered-faucet',
      amount: 100n,
      extraInputs: { requestedFaucetId: 'requested-faucet', requestedAmount: 250n }
    };

    const result = await resolveSwapHistoryFields(tx);

    expect(result).toEqual({
      amount: 'fmt(100,8)',
      token: 'OFF',
      requestedAmount: 'fmt(250,6)',
      requestedToken: 'REQ',
      requestedFaucetId: 'requested-faucet'
    });
    // Registry hit on both sides => wallet-metadata fallback never consulted.
    expect(mockGetTokenMetadata).not.toHaveBeenCalled();
    expect(mockFormatAmount).toHaveBeenCalledWith(100n, 8);
    expect(mockFormatAmount).toHaveBeenCalledWith(250n, 6);
  });

  // Off the registry AND unresolvable: the placeholder's 6 decimals are a guess,
  // and scaling a swap by them misreports how much was offered and asked for.
  // Both sides are still named.
  it('withholds both amounts when neither side resolves to a real scale', async () => {
    mockGetSwapTokenByFaucetId.mockReturnValue(undefined);
    mockGetTokenMetadata.mockResolvedValue({
      symbol: 'Unknown',
      name: 'Unknown',
      decimals: 6,
      scaleIsUnknown: true
    } as any);

    const tx: any = {
      amount: 1000n,
      faucetId: 'offered-faucet',
      extraInputs: { requestedAmount: 2000n, requestedFaucetId: 'requested-faucet' }
    };

    const result = await resolveSwapHistoryFields(tx);

    expect(result.amount).toBeUndefined();
    expect(result.requestedAmount).toBeUndefined();
    expect(result.token).toBe('Unknown');
    expect(result.requestedToken).toBe('Unknown');
  });

  it('does not label missing swap assets as the native token', async () => {
    mockGetSwapTokenByFaucetId.mockReturnValue(undefined);
    const tx: ITransaction = {
      id: 'recovered-swap',
      accountId: 'account',
      type: 'swap',
      status: ITransactionStatus.Completed,
      initiatedAt: 1,
      displayIcon: 'SWAP'
    };
    const result = await resolveSwapHistoryFields(tx);
    expect(result.token).toBeUndefined();
    expect(result.requestedToken).toBeUndefined();
    expect(result.requestedAmount).toBeUndefined();
    expect(mockGetTokenMetadata).not.toHaveBeenCalled();
  });

  it('mixes a registry-resolved offered side with a wallet-metadata requested side', async () => {
    mockGetSwapTokenByFaucetId.mockImplementation((faucetId?: string) =>
      faucetId === 'offered-faucet' ? swapToken('OFF', 8) : undefined
    );
    mockGetTokenMetadata.mockResolvedValue(swapToken('WALLET', 2) as any);

    const tx: any = {
      faucetId: 'offered-faucet',
      amount: undefined,
      extraInputs: { requestedFaucetId: 'unknown-faucet', requestedAmount: 7n }
    };

    const result = await resolveSwapHistoryFields(tx);

    expect(result).toEqual({
      amount: undefined, // offered amount absent
      token: 'OFF',
      requestedAmount: 'fmt(7,2)',
      requestedToken: 'WALLET',
      requestedFaucetId: 'unknown-faucet'
    });
    // Only the requested side fell through to metadata, keyed by its faucet id.
    expect(mockGetTokenMetadata).toHaveBeenCalledTimes(1);
    expect(mockGetTokenMetadata).toHaveBeenCalledWith('unknown-faucet');
  });
});

describe('isFaucetRequest', () => {
  it('returns false when there is no native faucet id yet', () => {
    mockGetNativeAssetIdSync.mockReturnValue(null);
    const entry: any = { transactionIcon: 'RECEIVE', faucetId: 'x', secondaryAddress: 'x' };
    expect(isFaucetRequest(entry)).toBe(false);
  });

  it('returns true when icon is RECEIVE and both ids match the native faucet', () => {
    mockGetNativeAssetIdSync.mockReturnValue('native-id');
    const entry: any = {
      transactionIcon: 'RECEIVE',
      faucetId: 'native-id',
      secondaryAddress: 'native-id'
    };
    expect(isFaucetRequest(entry)).toBe(true);
  });

  it('returns false when the icon is not RECEIVE', () => {
    mockGetNativeAssetIdSync.mockReturnValue('native-id');
    const entry: any = { transactionIcon: 'SEND', faucetId: 'native-id', secondaryAddress: 'native-id' };
    expect(isFaucetRequest(entry)).toBe(false);
  });

  it('returns false when the faucet id does not match', () => {
    mockGetNativeAssetIdSync.mockReturnValue('native-id');
    const entry: any = { transactionIcon: 'RECEIVE', faucetId: 'other', secondaryAddress: 'native-id' };
    expect(isFaucetRequest(entry)).toBe(false);
  });

  it('returns false when the secondary address does not match', () => {
    mockGetNativeAssetIdSync.mockReturnValue('native-id');
    const entry: any = { transactionIcon: 'RECEIVE', faucetId: 'native-id', secondaryAddress: 'other' };
    expect(isFaucetRequest(entry)).toBe(false);
  });

  it('returns true for a claim in flight whose entry has no icon yet', () => {
    mockGetNativeAssetIdSync.mockReturnValue('native-id');
    const entry: any = {
      transactionIcon: undefined,
      txType: 'consume',
      faucetId: 'native-id',
      secondaryAddress: 'native-id'
    };
    expect(isFaucetRequest(entry)).toBe(true);
  });

  // On Mainnet the native faucet is the USDCx minter, so a note it sent is a bridge-in: an
  // ordinary receive, never a faucet claim.
  it('is never a faucet claim on Mainnet', () => {
    mockWalletNetwork = 'mainnet';
    mockGetNativeAssetIdSync.mockReturnValue('native-id');
    const entry: any = { transactionIcon: 'RECEIVE', faucetId: 'native-id', secondaryAddress: 'native-id' };
    expect(isFaucetRequest(entry)).toBe(false);
  });
});

describe('networkHasFaucetClaims', () => {
  it('is false on Mainnet only', () => {
    expect(networkHasFaucetClaims(MIDEN_NETWORK_NAME.MAINNET)).toBe(false);
    expect(networkHasFaucetClaims(MIDEN_NETWORK_NAME.TESTNET)).toBe(true);
    expect(networkHasFaucetClaims(MIDEN_NETWORK_NAME.DEVNET)).toBe(true);
    expect(networkHasFaucetClaims(MIDEN_NETWORK_NAME.LOCALNET)).toBe(true);
  });
});

describe('isReceiveEntry', () => {
  it('counts a settled receive by its icon', () => {
    expect(isReceiveEntry({ transactionIcon: 'RECEIVE', txType: 'consume' })).toBe(true);
  });

  it('counts a claim still in flight, whose entry has no icon yet', () => {
    expect(isReceiveEntry({ transactionIcon: undefined, txType: 'consume' })).toBe(true);
  });

  it('does not count a send in flight', () => {
    expect(isReceiveEntry({ transactionIcon: undefined, txType: 'send' })).toBe(false);
  });

  it('does not count a failed claim', () => {
    expect(isReceiveEntry({ transactionIcon: 'FAILED', txType: 'consume' })).toBe(false);
  });

  it('does not count a settled send', () => {
    expect(isReceiveEntry({ transactionIcon: 'SEND', txType: 'send' })).toBe(false);
  });
});

describe('isFaucetMintTransaction', () => {
  // A stored row's ids can read back null; while the native faucet is still unknown (null too),
  // only the guard stops null === null from calling an ordinary claim a faucet mint.
  it('is not a faucet mint while the native faucet is unknown and the row names no faucet', () => {
    const transaction: any = { type: 'consume', faucetId: null, secondaryAccountId: null };
    expect(isFaucetMintTransaction(transaction, null)).toBe(false);
  });

  it('is a faucet mint off Mainnet and an ordinary claim on Mainnet', () => {
    const transaction: any = { type: 'consume', faucetId: 'native', secondaryAccountId: 'native' };
    expect(isFaucetMintTransaction(transaction, 'native')).toBe(true);
    mockWalletNetwork = 'mainnet';
    expect(isFaucetMintTransaction(transaction, 'native')).toBe(false);
  });
});

describe('claimAccentColor', () => {
  const bridgeIn = { bridgeIn: { provider: 'agglayer' } };

  // Activity and the detail page slate every bridge-in row, so its claim arrow does too.
  it('gives a bridge-in claim the bridge slate', () => {
    const transaction: any = {
      type: 'consume',
      faucetId: 'bridged',
      secondaryAccountId: 'bridge',
      extraInputs: bridgeIn
    };
    expect(claimAccentColor(transaction, 'native')).toBe('var(--tx-bridge)');
  });

  it('puts the bridge slate ahead of the faucet rose', () => {
    const transaction: any = {
      type: 'consume',
      faucetId: 'native',
      secondaryAccountId: 'native',
      extraInputs: bridgeIn
    };
    expect(claimAccentColor(transaction, 'native')).toBe('var(--tx-bridge)');
  });
});

describe('fontColorForType', () => {
  it('maps send to the blue class', () => {
    expect(fontColorForType('send' as any)).toBe('text-send-blue');
  });

  it('maps consume to the green class', () => {
    expect(fontColorForType('consume' as any)).toBe('text-receive-green');
  });

  it('falls back to the faucet color for any other type', () => {
    expect(fontColorForType('faucet' as any)).toBe(TRANSACTION_COLORS.faucet);
    expect(fontColorForType('anything-else' as any)).toBe('#BA839F');
  });
});

describe('TRANSACTION_COLORS', () => {
  it('exposes the fixed palette', () => {
    expect(TRANSACTION_COLORS).toEqual({
      send: 'var(--tx-sent)',
      receive: 'var(--tx-received)',
      faucet: '#BA839F',
      bridge: 'var(--tx-bridge)'
    });
  });

  // Regression guard for the mismatched-purple bug: TransactionIcon draws the
  // send, receive and faucet circles from these JS constants (not from the CSS
  // vars), so each must stay byte-for-byte in sync with main.css or the Activity
  // row and the detail hero drift apart again. This covered the faucet alone
  // while send and receive had the same exposure and no guard at all.
  //
  // What it does NOT cover: any OTHER file that copies one of these hues. It reads
  // main.css and this module and nothing else, so a third copy elsewhere stays
  // invisible here - which is exactly how TransactionSummaryBadge kept painting the
  // retired send and swap colours. That file carries its own guard.
  // Send and receive REFERENCE the token rather than copying its value, so they cannot drift by
  // construction; what this pins is that they reference the right one and that it exists. The
  // colour itself is pinned, resolved through the alias and in both themes, by
  // `lib/ui/design-tokens.test.ts`'s "keeps the white activity glyph at 3:1" cases.
  it.each([
    ['send', '--tx-sent'],
    ['receive', '--tx-received']
  ] as const)('points %s at the %s token rather than copying it', (key, token) => {
    const css = fs.readFileSync(path.join(__dirname, '../../../main.css'), 'utf8');
    expect(TRANSACTION_COLORS[key]).toBe(`var(${token})`);
    expect(css).toMatch(new RegExp(`${token}:`));
  });

  // The faucet has no action colour to alias (it is not one of Home's five), so it stays a literal
  // and keeps the byte-for-byte guard: declared once for `:root` and once for `.dark`, both
  // agreeing with the constant TransactionIcon draws from.
  it('keeps faucet in sync with the --tx-faucet token in main.css', () => {
    const css = fs.readFileSync(path.join(__dirname, '../../../main.css'), 'utf8');
    const matches = [...css.matchAll(/--tx-faucet:\s*(#[0-9a-fA-F]{6});/g)].map(m => m[1]!.toUpperCase());
    expect(matches).toHaveLength(2);
    expect(matches[0]).toBe(TRANSACTION_COLORS.faucet);
    expect(matches[1]).toBe(TRANSACTION_COLORS.faucet);
  });
});

describe('formatDate', () => {
  // Reuse the real date-fns formatter with the default locale so expectations
  // stay correct regardless of the machine's timezone.
  const expected = (ms: number) => format(new Date(ms), 'dd MMM yyyy, HH:mm', { locale: undefined });

  it('treats a number as unix seconds (multiplied to ms)', () => {
    const secs = 1609502400; // 2021-01-01T12:00:00Z
    expect(formatDate(secs)).toBe(expected(secs * 1000));
  });

  it('treats a numeric string as unix seconds', () => {
    expect(formatDate('1609502400')).toBe(expected(1609502400 * 1000));
    // Fractional numeric string exercises parseFloat's decimal handling.
    expect(formatDate('1609502400.5')).toBe(expected(1609502400.5 * 1000));
  });

  it('parses a non-numeric but valid date string directly', () => {
    expect(formatDate('Jan 1 2021 12:00')).toBe(expected(new Date('Jan 1 2021 12:00').getTime()));
    expect(formatDate('2021-01-01T12:00:00Z')).toBe(expected(new Date('2021-01-01T12:00:00Z').getTime()));
  });

  it('returns "Invalid Date" for an unparseable or malformed numeric string', () => {
    expect(formatDate('not-a-real-date')).toBe('Invalid Date');
    expect(formatDate('1000abc')).toBe('Invalid Date');
    expect(formatDate('1700000000ms')).toBe('Invalid Date');
    expect(formatDate('0x65f00000')).toBe('Invalid Date');
    expect(formatDate('0X65F00000')).toBe('Invalid Date');
    expect(formatDate('0b1010')).toBe('Invalid Date');
    expect(formatDate('0B1010')).toBe('Invalid Date');
    expect(formatDate('0o777')).toBe('Invalid Date');
    expect(formatDate('0O777')).toBe('Invalid Date');
    expect(formatDate('')).toBe('Invalid Date');
    expect(formatDate('   ')).toBe('Invalid Date');
    expect(formatDate('Infinity')).toBe('Invalid Date');
  });

  it('returns "Invalid Date" for a NaN number (invalid resulting date)', () => {
    expect(formatDate(NaN)).toBe('Invalid Date');
  });

  it('returns "Invalid Date" for a value that is neither number nor string', () => {
    expect(formatDate(null as any)).toBe('Invalid Date');
    expect(formatDate(undefined as any)).toBe('Invalid Date');
    expect(formatDate({} as any)).toBe('Invalid Date');
  });
});

// Bridge helpers work off plain `IHistoryEntry` fields, so a typed factory over
// the required keys is enough — no SDK or store doubles needed.
const bridgeEntry = (overrides: Partial<IHistoryEntry>): IHistoryEntry => ({
  key: 'entry-key',
  address: 'mtst1sender',
  timestamp: 1_700_000_000,
  message: 'Sent',
  type: HistoryEntryType.CompletedTransaction,
  txType: 'bridged-send',
  ...overrides
});

// A restore keeps a row's extraInputs as the dump recorded them, so a hand-edited backup can put a
// number, or a BigInt from a `$bigint` tag, in an amount field every reader types as a string.
const restoredEntry = (overrides: Partial<IHistoryEntry>, stored: Record<string, unknown>): IHistoryEntry =>
  Object.assign(bridgeEntry(overrides), stored);

describe('isCompletedTransaction', () => {
  it.each(['Sent', 'Received', 'Reclaimed', 'Executed'])('treats %s as completed', message => {
    expect(isCompletedTransaction(message)).toBe(true);
  });

  it.each(['Sending', 'Pending', '', 'sent'])('treats %s as not completed', message => {
    expect(isCompletedTransaction(message)).toBe(false);
  });
});

// One rule for every Bridge and Earn amount. 10.6555 separates the three kinds: down reads
// 10.65, up reads 10.66 and half-up would read 10.66 too, so only an exact 10.6555 is typed.
describe('formatMoneyAmount', () => {
  const kinds: MoneyKind[] = ['receives', 'pays', 'typed'];
  const rounded: MoneyKind[] = ['receives', 'pays'];
  const separating: [MoneyKind, string][] = [
    ['receives', '10.65'],
    ['pays', '10.66'],
    ['typed', '10.6555']
  ];

  it.each(separating)('reads 10.6555 %s as %s', (kind, expected) => {
    expect(formatMoneyAmount('10.6555', kind)).toBe(expected);
  });

  // Parsed from its text, never through Number(): as a double, 1.239999999999999999 is 1.24.
  it('rounds an eighteen-digit received amount down from its exact text', () => {
    expect(formatMoneyAmount('1.239999999999999999', 'receives')).toBe('1.23');
  });

  it.each(kinds)('trims zeros and never pads (%s)', kind => {
    expect(formatMoneyAmount('12.5000', kind)).toBe('12.5');
    expect(formatMoneyAmount('12.00', kind)).toBe('12');
    expect(formatMoneyAmount('0', kind)).toBe('0');
  });

  it('expands a tiny amount to two significant places, down or up by kind', () => {
    expect(formatMoneyAmount('0.000001234', 'receives')).toBe('0.0000012');
    expect(formatMoneyAmount('0.000001234', 'pays')).toBe('0.0000013');
    expect(formatMoneyAmount('0.000001234', 'typed')).toBe('0.000001234');
  });

  it('keeps six decimals for ETH and WETH, the typed-amount cap', () => {
    expect(formatMoneyAmount('0.015', 'receives', 'ETH')).toBe('0.015');
    expect(formatMoneyAmount('0.015', 'receives', 'USDC')).toBe('0.01');
    expect(formatMoneyAmount('0.123456789', 'receives', 'ETH')).toBe('0.123456');
    expect(formatMoneyAmount('0.123456789', 'pays', 'ETH')).toBe('0.123457');
    expect(formatMoneyAmount('0.123456789', 'receives', 'WETH')).toBe('0.123456');
  });

  it('shows a typed amount as typed, without grouping, a trailing separator or trailing zeros', () => {
    expect(formatMoneyAmount('1,234.50', 'typed')).toBe('1234.5');
    expect(formatMoneyAmount('1.', 'typed')).toBe('1');
    expect(formatMoneyAmount('10.65555555', 'typed', 'ETH')).toBe('10.65555555');
  });

  it('reads an empty or non-numeric typed amount as 0', () => {
    expect(formatMoneyAmount('', 'typed')).toBe('0');
    expect(formatMoneyAmount('not-a-number', 'typed')).toBe('0');
  });

  it.each(rounded)('passes a non-numeric %s amount through unchanged', kind => {
    expect(formatMoneyAmount('not-a-number', kind)).toBe('not-a-number');
  });

  it.each(kinds)('passes undefined through (%s)', kind => {
    expect(formatMoneyAmount(undefined, kind)).toBeUndefined();
  });

  // Expanding 9e9999999 would build ten million digits during render.
  it.each(['1e41', '1e-41', '9e9999999', '1e-9999999'])(
    'reads %s, outside the display window, as non-numeric without expanding it',
    value => {
      expect(formatMoneyAmount(value, 'typed')).toBe('0');
      expect(formatMoneyAmount(value, 'receives')).toBe(value);
      expect(formatMoneyAmount(value, 'pays')).toBe(value);
    }
  );

  it('still expands a value at the edge of the display window', () => {
    expect(formatMoneyAmount('1e40', 'typed')).toBe(`1${'0'.repeat(40)}`);
    expect(formatMoneyAmount('1e-40', 'typed')).toBe(`0.${'0'.repeat(39)}1`);
    expect(formatMoneyAmount('1e40', 'receives')).toBe(`1${'0'.repeat(40)}`);
  });

  // The Slow detail hero formats a stored source amount; a throw here takes the page down.
  describe('a stored amount a restored backup left as a number or a BigInt', () => {
    const stored = (value: unknown) => restoredEntry({}, { bridgeInSourceAmount: value }).bridgeInSourceAmount;

    it.each(separating)('reads the number 10.6555 %s as %s', (kind, expected) => {
      expect(formatMoneyAmount(stored(10.6555), kind)).toBe(expected);
    });

    it('reads a typed number exactly', () => {
      expect(formatMoneyAmount(stored(0.015), 'typed', 'ETH')).toBe('0.015');
      expect(formatMoneyAmount(stored(1e21), 'typed')).toBe('1000000000000000000000');
    });

    it.each(kinds)('reads a BigInt as its value (%s)', kind => {
      expect(formatMoneyAmount(stored(12n), kind)).toBe('12');
    });

    // A one-element array stringifies to its element, so only the type check keeps ['12'] from reading 12.
    it('reads any other shape as 0 when typed and passes it through when rounded', () => {
      const shape = { amount: '12' };
      const list = ['12'];
      expect(formatMoneyAmount(stored(shape), 'typed')).toBe('0');
      expect(formatMoneyAmount(stored(list), 'typed')).toBe('0');
      expect(formatMoneyAmount(stored(null), 'typed')).toBe('0');
      expect(formatMoneyAmount(stored(shape), 'receives')).toBe(shape);
      expect(formatMoneyAmount(stored(shape), 'pays')).toBe(shape);
      expect(formatMoneyAmount(stored(list), 'receives')).toBe(list);
      expect(formatMoneyAmount(stored(list), 'pays')).toBe(list);
    });
  });
});

// What a received row credited: its base-unit amount scaled by the delivered faucet, rounded down.
describe('creditedAmount', () => {
  it('scales the amount by the faucet and rounds it down at the asset precision', () => {
    mockFormatAmount.mockReturnValueOnce('150.126456');

    expect(creditedAmount(150_126_456n, { symbol: 'USDC', name: 'USDC', decimals: 6 })).toBe('150.12');
    expect(mockFormatAmount).toHaveBeenCalledWith(150_126_456n, 6);
  });

  it('keeps six decimals for a credited ETH amount', () => {
    mockFormatAmount.mockReturnValueOnce('0.015123456789');

    expect(creditedAmount(15_123_456_789_000_000n, { symbol: 'ETH', name: 'Ether', decimals: 18 })).toBe('0.015123');
  });

  it('withholds the amount when the faucet scale is a guess or the row has no amount', () => {
    expect(creditedAmount(100n, UNKNOWN_METADATA)).toBeUndefined();
    expect(creditedAmount(100n, undefined)).toBeUndefined();
    expect(creditedAmount(undefined, { symbol: 'USDC', name: 'USDC', decimals: 6 })).toBeUndefined();
    expect(mockFormatAmount).not.toHaveBeenCalled();
  });
});

describe('bridgeOutBadgeStatusOf', () => {
  const completed = { status: ITransactionStatus.Completed };

  it('is in progress from the completed Miden side until the other chain has the money', () => {
    expect(bridgeOutBadgeStatusOf({ ...completed, bridgeProvider: 'epoch' })).toBe('inProgress');
    expect(bridgeOutBadgeStatusOf({ ...completed, bridgeProvider: 'epoch', bridgeEpochStatus: 'confirmed' })).toBe(
      'confirmed'
    );
    expect(bridgeOutBadgeStatusOf({ ...completed, bridgeProvider: 'agglayer', bridgeClaimStatus: 'ready' })).toBe(
      'inProgress'
    );
    expect(bridgeOutBadgeStatusOf({ ...completed, bridgeProvider: 'agglayer', bridgeClaimStatus: 'claimed' })).toBe(
      'confirmed'
    );
  });

  it('stays pending while the Miden side runs, and failed when that side failed', () => {
    expect(bridgeOutBadgeStatusOf({ status: ITransactionStatus.GeneratingTransaction, bridgeProvider: 'epoch' })).toBe(
      'pending'
    );
    expect(
      bridgeOutBadgeStatusOf({
        status: ITransactionStatus.Failed,
        bridgeProvider: 'epoch',
        bridgeEpochStatus: 'confirmed'
      })
    ).toBe('failed');
  });
});

describe('bridgeBadgeStatusOf for a USDCx deposit', () => {
  const deposit = (overrides: Partial<IHistoryEntry>) =>
    bridgeEntry({ txType: 'bridged-receive', bridgeInProvider: 'usdcx', ...overrides });

  it('keeps a USDCx deposit pending until the minted note is received', () => {
    expect(bridgeBadgeStatusOf(deposit({ bridgeInPhase: 'delivering' }))).toBe('pending');
    expect(bridgeBadgeStatusOf(deposit({ bridgeInPhase: 'received' }))).toBe('completed');
    expect(bridgeBadgeStatusOf(deposit({ bridgeInPhase: 'ready' }))).toBe('pending');
  });

  it('reads Completed on the consume of the minted note', () => {
    expect(bridgeBadgeStatusOf(deposit({ txType: 'consume' }))).toBe('completed');
  });

  it('reads Stopped before sending for a proven original pre-source stop, not a pending or failed delivery', () => {
    const stopped = Object.assign(deposit({ bridgeInPhase: 'submitting' }), { bridgeInStoppedBeforeSource: true });
    expect(bridgeBadgeStatusOf(stopped)).toBe('stoppedBeforeSource');
    expect(hasOwnBridgeBadge(stopped)).toBe(true);
  });

  it('does not turn a restored, unresolved, or failed receive into a proven pre-source stop', () => {
    const cases: Partial<IHistoryEntry>[] = [
      { restoredFromBackup: true, bridgeInPhase: 'submitting' },
      { bridgeInPhase: 'delivering' },
      { bridgeInPhase: 'failed' }
    ];
    for (const overrides of cases) {
      const entry = Object.assign(deposit(overrides), { bridgeInStoppedBeforeSource: true });
      expect(bridgeBadgeStatusOf(entry)).toBe(overrides.bridgeInPhase === 'failed' ? 'failed' : 'pending');
    }
  });

  it('reads Failed for a failed deposit', () => {
    expect(bridgeBadgeStatusOf(deposit({ bridgeInPhase: 'failed' }))).toBe('failed');
  });

  it('reads Not added to balance while the claim of the minted note failed, also after a timeout', () => {
    const depositClaimFailed = {
      noteId: 'note-1',
      claimId: 'claim-1',
      failedAt: 1_700_000_000,
      failureCount: 1,
      nextAttemptAt: 1_700_000_900
    };
    expect(bridgeBadgeStatusOf(deposit({ bridgeInPhase: 'ready', depositClaimFailed }))).toBe('depositClaimFailed');
    expect(
      bridgeBadgeStatusOf(deposit({ bridgeInPhase: 'failed', status: ITransactionStatus.Failed, depositClaimFailed }))
    ).toBe('depositClaimFailed');
  });

  it('keeps Confirmed for a received deposit of another route', () => {
    expect(
      bridgeBadgeStatusOf(
        bridgeEntry({ txType: 'bridged-receive', bridgeInProvider: 'epoch', bridgeInPhase: 'received' })
      )
    ).toBe('confirmed');
  });
});

describe('bridgeBadgeStatusOf for a NEAR Intents deposit', () => {
  const deadline = Date.parse(paymentTracking().fundingDeadline ?? '');
  const pastGrace = deadline + NEAR_INTENTS_DEPOSIT_EXPIRY_GRACE_MS + 60_000;
  const deposit = (tracking: Partial<IOneClickTrackingData>, overrides: Partial<IHistoryEntry> = {}) =>
    bridgeEntry({
      txType: 'bridged-receive',
      bridgeInProvider: 'near-intents',
      bridgeInPhase: 'submitting',
      oneClickTracking: paymentTracking(tracking),
      ...overrides
    });

  it('reads Waiting for deposit before the funding deadline while 1Click saw no deposit', () => {
    expect(bridgeBadgeStatusOf(deposit({}), deadline - 1)).toBe('awaitingDeposit');
    expect(
      bridgeBadgeStatusOf(deposit({ phase: 'pending-deposit', providerStatus: 'PENDING_DEPOSIT' }), deadline - 1)
    ).toBe('awaitingDeposit');
    // The icon keeps the in-flight bridge status.
    expect(bridgeStatusOf(deposit({}), deadline - 1)).toBe('pending');
  });

  it('reads Pending for a waiting deposit that already has a known origin transaction', () => {
    const originTransactionHash = `0x${'a'.repeat(64)}`;
    const submitted = deposit({ phase: 'depositing', providerStatus: undefined, originTransactionHash });
    const awaitingProvider = deposit(
      { phase: 'pending-deposit', providerStatus: 'PENDING_DEPOSIT', originTransactionHash },
      { bridgeInOutputAmount: '45.91', bridgeInOutputSymbol: 'USDCx' }
    );
    for (const now of [deadline - 1, deadline, pastGrace]) {
      expect(bridgeBadgeStatusOf(submitted, now)).toBe('pending');
      expect(bridgeBadgeStatusOf(awaitingProvider, now)).toBe('pending');
      expect(bridgeStatusOf(awaitingProvider, now)).toBe('pending');
    }
    expect(bridgeInRowDisplay(TEST_BRIDGE_CONFIG_SNAPSHOT, awaitingProvider, pastGrace).outAmount).toBe('45.91');

    const noHash = deposit({ originTransactionHash: '' });
    expect(bridgeBadgeStatusOf(noHash, deadline - 1)).toBe('awaitingDeposit');
    expect(bridgeBadgeStatusOf(noHash, deadline)).toBe('expired');

    const incomplete = deposit({ phase: 'incomplete-deposit', originTransactionHash });
    expect(bridgeBadgeStatusOf(incomplete, deadline - 1)).toBe('awaitingDeposit');
    expect(bridgeBadgeStatusOf(incomplete, pastGrace)).toBe('awaitingDeposit');
  });

  it('reads Waiting for deposit for an incomplete deposit, also past the deadline, as the deposit page keeps it open', () => {
    const incomplete = deposit({ phase: 'incomplete-deposit', providerStatus: 'INCOMPLETE_DEPOSIT' });
    expect(bridgeBadgeStatusOf(incomplete, deadline - 1)).toBe('awaitingDeposit');
    expect(bridgeBadgeStatusOf(incomplete, pastGrace)).toBe('awaitingDeposit');
  });

  it('reads Expired from the funding deadline with no grace time, before the reconciler records it', () => {
    expect(bridgeBadgeStatusOf(deposit({}), deadline)).toBe('expired');
    expect(bridgeBadgeStatusOf(deposit({}), deadline + 1)).toBe('expired');
    expect(
      bridgeBadgeStatusOf(deposit({ phase: 'pending-deposit', providerStatus: 'PENDING_DEPOSIT' }), deadline + 1)
    ).toBe('expired');
    expect(bridgeBadgeStatusOf(deposit({}), pastGrace)).toBe('expired');
  });

  it('reads Expired, not Failed, once the reconciler records the expiry', () => {
    const expired = deposit({ phase: 'expired' }, { bridgeInPhase: 'failed' });
    expect(bridgeBadgeStatusOf(expired, deadline - 1)).toBe('expired');
    expect(bridgeStatusOf(expired)).toBe('expired');
  });

  it('reads Pending past the deadline once 1Click saw the deposit', () => {
    expect(
      bridgeBadgeStatusOf(deposit({ phase: 'known-deposit-tx', providerStatus: 'KNOWN_DEPOSIT_TX' }), pastGrace)
    ).toBe('pending');
    expect(bridgeBadgeStatusOf(deposit({ phase: 'processing', providerStatus: 'PROCESSING' }), pastGrace)).toBe(
      'pending'
    );
    expect(bridgeBadgeStatusOf(deposit({ phase: 'arriving', providerStatus: 'SUCCESS' }), pastGrace)).toBe('pending');
  });

  it('walks Waiting for deposit, then Pending, then Confirmed', () => {
    const now = deadline - 60_000;
    const steps: Array<[Partial<IOneClickTrackingData>, Partial<IHistoryEntry>]> = [
      [{ phase: 'depositing' }, { bridgeInPhase: 'submitting' }],
      [{ phase: 'pending-deposit', providerStatus: 'PENDING_DEPOSIT' }, { bridgeInPhase: 'delivering' }],
      [{ phase: 'incomplete-deposit', providerStatus: 'INCOMPLETE_DEPOSIT' }, { bridgeInPhase: 'delivering' }],
      [{ phase: 'known-deposit-tx', providerStatus: 'KNOWN_DEPOSIT_TX' }, { bridgeInPhase: 'delivering' }],
      [{ phase: 'processing', providerStatus: 'PROCESSING' }, { bridgeInPhase: 'delivering' }],
      [{ phase: 'arriving', providerStatus: 'SUCCESS' }, { bridgeInPhase: 'delivering' }],
      [{ phase: 'delivered', providerStatus: 'SUCCESS' }, { bridgeInPhase: 'received' }]
    ];
    const words = steps.map(([tracking, row]) => bridgeBadgeStatusOf(deposit(tracking, row), now));
    expect(words).toEqual([
      'awaitingDeposit',
      'awaitingDeposit',
      'awaitingDeposit',
      'pending',
      'pending',
      'pending',
      'confirmed'
    ]);
  });

  it('keeps Failed for a failed or refunded deposit', () => {
    expect(bridgeBadgeStatusOf(deposit({ phase: 'refunded' }, { bridgeInPhase: 'failed' }), pastGrace)).toBe('failed');
  });

  it('keeps Failed for a failed Miden row, and the plain status for a restored row', () => {
    expect(bridgeBadgeStatusOf(deposit({}, { status: ITransactionStatus.Failed }), deadline - 1)).toBe('failed');
    expect(bridgeBadgeStatusOf(deposit({}, { restoredFromBackup: true }), deadline - 1)).toBe('pending');
  });
});

describe('bridgeInRowDisplay for a NEAR Intents deposit', () => {
  const deadline = Date.parse(paymentTracking().fundingDeadline ?? '');
  const deposit = (tracking: Partial<IOneClickTrackingData> = {}) =>
    bridgeEntry({
      txType: 'bridged-receive',
      bridgeInProvider: 'near-intents',
      bridgeInPhase: 'delivering',
      bridgeInOutputAmount: '45.91',
      bridgeInOutputSymbol: 'USDCx',
      oneClickTracking: paymentTracking(tracking)
    });

  it('shows the amount while the deposit waits, and none once it shows as expired', () => {
    expect(bridgeInRowDisplay(TEST_BRIDGE_CONFIG_SNAPSHOT, deposit(), deadline - 1).outAmount).toBe('45.91');
    const expired = bridgeInRowDisplay(TEST_BRIDGE_CONFIG_SNAPSHOT, deposit(), deadline);
    expect(expired.status).toBe('expired');
    expect(expired.outAmount).toBeUndefined();
    expect(bridgeInRowDisplay(TEST_BRIDGE_CONFIG_SNAPSHOT, deposit({ phase: 'expired' }), deadline - 1).outAmount).toBe(
      undefined
    );
  });

  it('keeps the amount of a deposit that 1Click saw, past the deadline', () => {
    expect(
      bridgeInRowDisplay(TEST_BRIDGE_CONFIG_SNAPSHOT, deposit({ phase: 'processing' }), deadline + 60_000).outAmount
    ).toBe('45.91');
  });
});

describe('nextNearIntentsEntryExpiryAt', () => {
  const deadline = Date.parse(paymentTracking().fundingDeadline ?? '');
  const deposit = (tracking: Partial<IOneClickTrackingData>) =>
    bridgeEntry({
      txType: 'bridged-receive',
      bridgeInProvider: 'near-intents',
      oneClickTracking: paymentTracking(tracking)
    });

  it('gives the earliest deadline still ahead of now among waiting deposits', () => {
    const later = new Date(deadline + 60_000).toISOString();
    const entries = [
      deposit({ fundingDeadline: later }),
      deposit({}),
      deposit({ phase: 'processing' }),
      bridgeEntry({ txType: 'bridged-send' })
    ];
    expect(nextNearIntentsEntryExpiryAt(entries, deadline - 1)).toBe(deadline);
    expect(nextNearIntentsEntryExpiryAt(entries, deadline)).toBe(deadline + 60_000);
    expect(nextNearIntentsEntryExpiryAt(entries, deadline + 60_000)).toBeUndefined();
  });

  it('gives nothing for an incomplete or a seen deposit', () => {
    expect(nextNearIntentsEntryExpiryAt([deposit({ phase: 'incomplete-deposit' })], deadline - 1)).toBeUndefined();
    expect(nextNearIntentsEntryExpiryAt([deposit({ phase: 'arriving' })], deadline - 1)).toBeUndefined();
  });
});

describe('nearIntentsDepositProgressOf', () => {
  const deadline = Date.parse(paymentTracking().fundingDeadline ?? '');
  const incomplete = (
    depositedAmount: string | undefined,
    overrides: Partial<IOneClickTrackingData> = {}
  ): IOneClickTrackingData => {
    const tracking = paymentTracking({
      phase: 'incomplete-deposit',
      providerStatus: 'INCOMPLETE_DEPOSIT',
      ...overrides
    });
    if (depositedAmount === undefined) return tracking;
    return {
      ...tracking,
      statusResponse: {
        correlationId: 'c',
        quoteResponse: tracking.quote,
        status: 'INCOMPLETE_DEPOSIT',
        updatedAt: '2026-11-10T14:28:00Z',
        swapDetails: {
          depositedAmount,
          intentHashes: [],
          nearTxHashes: [],
          originChainTxHashes: [],
          destinationChainTxHashes: []
        }
      }
    };
  };

  it('gives the deposited part of the quoted amount, rounded down', () => {
    expect(nearIntentsDepositProgressOf(incomplete('20000000'), deadline - 1)).toEqual({
      deposited: 20_000_000n,
      total: 46_000_000n,
      progress: { value: 43.4, text: '43.4' }
    });
  });

  it('gives a part above zero that rounds to zero as below 0.1 percent', () => {
    expect(nearIntentsDepositProgressOf(incomplete('1'), deadline - 1)?.progress).toEqual({ value: 0, text: '<0.1' });
  });

  it('gives nothing for a value that is not base units, a missing value or a zero total', () => {
    expect(nearIntentsDepositProgressOf(incomplete('1.5'), deadline - 1)).toBeUndefined();
    expect(nearIntentsDepositProgressOf(incomplete(undefined), deadline - 1)).toBeUndefined();
    const zeroTotal = incomplete('1');
    expect(
      nearIntentsDepositProgressOf(
        { ...zeroTotal, quote: { ...zeroTotal.quote, quote: { ...zeroTotal.quote.quote, amountIn: '0' } } },
        deadline - 1
      )
    ).toBeUndefined();
  });

  it('gives nothing for any phase but an incomplete deposit, or an outbound row', () => {
    expect(
      nearIntentsDepositProgressOf(incomplete('20000000', { phase: 'pending-deposit' }), deadline - 1)
    ).toBeUndefined();
    expect(nearIntentsDepositProgressOf(incomplete('46000000', { phase: 'delivered' }), deadline - 1)).toBeUndefined();
    expect(nearIntentsDepositProgressOf(incomplete('20000000', { phase: 'expired' }), deadline - 1)).toBeUndefined();
    expect(
      nearIntentsDepositProgressOf(incomplete('20000000', { direction: 'miden-to-evm' }), deadline - 1)
    ).toBeUndefined();
  });
});

describe('bridgeBadgeStatusOf for an Epoch deposit locked in The Compact (#2120)', () => {
  const lock = {
    sponsorAddress: '0x00000000000000000000000000000000000000aa',
    chainId: 11155111,
    lockId: '42',
    tokenAddress: '0x0000000000000000000000000000000000000002',
    isNative: false,
    amount: '1000000',
    taskTypeString: 'task',
    intentData: {},
    lockedAt: 1
  };
  const locked = (overrides: Partial<IHistoryEntry>) =>
    bridgeEntry({
      txType: 'bridged-receive',
      bridgeInProvider: 'epoch',
      bridgeInPhase: 'failed',
      bridgeInLockedDeposit: lock,
      ...overrides
    });

  it('reads Deposit locked, and Deposit withdrawn once the deposit went back', () => {
    expect(hasOwnBridgeBadge(locked({}))).toBe(true);
    expect(bridgeBadgeStatusOf(locked({}))).toBe('depositLocked');
    expect(bridgeBadgeStatusOf(locked({ bridgeInLockedDeposit: { ...lock, withdrawnAt: 2 } }))).toBe(
      'depositWithdrawn'
    );
  });

  it('reads Not bridged with no Miden amount once the funds are at the deposit address, and Failed before that', () => {
    const emptied = { bridgeInLockedDeposit: { ...lock, emptiedAt: 2 }, bridgeInOutputAmount: '11.39' };
    const failed = locked(emptied);
    const returned = locked({ ...emptied, bridgeInFundsAtSource: true });

    expect(bridgeBadgeStatusOf(failed)).toBe('failed');
    expect(bridgeBadgeStatusOf(returned)).toBe('notBridged');
    expect(bridgeInRowDisplay(TEST_BRIDGE_CONFIG_SNAPSHOT, failed).outAmount).toBe('11.39');
    expect(bridgeInRowDisplay(TEST_BRIDGE_CONFIG_SNAPSHOT, returned)).toMatchObject({
      status: 'notBridged',
      outAmount: undefined
    });
  });

  it('keeps the states that win over Not bridged', () => {
    expect(bridgeBadgeStatusOf(locked({ bridgeInFundsAtSource: true }))).toBe('depositLocked');
    expect(bridgeStatusOf(locked({ bridgeInPhase: 'received', bridgeInFundsAtSource: true }))).toBe('confirmed');
  });

  it('reads the normal bridge status after a retry registered the deposit again', () => {
    const retried = locked({ bridgeInPhase: 'delivering', bridgeInLockedDeposit: { ...lock, reallocatedAt: 2 } });
    expect(hasOwnBridgeBadge(retried)).toBe(false);
    expect(bridgeBadgeStatusOf(retried)).toBe('pending');
  });

  it('shows the recorded lock status for a restored row', () => {
    const restored = locked({ restoredFromBackup: true });
    expect(hasOwnBridgeBadge(restored)).toBe(true);
    expect(bridgeBadgeStatusOf(restored)).toBe('depositLocked');
  });
});

describe('USDCx withdrawal stages', () => {
  it('keeps Burn confirmed until the destination balance check confirms arrival', () => {
    const entry = bridgeEntry({
      txType: 'bridged-send',
      bridgeProvider: 'usdcx',
      usdcxBurn: { noteId: 'note', destinationDomain: 26, phase: 'confirmed' }
    });
    expect(bridgeBadgeStatusOf(entry)).toBe('burnConfirmed');
    expect(bridgeStatusOf(entry)).toBe('pending');
    const arrived: IHistoryEntry = {
      ...entry,
      usdcxBurn: {
        noteId: 'note',
        destinationDomain: 26,
        phase: 'confirmed',
        destinationBalanceConfirmed: { balance: '1000000', blockNumber: '101' }
      }
    };
    expect(bridgeBadgeStatusOf(arrived)).toBe('confirmed');
    expect(bridgeStatusOf(arrived)).toBe('confirmed');
  });
});

describe('USDCx payout badge', () => {
  const HOUR = 3_600_000;
  const NOW = 1_800_000_000_000;
  const payout = { transactionHash: `0x${'b'.repeat(64)}`, blockNumber: '120', value: '2436500' } as const;
  const burn = (extra: Partial<NonNullable<IHistoryEntry['usdcxBurn']>> = {}): IHistoryEntry =>
    bridgeEntry({
      txType: 'bridged-send',
      bridgeProvider: 'usdcx',
      bridgeSettledAt: NOW - 3 * HOUR,
      usdcxBurn: {
        noteId: '0x' + 'ab'.repeat(32),
        destinationDomain: 26,
        phase: 'confirmed',
        destinationBalanceBefore: { balance: '0', blockNumber: '100' },
        ...extra
      }
    });

  it('reads Confirmed on a recorded payout', () => {
    const paid = burn({ payout });
    expect(bridgeBadgeStatusOf(paid, NOW)).toBe('confirmed');
    expect(bridgeStatusOf(paid)).toBe('confirmed');
  });

  it('reads Confirmed on a legacy balance confirmation', () => {
    const legacy = burn({ destinationBalanceConfirmed: { balance: '1000000', blockNumber: '101' } });
    expect(bridgeBadgeStatusOf(legacy, NOW)).toBe('confirmed');
    expect(bridgeStatusOf(legacy)).toBe('confirmed');
  });

  it('reads Payout delayed 2 hours after the burn confirmed without a payout', () => {
    expect(bridgeBadgeStatusOf(burn({ confirmedAt: NOW - 2 * HOUR }), NOW)).toBe('payoutDelayed');
    expect(bridgeBadgeStatusOf(burn({ confirmedAt: NOW - 2 * HOUR }), NOW)).not.toBe('burnConfirmed');
    // A row confirmed before confirmedAt existed counts from when it settled.
    expect(bridgeBadgeStatusOf(burn(), NOW)).toBe('payoutDelayed');
  });

  it('reads Burn confirmed before 2 hours', () => {
    expect(bridgeBadgeStatusOf(burn({ confirmedAt: NOW - 2 * HOUR + 1 }), NOW)).toBe('burnConfirmed');
    expect(bridgeBadgeStatusOf({ ...burn(), bridgeSettledAt: NOW - HOUR }, NOW)).toBe('burnConfirmed');
    expect(bridgeBadgeStatusOf({ ...burn(), bridgeSettledAt: undefined }, NOW)).toBe('burnConfirmed');
  });

  it('never reads Payout delayed on a balance-confirmed row', () => {
    const legacy = burn({
      confirmedAt: NOW - 30 * HOUR,
      destinationBalanceConfirmed: { balance: '1000000', blockNumber: '101' }
    });
    expect(bridgeBadgeStatusOf(legacy, NOW)).toBe('confirmed');
    expect(bridgeBadgeStatusOf(burn({ confirmedAt: NOW - 30 * HOUR, payout }), NOW)).toBe('confirmed');
  });

  it('a restored row never reads Payout delayed', () => {
    const restored = { ...burn({ confirmedAt: NOW - 30 * HOUR }), restoredFromBackup: true };
    expect(bridgeBadgeStatusOf(restored, NOW)).toBe('burnConfirmed');
  });

  it('a row without a saved snapshot can read Payout delayed', () => {
    const old = burn({ confirmedAt: NOW - 30 * HOUR, destinationBalanceBefore: undefined });
    expect(bridgeBadgeStatusOf(old, NOW)).toBe('payoutDelayed');
  });

  it('never reads Payout delayed before the burn confirmed', () => {
    expect(bridgeBadgeStatusOf(burn({ phase: 'consuming' }), NOW)).toBe('burnConsuming');
    expect(bridgeBadgeStatusOf(burn({ phase: 'pending' }), NOW)).toBe('burnPending');
  });
});

describe('bridgeStatusOf', () => {
  // ITransactionStatus.Failed === 3. A failed Miden tx never created a deposit,
  // so its terminal status must beat the route's own (initially pending) metadata.
  it('reports a failed Miden transaction as failed regardless of route metadata', () => {
    expect(bridgeStatusOf(bridgeEntry({ status: 3, bridgeProvider: 'agglayer', bridgeClaimStatus: 'pending' }))).toBe(
      'failed'
    );
  });

  it.each([
    ['ready', 'confirmed'],
    ['received', 'confirmed'],
    ['failed', 'failed'],
    [undefined, 'pending']
  ])('maps the inbound bridge phase %s', (bridgeInPhase, expected) => {
    expect(
      bridgeStatusOf(
        bridgeEntry({ txType: 'bridged-receive', bridgeInPhase: bridgeInPhase as IHistoryEntry['bridgeInPhase'] })
      )
    ).toBe(expected);
  });

  it('maps the agglayer claim lifecycle', () => {
    expect(bridgeStatusOf(bridgeEntry({ bridgeProvider: 'agglayer', bridgeClaimStatus: 'claimed' }))).toBe('confirmed');
    expect(bridgeStatusOf(bridgeEntry({ bridgeProvider: 'agglayer', bridgeClaimStatus: 'failed' }))).toBe('failed');
    expect(bridgeStatusOf(bridgeEntry({ bridgeProvider: 'agglayer', bridgeClaimStatus: 'pending' }))).toBe('pending');
  });

  it('defaults an agglayer row with no claim status to pending', () => {
    expect(bridgeStatusOf(bridgeEntry({ bridgeProvider: 'agglayer' }))).toBe('pending');
  });

  it('uses the polled intent status for the epoch route', () => {
    expect(bridgeStatusOf(bridgeEntry({ bridgeProvider: 'epoch', bridgeEpochStatus: 'confirmed' }))).toBe('confirmed');
    expect(bridgeStatusOf(bridgeEntry({ bridgeProvider: 'epoch', bridgeEpochStatus: 'failed' }))).toBe('failed');
  });

  it('defaults an epoch row with no polled status to pending', () => {
    expect(bridgeStatusOf(bridgeEntry({ bridgeProvider: 'epoch' }))).toBe('pending');
  });

  it.each([
    ['depositing', 'pending'],
    ['processing', 'pending'],
    ['arriving', 'pending'],
    ['delivered', 'confirmed'],
    ['refunded', 'failed'],
    ['failed', 'failed'],
    ['expired', 'expired']
  ] as const)('maps the near-intents outbound phase %s', (phase, expected) => {
    expect(
      bridgeStatusOf(
        bridgeEntry({
          bridgeProvider: 'near-intents',
          oneClickTracking: paymentTracking({ direction: 'miden-to-evm', phase })
        })
      )
    ).toBe(expected);
  });

  it('reads a near-intents send as in progress once its Miden side completed', () => {
    const entry = bridgeEntry({
      bridgeProvider: 'near-intents',
      oneClickTracking: paymentTracking({ direction: 'miden-to-evm', phase: 'processing' })
    });
    expect(bridgeBadgeStatusOf({ ...entry, status: ITransactionStatus.Completed })).toBe('inProgress');
    expect(bridgeBadgeStatusOf({ ...entry, status: ITransactionStatus.GeneratingTransaction })).toBe('pending');
  });

  it('defaults a near-intents outbound row without tracking to pending and keeps own badge', () => {
    const entry = bridgeEntry({ bridgeProvider: 'near-intents' });
    expect(bridgeStatusOf(entry)).toBe('pending');
    expect(hasOwnBridgeBadge(entry)).toBe(true);
  });
});

describe('bridgeRowDisplay', () => {
  it.each([
    { chainId: 1, network: 'Ethereum' },
    { chainId: 11155111, network: 'Sepolia' },
    { chainId: 8453, network: 'Base' },
    { chainId: 999999, network: '999999' }
  ])('shows the saved Agglayer destination chain $chainId', ({ chainId, network }) => {
    const entry = bridgeEntry({
      token: 'ETH',
      bridgeProvider: 'agglayer',
      bridgeDestinationNetwork: 0,
      bridgeAgglayerRoute: {
        chainId,
        contractAddress: '0x0000000000000000000000000000000000000001',
        midenBridgeId: '0xbridge',
        indexerUrl: 'https://indexer.example',
        rollupId: 1,
        evmNetworkId: 0
      }
    });

    expect(bridgeRowDisplay(UNLOADED, entry).network).toBe(network);
  });

  it('keeps Sepolia for an older Agglayer row without a saved route', () => {
    expect(
      bridgeRowDisplay(UNLOADED, bridgeEntry({ bridgeProvider: 'agglayer', bridgeDestinationNetwork: 0 })).network
    ).toBe('Sepolia');
  });

  it('shows the saved Epoch destination chain', () => {
    expect(
      bridgeRowDisplay(UNLOADED, bridgeEntry({ bridgeProvider: 'epoch', bridgeDestinationNetwork: 8453 })).network
    ).toBe('Base');
  });

  it('renders a near-intents outbound row with 1Click provider and non-EVM chain name', () => {
    expect(
      bridgeRowDisplay(
        UNLOADED,
        bridgeEntry({
          token: 'MUSDC',
          amount: '5',
          bridgeProvider: 'near-intents',
          bridgeDestinationNetwork: -1,
          bridgeDestinationChain: { id: 'sol', name: 'Solana' },
          bridgeOutputSymbol: 'USDC',
          bridgeOutputAmount: '4.95',
          oneClickTracking: paymentTracking({ direction: 'miden-to-evm', phase: 'delivered' })
        })
      )
    ).toEqual({
      inSymbol: 'MUSDC',
      outSymbol: 'USDC',
      inLabel: 'MUSDC',
      outLabel: 'USDC',
      outAmount: '4.95',
      providerLabel: '1Click',
      network: 'Solana',
      status: 'confirmed'
    });

    const nearIntentsNoQuote = bridgeRowDisplay(
      UNLOADED,
      bridgeEntry({
        token: 'MUSDC',
        amount: '5',
        bridgeProvider: 'near-intents',
        bridgeDestinationNetwork: 8453,
        bridgeOutputSymbol: 'ETH'
      })
    );
    expect(nearIntentsNoQuote.outSymbol).toBe('ETH');
    expect(nearIntentsNoQuote.outLabel).toBe('ETH');
    expect(nearIntentsNoQuote.outAmount).toBeUndefined();
    expect('amountLabel' in nearIntentsNoQuote).toBe(false);

    const nearIntentsQuoted = bridgeRowDisplay(
      UNLOADED,
      bridgeEntry({
        token: 'MUSDC',
        amount: '5',
        bridgeProvider: 'near-intents',
        bridgeDestinationNetwork: 8453,
        oneClickTracking: paymentTracking({
          direction: 'miden-to-evm',
          phase: 'processing',
          destinationAsset: { assetId: 'base-eth', blockchain: 'base', symbol: 'ETH', decimals: 18 },
          quote: {
            quote: { amountOutFormatted: '0.00219' }
          } as unknown as NonNullable<ReturnType<typeof paymentTracking>['quote']>
        })
      })
    );
    expect(nearIntentsQuoted.outAmount).toBe('0.00219');
    expect(nearIntentsQuoted.outLabel).toBe('ETH');
  });

  it('renders an epoch row from its quoted output', () => {
    expect(
      bridgeRowDisplay(
        UNLOADED,
        bridgeEntry({
          token: 'MIDEN',
          amount: '5',
          bridgeProvider: 'epoch',
          bridgeOutputSymbol: 'USDC',
          bridgeOutputAmount: '4.987654',
          bridgeEpochStatus: 'confirmed'
        })
      )
    ).toEqual({
      inSymbol: 'MIDEN',
      outSymbol: 'USDC',
      inLabel: 'MIDEN',
      outLabel: 'USDC',
      // Truncated, not rounded up: a quote must not promise more than it pays.
      outAmount: '4.98',
      providerLabel: 'Epoch',
      network: 'Sepolia',
      status: 'confirmed'
    });
  });

  it('rounds a stored quote down and drops the padding of a legacy display string', () => {
    const quoted = (bridgeOutputAmount: string) =>
      bridgeRowDisplay(
        UNLOADED,
        bridgeEntry({ token: 'MIDEN', amount: '5', bridgeProvider: 'epoch', bridgeOutputAmount })
      ).outAmount;

    expect(quoted('10.655599')).toBe('10.65');
    expect(quoted('12.00')).toBe('12');
    expect(quoted('0.00')).toBe('0');
  });

  it.each(['NEAR', 'WBTC', 'USDC', 'ETH', 'MIDEN'])(
    'uses %s on both sides of an Agglayer withdrawal without an output symbol',
    token => {
      expect(
        bridgeRowDisplay(
          UNLOADED,
          bridgeEntry({ token, amount: '1.2', bridgeProvider: 'agglayer', bridgeClaimStatus: 'claimed' })
        )
      ).toEqual({
        inSymbol: token,
        outSymbol: token,
        inLabel: token,
        outLabel: token,
        outAmount: '1.2',
        providerLabel: 'Agglayer',
        network: 'Sepolia',
        status: 'confirmed'
      });
    }
  );

  it('keeps the saved Agglayer output symbol', () => {
    expect(
      bridgeRowDisplay(UNLOADED, bridgeEntry({ token: 'WETH', bridgeProvider: 'agglayer', bridgeOutputSymbol: 'ETH' }))
    ).toMatchObject({ inSymbol: 'WETH', outSymbol: 'ETH', outLabel: 'ETH' });
  });

  it('falls back to em dash / USDC / "Bridge" when the row carries no provider or token', () => {
    expect(bridgeRowDisplay(UNLOADED, bridgeEntry({}))).toEqual({
      inSymbol: '—',
      outSymbol: 'USDC',
      inLabel: NO_TOKEN,
      outLabel: 'USDC',
      outAmount: undefined,
      providerLabel: 'Bridge',
      network: 'Sepolia',
      status: 'pending'
    });
  });

  // Proves the value HistoryItem/HistoryView render for a bridge-out list row: neither
  // reformats `outAmount` themselves, so this function's return is the list row's amount.
  // An agglayer row never carries a quoted output (that field is Epoch-only), so this is the
  // typed Miden-side send amount and must show as entered, not cut to two decimals.
  it('shows a Slow-route amount as entered in the fallback path, not cut to two decimals', () => {
    expect(
      bridgeRowDisplay(UNLOADED, bridgeEntry({ token: 'ETH', amount: '0.015', bridgeProvider: 'agglayer' })).outAmount
    ).toBe('0.015');
  });

  it('omits amountLabel on Circle xReserve bridgeRowDisplay output', () => {
    const xReserve = bridgeRowDisplay(UNLOADED, bridgeEntry({ token: 'USDC', amount: '10', bridgeProvider: 'usdcx' }));
    expect(xReserve.outAmount).toBe('10');
    expect(xReserve.outLabel).toBe('USDC');
    expect('amountLabel' in xReserve).toBe(false);
  });
});

describe('loadedActivityOneClickTracking & historySecondaryAddressOf', () => {
  it('reads 1Click tracking and destination recipient consistently across bridged-send, legacy send, and bridged-receive', () => {
    const baseOutbound = paymentTracking({ direction: 'miden-to-evm' });
    const outbound = paymentTracking({
      direction: 'miden-to-evm',
      request: {
        ...baseOutbound.request,
        recipient: 'So1anaRecipient11111111111111111111111111111'
      }
    });
    const inbound = paymentTracking({ direction: 'evm-to-miden' });

    const legacySend = {
      id: 'legacy-1',
      type: 'send',
      secondaryAccountId: 'mtst1deposit',
      extraInputs: { oneClick: outbound }
    } as ITransaction;
    const nearBridged = {
      id: 'near-1',
      type: 'bridged-send',
      secondaryAccountId: 'mtst1deposit',
      extraInputs: { provider: 'near-intents', destinationAddress: '0xdest', oneClick: outbound }
    } as ITransaction;
    const epochBridged = {
      id: 'epoch-1',
      type: 'bridged-send',
      secondaryAccountId: 'mtst1alloc',
      extraInputs: { provider: 'epoch', destinationAddress: '0xepochdest', oneClick: outbound }
    } as ITransaction;
    const receive = {
      id: 'recv-1',
      type: 'bridged-receive',
      secondaryAccountId: 'mtst1sender',
      extraInputs: { oneClick: inbound }
    } as ITransaction;
    const plain = {
      id: 'plain-1',
      type: 'send',
      secondaryAccountId: 'mtst1friend'
    } as ITransaction;

    expect(loadedActivityOneClickTracking(legacySend)).toBe(outbound);
    expect(loadedActivityOneClickTracking(nearBridged)).toBe(outbound);
    expect(loadedActivityOneClickTracking(epochBridged)).toBeUndefined();
    expect(loadedActivityOneClickTracking(receive)).toBe(inbound);
    expect(loadedActivityOneClickTracking(plain)).toBeUndefined();

    expect(historySecondaryAddressOf(legacySend)).toBe('So1anaRecipient11111111111111111111111111111');
    expect(historySecondaryAddressOf(nearBridged)).toBe('0xdest');
    expect(historySecondaryAddressOf(epochBridged)).toBe('0xepochdest');
    expect(historySecondaryAddressOf(plain)).toBe('mtst1friend');
  });
});

describe('isBridgeInEntry', () => {
  it('is true only for a consume row tagged with a bridge-in provider', () => {
    expect(isBridgeInEntry(bridgeEntry({ txType: 'consume', bridgeInProvider: 'epoch' }))).toBe(true);
  });

  it('is false for an untagged consume row', () => {
    expect(isBridgeInEntry(bridgeEntry({ txType: 'consume' }))).toBe(false);
  });

  it('is false for a non-consume row even when tagged', () => {
    expect(isBridgeInEntry(bridgeEntry({ txType: 'send', bridgeInProvider: 'agglayer' }))).toBe(false);
  });
});

describe('bridgeInRowDisplay', () => {
  it('flips the direction: EVM source token in, Miden token out', () => {
    expect(
      bridgeInRowDisplay(
        UNLOADED,
        bridgeEntry({
          txType: 'consume',
          token: 'MIDEN',
          amount: '3',
          bridgeInProvider: 'agglayer',
          bridgeInSourceSymbol: 'ETH'
        })
      )
    ).toEqual({
      inSymbol: 'ETH',
      outSymbol: 'MIDEN',
      inLabel: 'ETH',
      outLabel: 'MIDEN',
      outAmount: '3',
      providerLabel: 'Agglayer',
      network: 'Miden',
      status: 'confirmed'
    });
  });

  // Once the note is consumed the row's own amount is the truth, so a `received`
  // phase wins over the quoted output amount even on a bridged-receive row.
  it('prefers the row amount over the quoted output once the phase is received', () => {
    expect(
      bridgeInRowDisplay(
        UNLOADED,
        bridgeEntry({
          txType: 'bridged-receive',
          bridgeInPhase: 'received',
          amount: '7',
          bridgeInOutputAmount: '99',
          bridgeInProvider: 'epoch'
        })
      ).outAmount
    ).toBe('7');
  });

  // The list row and the detail hero both read this, so a received amount is rounded here, once.
  it("rounds a received bridge-in's credited amount down at the asset precision", () => {
    const received = (amount: string, symbol: string) =>
      bridgeInRowDisplay(
        UNLOADED,
        bridgeEntry({
          txType: 'bridged-receive',
          bridgeInPhase: 'received',
          amount,
          bridgeInOutputAmount: '99',
          bridgeInOutputSymbol: symbol,
          bridgeInProvider: 'epoch'
        })
      ).outAmount;

    expect(received('150.126456', 'USDC')).toBe('150.12');
    expect(received('0.0151236567', 'ETH')).toBe('0.015123');
  });

  it('shows an in-flight "you receive" amount as typed, without padding', () => {
    const inFlight = (bridgeInOutputAmount: string) =>
      bridgeInRowDisplay(
        UNLOADED,
        bridgeEntry({
          txType: 'bridged-receive',
          bridgeInPhase: 'delivering',
          amount: '10',
          bridgeInOutputAmount,
          bridgeInProvider: 'epoch'
        })
      ).outAmount;

    expect(inFlight('10.6555')).toBe('10.6555');
    // A row written before the stored value went exact holds a padded display string.
    expect(inFlight('12.00')).toBe('12');
  });

  // Activity and Token Detail build this row during render, so a throw here takes the list down.
  it('shows an in-flight "you receive" a restored backup left as a number or a BigInt', () => {
    const inFlight = (bridgeInOutputAmount: unknown) =>
      bridgeInRowDisplay(
        UNLOADED,
        restoredEntry(
          { txType: 'bridged-receive', bridgeInPhase: 'delivering', amount: '10', bridgeInProvider: 'epoch' },
          { bridgeInOutputAmount }
        )
      ).outAmount;

    expect(inFlight(10.6555)).toBe('10.6555');
    expect(inFlight(12n)).toBe('12');
  });

  // With no stored "you receive" the row's own amount shows: a Slow row's is the typed amount, any other row's
  // (a row with no provider reads as Epoch) is the quote's tokenOut, which rounds down.
  describe('an in-flight bridge-in with no stored "you receive"', () => {
    const fallback = (bridgeInProvider: IHistoryEntry['bridgeInProvider'], amount: string) =>
      bridgeInRowDisplay(
        UNLOADED,
        bridgeEntry({
          txType: 'bridged-receive',
          bridgeInPhase: 'delivering',
          amount,
          bridgeInOutputSymbol: 'USDC',
          bridgeInProvider
        })
      ).outAmount;

    it('rounds a Fast row down', () => {
      expect(fallback('epoch', '9.987654')).toBe('9.98');
    });

    it('rounds a row with no provider down, as Fast', () => {
      expect(fallback(undefined, '9.987654')).toBe('9.98');
    });

    it('shows a Slow row as typed', () => {
      expect(fallback('agglayer', '1.234567')).toBe('1.234567');
    });
  });

  // IETH has no precision of its own, so by its own symbol 0.0254321 would read 0.02, as if a fee was taken.
  it.each(['bridged-receive', 'consume'] as const)(
    'credits a Slow ETH deposit at the precision of ETH (%s)',
    txType => {
      const entry = bridgeEntry({
        txType,
        bridgeInPhase: 'received',
        token: 'IETH',
        amount: '0.0254321',
        bridgeInProvider: 'agglayer',
        bridgeInSourceSymbol: 'ETH'
      });
      expect(bridgeInRowDisplay(UNLOADED, entry).outAmount).toBe('0.025432');
    }
  );

  // Rows written before the fix carry the allocator's token `name` as a symbol,
  // which for Sepolia USDC is the contract address.
  it('ignores a stored symbol that is an EVM contract address', () => {
    const address = '0x2BB4FfD7E2c6D432b697554Efd77fA13bdbefd69';
    const display = bridgeInRowDisplay(
      UNLOADED,
      bridgeEntry({
        txType: 'bridged-receive',
        bridgeInPhase: 'received',
        token: 'USDC',
        bridgeInProvider: 'epoch',
        bridgeInSourceSymbol: address,
        bridgeInOutputSymbol: address
      })
    );
    expect(display.inSymbol).toBe('USDC');
    expect(display.outSymbol).toBe('USDC');
  });

  it('defaults the source symbol to USDC and labels a non-agglayer provider Epoch', () => {
    expect(bridgeInRowDisplay(UNLOADED, bridgeEntry({ txType: 'consume', bridgeInProvider: 'epoch' }))).toEqual({
      inSymbol: 'USDC',
      outSymbol: '—',
      inLabel: 'USDC',
      outLabel: NO_TOKEN,
      outAmount: undefined,
      providerLabel: 'Epoch',
      network: 'Miden',
      status: 'confirmed'
    });
  });

  it('labels a Circle xReserve deposit and keeps USDC in, USDCx out', () => {
    expect(
      bridgeInRowDisplay(
        UNLOADED,
        bridgeEntry({
          txType: 'bridged-receive',
          bridgeInPhase: 'delivering',
          bridgeInProvider: 'usdcx',
          bridgeInSourceSymbol: 'USDC',
          bridgeInOutputSymbol: 'USDCx',
          bridgeInOutputAmount: '5'
        })
      )
    ).toEqual({
      inSymbol: 'USDC',
      outSymbol: 'USDCx',
      inLabel: 'USDC',
      outLabel: 'USDCx',
      outAmount: '5',
      providerLabel: 'Circle xReserve',
      network: 'Miden',
      status: 'pending'
    });
  });
});

describe('bridge rows testnet bridge USDC label', () => {
  beforeEach(() => {
    mockBridgeSnapshot = TEST_BRIDGE_CONFIG_SNAPSHOT;
  });

  // The document names the EVM USDC before its Sepolia read succeeds; the Miden side is named from the document too.
  it('labels the EVM USDC side from the document alone while its token read has not succeeded', () => {
    const documentOnly: BridgeConfigSnapshot = { ...TEST_BRIDGE_CONFIG_SNAPSHOT, derived: null };
    mockBridgeSnapshot = documentOnly;

    const out = bridgeRowDisplay(
      documentOnly,
      bridgeEntry({ token: 'USDC', faucetId: MIDEN_USDC_FAUCET, amount: '5', bridgeProvider: 'epoch' })
    );
    const usdcIn = bridgeInRowDisplay(
      documentOnly,
      bridgeEntry({ txType: 'consume', token: 'USDC', faucetId: MIDEN_USDC_FAUCET, bridgeInProvider: 'epoch' })
    );
    const ethIn = bridgeInRowDisplay(
      documentOnly,
      bridgeEntry({ txType: 'consume', token: 'ETH', bridgeInProvider: 'agglayer', bridgeInSourceSymbol: 'ETH' })
    );

    expect([out.outLabel, usdcIn.inLabel, ethIn.inLabel]).toEqual(['Test Epoch USDC', 'Test Epoch USDC', 'ETH']);
  });

  it('labels both sides of an Epoch bridge-out of the bridge faucet', () => {
    expect(
      bridgeRowDisplay(
        TEST_BRIDGE_CONFIG_SNAPSHOT,
        bridgeEntry({
          token: 'USDC',
          faucetId: MIDEN_USDC_FAUCET,
          amount: '5',
          bridgeProvider: 'epoch',
          bridgeOutputSymbol: 'USDC',
          bridgeOutputAmount: '4.987654'
        })
      )
    ).toMatchObject({
      inSymbol: 'USDC',
      inLabel: 'Test Epoch USDC',
      outSymbol: 'USDC',
      outLabel: 'Test Epoch USDC',
      outAmount: '4.98'
    });
  });

  // An AggLayer row saves the ERC-20 it deposited: only the bridge's own USDC takes the testnet label.
  it('names an AggLayer ERC-20 bridge-in by its own symbol unless it is the bridge USDC', () => {
    const agglayerIn = (symbol: string, token: string) =>
      bridgeInRowDisplay(
        TEST_BRIDGE_CONFIG_SNAPSHOT,
        bridgeEntry({
          txType: 'bridged-receive',
          bridgeInPhase: 'delivering',
          bridgeInProvider: 'agglayer',
          bridgeInSourceSymbol: symbol,
          bridgeInSourceToken: token
        })
      ).inLabel;
    expect(agglayerIn('WBTC', '0x00000000000000000000000000000000000000d1')).toBe('WBTC');
    expect(agglayerIn('USDC', TEST_EVM_USDC.address.toLowerCase())).toBe('Test Epoch USDC');
  });

  it.each(['USDC', TEST_EVM_USDC.address])(
    'labels an old Epoch bridge-in row saved with USDC or with the token address (%s)',
    saved => {
      expect(
        bridgeInRowDisplay(
          TEST_BRIDGE_CONFIG_SNAPSHOT,
          bridgeEntry({
            txType: 'consume',
            token: 'USDC',
            faucetId: MIDEN_USDC_FAUCET,
            amount: '3',
            bridgeInProvider: 'epoch',
            bridgeInSourceSymbol: saved
          })
        )
      ).toMatchObject({ inSymbol: 'USDC', inLabel: 'Test Epoch USDC', outSymbol: 'USDC', outLabel: 'Test Epoch USDC' });
    }
  );

  it('labels a Slow-route bridge-in of the configured USDC like the review does', () => {
    expect(
      bridgeInRowDisplay(
        TEST_BRIDGE_CONFIG_SNAPSHOT,
        bridgeEntry({
          txType: 'consume',
          token: 'USDC',
          faucetId: MIDEN_USDC_FAUCET,
          amount: '3',
          bridgeInProvider: 'agglayer',
          bridgeInSourceSymbol: 'USDC'
        })
      )
    ).toMatchObject({ inLabel: 'Test Epoch USDC', outLabel: 'Test Epoch USDC' });
  });

  it('labels an Epoch output whose symbol is the route USDC read, and keeps ETH and WETH', () => {
    const derived = TEST_BRIDGE_CONFIG_SNAPSHOT.derived;
    const chain = derived?.chains[11155111];
    const read = chain?.epoch.tokens.USDC;
    if (!derived || !chain || !read || read.state !== 'ok') throw new Error('The test USDC read is missing');
    const usdcE: BridgeConfigSnapshot = {
      ...TEST_BRIDGE_CONFIG_SNAPSHOT,
      derived: {
        ...derived,
        chains: {
          ...derived.chains,
          11155111: {
            ...chain,
            epoch: {
              ...chain.epoch,
              tokens: {
                ...chain.epoch.tokens,
                USDC: { state: 'ok', value: { ...read.value, symbol: 'USDC.e' } }
              }
            }
          }
        }
      }
    };
    expect(
      bridgeRowDisplay(usdcE, bridgeEntry({ bridgeProvider: 'epoch', bridgeOutputSymbol: 'USDC.e' })).outLabel
    ).toBe('Test Epoch USDC');
    expect(
      bridgeRowDisplay(
        TEST_BRIDGE_CONFIG_SNAPSHOT,
        bridgeEntry({ bridgeProvider: 'epoch', bridgeOutputSymbol: 'ETH', bridgeOutputAmount: '2' })
      )
    ).toMatchObject({ outSymbol: 'ETH', outLabel: 'ETH' });
    expect(
      bridgeRowDisplay(
        TEST_BRIDGE_CONFIG_SNAPSHOT,
        bridgeEntry({ bridgeProvider: 'epoch', bridgeOutputSymbol: 'WETH', bridgeOutputAmount: '2' })
      ).outLabel
    ).toBe('WETH');
  });

  it('leaves an Agglayer ETH row on ETH', () => {
    expect(
      bridgeInRowDisplay(
        TEST_BRIDGE_CONFIG_SNAPSHOT,
        bridgeEntry({
          txType: 'consume',
          token: 'ETH',
          faucetId: TEST_NATIVE_ETH_FAUCET,
          amount: '0.015',
          bridgeInProvider: 'agglayer',
          bridgeInSourceSymbol: 'ETH'
        })
      )
    ).toMatchObject({ inLabel: 'ETH', outLabel: 'ETH' });
    expect(
      bridgeRowDisplay(
        TEST_BRIDGE_CONFIG_SNAPSHOT,
        bridgeEntry({ token: 'ETH', faucetId: TEST_NATIVE_ETH_FAUCET, amount: '0.015', bridgeProvider: 'agglayer' })
      )
    ).toMatchObject({ inLabel: 'ETH', outLabel: 'ETH' });
  });
});

describe('labelHistoryEntry', () => {
  const claim = bridgeEntry({
    txType: 'consume',
    faucetId: MIDEN_USDC_FAUCET,
    token: 'USDC',
    amount: '5',
    extraAmounts: [
      { faucetId: MIDEN_USDC_FAUCET, amount: '2', token: 'USDC' },
      { faucetId: TEST_NATIVE_ETH_FAUCET, amount: '1', token: 'ETH' }
    ]
  });

  it("labels a row's token and each extra amount by its own faucet", () => {
    expect(labelHistoryEntry(TEST_BRIDGE_CONFIG_SNAPSHOT, claim)).toEqual({
      ...claim,
      token: 'Test Epoch USDC',
      extraAmounts: [
        { faucetId: MIDEN_USDC_FAUCET, amount: '2', token: 'Test Epoch USDC' },
        { faucetId: TEST_NATIVE_ETH_FAUCET, amount: '1', token: 'ETH' }
      ]
    });
  });

  it('keeps every symbol before the bridge config loads', () => {
    expect(labelHistoryEntry(UNLOADED, claim)).toEqual(claim);
  });

  it('labels each side of a swap row by its own faucet, so iETH reads "Test iETH" on either side (#477)', () => {
    const swapRow = bridgeEntry({
      txType: 'swap',
      faucetId: TEST_TOKEN_IMIDEN.faucetId,
      token: 'MIDEN',
      requestedFaucetId: TEST_TOKEN_IETH.faucetId,
      requestedToken: 'IETH'
    });
    expect(labelHistoryEntry(TEST_BRIDGE_CONFIG_SNAPSHOT, swapRow)).toMatchObject({
      token: 'MIDEN',
      requestedToken: 'Test iETH'
    });
    expect(
      labelHistoryEntry(TEST_BRIDGE_CONFIG_SNAPSHOT, {
        ...swapRow,
        faucetId: TEST_TOKEN_IETH.faucetId,
        token: 'IETH',
        requestedFaucetId: TEST_TOKEN_IMIDEN.faucetId,
        requestedToken: 'MIDEN'
      })
    ).toMatchObject({ token: 'Test iETH', requestedToken: 'MIDEN' });
  });

  it.each(['earn-withdraw', 'earn-deposit'] as const)('leaves a %s row on the token its own fields chose', txType => {
    const row = bridgeEntry({ txType, faucetId: MIDEN_USDC_FAUCET, token: 'USDC', amount: '5' });
    expect(labelHistoryEntry(TEST_BRIDGE_CONFIG_SNAPSHOT, row)).toEqual(row);
  });
});

describe('swap settlement state', () => {
  // Drives the swap row's chip AND the receipt's hero pill, so a wrong answer
  // here is visible in two places at once — and reads "Pending" forever on an
  // order that settled, which is the confusion this shared helper exists to end.
  // Same minimal-shape casting as the helpers above; only these fields are read.
  const swap = (extraInputs: Record<string, unknown>, status = 2): any => ({ type: 'swap', status, extraInputs });

  it('reports the queued return instead of continuing to advertise matching', () => {
    expect(swapSettlementOf(swap({ orderId: 42n, expiresAt: 100, expiryTriggeredAt: 101 }))).toBe('reclaiming');
    expect(swapSettlementOf(swap({ orderId: 42n, expiresAt: 100, expiryTriggeredAt: 101, reclaimedAt: 110 }))).toBe(
      'reclaimed'
    );
  });

  // A restored receipt keeps the recorded return-in-progress status.
  it('reports a recorded return on both local and restored orders', () => {
    const stamped = { orderId: 42n, expiresAt: 100, expiryTriggeredAt: 101 };
    expect(swapSettlementOf({ ...swap(stamped), restoredFromBackup: true })).toBe('reclaiming');
    expect(swapSettlementOf(swap(stamped))).toBe('reclaiming');
    expect(swapSettlementOf(swap({ expiresAt: 100, expiryTriggeredAt: 101 }))).toBeUndefined();
  });

  it('reports pending only for an auto-consumed order with an expiry and no stamp', () => {
    expect(swapSettlementOf(swap({ orderId: 42n, expiresAt: 1_700_000_120 }))).toBe('pending');
  });

  it('stops reporting pending once the order carries a settlement stamp', () => {
    expect(
      swapSettlementOf(swap({ orderId: 42n, expiresAt: 1_700_000_120, settledAt: 1_700_000_200 }))
    ).toBeUndefined();
  });

  it('lets a settlement outrank a reclaim — a batch with paybacks delivered funds', () => {
    expect(
      swapSettlementOf(
        swap({ orderId: 42n, expiresAt: 1_700_000_120, settledAt: 1_700_000_200, reclaimedAt: 1_700_000_300 })
      )
    ).toBeUndefined();
    expect(swapSettlementOf(swap({ orderId: 42n, expiresAt: 1_700_000_120, reclaimedAt: 1_700_000_300 }))).toBe(
      'reclaimed'
    );
  });

  it('leaves a manual-claim order Confirmed until the wallet returns its unfilled offer (#2635)', () => {
    const manual = { orderId: 42n, expiresAt: 1_700_000_120, autoConsume: false };
    expect(swapSettlementOf(swap(manual))).toBeUndefined();
    expect(swapSettlementOf(swap({ ...manual, expiryTriggeredAt: 1_700_000_120 }))).toBe('reclaiming');
    expect(swapSettlementOf(swap({ ...manual, expiryTriggeredAt: 1_700_000_120, reclaimedAt: 1_700_000_130 }))).toBe(
      'reclaimed'
    );
  });

  it('leaves a legacy order without an expiry Confirmed rather than pending forever', () => {
    expect(swapSettlementOf(swap({ orderId: 42n }))).toBeUndefined();
  });

  it('ignores an order id it never got and rows that are not completed swaps', () => {
    expect(swapSettlementOf(swap({ expiresAt: 1_700_000_120 }))).toBeUndefined();
    expect(swapSettlementOf(swap({ orderId: 42n, expiresAt: 1_700_000_120 }, 0))).toBeUndefined();
    expect(swapSettlementOf({ type: 'send', status: 2, extraInputs: { orderId: 42n } } as any)).toBeUndefined();
  });

  describe('a Guardian-recovered order', () => {
    // Recovery records every order with Auto accept off and no expiry, so the rule above read each one Confirmed
    // while the placing device read it Pending (#1487).
    const recovered = (
      extraInputs: Record<string, unknown> = {},
      overrides: Partial<ITransaction> = {}
    ): ITransaction => ({
      id: 'guardian-history:testnet:account:0xcommitment',
      type: 'swap',
      accountId: 'account',
      status: ITransactionStatus.Completed,
      initiatedAt: 100,
      displayIcon: 'DEFAULT',
      amount: 70n,
      outputNoteIds: ['order-note'],
      restoredFromBackup: true,
      recovered: true,
      recovery: {
        version: 5,
        network: 'testnet',
        operators: [],
        nonce: 2,
        inputNotes: [],
        outputNotes: [
          {
            id: 'order-note',
            assets: [],
            visibility: 'public',
            swap: { orderId: '42', requestedAsset: { faucetId: 'requested', amount: '30' } }
          }
        ],
        completeness: 'decoded',
        reclaimed: false
      },
      extraInputs: { orderId: '42', requestedAmount: 30n, autoConsume: false, ...extraInputs },
      ...overrides
    });

    it('reads open while no fill or reclaim was found', () => {
      expect(swapSettlementOf(recovered())).toBe('pending');
    });

    it('reads open while a fill has left a remainder on offer', () => {
      expect(
        swapSettlementOf(recovered({ recoveredTip: { noteId: 'remainder', depth: 1, remainingOffered: 20n } }))
      ).toBe('pending');
    });

    it('reads Returning funds once this wallet asked for its return', () => {
      expect(swapSettlementOf(recovered({ expiresAt: 150, expiryTriggeredAt: 150 }))).toBe('reclaiming');
    });

    it('reads the settlement or reclaim its lineage closed it with, as any order does', () => {
      expect(swapSettlementOf(recovered({ settledAt: 160, lineageClosedAt: 160 }))).toBeUndefined();
      expect(swapSettlementOf(recovered({ reclaimedAt: 160, lineageClosedAt: 160 }))).toBe('reclaimed');
      expect(swapSettlementOf(recovered({ expiryTriggeredAt: 150, reclaimedAt: 160, lineageClosedAt: 160 }))).toBe(
        'reclaimed'
      );
    });

    // The pre-fix recovery reconcile stamped an order closed from a linked payout or reclaim with no lineage read, so a
    // partial fill's payout read Confirmed while the remainder was still on offer (#1487).
    it.each([
      ['settledAt', { settledAt: 160 }, undefined],
      ['reclaimedAt', { reclaimedAt: 160 }, 'reclaimed']
    ])('reads open over a %s no lineage read recorded, until a read decides', (_label, stamp, closed) => {
      expect(swapSettlementOf(recovered(stamp))).toBe('pending');
      // An open read cleared it.
      expect(swapSettlementOf(recovered())).toBe('pending');
      // A finished read recorded it.
      expect(swapSettlementOf(recovered({ ...stamp, lineageClosedAt: 170 }))).toBe(closed);
    });

    it('reads Confirmed once the node showed its order note spent with nothing of this wallet behind it', () => {
      expect(swapSettlementOf(recovered({ orderNoteSpentAt: 170 }))).toBeUndefined();
    });

    it('reads Confirmed for a recovered order whose order note it cannot name, which it cannot track', () => {
      expect(swapSettlementOf(recovered({}, { outputNoteIds: [] }))).toBeUndefined();
    });
  });
});

describe('earn withdraw helpers', () => {
  it('tags only earn-withdraw entries', () => {
    expect(isEarnWithdrawEntry(bridgeEntry({ txType: 'earn-withdraw' }))).toBe(true);
    expect(isEarnWithdrawEntry(bridgeEntry({ txType: 'earn-deposit' }))).toBe(false);
    expect(isEarnWithdrawEntry(bridgeEntry({ txType: 'send' }))).toBe(false);
  });
});

describe('earnWithdrawAmountFields', () => {
  const extra = {
    phase: 'redeeming' as const,
    evmOwner: '0x1111111111111111111111111111111111111111',
    marketUid: 'DUMMY_LENDING:11155111:0xunderlying',
    // A remainder above half: rounded down it reads 10.5, typed 10.509 and rounded up 10.51.
    sourceAmount: '10.509000',
    sourceSymbol: 'USDC',
    destinationFaucetId: 'native-id'
  };
  const destinationMetadata = { symbol: 'MIDEN', decimals: 8, name: 'Miden', faucetId: 'native-id' };

  it.each(['redeeming', 'delivering', 'failed'] as const)(
    'shows the redeemed source side while the withdrawal is %s',
    phase => {
      // The row's atomic `amount` is denominated in the native faucet, so
      // formatting it against USDC decimals would mis-scale it.
      expect(earnWithdrawAmountFields({ ...extra, phase }, 999n, destinationMetadata)).toEqual({
        amount: '10.5',
        token: 'USDC'
      });
    }
  );

  it('switches to the delivered destination amount, rounded down, once the note is received', () => {
    mockFormatAmount.mockReturnValueOnce('2.599999');

    // The consume path patches the row with what actually landed; the consume
    // row itself is suppressed, so this row must not keep claiming the USDC side.
    expect(earnWithdrawAmountFields({ ...extra, phase: 'received' }, 250_000_000n, destinationMetadata)).toEqual({
      amount: '2.59',
      token: 'MIDEN'
    });
    expect(mockFormatAmount).toHaveBeenCalledWith(250_000_000n, 8);
  });

  // This branch exists BECAUSE the received leg is denominated in the
  // destination faucet's asset, so its decimals are the whole point. Without
  // them there is no scale to apply: `formatAmount`'s own default is a
  // statement about a different token. Nor is there a name: the stored output
  // symbol is the bridged note's source token, not the asset that arrived.
  it('withholds the amount when the destination faucet never resolved', () => {
    expect(earnWithdrawAmountFields({ ...extra, phase: 'received', outputSymbol: 'USDC' }, 100n, undefined)).toEqual({
      amount: undefined,
      token: undefined
    });
  });

  it('withholds the amount when the destination resolved only to the placeholder', () => {
    const placeholder = { symbol: 'Unknown', name: 'Unknown', decimals: 6, scaleIsUnknown: true };

    expect(earnWithdrawAmountFields({ ...extra, phase: 'received', outputSymbol: 'MDN' }, 100n, placeholder)).toEqual({
      amount: undefined,
      token: 'Unknown'
    });
  });

  it('keeps the source side on a received row that was never patched with an amount', () => {
    expect(earnWithdrawAmountFields({ ...extra, phase: 'received' }, undefined, destinationMetadata)).toEqual({
      amount: '10.5',
      token: 'USDC'
    });
  });
});

describe('earn deposit settlement helpers', () => {
  it('treats an unstamped lending leg as still pending', () => {
    // The row is database-Completed as soon as the Miden collateral note lands,
    // so "no epochStatus yet" must never read as Confirmed.
    expect(earnDepositSettlementOf(bridgeEntry({ txType: 'earn-deposit' }))).toBe('pending');
  });

  it('passes an explicit settlement through', () => {
    expect(earnDepositSettlementOf(bridgeEntry({ txType: 'earn-deposit', earnDepositStatus: 'confirmed' }))).toBe(
      'confirmed'
    );
    expect(earnDepositSettlementOf(bridgeEntry({ txType: 'earn-deposit', earnDepositStatus: 'failed' }))).toBe(
      'failed'
    );
  });
});
