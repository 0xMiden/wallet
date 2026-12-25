import { readUsdcxBurnPrice } from './burn-price';

const ROOT = '0xb0';
const SLOT = 'miden::standards::fees::policies::basic_constant_fee::fee_schedule';
const mockProof = jest.fn();

jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  AccountStorageRequirements: { fromSlotAndKeysArray: (slots: object[]) => slots },
  NoteScript: { burn: () => ({ root: () => ({ toHex: () => '0xb0' }) }) },
  SlotAndKeys: class {
    constructor(
      readonly slot: string,
      readonly keys: { toHex(): string }[]
    ) {}
  }
}));
jest.mock('lib/miden/sdk/helpers', () => ({ accountRefToSdk: (id: string) => id }));
jest.mock('./withdrawal', () => ({ requireUsdcxFaucetId: () => 'faucet' }));
jest.mock('./rpc-client', () => ({
  readWithOwnRpcClient: (read: (rpc: object) => Promise<object>) => read({ getAccountProof: mockProof })
}));

const answer = (entries: [string, bigint][] | undefined) =>
  mockProof.mockResolvedValue({
    getStorageMapEntries: (slot: string) =>
      slot === SLOT
        ? entries?.map(([key, price]) => ({
            key: () => ({ toHex: () => key }),
            value: () => ({ toU64s: () => new BigUint64Array([price, 9n, 9n, 9n]) })
          }))
        : undefined
  });

it('reads the price of the burn script from the fee schedule', async () => {
  answer([
    ['0xother', 5n],
    [ROOT, 120n]
  ]);
  await expect(readUsdcxBurnPrice()).resolves.toBe(120n);
  const [faucet, [requirement]] = mockProof.mock.calls[0];
  expect(faucet).toBe('faucet');
  expect(requirement.slot).toBe(SLOT);
  expect(requirement.keys.map((key: { toHex(): string }) => key.toHex())).toEqual([ROOT]);
});

it.each<[string, [string, bigint][] | undefined]>([
  ['no slot', undefined],
  ['no entry', []],
  ['a different entry', [['0xother', 5n]]],
  ['a zero price', [[ROOT, 0n]]]
])('throws for %s', async (_name, entries) => {
  answer(entries);
  await expect(readUsdcxBurnPrice()).rejects.toThrow('no price');
});
