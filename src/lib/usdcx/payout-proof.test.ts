import { encodeAbiParameters, encodeEventTopics, parseAbiItem, type Hash } from 'viem';

import { verifyUsdcxPayout, type GatewayPayoutSource, type PayoutReadClient } from './payout-proof';

jest.mock('lib/remote-config/runtime', () => ({
  getBridgeConfigSnapshot: () =>
    jest
      .requireActual<typeof import('lib/remote-config/testing/fixture')>('lib/remote-config/testing/fixture')
      .testBridgeSnapshot()
}));

const MINTER = '0x0022222ABE238Cc2C7Bb1f21003F0a260052475B';
const DEPOSITOR = '0xb21c91a0F4d4c03f4b6A0fC5214F06E431FF2B2d';
const DEPOSITOR_WORD = '0x000000000000000000000000b21c91a0f4d4c03f4b6a0fc5214f06e431ff2b2d';
const ARC_XRESERVE = '0x008888878f94C0d87defdf0B07f46B93C1934442';
const USDC = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';
const RECIPIENT = '0x9cd3a17a7856ed8a1d21eaed6a4171d50d657383';
const OTHER = '0x1111111111111111111111111111111111111111';
const NOTE_ID = '0x99bad506d2b462de98c4a9259fc390fc9d39af9bb0c8b3cd3652914b66ec0b3a';
const TX_HASH = '0x08724a0b1ba7dcbed2dae5b3df546e3fe5f66aa37f8724b34723f68af7d06e41';
const SPEC = '0x1be7f6839930c469357ac3fb063839042c99994a5f46b53b6aea998b70b9af23';
const BLOCK_HASH = '0x39a64d4cd99894a2a7907745b50a4f60df88bc1d8683a46975c16f04a8991a38';
const AMOUNT = 1_000_000n;
const VALUE = 996_500n;
const SOURCE: GatewayPayoutSource = { gatewayMinter: MINTER, depositor: DEPOSITOR_WORD, sourceDomain: 26 };

const event = parseAbiItem(
  'event AttestationUsed(address indexed token, address indexed recipient, bytes32 indexed transferSpecHash, uint32 sourceDomain, bytes32 sourceDepositor, bytes32 sourceSigner, uint256 value)'
);

