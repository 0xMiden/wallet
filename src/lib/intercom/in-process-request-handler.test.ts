/**
 * The ONE switch both in-process adapters (mobile, desktop) dispatch through.
 * These tests pin the cases that have no service worker behind them — a case
 * missing HERE falls through to `default:` and returns `undefined`, which every
 * store wrapper then dereferences (the exact drift this module exists to end).
 */

import { shieldBackRouter } from 'lib/miden/back/shield-router';
import type { ClaimPacketSecretBundle } from 'lib/miden/claim-links/types';
import {
  type BackupDeleteProfileRequest,
  type BackupRefreshOutcome,
  type BackupRefreshReason,
  type BackupRefreshRequest,
  type GuardianRecoveryAction,
  type GuardianSignatureSchemeStatus,
  type ProvideRecoverySeedRequest,
  type RelaySignRequest,
  type RelaySignResult,
  type SignEvmRequest,
  WalletMessageType,
  WalletRequest
} from 'lib/shared/types';

import { processInProcessRequest } from './in-process-request-handler';

const mockIsBurnerShieldEnabled = jest.fn(() => true);
jest.mock('lib/remote-config/values', () => ({
  isBurnerShieldEnabled: () => mockIsBurnerShieldEnabled()
}));

const RELAY_RESULT: RelaySignResult = { op: 'batch', digest: `0x${'11'.repeat(32)}`, signature: '0x22' };

const mockRefreshBackup = jest.fn(
  async (_reason: BackupRefreshReason, _badgeWitnesses?: unknown): Promise<BackupRefreshOutcome> => 'updated'
);
const mockDeleteBackup = jest.fn(async (): Promise<BackupRefreshOutcome> => 'unchanged');
const mockPerpsListBurners = jest.fn(async () => []);
const mockPerpsCreateBurner = jest.fn(async () => ({
  index: 0,
  address: '0x1111111111111111111111111111111111111111',
  alias: 'Main',
  createdAt: 1
}));
const mockPerpsRenameBurner = jest.fn(async () => []);
const mockPerpsRestoreBurners = jest.fn(async () => []);
const mockPerpsPreviewBurnerAddresses = jest.fn(async () => []);
const mockPerpsEnsureAgent = jest.fn(async () => ({
  agentAddress: '0x2222222222222222222222222222222222222222',
  approveAgentAction: { type: 'approveAgent', agentAddress: '0x2222222222222222222222222222222222222222', nonce: 1 },
  signature: { r: `0x${'11'.repeat(32)}`, s: `0x${'22'.repeat(32)}`, v: 27 },
  nonce: 1,
  alreadyApproved: false
}));
const mockPerpsMarkAgentApproved = jest.fn(async () => undefined);
const mockPerpsSignL1Action = jest.fn(async () => ({
  signature: { r: `0x${'11'.repeat(32)}`, s: `0x${'22'.repeat(32)}`, v: 27 },
  nonce: 2,
  rawHex: '0x01',
  agentAddress: '0x2222222222222222222222222222222222222222'
}));
const mockPerpsSignUserAction = jest.fn(async () => ({
  action: { type: 'withdraw3', destination: '0x1111111111111111111111111111111111111111', amount: '5', time: 3 },
  signature: { r: `0x${'11'.repeat(32)}`, s: `0x${'22'.repeat(32)}`, v: 27 },
  nonce: 3,
  rawHex: '0x02',
  burnerAddress: '0x1111111111111111111111111111111111111111'
}));
const mockPerpsSignBurnerEvmOp = jest.fn(async () => RELAY_RESULT);
const mockPredictionsListBurners = jest.fn(async () => []);
const mockPredictionsCreateBurner = jest.fn(async () => ({
  index: 0,
  address: '0x3333333333333333333333333333333333333333',
  alias: 'Predictions 1',
  createdAt: 1
}));
const mockPredictionsRenameBurner = jest.fn(async () => []);
const mockPredictionsRestoreBurners = jest.fn(async () => []);
const mockPredictionsPreviewBurnerAddresses = jest.fn(async () => [
  { index: 2, address: '0x3333333333333333333333333333333333333333' }
]);
const mockPredictionsEnsureAgent = jest.fn(async () => ({
  agentAddress: '0x2222222222222222222222222222222222222222',
  approveAgentAction: { type: 'approveAgent', agentAddress: '0x2222222222222222222222222222222222222222', nonce: 1 },
  signature: { r: `0x${'11'.repeat(32)}`, s: `0x${'22'.repeat(32)}`, v: 27 },
  nonce: 1,
  alreadyApproved: false
}));
const mockPredictionsMarkAgentApproved = jest.fn(async () => undefined);
const mockPredictionsSignL1Action = jest.fn(async () => ({
  signature: { r: `0x${'11'.repeat(32)}`, s: `0x${'22'.repeat(32)}`, v: 27 },
  nonce: 2,
  rawHex: '0x01',
  agentAddress: '0x2222222222222222222222222222222222222222'
}));
const mockPredictionsSignUserAction = jest.fn(async () => ({
  action: { type: 'withdraw3', destination: '0x3333333333333333333333333333333333333333', amount: '5', time: 3 },
  signature: { r: `0x${'11'.repeat(32)}`, s: `0x${'22'.repeat(32)}`, v: 27 },
  nonce: 3,
  rawHex: '0x02',
  burnerAddress: '0x3333333333333333333333333333333333333333'
}));
const mockPredictionsSignBurnerEvmOp = jest.fn(async () => RELAY_RESULT);
const mockShieldBurner = {
  origin: 'https://app.uniswap.org',
  accountPublicKey: 'pk1',
  siteIndex: 0,
  epoch: 0,
  retry: 0,
  address: '0x1111111111111111111111111111111111111111',
  mode: 'sticky',
  chainId: 8453,
  dirtyApprovals: false,
  activeApprovals: [],
  createdAt: 1,
  lastActiveAt: 1
};
const mockShieldGetOrCreateBurner = jest.fn(async () => mockShieldBurner);
const mockShieldRotateBurner = jest.fn(async () => ({ ...mockShieldBurner, epoch: 1 }));
const mockShieldRetireBurner = jest.fn(async () => ({ ...mockShieldBurner, retiredAt: 2 }));
const mockShieldListBurners = jest.fn(async () => [mockShieldBurner]);
const mockShieldUpdateBurner = jest.fn(async () => mockShieldBurner);
const mockShieldPreviewAddresses = jest.fn(async () => []);
const mockShieldSignEvmOp = jest.fn(async () => RELAY_RESULT);
const mockShieldSignPersonalMessage = jest.fn(async () => ({
  signature: '0x04',
  erc1271Signature: '0x04',
  address: mockShieldBurner.address
}));
const mockShieldSignTypedData = jest.fn(async () => ({
  signature: '0x05',
  erc1271Signature: '0x05',
  address: mockShieldBurner.address
}));
const mockShieldGetTransitRingStatus = jest.fn(async () => ({ enabled: true, accounts: [] }));
const mockShieldEnsureTransitRing = jest.fn(async () => ({ enabled: true, accounts: [] }));

