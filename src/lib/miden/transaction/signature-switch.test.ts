import type { Account } from '@miden-sdk/miden-sdk/lazy';

import * as Repo from 'lib/miden/repo';
import { u8ToB64 } from 'lib/shared/helpers';
import type { GuardianSignatureSwitchTerms, WalletAccount } from 'lib/shared/types';

import type { NodeReads } from './reconcile-reads';
import {
  parkSignatureSwitch,
  queueSignatureSwitch,
  readSignatureSwitchStatus,
  reconcileSignatureSwitches
} from './signature-switch';
import { ITransactionStatus, SwitchSignatureSchemeTransaction } from '../db/types';
import type { GuardianAccountProvider } from '../front/guardian-manager';
import type { WalletSigner } from '../guardian/signer';

const ACCOUNT_ID = `0x${'01'.repeat(15)}`;
const ENDPOINT = 'https://guardian.example/approved';
const ACK = `0x${'ab'.repeat(32)}`;
const BEFORE = `0x${'12'.repeat(32)}`;
const AFTER = `0x${'21'.repeat(32)}`;
const HOT = `0x${'10'.repeat(32)}`;
const COLD = `0x${'20'.repeat(32)}`;
const NEW_HOT = `0x${'30'.repeat(32)}`;
const NEW_COLD = `0x${'40'.repeat(32)}`;
const HOT_PUBLIC_KEY = '11'.repeat(897);
const COLD_PUBLIC_KEY = '22'.repeat(897);
const TX_ID = `0x${'53'.repeat(32)}`;
const HEADER = `0x${'64'.repeat(32)}`;
const CHALLENGE = `0x${'65'.repeat(32)}`;
const STORED_STATE = new Uint8Array([2, 5, 3, 0]);

const TERMS: GuardianSignatureSwitchTerms = {
  guardianEndpoint: ENDPOINT,
  initialCommitment: BEFORE,
  guardianCommitment: ACK,
  oldSignerCommitments: [HOT, COLD],
  maxFee: '300000'
};
const TARGET_POLICY = {
  commitment: AFTER,
  guardianCommitment: ACK,
  signers: [
    { commitment: NEW_HOT, scheme: 'falcon' },
    { commitment: NEW_COLD, scheme: 'falcon' }
  ]
};
const handle = (value: string) => ({ toString: () => value, free: jest.fn() });
const targetAccount = { id: () => handle(ACCOUNT_ID), serialize: () => STORED_STATE, policy: TARGET_POLICY };

const mockDeserialize = jest.fn();
const mockGetAccount = jest.fn();
const mockReadChainCommitment = jest.fn();
const mockDidSwitchLand = jest.fn();
const mockCreateNodeReads = jest.fn<Promise<NodeReads>, []>();
const mockQuote = jest.fn();
const mockQualifiedGuardian = jest.fn();
const mockDeriveCommitment = jest.fn();
const mockGetState = jest.fn();
const mockConfigure = jest.fn();
const mockInsertAccount = jest.fn();
let mockGuardianSigner: WalletSigner | undefined;

jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  ...jest.requireActual('../../../../__mocks__/wasmMock.js'),
  Account: { deserialize: (...args: unknown[]) => mockDeserialize(...args) }
}));
jest.mock('@openzeppelin/guardian-client', () => ({
  ...jest.requireActual('@openzeppelin/guardian-client'),
  GuardianHttpClient: class {
    setSigner(signer: WalletSigner) {
      mockGuardianSigner = signer;
    }
    async getState(accountId: string) {
      return mockGetState(accountId);
    }
    async configure(data: unknown) {
      return mockConfigure(data);
    }
  }
}));
jest.mock('lib/i18n', () => ({ getMessage: (key: string) => key }));
jest.mock('lib/settings/helpers', () => ({ isDelegateProofEnabledAsync: async () => true }));
jest.mock('lib/secure-hot-key/commitment', () => ({
  ...jest.requireActual('lib/secure-hot-key/commitment'),
  commitmentFromPublicKeyHex: (...args: unknown[]) => mockDeriveCommitment(...args)
}));
jest.mock('../sdk/helpers', () => ({
  ...jest.requireActual('../sdk/helpers'),
  accountRefToSdk: (id: string) => handle(id.split('_')[0]!)
}));
jest.mock('../sdk/miden-client', () => ({
  getMidenClient: async () => ({ client: {} }),
  withWasmClientLock: async <T>(work: (hold: object) => Promise<T>) => work({}),
  assertWasmHoldCurrent: jest.fn()
}));
jest.mock('../back/miden-client-proxy', () => ({
  midenClientProxy: { getAccount: (...args: unknown[]) => mockGetAccount(...args) }
}));
jest.mock('../front/guardian-manager', () => ({ clearGuardianServiceFor: jest.fn() }));
jest.mock('../front/sync-fuse', () => ({ isSyncFused: () => false }));
jest.mock('../guardian/account', () => ({
  insertGuardianAccountMonotonically: (...args: unknown[]) => mockInsertAccount(...args)
}));
jest.mock('../guardian/discover', () => ({ withTimeout: <T>(work: Promise<T>) => work }));
jest.mock('../guardian/direct-switch', () => ({
  didDirectSwitchLand: (...args: unknown[]) => mockDidSwitchLand(...args),
  readChainAccountCommitment: (...args: unknown[]) => mockReadChainCommitment(...args)
}));
jest.mock('../guardian/native-http');
jest.mock('../guardian/signature-switch', () => ({
  quoteGuardianSignatureSwitch: (...args: unknown[]) => mockQuote(...args),
  isQualifiedFalconGuardian: (...args: unknown[]) => mockQualifiedGuardian(...args),
  inspectSignaturePolicy: (account: typeof targetAccount) => account.policy
}));
jest.mock('./rotation-funding', () => ({ findAdoptableShortfallRow: jest.fn() }));
jest.mock('./reconcile-reads', () => ({
  createNodeReads: () => mockCreateNodeReads(),
  observedCadenceMs: () => 3_000
}));
jest.mock('./helper', () => ({
  updateTransactionStatus: async () => {
    throw new Error('Expected the unconfirmed reconciliation path');
  }
}));

function makePendingSwitch() {
  const first = new SwitchSignatureSchemeTransaction(ACCOUNT_ID, {
    ...TERMS,
    newHotCommitment: NEW_HOT,
    newColdCommitment: NEW_COLD,
    newHotPublicKey: HOT_PUBLIC_KEY,
    newColdPublicKey: COLD_PUBLIC_KEY
  });
  return { ...first, status: ITransactionStatus.GeneratingTransaction };
}

function recoveryProvider(): GuardianAccountProvider & { signWord: jest.Mock; finalizeSignatureSwitch: jest.Mock } {
  return {
    getAccounts: async () => [],
    getPublicKeyForCommitment: async () => '',
    signWord: jest.fn(async () => '0x1234'),
    finalizeSignatureSwitch: jest.fn(async () => undefined)
  };
}

beforeEach(async () => {
  jest.resetAllMocks();
  await Repo.transactions.clear();
  mockGuardianSigner = undefined;
  mockDeserialize.mockReturnValue(targetAccount as unknown as Account);
  mockGetAccount.mockResolvedValue(targetAccount);
  mockReadChainCommitment.mockResolvedValue(AFTER);
  mockDidSwitchLand.mockResolvedValue(true);
  mockQualifiedGuardian.mockReturnValue(true);
  mockQuote.mockImplementation(async (account: WalletAccount) => ({
    terms: TERMS,
    status: {
      scheme: 'ecdsa',
      pending: false,
      eligibility: { canSwitch: true },
      reviewToken: JSON.stringify([account.publicKey, TERMS])
    }
  }));
  mockDeriveCommitment.mockImplementation(async key => (key === HOT_PUBLIC_KEY ? NEW_HOT : NEW_COLD));
  mockGetState.mockImplementation(async () => {
    await mockGuardianSigner!.signCommitment(CHALLENGE);
    return { stateJson: { data: u8ToB64(STORED_STATE) } };
  });
  mockConfigure.mockImplementation(async () => {
    await mockGuardianSigner!.signCommitment(CHALLENGE);
    return { success: true };
  });
});

