import type { MidenClient } from '@miden-sdk/miden-sdk/lazy';

import { MidenClientInterface } from './miden-client-interface';

const ACCOUNT = '0xabcdef';
const ROOT = '0x1234';
const owned = <T extends object>(value: T) => ({ ...value, free: jest.fn() });
const accountId = (id: string) => owned({ toString: () => id });
const word = (hex: string) => owned({ toHex: () => hex });
const asset = (id: string, amount: bigint) => owned({ faucetId: () => accountId(id), amount: () => amount });

function header(id = ACCOUNT, vaultRoot = ROOT) {
  return owned({
    id: () => accountId(id),
    nonce: () => owned({ asInt: () => 17n }),
    vaultCommitment: () => word(vaultRoot)
  });
}

function vault(vaultRoot = ROOT) {
  const assets = [asset('0x01', 9007199254740993n), asset('0x02', 3n)] as const;
  return owned({ root: jest.fn(() => word(vaultRoot)), fungibleAssets: jest.fn(() => assets) });
}

const mockReader = { getAccounts: jest.fn(), getAccountVault: jest.fn() };

jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  ...jest.requireActual('@miden-sdk/miden-sdk/lazy'),
  getWasmOrThrow: async () => ({ AccountId: { fromHex: (id: string) => accountId(id) } }),
  WasmWebClient: { createClient: async () => mockReader }
}));

jest.mock('./store-name', () => ({ sdkStoreNameFor: async () => 'balance-vault-unit-test' }));
jest.mock('./helpers', () => ({
  ...jest.requireActual('./helpers'),
  getBech32AddressFromAccountId: (id: { toString(): string }) => `bech32(${id.toString()})`
}));

describe('MidenClientInterface.getBalanceVaultSnapshot', () => {
  const get = jest.fn();
  const client = (network = 'testnet') =>
    MidenClientInterface.fromClient({ accounts: { get } } as unknown as MidenClient, network);

  beforeEach(() => {
    jest.clearAllMocks();
    mockReader.getAccounts.mockResolvedValue([header()]);
    mockReader.getAccountVault.mockResolvedValue(vault());
    get.mockResolvedValue(null);
  });

  it('selects the matching header and returns its nonce with the proven vault balances as plain data', async () => {
    const unrelated = header('0x00', '0x1111');
    const requested = header();
    const balances = vault();
    const assets = balances.fungibleAssets();
    balances.fungibleAssets.mockClear();
    mockReader.getAccounts.mockResolvedValue([unrelated, requested]);
    let requestedId: string | undefined;
    mockReader.getAccountVault.mockImplementationOnce(async (id: { toString(): string }) => {
      requestedId = id.toString();
      return balances;
    });

    await expect(client().getBalanceVaultSnapshot(`${ACCOUNT}_wallet-suffix`)).resolves.toEqual({
      accountNonce: '17',
      vaultAssets: [
        { faucetId: 'bech32(0x01)', amountBaseUnits: '9007199254740993' },
        { faucetId: 'bech32(0x02)', amountBaseUnits: '3' }
      ]
    });

    expect(mockReader.getAccountVault).toHaveBeenCalledTimes(1);
    expect(requestedId).toBe(ACCOUNT);
    expect(get).not.toHaveBeenCalled();
    expect(unrelated.free).toHaveBeenCalledTimes(1);
    expect(requested.free).toHaveBeenCalledTimes(1);
    expect(balances.free).toHaveBeenCalledTimes(1);
    expect(assets[0].free).toHaveBeenCalledTimes(1);
    expect(assets[1].free).toHaveBeenCalledTimes(1);
  });

  it('returns null when the local store has no matching account header', async () => {
    mockReader.getAccounts.mockResolvedValue([header('0x00')]);

    await expect(client().getBalanceVaultSnapshot(ACCOUNT)).resolves.toBeNull();
    expect(mockReader.getAccountVault).not.toHaveBeenCalled();
  });

  it('propagates a vault read error for a locally tracked account', async () => {
    const error = new Error('synthetic read error');
    mockReader.getAccountVault.mockRejectedValueOnce(error);

    await expect(client().getBalanceVaultSnapshot(ACCOUNT)).rejects.toBe(error);
  });

  it('propagates a header read failure without attempting the vault read', async () => {
    const error = new Error('synthetic header store error');
    mockReader.getAccounts.mockRejectedValueOnce(error);

    await expect(client().getBalanceVaultSnapshot(ACCOUNT)).rejects.toBe(error);
    expect(mockReader.getAccountVault).not.toHaveBeenCalled();
  });

  it('rejects a mismatched vault root before reading assets', async () => {
    const mismatched = vault('0x9999');
    mockReader.getAccountVault.mockResolvedValue(mismatched);

    await expect(client().getBalanceVaultSnapshot(ACCOUNT)).rejects.toThrow('vault root changed');
    expect(mismatched.fungibleAssets).not.toHaveBeenCalled();
    expect(mismatched.free).toHaveBeenCalledTimes(1);
  });

  it('does not inspect a vault returned after losing the caller hold', async () => {
    const stale = vault();
    mockReader.getAccountVault.mockResolvedValue(stale);
    const evicted = new Error('synthetic hold eviction');

    const reading = client().getBalanceVaultSnapshot(ACCOUNT, step => {
      if (step === 'after the vault read') throw evicted;
    });

    await expect(reading).rejects.toBe(evicted);
    expect(stale.root).not.toHaveBeenCalled();
    expect(stale.fungibleAssets).not.toHaveBeenCalled();
    expect(stale.free).toHaveBeenCalledTimes(1);
  });

  it('retains the mock SDK account path', async () => {
    const mockVault = vault();
    get.mockResolvedValue({ nonce: () => owned({ asInt: () => 7n }), vault: () => mockVault });

    await expect(client('mock').getBalanceVaultSnapshot(ACCOUNT)).resolves.toMatchObject({ accountNonce: '7' });
    expect(get).toHaveBeenCalledWith(ACCOUNT);
    expect(mockReader.getAccounts).not.toHaveBeenCalled();
  });

  it('retains the mock SDK missing-account result', async () => {
    await expect(client('mock').getBalanceVaultSnapshot(ACCOUNT)).resolves.toBeNull();
    expect(mockReader.getAccounts).not.toHaveBeenCalled();
  });
});