const mockRetryDeadletteredNotes = jest.fn(async () => ({ requeued: 3 }));
const mockRetrySwapPaybackVerification = jest.fn(async (_txId: string) => true);
const mockExportAccountFile = jest.fn(async (_accountPublicKey: string, _password?: string) => 'BAUG');
const mockUnlock = jest.fn(async (_password: string) => undefined);
const mockEstimateUsdcxBurnFee = jest.fn(async (_req: unknown) => ({
  type: WalletMessageType.EstimateUsdcxBurnFeeResponse,
  outcome: 'measured',
  feeReserve: '315',
  faucetId: 'native',
  scope: 'source-scope'
}));
const mockSignEvm = jest.fn(async (..._args: unknown[]) => '0xsigned');
const mockSignRelay = jest.fn(async (_accountPublicKey: string, _request: RelaySignRequest) => RELAY_RESULT);
const mockGetBorrowLoanAddress = jest.fn(async (..._args: unknown[]) => `0x${'11'.repeat(20)}`);
const mockSignBorrowLoan = jest.fn(async (..._args: unknown[]) => RELAY_RESULT);
const signatureSchemeStatus: GuardianSignatureSchemeStatus = {
  scheme: 'ecdsa',
  pending: false,
  eligibility: { canSwitch: true },
  reviewToken: 'review-token'
};
const mockGetGuardianSignatureSchemeStatus = jest.fn(async (_accountPublicKey: string) => signatureSchemeStatus);
const mockSwitchGuardianSignatureScheme = jest.fn(async (_accountPublicKey: string, _reviewToken: string) => 'tx1');
const mockGetClaimPacketSyncHeight = jest.fn(async () => 420);
const mockBuildClaimPacketCreate = jest.fn(async (_input: unknown, _options: unknown) => ({
  txId: 'queued-packet-1',
  packetRecord: { packId: 'pack-1' },
  shareUrls: ['https://bread.miden.xyz/claim#v=1&p=test']
}));
const mockGetClaimPacketSecret = jest.fn(async (_packId: string) => null as ClaimPacketSecretBundle | null);
const mockStageEphemeralClaimSecret = jest.fn(async () => undefined);
const mockDeleteEphemeralClaimSecretByTxId = jest.fn(async (_txId: string) => undefined);
const mockProvideRecoverySeed = jest.fn(
  async (_transactionId: string, _mnemonic: string, _action: GuardianRecoveryAction): Promise<void> => undefined
);
const mockDecryptAlertEnvelope = jest.fn(async (env: string, _context: unknown) => ({ env }));

jest.mock('lib/miden/swap/payback-claim', () => ({
  retrySwapPaybackVerification: (txId: string) => mockRetrySwapPaybackVerification(txId)
}));

jest.mock('lib/miden/back/actions', () => ({
  getClaimPacketSecret: (packId: string) => mockGetClaimPacketSecret(packId),
  stageEphemeralClaimSecret: (...args: unknown[]) =>
    (mockStageEphemeralClaimSecret as (...a: unknown[]) => unknown)(...args),
  deleteEphemeralClaimSecretByTxId: (txId: string) => mockDeleteEphemeralClaimSecretByTxId(txId),
  buildClaimPacketCreate: (input: unknown, options: unknown) => mockBuildClaimPacketCreate(input, options),
  getClaimPacketSyncHeight: () => mockGetClaimPacketSyncHeight(),
  signEvm: (...args: unknown[]) => mockSignEvm(...args),
  signRelay: (accountPublicKey: string, request: RelaySignRequest) => mockSignRelay(accountPublicKey, request),
  getBorrowLoanAddress: (...args: unknown[]) => mockGetBorrowLoanAddress(...args),
  signBorrowLoan: (...args: unknown[]) => mockSignBorrowLoan(...args),
  estimateUsdcxBurnFee: (req: unknown) => mockEstimateUsdcxBurnFee(req),
  retryDeadletteredNotes: () => mockRetryDeadletteredNotes(),
  exportAccountFile: (...args: unknown[]) => mockExportAccountFile(...(args as [string, string | undefined])),
  unlock: (password: string) => mockUnlock(password),
  getGuardianSignatureSchemeStatus: (accountPublicKey: string) =>
    mockGetGuardianSignatureSchemeStatus(accountPublicKey),
  switchGuardianSignatureScheme: (accountPublicKey: string, reviewToken: string) =>
    mockSwitchGuardianSignatureScheme(accountPublicKey, reviewToken),
  provideRecoverySeed: (transactionId: string, mnemonic: string, action: GuardianRecoveryAction) =>
    mockProvideRecoverySeed(transactionId, mnemonic, action),
  refreshBackup: (reason: BackupRefreshReason, badgeWitnesses?: unknown) =>
    badgeWitnesses === undefined ? mockRefreshBackup(reason) : mockRefreshBackup(reason, badgeWitnesses),
  deleteBackup: () => mockDeleteBackup(),
  perpsListBurners: (...args: unknown[]) => (mockPerpsListBurners as (...a: unknown[]) => unknown)(...args),
  perpsCreateBurner: (...args: unknown[]) => (mockPerpsCreateBurner as (...a: unknown[]) => unknown)(...args),
  perpsRenameBurner: (...args: unknown[]) => (mockPerpsRenameBurner as (...a: unknown[]) => unknown)(...args),
  perpsRestoreBurners: (...args: unknown[]) => (mockPerpsRestoreBurners as (...a: unknown[]) => unknown)(...args),
  perpsPreviewBurnerAddresses: (...args: unknown[]) =>
    (mockPerpsPreviewBurnerAddresses as (...a: unknown[]) => unknown)(...args),
  perpsEnsureAgent: (...args: unknown[]) => (mockPerpsEnsureAgent as (...a: unknown[]) => unknown)(...args),
  perpsMarkAgentApproved: (...args: unknown[]) => (mockPerpsMarkAgentApproved as (...a: unknown[]) => unknown)(...args),
  perpsSignL1Action: (...args: unknown[]) => (mockPerpsSignL1Action as (...a: unknown[]) => unknown)(...args),
  perpsSignUserAction: (...args: unknown[]) => (mockPerpsSignUserAction as (...a: unknown[]) => unknown)(...args),
  perpsSignBurnerEvmOp: (...args: unknown[]) => (mockPerpsSignBurnerEvmOp as (...a: unknown[]) => unknown)(...args),
  predictionsListBurners: (...args: unknown[]) => (mockPredictionsListBurners as (...a: unknown[]) => unknown)(...args),
  predictionsCreateBurner: (...args: unknown[]) =>
    (mockPredictionsCreateBurner as (...a: unknown[]) => unknown)(...args),
  predictionsRenameBurner: (...args: unknown[]) =>
    (mockPredictionsRenameBurner as (...a: unknown[]) => unknown)(...args),
  predictionsRestoreBurners: (...args: unknown[]) =>
    (mockPredictionsRestoreBurners as (...a: unknown[]) => unknown)(...args),
  predictionsPreviewBurnerAddresses: (...args: unknown[]) =>
    (mockPredictionsPreviewBurnerAddresses as (...a: unknown[]) => unknown)(...args),
  predictionsEnsureAgent: (...args: unknown[]) => (mockPredictionsEnsureAgent as (...a: unknown[]) => unknown)(...args),
  predictionsMarkAgentApproved: (...args: unknown[]) =>
    (mockPredictionsMarkAgentApproved as (...a: unknown[]) => unknown)(...args),
  predictionsSignL1Action: (...args: unknown[]) =>
    (mockPredictionsSignL1Action as (...a: unknown[]) => unknown)(...args),
  predictionsSignUserAction: (...args: unknown[]) =>
    (mockPredictionsSignUserAction as (...a: unknown[]) => unknown)(...args),
  predictionsSignBurnerEvmOp: (...args: unknown[]) =>
    (mockPredictionsSignBurnerEvmOp as (...a: unknown[]) => unknown)(...args),
  shieldGetOrCreateBurner: (...args: unknown[]) =>
    (mockShieldGetOrCreateBurner as (...a: unknown[]) => unknown)(...args),
  shieldRotateBurner: (...args: unknown[]) => (mockShieldRotateBurner as (...a: unknown[]) => unknown)(...args),
  shieldRetireBurner: (...args: unknown[]) => (mockShieldRetireBurner as (...a: unknown[]) => unknown)(...args),
  shieldListBurners: (...args: unknown[]) => (mockShieldListBurners as (...a: unknown[]) => unknown)(...args),
  shieldUpdateBurner: (...args: unknown[]) => (mockShieldUpdateBurner as (...a: unknown[]) => unknown)(...args),
  shieldPreviewAddresses: (...args: unknown[]) => (mockShieldPreviewAddresses as (...a: unknown[]) => unknown)(...args),
  shieldSignEvmOp: (...args: unknown[]) => (mockShieldSignEvmOp as (...a: unknown[]) => unknown)(...args),
  shieldSignPersonalMessage: (...args: unknown[]) =>
    (mockShieldSignPersonalMessage as (...a: unknown[]) => unknown)(...args),
  shieldSignTypedData: (...args: unknown[]) => (mockShieldSignTypedData as (...a: unknown[]) => unknown)(...args),
  shieldGetTransitRingStatus: (...args: unknown[]) =>
    (mockShieldGetTransitRingStatus as (...a: unknown[]) => unknown)(...args),
  shieldEnsureTransitRing: (...args: unknown[]) =>
    (mockShieldEnsureTransitRing as (...a: unknown[]) => unknown)(...args),
  getAlertsPublicKey: () => Promise.resolve('02alerts_pub_hex'),
  signAlertsLogin: (message: string) => Promise.resolve(`sig:${message}`),
  getAlertsE2eePublicKey: () => Promise.resolve('e2ee_pub_b64'),
  decryptAlertEnvelope: (env: string, context: unknown) => mockDecryptAlertEnvelope(env, context)
}));
const mockStartTransactionProcessing = jest.fn(async () => undefined);
jest.mock('lib/miden/back/transaction-processor', () => ({
  startTransactionProcessing: () => mockStartTransactionProcessing()
}));

