import { type AccountId, type Note, type NoteExecutionHint, TransactionRequest } from '@miden-sdk/miden-sdk/lazy';
import { bytesToHex, padHex } from 'viem';

import { accounts, native } from 'lib/bridge/testing/fixtures';

// Offline RPC and effect boundaries. The production builder creates real SDK notes and request bytes.
export const faucetProof = (minimum?: bigint) => ({
  getStorageSlotValue: () => (minimum === undefined ? undefined : { toFelts: () => [{ asInt: () => minimum }] })
});
export const mockMinimumProof = jest.fn(async () => faucetProof());
export const mockOwnNotes = jest.fn<void, [string]>();

jest.mock('@miden-sdk/miden-sdk/lazy', () => {
  const sdk = jest.requireActual<typeof import('./burn-sdk')>('./burn-sdk').burnSdk();
  return {
    ...jest.requireActual('@miden-sdk/miden-sdk/lazy'),
    ...sdk,
    Endpoint: jest.fn(),
    RpcClient: jest.fn(() => ({
      getAccountProof: () => mockMinimumProof(),
      free: () => undefined
    })),
    SigningInputsType: { TransactionSummary: 0 },
    SigningInputs: {
      deserialize: (bytes: Uint8Array) =>
        mockSummary(sdk.TransactionRequest.deserialize(bytes).expectedOutputOwnNotes())
    },
    FungibleAsset: jest.fn((id: AccountId, amount: bigint) => new sdk.FungibleAsset(id, amount)),
    NetworkAccountTarget: jest.fn((id: AccountId, hint: NoteExecutionHint) => new sdk.NetworkAccountTarget(id, hint)),
    NoteAttachmentScheme: jest.fn((scheme: number) => new sdk.NoteAttachmentScheme(scheme))
  };
});

// Convert the native Buffer to jsdom's Uint8Array before hashing or cloning it.
const originalSerialize = TransactionRequest.prototype.serialize;
let serializeSpy: jest.SpyInstance<Uint8Array, []> | undefined;
beforeEach(() => {
  serializeSpy = jest.spyOn(TransactionRequest.prototype, 'serialize').mockImplementation(function (
    this: TransactionRequest
  ) {
    mockOwnNotes(this.expectedOutputOwnNotes()[0]!.id().toString());
    return new Uint8Array(originalSerialize.call(this));
  });
});
afterEach(() => {
  serializeSpy?.mockRestore();
  serializeSpy = undefined;
});