it('authenticates recovered Falcon registration with the replacement key and the Guardian challenge', async () => {
  const row = makePendingSwitch();
  const provider = recoveryProvider();
  mockGetState.mockRejectedValueOnce(new Error('Replacement signer registration missing'));
  provider.finalizeSignatureSwitch.mockImplementation(async () => {
    expect(mockGetState).toHaveBeenCalledTimes(2);
    expect(mockDeserialize).toHaveBeenCalledWith(STORED_STATE);
    expect((await Repo.transactions.get(row.id))?.status).toBe(ITransactionStatus.Unconfirmed);
  });
  await Repo.transactions.add(row);
  await parkSignatureSwitch(row, TX_ID);
  await expect(readSignatureSwitchStatus({ publicKey: ACCOUNT_ID } as WalletAccount)).resolves.toEqual({
    scheme: null,
    pending: true,
    pendingTransactionId: row.id,
    eligibility: { canSwitch: false }
  });
  await expect(reconcileSignatureSwitches(provider)).resolves.toBe(false);

  expect(provider.signWord.mock.calls).toEqual([
    [HOT_PUBLIC_KEY, CHALLENGE],
    [HOT_PUBLIC_KEY, CHALLENGE]
  ]);
  expect(mockGuardianSigner).toMatchObject({ scheme: 'falcon', commitment: NEW_HOT });
  expect(mockConfigure).toHaveBeenCalledWith({
    accountId: ACCOUNT_ID,
    auth: { Miden: { cosigners: TARGET_POLICY.signers, guardian_scheme: 'ecdsa' } },
    initialState: { accountId: ACCOUNT_ID, data: u8ToB64(STORED_STATE) }
  });
  expect(provider.finalizeSignatureSwitch).toHaveBeenCalledTimes(1);
  expect(await Repo.transactions.get(row.id)).toMatchObject({
    status: ITransactionStatus.Completed,
    transactionId: TX_ID
  });
});

it.each(['ecdsa', 'falcon'])(
  'reconciles an ECDSA switch only when the landed Guardian policy uses ECDSA, given %s',
  async scheme => {
    const hotPublicKey = `02${'31'.repeat(32)}`;
    const coldPublicKey = `03${'41'.repeat(32)}`;
    const row = makePendingSwitch();
    Object.assign(row.extraInputs, {
      targetScheme: 'ecdsa',
      newHotPublicKey: hotPublicKey,
      newColdPublicKey: coldPublicKey
    });
    const policy = {
      ...TARGET_POLICY,
      signers: [
        { commitment: NEW_HOT, scheme },
        { commitment: NEW_COLD, scheme }
      ]
    };
    const account = { ...targetAccount, policy };
    const provider = recoveryProvider();
    mockGetAccount.mockResolvedValue(account);
    mockDeserialize.mockReturnValue(account);
    mockDeriveCommitment.mockImplementation(async key => (key === hotPublicKey ? NEW_HOT : NEW_COLD));
    if (scheme === 'ecdsa') mockGetState.mockRejectedValueOnce(new Error('Replacement signer registration missing'));
    await Repo.transactions.add(row);
    await parkSignatureSwitch(row, TX_ID);

    const pending = scheme !== 'ecdsa';
    await expect(reconcileSignatureSwitches(provider)).resolves.toBe(pending);
    expect(mockDeriveCommitment.mock.calls).toEqual([
      [hotPublicKey, 'ecdsa'],
      [coldPublicKey, 'ecdsa']
    ]);
    expect(await Repo.transactions.get(row.id)).toMatchObject({
      status: pending ? ITransactionStatus.Unconfirmed : ITransactionStatus.Completed,
      transactionId: TX_ID
    });
    expect(provider.finalizeSignatureSwitch).toHaveBeenCalledTimes(pending ? 0 : 1);
    if (pending) {
      expect(mockConfigure).not.toHaveBeenCalled();
      expect(mockInsertAccount).not.toHaveBeenCalled();
    } else {
      expect(mockGuardianSigner).toMatchObject({ scheme: 'ecdsa', commitment: NEW_HOT });
      expect(provider.signWord.mock.calls).toEqual([
        [hotPublicKey, CHALLENGE],
        [hotPublicKey, CHALLENGE]
      ]);
      expect(mockConfigure).toHaveBeenCalledWith({
        accountId: ACCOUNT_ID,
        auth: { MidenEcdsa: { cosigner_commitments: [NEW_HOT, NEW_COLD] } },
        initialState: { accountId: ACCOUNT_ID, data: u8ToB64(STORED_STATE) }
      });
    }
  }
);

it("rejects another account's review or a changed quote before writing a row", async () => {
  const account = { publicKey: ACCOUNT_ID } as WalletAccount;
  const other = { publicKey: `0x${'20'.repeat(15)}` } as WalletAccount;
  const status = await readSignatureSwitchStatus(account);
  const token = status.reviewToken!;
  await expect(queueSignatureSwitch(other, token)).rejects.toThrow('recoveryActionUnavailable');

  mockQuote.mockResolvedValueOnce({
    terms: { ...TERMS, maxFee: '310000' },
    status: { ...status, reviewToken: 'quote for new fee' }
  });
  await expect(queueSignatureSwitch(account, token)).rejects.toThrow('recoveryActionUnavailable');
  expect(await Repo.transactions.count()).toBe(0);
});