function log({
  address = MINTER,
  token = USDC,
  recipient = RECIPIENT,
  spec = SPEC,
  sourceDomain = 26,
  sourceDepositor = DEPOSITOR_WORD,
  value = VALUE,
  removed = false
}: {
  address?: string;
  token?: `0x${string}`;
  recipient?: `0x${string}`;
  spec?: Hash;
  sourceDomain?: number;
  sourceDepositor?: Hash;
  value?: bigint;
  removed?: boolean;
} = {}) {
  return {
    address,
    removed,
    topics: encodeEventTopics({ abi: [event], args: { token, recipient, transferSpecHash: spec } }),
    data: encodeAbiParameters(
      [{ type: 'uint32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }],
      [sourceDomain, sourceDepositor, DEPOSITOR_WORD, value]
    )
  };
}

const getTransactionReceipt = jest.fn();
const getTransaction = jest.fn();
const client: PayoutReadClient = { getTransactionReceipt, getTransaction, readContract: jest.fn() };
const receipt = () => ({
  status: 'success',
  transactionHash: TX_HASH,
  blockHash: BLOCK_HASH,
  blockNumber: 11_899_147n,
  logs: [log()]
});
const verify = (overrides: Partial<Parameters<typeof verifyUsdcxPayout>[0]> = {}) =>
  verifyUsdcxPayout({
    chainId: 11155111,
    recipient: RECIPIENT,
    usdc: USDC,
    burnNoteId: NOTE_ID,
    amount: AMOUNT,
    transactionHash: TX_HASH,
    transferSpecHashes: [SPEC],
    source: SOURCE,
    client,
    ...overrides
  });

beforeEach(() => {
  getTransactionReceipt.mockReset().mockResolvedValue(receipt());
  getTransaction.mockReset().mockResolvedValue({ blockHash: BLOCK_HASH, input: `0x1234${NOTE_ID.slice(2)}` });
});

it('reads the exact mint value from the transaction that Circle named', async () => {
  await expect(verify()).resolves.toEqual({ transactionHash: TX_HASH, blockNumber: '11899147', value: '996500' });
  expect(getTransactionReceipt).toHaveBeenCalledWith({ hash: TX_HASH });
  expect(getTransaction).toHaveBeenCalledWith({ hash: TX_HASH });
});

it('selects the transfer specification for this burn when a second payout shares the receipt', async () => {
  getTransactionReceipt.mockResolvedValue({ ...receipt(), logs: [log({ spec: BLOCK_HASH }), log()] });

  await expect(verify()).resolves.toMatchObject({ value: '996500' });
});

it.each([
  ['wrong minter', log({ address: OTHER })],
  ['wrong token', log({ token: OTHER })],
  ['wrong recipient', log({ recipient: OTHER })],
  ['wrong source domain', log({ sourceDomain: 6 })],
  ['wrong depositor', log({ sourceDepositor: BLOCK_HASH })],
  ['wrong transfer specification', log({ spec: BLOCK_HASH })],
  ['removed log', log({ removed: true })],
  ['zero value', log({ value: 0n })],
  ['value above the amount', log({ value: AMOUNT + 1n })]
])('rejects a mint with %s', async (_name, eventLog) => {
  getTransactionReceipt.mockResolvedValue({ ...receipt(), logs: [eventLog] });
  await expect(verify()).resolves.toBeUndefined();
  expect(getTransaction).not.toHaveBeenCalled();
});

it('rejects a receipt with two matching events', async () => {
  getTransactionReceipt.mockResolvedValue({ ...receipt(), logs: [log(), log()] });
  await expect(verify()).resolves.toBeUndefined();
});

it('rejects a reverted or mismatched receipt', async () => {
  getTransactionReceipt.mockResolvedValueOnce({ ...receipt(), status: 'reverted' });
  await expect(verify()).resolves.toBeUndefined();
  getTransactionReceipt.mockResolvedValueOnce({ ...receipt(), transactionHash: BLOCK_HASH });
  await expect(verify()).resolves.toBeUndefined();
});

it('rejects a mint at or before the pre-burn block saved on an older row', async () => {
  await expect(verify({ afterBlock: 11_899_147n })).resolves.toBeUndefined();
});

it('rejects a transaction without the burn note ID or from a different block', async () => {
  getTransaction.mockResolvedValueOnce({ blockHash: BLOCK_HASH, input: '0x1234' });
  await expect(verify()).resolves.toBeUndefined();
  getTransaction.mockResolvedValueOnce({ blockHash: TX_HASH, input: `0x1234${NOTE_ID.slice(2)}` });
  await expect(verify()).resolves.toBeUndefined();
});

it('does not request a receipt for an invalid burn note ID', async () => {
  await expect(verify({ burnNoteId: '0x' })).resolves.toBeUndefined();
  expect(getTransactionReceipt).not.toHaveBeenCalled();
});

describe('readGatewayPayoutSource', () => {
  const readContract = jest.fn();
  const sourceClient: PayoutReadClient = { ...client, readContract };

  beforeEach(() => {
    jest.resetModules();
    readContract.mockReset().mockImplementation(async ({ functionName }: { functionName: string }) => {
      if (functionName === 'gatewayMinter') return MINTER;
      if (functionName === 'getRemoteDomainDepositor') return DEPOSITOR;
      throw new Error(`unexpected read ${functionName}`);
    });
  });

  const load = async () => (await import('./payout-proof')).readGatewayPayoutSource;

  it('reads the minter and depositor from the Arc xReserve and caches them', async () => {
    const read = await load();
    const expected = { gatewayMinter: MINTER, depositor: DEPOSITOR_WORD, sourceDomain: 26 };
    await expect(read({ client: sourceClient })).resolves.toEqual(expected);
    await expect(read({ client: sourceClient })).resolves.toEqual(expected);
    expect(readContract).toHaveBeenCalledTimes(2);
    expect(readContract).toHaveBeenCalledWith(expect.objectContaining({ address: ARC_XRESERVE }));
    expect(readContract).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: 'getRemoteDomainDepositor', args: [10007] })
    );
  });

  it('does not cache a failed source read', async () => {
    const read = await load();
    readContract.mockRejectedValueOnce(new Error('timeout'));
    await expect(read({ client: sourceClient })).rejects.toThrow('timeout');
    await expect(read({ client: sourceClient })).resolves.toMatchObject({ gatewayMinter: MINTER });
  });
});