jest.mock('lib/miden/sdk/helpers', () => ({
  ...jest.requireActual('lib/miden/sdk/helpers'),
  getBech32AddressFromAccountId: (id: { toString: () => string }) => id.toString()
}));
jest.mock('lib/miden/sdk/miden-client', () => ({
  withWasmClientLock: (read: (hold: object) => Promise<void>) => read({}),
  assertWasmHoldCurrent: jest.fn()
}));
export const mockVault: { balance?: bigint } = {};
const mockGetAccount = jest.fn(async (_id: string) =>
  mockVault.balance === undefined
    ? null
    : {
        id: () => ({ toString: () => accounts.midenAccount }),
        vault: () => ({
          fungibleAssets: () => [
            { faucetId: () => ({ toString: () => native.faucetId }), amount: () => mockVault.balance }
          ]
        })
      }
);
// The mock SDK requests a signature for the exact output from the admitted request, then awaits the real submit gate.
function mockSummary(notes: Note[]) {
  const assets = notes.flatMap(note => note.assets().fungibleAssets());
  return {
    variantType: 0,
    transactionSummaryPayload: () => ({
      accountDelta: () => ({
        id: () => notes[0]!.metadata().sender(),
        vault: () => ({
          removedFungibleAssets: () => assets,
          addedFungibleAssets: () => [],
          numAssets: () => assets.length
        }),
        storage: () => ({ isEmpty: () => true })
      }),
      inputNotes: () => ({ numNotes: () => 0, notes: () => [] }),
      outputNotes: () => ({ numNotes: () => notes.length, notes: () => notes })
    })
  };
}
export const mockSubmit = jest.fn();
export const mockLeaf = jest.fn(
  async (
    account: string,
    bytes: Uint8Array,
    delegate: boolean,
    signer: (key: string, inputs: string) => Promise<Uint8Array>,
    _stamp: unknown,
    gate: () => Promise<boolean>,
    approval: { assertCurrent: () => void }
  ) => {
    await signer('0a', bytesToHex(bytes).slice(2));
    if (!(await gate())) throw new Error('Rejected submit');
    approval.assertCurrent();
    mockSubmit(account, bytes, delegate);
    return {
      executedTransaction: () => ({
        id: () => ({ toHex: () => 'mock-transaction-id' }),
        outputNotes: () => ({ notes: () => [] }),
        inputNotes: () => ({ notes: () => [] })
      }),
      serialize: () => new Uint8Array([5])
    };
  }
);
jest.mock('lib/miden/back/storage-recovery', () => ({ retainWalletTransfer: jest.fn() }));
jest.mock('lib/miden/transaction/complete', () => ({ completeBridgedSendTransaction: jest.fn() }));
jest.mock('lib/miden/front/guardian-manager', () => ({ isGuardianAccount: async () => false }));
jest.mock('lib/miden/back/miden-client-proxy', () => ({
  midenClientProxy: {
    getAccount: (id: string) => mockGetAccount(id),
    syncState: jest.fn(),
    newTransaction: (...args: Parameters<typeof mockLeaf>) => mockLeaf(...args)
  }
}));
jest.mock('lib/miden/activity/notes', () => ({ queueNoteImport: jest.fn() }));
jest.mock('lib/miden/guardian/account', () => ({ resolveGuardianEndpoint: jest.fn() }));
jest.mock('lib/miden-chain/native-asset', () => ({
  captureNativeAssetSnapshot: () => ({ scope: 'rpc-a|testnet', revision: 1 }),
  getNativeAssetMetadataSync: () => ({ symbol: 'USDCx', decimals: 6 }),
  getNativeAssetId: async () => jest.requireActual('lib/bridge/testing/fixtures').native.faucetId,
  getNativeAssetIdSync: () => jest.requireActual('lib/bridge/testing/fixtures').native.faucetId,
  getSdkSyncedNativeAssetIdSync: () => jest.requireActual('lib/bridge/testing/fixtures').native.faucetId,
  getVerificationBaseFeeSync: () => 10,
  refreshVerificationBaseFee: async () => 10,
  isVerificationBaseFeeKnownAbsent: () => false,
  cacheScope: () => 'rpc-a|testnet'
}));
jest.mock('lib/miden-chain/effective-endpoints', () => ({
  ...jest.requireActual('lib/miden-chain/effective-endpoints'),
  getActiveOverride: () => null,
  getEffectiveNetworkName: () => 'testnet',
  getEffectiveRpcUrl: jest.fn(() => 'https://wallet-rpc.example/private')
}));
export const fetchMock = jest.fn();
const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
beforeAll(() => Object.defineProperty(globalThis, 'fetch', { configurable: true, value: fetchMock }));
afterAll(() => {
  if (descriptor) Object.defineProperty(globalThis, 'fetch', descriptor);
  else Reflect.deleteProperty(globalThis, 'fetch');
});
export function payoutIntent(token: `0x${string}`, recipient = accounts.evmAddress) {
  return {
    maxFee: '100000',
    spec: {
      version: 1,
      sourceDomain: 26,
      destinationDomain: 0,
      destinationToken: padHex(token, { size: 32 }),
      destinationRecipient: padHex(`0x${recipient.slice(2)}`, { size: 32 }),
      value: '5900000',
      hookData: {
        remoteDomain: 10007,
        remoteDepositor: padHex(`0x${accounts.midenAccount.slice(2)}00`, { size: 32 }),
        remoteToken: padHex(`0x${native.faucetId.slice(2)}00`, { size: 32 }),
        forwardingContractAddress: '0x0000000000000000000000000000000000000000',
        forwardingCalldata: '0x'
      }
    }
  };
}