describe('processInProcessRequest', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsBurnerShieldEnabled.mockReturnValue(true);
  });

  it.each(['MobileIntercomAdapter', 'DesktopIntercomAdapter'])(
    'keeps platform credentials unavailable on %s',
    async label => {
      await expect(
        processInProcessRequest({ type: WalletMessageType.PlatformUnlockRequest, command: { action: 'state' } }, label)
      ).rejects.toThrow();
    }
  );

  it('does not treat an extension reset nonce as native reset authority', async () => {
    await expect(
      processInProcessRequest(
        { type: WalletMessageType.PlatformResetRequest, nonce: 'A'.repeat(43) },
        'DesktopIntercomAdapter'
      )
    ).rejects.toThrow();
  });

  it('returns the signature scheme status for an in-process account', async () => {
    const response = await processInProcessRequest(
      { type: WalletMessageType.GuardianSignatureSchemeStatusRequest, accountPublicKey: 'pk1' },
      'MobileIntercomAdapter'
    );

    expect(response).toEqual({
      type: WalletMessageType.GuardianSignatureSchemeStatusResponse,
      status: signatureSchemeStatus
    });
    expect(mockGetGuardianSignatureSchemeStatus).toHaveBeenCalledWith('pk1');
  });

  it('starts processing the approved signature scheme switch in-process', async () => {
    const response = await processInProcessRequest(
      {
        type: WalletMessageType.SwitchGuardianSignatureSchemeRequest,
        accountPublicKey: 'pk1',
        reviewToken: 'approved'
      },
      'DesktopIntercomAdapter'
    );

    expect(response).toEqual({ type: WalletMessageType.SwitchGuardianSignatureSchemeResponse, transactionId: 'tx1' });
    expect(mockSwitchGuardianSignatureScheme).toHaveBeenCalledWith('pk1', 'approved');
    expect(mockStartTransactionProcessing).toHaveBeenCalledTimes(1);
  });

  describe('ProvideRecoverySeedRequest', () => {
    const request: ProvideRecoverySeedRequest = {
      type: WalletMessageType.ProvideRecoverySeedRequest,
      transactionId: 'tx1',
      mnemonic: 'fixture recovery input',
      action: {
        type: 'switch-signature-scheme',
        targetScheme: 'falcon',
        accountId: 'pk1',
        guardianEndpoint: 'https://guardian.example',
        initialCommitment: '11'.repeat(32),
        guardianCommitment: '22'.repeat(32),
        oldSignerCommitments: ['33'.repeat(32), '44'.repeat(32)],
        maxFee: '1'
      }
    };

    it('wakes the vault processor after authorizing a signature scheme switch', async () => {
      let finishAuthorization!: () => void;
      mockProvideRecoverySeed.mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            finishAuthorization = resolve;
          })
      );

      const response = processInProcessRequest(request, 'MobileIntercomAdapter');
      expect(mockProvideRecoverySeed).toHaveBeenCalledWith(request.transactionId, request.mnemonic, request.action);
      expect(mockStartTransactionProcessing).not.toHaveBeenCalled();

      finishAuthorization();
      await expect(response).resolves.toEqual({ type: WalletMessageType.ProvideRecoverySeedResponse });
      expect(mockStartTransactionProcessing).toHaveBeenCalledTimes(1);
    });

    it('returns ordinary recovery approvals without waking the vault processor', async () => {
      const action = { type: 'replace-hot-key', accountId: 'pk1' } as const;

      await expect(processInProcessRequest({ ...request, action }, 'MobileIntercomAdapter')).resolves.toEqual({
        type: WalletMessageType.ProvideRecoverySeedResponse
      });
      expect(mockProvideRecoverySeed).toHaveBeenCalledWith(request.transactionId, request.mnemonic, action);
      expect(mockStartTransactionProcessing).not.toHaveBeenCalled();
    });

    it('keeps a rejected signature recovery authorization from waking the vault processor', async () => {
      const refusal = new Error('Rejected recovery authorization');
      mockProvideRecoverySeed.mockRejectedValueOnce(refusal);

      await expect(processInProcessRequest(request, 'MobileIntercomAdapter')).rejects.toBe(refusal);
      expect(mockStartTransactionProcessing).not.toHaveBeenCalled();
    });
  });

  it('SignRelayRequest runs the relay sign action and returns its result', async () => {
    const request: RelaySignRequest = { op: 'authorization', chainId: 11155111, nonce: 0 };
    const res = await processInProcessRequest(
      { type: WalletMessageType.SignRelayRequest, accountPublicKey: 'pk1', request },
      'test-adapter'
    );

    expect(res).toEqual({ type: WalletMessageType.SignRelayResponse, result: RELAY_RESULT });
    expect(mockSignRelay).toHaveBeenCalledWith('pk1', request);
  });

  it('runs the two Borrow loan actions, with the Epoch claim', async () => {
    const address = await processInProcessRequest(
      { type: WalletMessageType.GetBorrowLoanAddressRequest, accountPublicKey: 'pk1', loanIndex: 2 },
      'test-adapter'
    );
    expect(address).toEqual({
      type: WalletMessageType.GetBorrowLoanAddressResponse,
      address: `0x${'11'.repeat(20)}`
    });
    expect(mockGetBorrowLoanAddress).toHaveBeenCalledWith('pk1', 2);

    const request: RelaySignRequest = { op: 'authorization', chainId: 8453, nonce: 0 };
    const epochClaim = { nonce: '1', expires: '2', minTokenOut: '3' };
    const signed = await processInProcessRequest(
      { type: WalletMessageType.SignBorrowLoanRequest, accountPublicKey: 'pk1', loanIndex: 2, request, epochClaim },
      'test-adapter'
    );
    expect(signed).toEqual({ type: WalletMessageType.SignBorrowLoanResponse, result: RELAY_RESULT });
    expect(mockSignBorrowLoan).toHaveBeenCalledWith('pk1', 2, request, epochClaim);
  });

  it('SignEvmRequest never passes a key role on, so the relay key cannot sign a generic payload', async () => {
    const request: SignEvmRequest = {
      type: WalletMessageType.SignEvmRequest,
      accountPublicKey: 'pk1',
      operation: { op: 'typed-data', digest: `0x${'11'.repeat(32)}` }
    };
    // A request from an older frontend, or a hostile one, can still carry the removed field.
    await processInProcessRequest(Object.assign({}, request, { key: 'relay' }), 'test-adapter');

    expect(mockSignEvm).toHaveBeenCalledTimes(1);
    expect(mockSignEvm.mock.calls[0]).toEqual(['pk1', request.operation]);
  });

  // #788 follow-up: the dead-letter drain must work on mobile/desktop, where
  // the import pass runs in the single shared realm.
  it('RetryDeadletteredNotesRequest runs the drain action and reports the requeued count', async () => {
    const res = await processInProcessRequest(
      { type: WalletMessageType.RetryDeadletteredNotesRequest } as WalletRequest,
      'test-adapter'
    );

    expect(res).toEqual({ type: WalletMessageType.RetryDeadletteredNotesResponse, requeued: 3 });
    expect(mockRetryDeadletteredNotes).toHaveBeenCalledTimes(1);
  });

  it('RetrySwapPaybackVerificationRequest forwards transactionId and returns applied status', async () => {
    mockRetrySwapPaybackVerification.mockReset();
    mockRetrySwapPaybackVerification.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    const appliedRes = await processInProcessRequest(
      { type: WalletMessageType.RetrySwapPaybackVerificationRequest, transactionId: 'swap-1' } as WalletRequest,
      'test-adapter'
    );
    expect(appliedRes).toEqual({ type: WalletMessageType.RetrySwapPaybackVerificationResponse, applied: true });
    expect(mockRetrySwapPaybackVerification).toHaveBeenCalledWith('swap-1');

    const refusedRes = await processInProcessRequest(
      { type: WalletMessageType.RetrySwapPaybackVerificationRequest, transactionId: 'swap-2' } as WalletRequest,
      'test-adapter'
    );
    expect(refusedRes).toEqual({ type: WalletMessageType.RetrySwapPaybackVerificationResponse, applied: false });
    expect(mockRetrySwapPaybackVerification).toHaveBeenCalledWith('swap-2');
  });

  it('ExportAccountFileRequest forwards authentication and returns the base64 file', async () => {
    const res = await processInProcessRequest(
      {
        type: WalletMessageType.ExportAccountFileRequest,
        accountPublicKey: 'mtst1account',
        password: 'pw'
      } as WalletRequest,
      'test-adapter'
    );

    expect(res).toEqual({ type: WalletMessageType.ExportAccountFileResponse, accountFileBase64: 'BAUG' });
    expect(mockExportAccountFile).toHaveBeenCalledWith('mtst1account', 'pw');
  });

  it('EstimateUsdcxBurnFeeRequest reaches the estimate action and answers its response', async () => {
    const req = {
      type: WalletMessageType.EstimateUsdcxBurnFeeRequest,
      accountPublicKey: 'mm1account',
      destinationChainId: 5042002
    } as WalletRequest;

    const res = await processInProcessRequest(req, 'test-adapter');

    expect(res).toEqual({
      type: WalletMessageType.EstimateUsdcxBurnFeeResponse,
      outcome: 'measured',
      feeReserve: '315',
      faucetId: 'native',
      scope: 'source-scope'
    });
    expect(mockEstimateUsdcxBurnFee).toHaveBeenCalledWith(req);
  });

  it('dispatches all Perps requests identically to the SW handler without forwarding closeOnly', async () => {
    const req = {
      type: WalletMessageType.PerpsSignL1ActionRequest,
      accountPublicKey: 'pk1',
      burnerIndex: 0,
      action: { type: 'order', orders: [] }
    } as WalletRequest;
    const res = await processInProcessRequest(Object.assign({}, req, { closeOnly: false }), 'test-adapter');
    expect(res).toEqual({
      type: WalletMessageType.PerpsSignL1ActionResponse,
      result: expect.objectContaining({ nonce: 2 })
    });
    expect(mockPerpsSignL1Action).toHaveBeenCalledWith(
      'pk1',
      0,
      { type: 'order', orders: [] },
      {
        vaultAddress: undefined,
        expiresAfter: undefined
      }
    );

    const evmReq = {
      type: WalletMessageType.PerpsSignBurnerEvmOpRequest,
      accountPublicKey: 'pk1',
      burnerIndex: 1,
      request: { op: 'authorization', chainId: 42161, nonce: 0 }
    } as WalletRequest;
    expect(await processInProcessRequest(evmReq, 'test-adapter')).toEqual({
      type: WalletMessageType.PerpsSignBurnerEvmOpResponse,
      result: RELAY_RESULT
    });
    expect(mockPerpsSignBurnerEvmOp).toHaveBeenCalledWith('pk1', 1, {
      op: 'authorization',
      chainId: 42161,
      nonce: 0
    });
  });

  it('dispatches all 10 Predictions requests identically to the SW handler without forwarding closeOnly', async () => {
    expect(
      await processInProcessRequest(
        { type: WalletMessageType.PredictionsListBurnersRequest, accountPublicKey: 'pk1' } as WalletRequest,
        'test-adapter'
      )
    ).toEqual({ type: WalletMessageType.PredictionsListBurnersResponse, burners: [] });

    expect(
      await processInProcessRequest(
        {
          type: WalletMessageType.PredictionsCreateBurnerRequest,
          accountPublicKey: 'pk1',
          alias: 'A'
        } as WalletRequest,
        'test-adapter'
      )
    ).toMatchObject({ type: WalletMessageType.PredictionsCreateBurnerResponse });

    expect(
      await processInProcessRequest(
        {
          type: WalletMessageType.PredictionsRenameBurnerRequest,
          accountPublicKey: 'pk1',
          burnerIndex: 0,
          alias: 'B'
        } as WalletRequest,
        'test-adapter'
      )
    ).toEqual({ type: WalletMessageType.PredictionsRenameBurnerResponse, burners: [] });

    expect(
      await processInProcessRequest(
        {
          type: WalletMessageType.PredictionsRestoreBurnersRequest,
          accountPublicKey: 'pk1',
          discovered: [{ index: 0, activatedOnHyperCore: true }]
        } as WalletRequest,
        'test-adapter'
      )
    ).toEqual({ type: WalletMessageType.PredictionsRestoreBurnersResponse, burners: [] });

    expect(
      await processInProcessRequest(
        {
          type: WalletMessageType.PredictionsPreviewBurnerAddressesRequest,
          accountPublicKey: 'pk1',
          startIndex: 2,
          count: 1
        } as WalletRequest,
        'test-adapter'
      )
    ).toEqual({
      type: WalletMessageType.PredictionsPreviewBurnerAddressesResponse,
      addresses: [{ index: 2, address: '0x3333333333333333333333333333333333333333' }]
    });

    expect(
      await processInProcessRequest(
        {
          type: WalletMessageType.PredictionsEnsureAgentRequest,
          accountPublicKey: 'pk1',
          burnerIndex: 0,
          forceRotate: true
        } as WalletRequest,
        'test-adapter'
      )
    ).toMatchObject({ type: WalletMessageType.PredictionsEnsureAgentResponse });

    expect(
      await processInProcessRequest(
        {
          type: WalletMessageType.PredictionsMarkAgentApprovedRequest,
          accountPublicKey: 'pk1',
          burnerIndex: 0,
          agentAddress: '0x2222222222222222222222222222222222222222'
        } as WalletRequest,
        'test-adapter'
      )
    ).toEqual({ type: WalletMessageType.PredictionsMarkAgentApprovedResponse });

    const l1Res = await processInProcessRequest(
      Object.assign(
        {},
        {
          type: WalletMessageType.PredictionsSignL1ActionRequest,
          accountPublicKey: 'pk1',
          burnerIndex: 0,
          action: { type: 'order', orders: [] }
        },
        { closeOnly: false }
      ) as WalletRequest,
      'test-adapter'
    );
    expect(l1Res).toMatchObject({ type: WalletMessageType.PredictionsSignL1ActionResponse });

    expect(
      await processInProcessRequest(
        {
          type: WalletMessageType.PredictionsSignUserActionRequest,
          accountPublicKey: 'pk1',
          burnerIndex: 0,
          action: {
            type: 'withdraw3',
            hyperliquidChain: 'Mainnet',
            signatureChainId: '0x66eee',
            destination: '0x3333333333333333333333333333333333333333',
            amount: '5',
            time: 3
          },
          credential: 'pw'
        } as WalletRequest,
        'test-adapter'
      )
    ).toMatchObject({ type: WalletMessageType.PredictionsSignUserActionResponse });

    expect(
      await processInProcessRequest(
        {
          type: WalletMessageType.PredictionsSignBurnerEvmOpRequest,
          accountPublicKey: 'pk1',
          burnerIndex: 1,
          request: { op: 'authorization', chainId: 42161, nonce: 0 }
        } as WalletRequest,
        'test-adapter'
      )
    ).toEqual({ type: WalletMessageType.PredictionsSignBurnerEvmOpResponse, result: RELAY_RESULT });
    expect(mockPredictionsSignBurnerEvmOp).toHaveBeenCalledWith('pk1', 1, {
      op: 'authorization',
      chainId: 42161,
      nonce: 0
    });

    expect(
      await processInProcessRequest(
        {
          type: WalletMessageType.ShieldGetOrCreateBurnerRequest,
          accountPublicKey: 'pk1',
          origin: 'https://app.uniswap.org',
          chainId: 8453
        } as WalletRequest,
        'test-adapter'
      )
    ).toEqual({ type: WalletMessageType.ShieldGetOrCreateBurnerResponse, burner: mockShieldBurner });

    expect(
      await processInProcessRequest(
        {
          type: WalletMessageType.ShieldRotateBurnerRequest,
          accountPublicKey: 'pk1',
          origin: 'https://app.uniswap.org',
          chainId: 8453
        } as WalletRequest,
        'test-adapter'
      )
    ).toMatchObject({ type: WalletMessageType.ShieldRotateBurnerResponse });

    expect(
      await processInProcessRequest(
        {
          type: WalletMessageType.ShieldRetireBurnerRequest,
          accountPublicKey: 'pk1',
          origin: 'https://app.uniswap.org'
        } as WalletRequest,
        'test-adapter'
      )
    ).toMatchObject({ type: WalletMessageType.ShieldRetireBurnerResponse });

    expect(
      await processInProcessRequest(
        {
          type: WalletMessageType.ShieldListBurnersRequest,
          accountPublicKey: 'pk1',
          includeRetired: true
        } as WalletRequest,
        'test-adapter'
      )
    ).toEqual({ type: WalletMessageType.ShieldListBurnersResponse, burners: [mockShieldBurner] });

    expect(
      await processInProcessRequest(
        {
          type: WalletMessageType.ShieldUpdateBurnerRequest,
          accountPublicKey: 'pk1',
          origin: 'https://app.uniswap.org',
          patch: { dirtyApprovals: true }
        } as WalletRequest,
        'test-adapter'
      )
    ).toEqual({ type: WalletMessageType.ShieldUpdateBurnerResponse, burner: mockShieldBurner });

    expect(
      await processInProcessRequest(
        {
          type: WalletMessageType.ShieldDerivePreviewRequest,
          accountPublicKey: 'pk1',
          startSiteIndex: 0,
          siteCount: 1,
          epochsPerSite: 1
        } as WalletRequest,
        'test-adapter'
      )
    ).toEqual({ type: WalletMessageType.ShieldDerivePreviewResponse, addresses: [] });

    expect(
      await processInProcessRequest(
        {
          type: WalletMessageType.ShieldSignEvmOpRequest,
          accountPublicKey: 'pk1',
          origin: 'https://app.uniswap.org',
          chainId: 8453,
          request: { op: 'authorization', chainId: 8453, nonce: 0 }
        } as WalletRequest,
        'test-adapter'
      )
    ).toEqual({ type: WalletMessageType.ShieldSignEvmOpResponse, result: RELAY_RESULT });

    expect(
      await processInProcessRequest(
        {
          type: WalletMessageType.ShieldSignPersonalMessageRequest,
          accountPublicKey: 'pk1',
          origin: 'https://app.uniswap.org',
          message: 'hello'
        } as WalletRequest,
        'test-adapter'
      )
    ).toMatchObject({ type: WalletMessageType.ShieldSignPersonalMessageResponse });

    expect(
      await processInProcessRequest(
        {
          type: WalletMessageType.ShieldSignTypedDataRequest,
          accountPublicKey: 'pk1',
          origin: 'https://app.uniswap.org',
          chainId: 8453,
          typedData: {}
        } as WalletRequest,
        'test-adapter'
      )
    ).toMatchObject({ type: WalletMessageType.ShieldSignTypedDataResponse });

    expect(
      await processInProcessRequest(
        {
          type: WalletMessageType.ShieldGetTransitRingStatusRequest,
          accountPublicKey: 'pk1'
        } as WalletRequest,
        'test-adapter'
      )
    ).toEqual({
      type: WalletMessageType.ShieldGetTransitRingStatusResponse,
      status: { enabled: true, accounts: [] }
    });

    expect(
      await processInProcessRequest(
        {
          type: WalletMessageType.ShieldEnsureTransitRingRequest,
          accountPublicKey: 'pk1'
        } as WalletRequest,
        'test-adapter'
      )
    ).toEqual({
      type: WalletMessageType.ShieldEnsureTransitRingResponse,
      status: { enabled: true, accounts: [] }
    });

    const platformCredential = { credentialId: 'AQIDBA', prfSecret: 'E'.repeat(42) + 'A' };
    await expect(
      processInProcessRequest(
        {
          type: WalletMessageType.PerpsSignUserActionRequest,
          accountPublicKey: 'pk1',
          burnerIndex: 0,
          action: {
            type: 'withdraw3',
            hyperliquidChain: 'Mainnet',
            signatureChainId: '0x66eee',
            destination: '0x3333333333333333333333333333333333333333',
            amount: '5',
            time: 3
          },
          platformCredential
        } as WalletRequest,
        'test-adapter'
      )
    ).rejects.toThrow('Platform authentication unavailable');
    await expect(
      processInProcessRequest(
        {
          type: WalletMessageType.PredictionsSignUserActionRequest,
          accountPublicKey: 'pk1',
          burnerIndex: 0,
          action: {
            type: 'withdraw3',
            hyperliquidChain: 'Mainnet',
            signatureChainId: '0x66eee',
            destination: '0x3333333333333333333333333333333333333333',
            amount: '5',
            time: 3
          },
          platformCredential
        } as WalletRequest,
        'test-adapter'
      )
    ).rejects.toThrow('Platform authentication unavailable');
  });

  // #1202: claims requeued while the vault was locked have nothing else to restart them off the extension.
  it('UnlockRequest kicks transaction processing once the vault has unlocked', async () => {
    const res = await processInProcessRequest(
      { type: WalletMessageType.UnlockRequest, password: 'pw' } as WalletRequest,
      'test-adapter'
    );

    expect(res).toEqual({ type: WalletMessageType.UnlockResponse });
    expect(mockUnlock).toHaveBeenCalledWith('pw');
    expect(mockStartTransactionProcessing).toHaveBeenCalledTimes(1);
  });

  it('UnlockRequest answers without waiting for the processing it kicks', async () => {
    mockStartTransactionProcessing.mockImplementationOnce(() => new Promise<undefined>(() => {}));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<'timed out'>(resolve => {
      timer = setTimeout(() => resolve('timed out'), 1000);
    });
    try {
      const res = await Promise.race([
        processInProcessRequest(
          { type: WalletMessageType.UnlockRequest, password: 'pw' } as WalletRequest,
          'test-adapter'
        ),
        timedOut
      ]);
      expect(res).toEqual({ type: WalletMessageType.UnlockResponse });
    } finally {
      clearTimeout(timer);
    }
    expect(mockStartTransactionProcessing).toHaveBeenCalledTimes(1);
  });

  // The encrypted backup runs in this realm on mobile and desktop, so both backup messages need a case here.
  it('BackupRefreshRequest runs the refresh of the named event and answers its outcome', async () => {
    const req: BackupRefreshRequest = { type: WalletMessageType.BackupRefreshRequest, reason: 'foreground' };

    const res = await processInProcessRequest(req, 'test-adapter');

    expect(res).toEqual({ type: WalletMessageType.BackupRefreshResponse, outcome: 'updated' });
    expect(mockRefreshBackup).toHaveBeenCalledWith('foreground');
    expect(mockDeleteBackup).not.toHaveBeenCalled();

    const badgeWitnesses = { 'first-send': { transactionIds: ['a'.repeat(64)], verifiedAt: 1 } };
    const badgeReq: BackupRefreshRequest = {
      type: WalletMessageType.BackupRefreshRequest,
      reason: 'badges-changed',
      badgeWitnesses
    };
    await processInProcessRequest(badgeReq, 'test-adapter');
    expect(mockRefreshBackup).toHaveBeenLastCalledWith('badges-changed', badgeWitnesses);
  });

  it('BackupDeleteProfileRequest deletes the backup profile and answers its outcome', async () => {
    const req: BackupDeleteProfileRequest = { type: WalletMessageType.BackupDeleteProfileRequest };

    const res = await processInProcessRequest(req, 'test-adapter');

    expect(res).toEqual({ type: WalletMessageType.BackupDeleteProfileResponse, outcome: 'unchanged' });
    expect(mockDeleteBackup).toHaveBeenCalledTimes(1);
    expect(mockRefreshBackup).not.toHaveBeenCalled();
  });

  it('routes GetAlertsPublicKeyRequest and SignAlertsLoginRequest through Actions', async () => {
    const pubRes = await processInProcessRequest({ type: WalletMessageType.GetAlertsPublicKeyRequest }, 'test-adapter');
    expect(pubRes).toEqual({ type: WalletMessageType.GetAlertsPublicKeyResponse, publicKey: '02alerts_pub_hex' });

    const signRes = await processInProcessRequest(
      { type: WalletMessageType.SignAlertsLoginRequest, message: 'miden-alerts:login:n:k' },
      'test-adapter'
    );
    expect(signRes).toEqual({
      type: WalletMessageType.SignAlertsLoginResponse,
      signatureHex: 'sig:miden-alerts:login:n:k'
    });

    expect(
      await processInProcessRequest({ type: WalletMessageType.GetAlertsE2eePublicKeyRequest }, 'test-adapter')
    ).toEqual({
      type: WalletMessageType.GetAlertsE2eePublicKeyResponse,
      publicKeyB64Url: 'e2ee_pub_b64'
    });

    expect(
      await processInProcessRequest(
        {
          type: WalletMessageType.DecryptAlertEnvelopeRequest,
          envelopeB64Url: 'env_1',
          context: { profileId: 'p1', deviceId: 'd1', eventId: 'e1' }
        },
        'test-adapter'
      )
    ).toEqual({
      type: WalletMessageType.DecryptAlertEnvelopeResponse,
      payload: { env: 'env_1' }
    });
    expect(mockDecryptAlertEnvelope.mock.calls).toEqual([
      ['env_1', { profileId: 'p1', deviceId: 'd1', eventId: 'e1' }]
    ]);
  });

  it('a failed unlock does not kick transaction processing', async () => {
    mockUnlock.mockRejectedValueOnce(new Error('Invalid password'));
    await expect(
      processInProcessRequest(
        { type: WalletMessageType.UnlockRequest, password: 'wrong' } as WalletRequest,
        'test-adapter'
      )
    ).rejects.toThrow('Invalid password');
    expect(mockStartTransactionProcessing).not.toHaveBeenCalled();
  });

  it('routes all active Red Packet WalletMessageType requests in-process across mobile and desktop', async () => {
    const bundle: ClaimPacketSecretBundle = {
      packId: 'pack-ipc-1',
      mode: 'group',
      network: 'testnet',
      createdAtBlock: 100,
      reclaimHeight: 200,
      senderAccountIdHex: '0x11',
      faucetIdHex: '0x22',
      amounts: ['100'],
      slotKeysHex: ['aa'.repeat(16)],
      createdAt: 1
    };
    mockGetClaimPacketSecret.mockResolvedValueOnce(bundle);

    const createRes = await processInProcessRequest(
      {
        type: WalletMessageType.QueueClaimPacketCreateRequest,
        options: { delegateTransaction: false },
        input: {
          accountId: '0x11',
          faucetId: '0x22',
          totalAmount: '100',
          slotCount: 1,
          distribution: 'equal',
          mode: 'group',
          network: 'testnet',
          blocksUntilExpiry: 100
        }
      },
      'MobileIntercomAdapter'
    );
    expect(createRes).toEqual({
      type: WalletMessageType.QueueClaimPacketCreateResponse,
      result: expect.objectContaining({ txId: 'queued-packet-1' })
    });
    expect(mockBuildClaimPacketCreate).toHaveBeenCalledWith(expect.anything(), { delegateTransaction: false });
    expect('secretBundle' in (createRes as { result: Record<string, unknown> }).result).toBe(false);
    expect((WalletMessageType as Record<string, unknown>).SaveClaimPacketSecretRequest).toBeUndefined();
    expect((WalletMessageType as Record<string, unknown>).SaveClaimPacketSecretResponse).toBeUndefined();

    const getRes = await processInProcessRequest(
      { type: WalletMessageType.GetClaimPacketSecretRequest, packId: 'pack-ipc-1' },
      'MobileIntercomAdapter'
    );
    expect(getRes).toEqual({ type: WalletMessageType.GetClaimPacketSecretResponse, bundle });

    const stageRes = await processInProcessRequest(
      {
        type: WalletMessageType.StageEphemeralClaimSecretRequest,
        txId: 'tx-1',
        secretBase64: 'AQID',
        fallbackCandidates: []
      },
      'DesktopIntercomAdapter'
    );
    expect(stageRes).toEqual({ type: WalletMessageType.StageEphemeralClaimSecretResponse });
    expect(mockStageEphemeralClaimSecret).toHaveBeenCalledWith('tx-1', 'AQID', []);

    const deleteEphemeralRes = await processInProcessRequest(
      { type: WalletMessageType.DeleteEphemeralClaimSecretRequest, txId: 'tx-1' },
      'MobileIntercomAdapter'
    );
    expect(deleteEphemeralRes).toEqual({ type: WalletMessageType.DeleteEphemeralClaimSecretResponse });
    expect(mockDeleteEphemeralClaimSecretByTxId).toHaveBeenCalledWith('tx-1');

    const heightRes = await processInProcessRequest(
      { type: WalletMessageType.GetClaimPacketSyncHeightRequest },
      'DesktopIntercomAdapter'
    );
    expect(heightRes).toEqual({ type: WalletMessageType.GetClaimPacketSyncHeightResponse, syncHeight: 420 });
  });

  it('syncs shieldBackRouter on rotate/retire and forwards target in ShieldSubmitInternalBatchRequest', async () => {
    const rotSpy = jest.spyOn(shieldBackRouter, 'onBurnerRotated').mockImplementation(() => undefined);
    const retSpy = jest.spyOn(shieldBackRouter, 'onBurnerRetired').mockImplementation(() => undefined);
    const batchSpy = jest
      .spyOn(shieldBackRouter, 'submitInternalBatch')
      .mockResolvedValue({ jobId: `0x${'11'.repeat(32)}`, txHash: `0x${'22'.repeat(32)}` });

    try {
      await processInProcessRequest(
        {
          type: WalletMessageType.ShieldRotateBurnerRequest,
          accountPublicKey: 'pk1',
          origin: 'https://app.uniswap.org',
          chainId: 8453
        } as WalletRequest,
        'MobileIntercomAdapter'
      );
      expect(rotSpy).toHaveBeenCalledWith('pk1', 'https://app.uniswap.org', expect.objectContaining({ epoch: 1 }));

      await processInProcessRequest(
        {
          type: WalletMessageType.ShieldRetireBurnerRequest,
          accountPublicKey: 'pk1',
          origin: 'https://app.uniswap.org'
        } as WalletRequest,
        'MobileIntercomAdapter'
      );
      expect(retSpy).toHaveBeenCalledWith('pk1', 'https://app.uniswap.org');

      const calls = [
        { to: '0x2222222222222222222222222222222222222222' as const, value: '0', data: '0x1234' as const }
      ];
      const batchRes = await processInProcessRequest(
        {
          type: WalletMessageType.ShieldSubmitInternalBatchRequest,
          accountPublicKey: 'pk1',
          origin: 'recovered://site-2',
          chainId: 8453,
          calls,
          target: { siteIndex: 2, epoch: 1 }
        } as WalletRequest,
        'MobileIntercomAdapter'
      );
      expect(batchSpy).toHaveBeenCalledWith('pk1', 'recovered://site-2', 8453, calls, { siteIndex: 2, epoch: 1 });
      expect(batchRes).toEqual({
        type: WalletMessageType.ShieldSubmitInternalBatchResponse,
        jobId: `0x${'11'.repeat(32)}`,
        txHash: `0x${'22'.repeat(32)}`
      });
    } finally {
      rotSpy.mockRestore();
      retSpy.mockRestore();
      batchSpy.mockRestore();
    }
  });

  it('awaits cold session hydration and async burner lifecycle hooks before replying', async () => {
    const order: string[] = [];
    let releaseHydrate!: () => void;
    let releaseRotate!: () => void;
    let releaseRetire!: () => void;
    let releaseUpdate!: () => void;
    const hydrateSpy = jest.spyOn(shieldBackRouter, 'ensureSessionHydrated').mockImplementation(
      () =>
        new Promise<void>(r => {
          releaseHydrate = () => {
            order.push('hydrated');
            r();
          };
        })
    );
    const rotSpy = jest.spyOn(shieldBackRouter, 'onBurnerRotated').mockImplementation(
      () =>
        new Promise<void>(r => {
          releaseRotate = () => {
            order.push('rotated');
            r();
          };
        })
    );
    const retSpy = jest.spyOn(shieldBackRouter, 'onBurnerRetired').mockImplementation(
      () =>
        new Promise<void>(r => {
          releaseRetire = () => {
            order.push('retired');
            r();
          };
        })
    );
    const updSpy = jest.spyOn(shieldBackRouter, 'onBurnerUpdated').mockImplementation(
      () =>
        new Promise<void>(r => {
          releaseUpdate = () => {
            order.push('updated');
            r();
          };
        })
    );

    try {
      const pState = processInProcessRequest(
        { type: WalletMessageType.ShieldGetActiveTabStateRequest } as WalletRequest,
        'MobileIntercomAdapter'
      ).then(() => order.push('reply:state'));
      await new Promise(r => setTimeout(r, 0));
      expect(order).toEqual([]);
      releaseHydrate();
      await pState;
      expect(order).toEqual(['hydrated', 'reply:state']);

      order.length = 0;
      const pRot = processInProcessRequest(
        {
          type: WalletMessageType.ShieldRotateBurnerRequest,
          accountPublicKey: 'pk1',
          origin: 'https://app.uniswap.org',
          chainId: 8453
        } as WalletRequest,
        'MobileIntercomAdapter'
      ).then(() => order.push('reply:rot'));
      await new Promise(r => setTimeout(r, 0));
      expect(order).toEqual([]);
      releaseRotate();
      await pRot;
      expect(order).toEqual(['rotated', 'reply:rot']);

      order.length = 0;
      const pRet = processInProcessRequest(
        {
          type: WalletMessageType.ShieldRetireBurnerRequest,
          accountPublicKey: 'pk1',
          origin: 'https://app.uniswap.org'
        } as WalletRequest,
        'MobileIntercomAdapter'
      ).then(() => order.push('reply:ret'));
      await new Promise(r => setTimeout(r, 0));
      expect(order).toEqual([]);
      releaseRetire();
      await pRet;
      expect(order).toEqual(['retired', 'reply:ret']);

      order.length = 0;
      const pUpd = processInProcessRequest(
        {
          type: WalletMessageType.ShieldUpdateBurnerRequest,
          accountPublicKey: 'pk1',
          origin: 'https://app.uniswap.org',
          patch: { dirtyApprovals: true }
        } as WalletRequest,
        'MobileIntercomAdapter'
      ).then(() => order.push('reply:upd'));
      await new Promise(r => setTimeout(r, 0));
      expect(order).toEqual([]);
      releaseUpdate();
      await pUpd;
      expect(order).toEqual(['updated', 'reply:upd']);
    } finally {
      hydrateSpy.mockRestore();
      rotSpy.mockRestore();
      retSpy.mockRestore();
      updSpy.mockRestore();
    }
  });

  it('fails closed on every Shield*Request when features.burnerShield is disabled', async () => {
    mockIsBurnerShieldEnabled.mockReturnValue(false);
    const shieldReqs: WalletRequest[] = [
      {
        type: WalletMessageType.ShieldGetOrCreateBurnerRequest,
        accountPublicKey: 'pk1',
        origin: 'https://app.uniswap.org',
        chainId: 8453
      },
      {
        type: WalletMessageType.ShieldRotateBurnerRequest,
        accountPublicKey: 'pk1',
        origin: 'https://app.uniswap.org',
        chainId: 8453
      },
      {
        type: WalletMessageType.ShieldRetireBurnerRequest,
        accountPublicKey: 'pk1',
        origin: 'https://app.uniswap.org'
      },
      { type: WalletMessageType.ShieldListBurnersRequest, accountPublicKey: 'pk1' },
      {
        type: WalletMessageType.ShieldUpdateBurnerRequest,
        accountPublicKey: 'pk1',
        origin: 'https://app.uniswap.org',
        patch: { dirtyApprovals: true }
      },
      {
        type: WalletMessageType.ShieldDerivePreviewRequest,
        accountPublicKey: 'pk1',
        startSiteIndex: 0,
        siteCount: 1,
        epochsPerSite: 1
      },
      {
        type: WalletMessageType.ShieldSignEvmOpRequest,
        accountPublicKey: 'pk1',
        origin: 'https://app.uniswap.org',
        chainId: 8453,
        request: { op: 'authorization', chainId: 8453, nonce: 0 }
      },
      {
        type: WalletMessageType.ShieldSignPersonalMessageRequest,
        accountPublicKey: 'pk1',
        origin: 'https://app.uniswap.org',
        message: '0x1234'
      },
      {
        type: WalletMessageType.ShieldSignTypedDataRequest,
        accountPublicKey: 'pk1',
        origin: 'https://app.uniswap.org',
        chainId: 8453,
        typedData: {}
      },
      { type: WalletMessageType.ShieldGetTransitRingStatusRequest, accountPublicKey: 'pk1' },
      { type: WalletMessageType.ShieldEnsureTransitRingRequest, accountPublicKey: 'pk1' },
      { type: WalletMessageType.ShieldResolveConfirmRequest, confirmId: 'c1', approved: true },
      { type: WalletMessageType.ShieldGetPendingConfirmRequest, confirmId: 'c1' },
      {
        type: WalletMessageType.ShieldConnectTabRequest,
        accountPublicKey: 'pk1',
        origin: 'https://app.uniswap.org',
        chainId: 8453
      },
      { type: WalletMessageType.ShieldDisconnectTabRequest, origin: 'https://app.uniswap.org' },
      {
        type: WalletMessageType.ShieldSwitchChainRequest,
        accountPublicKey: 'pk1',
        origin: 'https://app.uniswap.org',
        chainId: 42161
      },
      {
        type: WalletMessageType.ShieldSetModeRequest,
        accountPublicKey: 'pk1',
        origin: 'https://app.uniswap.org',
        mode: 'oneshot'
      },
      {
        type: WalletMessageType.ShieldSubmitInternalBatchRequest,
        accountPublicKey: 'pk1',
        origin: 'https://app.uniswap.org',
        chainId: 8453,
        calls: []
      }
    ];

    for (const req of shieldReqs) {
      await expect(processInProcessRequest(req, 'MobileIntercomAdapter')).rejects.toThrow('Burner Shield is disabled');
    }

    const activeState = await processInProcessRequest(
      { type: WalletMessageType.ShieldGetActiveTabStateRequest },
      'MobileIntercomAdapter'
    );
    expect(activeState).toEqual({
      type: WalletMessageType.ShieldGetActiveTabStateResponse,
      state: {
        tabId: null,
        origin: null,
        zone: 'private',
        chainId: 8453,
        burner: null,
        pendingConfirm: null
      }
    });

    const sidePanelRes = await processInProcessRequest(
      { type: WalletMessageType.ShieldSetSidePanelOpenRequest, open: true },
      'MobileIntercomAdapter'
    );
    expect(sidePanelRes).toEqual({ type: WalletMessageType.ShieldSetSidePanelOpenResponse });
    expect(mockShieldGetOrCreateBurner).not.toHaveBeenCalled();
    expect(mockShieldListBurners).not.toHaveBeenCalled();
    expect(mockShieldSignEvmOp).not.toHaveBeenCalled();
  });
});