it('queues only one switch when two account aliases are approved concurrently', async () => {
  const accounts = [
    { publicKey: `${ACCOUNT_ID}_first` } as WalletAccount,
    { publicKey: `${ACCOUNT_ID}_second` } as WalletAccount
  ];
  const statuses = await Promise.all(accounts.map(readSignatureSwitchStatus));
  const results = await Promise.allSettled(
    accounts.map((account, index) => queueSignatureSwitch(account, statuses[index]!.reviewToken!))
  );
  const rows = await Repo.transactions.toArray();
  expect(rows).toHaveLength(1);
  expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
  expect(rows[0]).toMatchObject({
    type: 'switch-signature-scheme',
    extraInputs: TERMS,
    status: ITransactionStatus.Queued,
    delegateTransaction: true
  });
  for (const account of accounts) {
    await expect(readSignatureSwitchStatus(account)).resolves.toMatchObject({
      pending: true,
      pendingTransactionId: rows[0]!.id,
      eligibility: { canSwitch: false }
    });
  }
});

it('recovers the kept submit ID and leaves a mismatched Guardian state pending without adopting it', async () => {
  const row = makePendingSwitch();
  const provider = recoveryProvider();
  await Repo.transactions.add({
    ...row,
    mayHaveSubmitted: true,
    submitEvidence: [
      { attemptId: 'kept', capturedAt: 10, source: 'pin', transactionId: TX_ID },
      { attemptId: 'later-ended-before-submit', capturedAt: 11, source: 'end', preSubmitEnd: true }
    ]
  });
  mockDidSwitchLand.mockResolvedValueOnce(undefined);
  mockGetAccount.mockResolvedValue(undefined);
  mockDeserialize.mockReturnValue({ ...targetAccount, policy: { ...TARGET_POLICY, commitment: BEFORE } });

  await expect(reconcileSignatureSwitches(provider)).resolves.toBe(true);
  expect(mockDidSwitchLand).toHaveBeenCalledWith(TX_ID);
  expect(await Repo.transactions.get(row.id)).toMatchObject({
    status: ITransactionStatus.Unconfirmed,
    transactionId: TX_ID,
    stage: 'confirming'
  });
  expect(mockInsertAccount).not.toHaveBeenCalled();
  expect(provider.finalizeSignatureSwitch).not.toHaveBeenCalled();
});

it.each([
  { outcome: 'proven expired', expirationBlock: 700, headerChanges: false, pending: false },
  { outcome: 'missing expiry', expirationBlock: undefined, headerChanges: false, pending: true },
  { outcome: 'network changes before writing', expirationBlock: 700, headerChanges: true, pending: true }
])(
  'reconciles a switch with no local transaction record when $outcome',
  async ({ expirationBlock, headerChanges, pending }) => {
    const row = makePendingSwitch();
    const provider = recoveryProvider();
    const account = { publicKey: ACCOUNT_ID } as WalletAccount;
    await Repo.transactions.add({
      ...row,
      status: ITransactionStatus.Unconfirmed,
      mayHaveSubmitted: true,
      transactionId: TX_ID,
      submitEvidence: [
        {
          attemptId: 'submitted',
          capturedAt: Math.floor(Date.now() / 1000),
          source: 'stage',
          transactionId: TX_ID,
          initialCommitment: BEFORE,
          finalCommitment: AFTER,
          initialNonce: '5',
          outputNoteIds: [],
          nullifiers: [],
          refBlock: 100,
          refBlockCommitment: HEADER,
          expirationBlock
        }
      ]
    });
    const blockCommitment = jest.fn(async () => (headerChanges ? CHALLENGE : HEADER));
    blockCommitment.mockResolvedValueOnce(HEADER).mockResolvedValueOnce(HEADER);
    mockCreateNodeReads.mockResolvedValue({
      blockCommitment,
      account: async () => ({ ok: true, state: { blockNum: 900, commitment: BEFORE } }),
      noteInclusions: async () => new Map(),
      nullifierHeight: async () => null
    });
    mockDidSwitchLand.mockResolvedValue(undefined);
    mockReadChainCommitment.mockResolvedValue(BEFORE);

    await expect(reconcileSignatureSwitches(provider)).resolves.toBe(pending);

    const settled = await Repo.transactions.get(row.id);
    expect(settled?.status).toBe(pending ? ITransactionStatus.Unconfirmed : ITransactionStatus.Failed);
    expect(settled?.submitEvidence?.[0]?.verdict).toBe(pending ? undefined : 'never-committed');
    await expect(readSignatureSwitchStatus(account)).resolves.toMatchObject({
      pending,
      eligibility: { canSwitch: !pending }
    });
    expect(provider.finalizeSignatureSwitch).not.toHaveBeenCalled();
  }
);
