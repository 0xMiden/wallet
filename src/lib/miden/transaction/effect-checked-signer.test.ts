import { SigningInputs } from '@miden-sdk/miden-sdk/lazy';
import { Buffer } from 'buffer';

import { canonicalFeeSponsorshipNoteId } from 'lib/miden/sdk/fee-sponsorship';
import {
  cacheScope,
  getVerificationBaseFee,
  getVerificationBaseFeeSync,
  isVerificationBaseFeeKnownAbsent,
  refreshVerificationBaseFee
} from 'lib/miden-chain/native-asset';
import { snapshotProposalEffectRefusal } from 'lib/telemetry/crash-diagnostics';

import { ProposalEffectRefusedError, ProposalFeeUnknownError } from './constants';
import { withEffectCheckedSigner, type RawSigner } from './effect-checked-signer';
import { OperationAbortedError } from '../back/offscreen-codec';
import { IApprovedCustomEffects, ITransaction, ITransactionStatus, RegisterNameTransaction } from '../db/types';
import { withWasmClientLock } from '../sdk/miden-client';
import { WasmClientPoisonedError } from '../sdk/wasm-client-poison';

jest.mock('@miden-sdk/miden-sdk/lazy', () => ({
  SigningInputs: { deserialize: jest.fn() },
  SigningInputsType: { TransactionSummary: 0, Arbitrary: 1, Blind: 2 }
}));
// The decoder resolves every id to bech32; `hex:` is the same account spelled the other way, which the account
// comparison has to fold like `canonicalWalletAccountId` does.
jest.mock('lib/miden/sdk/helpers', () => ({
  getBech32AddressFromAccountId: jest.fn((id: string | { __faucet: string }) =>
    typeof id === 'string' ? `bech32:${id}` : `bech32:${id.__faucet}`
  ),
  canonicalWalletAccountId: jest.fn((id: string) => id.replace(/^hex:/, ''))
}));
jest.mock('lib/miden/sdk/nft-asset', () => ({ toNft: jest.fn(), nftKey: jest.fn() }));
jest.mock('lib/shared/helpers', () => ({ b64ToU8: jest.fn() }));
// The chain charges a fee in its native asset, USDCX here as on testnet, so the fee note is told apart.
jest.mock('lib/miden-chain/native-asset', () => ({
  cacheScope: jest.fn(() => 'rpc-a|testnet'),
  getNativeAssetIdSync: jest.fn(() => 'bech32:usdcx'),
  getSdkSyncedNativeAssetIdSync: jest.fn(() => 'bech32:usdcx'),
  getVerificationBaseFeeSync: jest.fn(() => 2),
  getVerificationBaseFee: jest.fn(async () => 2),
  refreshVerificationBaseFee: jest.fn(async () => 2),
  isVerificationBaseFeeKnownAbsent: jest.fn(() => false)
}));
jest.mock('../sdk/miden-client', () => ({ withWasmClientLock: jest.fn() }));
jest.mock('lib/miden/sdk/fee-sponsorship', () => ({ canonicalFeeSponsorshipNoteId: jest.fn(() => 'sponsor') }));
jest.mock('lib/i18n/core', () => ({ getMessage: jest.fn((key: string) => `copy:${key}`) }));
let mockSepoliaApprovalOverride: (() => { expiresAt: number; assertCurrent: () => void } | undefined) | undefined;
jest.mock('./sepolia-approval', () => ({
  sepoliaApproval: (row: unknown) =>
    mockSepoliaApprovalOverride
      ? mockSepoliaApprovalOverride()
      : jest.requireActual<typeof import('./sepolia-approval')>('./sepolia-approval').sepoliaApproval(row as never)
}));

type Asset = { faucetId: () => { __faucet: string }; amount: () => bigint };
type StubNote = {
  id: () => { toString: () => string };
  assets: () => { fungibleAssets: () => Asset[]; nonFungibleAssets: () => never[] };
  metadata?: () => { tag: () => { asU32: () => number } };
};

const fa = (faucet: string, amount: bigint): Asset => ({
  faucetId: () => ({ __faucet: faucet }),
  amount: () => amount
});
let stubNoteCount = 0;
// A note keeps its id across reads, as a real note's id does.
const note = (assets: Asset[], id = `stub-note-${++stubNoteCount}`): StubNote => ({
  id: () => ({ toString: () => id }),
  assets: () => ({ fungibleAssets: () => assets, nonFungibleAssets: () => [] })
});
const feeNote = (amount: bigint): StubNote => ({
  ...note([fa('usdcx', amount)]),
  metadata: () => ({ tag: () => ({ asU32: () => 0xfee }) })
});

/** A summary of `account`'s transaction; `vault` is read only by the decode. */
const summary = (
  account: string,
  { removed, added, inputs, outputs }: { removed: Asset[]; added: Asset[]; inputs: StubNote[]; outputs: StubNote[] }
) => {
  const vault = jest.fn(() => ({
    removedFungibleAssets: () => removed,
    addedFungibleAssets: () => added,
    numAssets: () => removed.length + added.length
  }));
  return {
    vault,
    accountDelta: () => ({ id: () => account, vault, storage: () => ({ isEmpty: () => true }) }),
    inputNotes: () => ({
      numNotes: () => inputs.length,
      notes: () => inputs.map(input => ({ id: input.id, note: () => input }))
    }),
    outputNotes: () => ({ numNotes: () => outputs.length, notes: () => outputs })
  };
};
// Filling a stranger's PSWAP order: its offer (100 fB) comes in, the requested 500 fA leaves as the payback note, and
// the 2 USDCX fee leaves as the kernel's fee note.
const pswapFill = (account: string) =>
  summary(account, {
    removed: [fa('fA', 500n), fa('usdcx', 2n)],
    added: [fa('fB', 100n)],
    inputs: [note([fa('fB', 100n)], 'offer')],
    outputs: [note([fa('fA', 500n)], 'payback'), feeNote(2n)]
  });
// A plain claim of 50 fB that pays only its fee.
const tokenPayment = (account: string) =>
  summary(account, {
    removed: [fa('usdcx', 2n)],
    added: [fa('fB', 50n)],
    inputs: [note([fa('fB', 50n)])],
    outputs: [feeNote(2n)]
  });

const summaryInputs = (summary: object) => ({ variantType: 0, transactionSummaryPayload: () => summary });
const givenSigning = (inputs: object) => jest.mocked(SigningInputs.deserialize).mockReturnValue(inputs as never);
/** Each call to `deserialize` reads the inputs named by the hex it is handed, so concurrent writes can interleave. */
const givenSigningByHex = (byHex: Record<string, object>) =>
  jest
    .mocked(SigningInputs.deserialize)
    .mockImplementation(bytes => byHex[Buffer.from(bytes).toString('hex')] as never);

const row = (fields: Partial<ITransaction>): ITransaction => ({
  id: 'tx-1',
  type: 'consume',
  accountId: 'bech32:acct-a',
  status: ITransactionStatus.GeneratingTransaction,
  initiatedAt: 0,
  displayIcon: 'DEFAULT',
  ...fields
});
// Spelled the other way from the summary's account on purpose.
const claim = row({ id: 'claim', type: 'consume', accountId: 'hex:bech32:acct-a', noteId: 'note-1' });
// Approved to fill the order: the offer brought in, the payback created.
const executeEffects: IApprovedCustomEffects = {
  shape: 'summary',
  outgoing: [],
  incoming: [],
  outgoingNfts: [],
  incomingNfts: [],
  unlistedAssets: 0,
  recipients: [],
  inputNotesConsumed: 1,
  outputNotesCreated: 1,
  storageChanged: false,
  introducedNoteIds: ['offer'],
  approvedOutputNoteIds: ['payback']
};
const execute = row({
  id: 'execute',
  type: 'execute',
  accountId: 'bech32:acct-a',
  requestBytes: new Uint8Array([1]),
  spentAssetTotals: [{ faucetId: 'bech32:fA', amount: 1000n }],
  approvedEffects: executeEffects
});

const SIGNATURE = new Uint8Array([7]);
const baseSigner = () => jest.fn(async (_publicKey: string, _signingInputs: string) => SIGNATURE);
const refusalOf = (signer: RawSigner, hex: string) => signer('pk', hex).catch((error: unknown) => error);

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(canonicalFeeSponsorshipNoteId).mockReset().mockReturnValue('sponsor');
  jest.mocked(SigningInputs.deserialize).mockReset();
  jest.mocked(getVerificationBaseFee).mockReset();
  jest.mocked(getVerificationBaseFee).mockImplementation(async () => 2);
  jest.mocked(refreshVerificationBaseFee).mockReset();
  jest.mocked(refreshVerificationBaseFee).mockImplementation(async () => 2);
  jest.mocked(getVerificationBaseFeeSync).mockReset();
  jest.mocked(getVerificationBaseFeeSync).mockReturnValue(2);
  jest.mocked(isVerificationBaseFeeKnownAbsent).mockReset();
  jest.mocked(isVerificationBaseFeeKnownAbsent).mockReturnValue(false);
  jest.mocked(cacheScope).mockReset();
  jest.mocked(cacheScope).mockReturnValue('rpc-a|testnet');
});

afterEach(() => {
  // The inline signer runs inside the write's WASM client lock, so taking it here would deadlock.
  if (jest.mocked(withWasmClientLock).mock.calls.length > 0) {
    throw new Error('the effect-checked signer took the WASM client lock');
  }
});

it('passes the base signer through untouched for an unchecked type', async () => {
  const sign = baseSigner();
  const incoming = row({ type: 'bridged-receive', faucetId: 'bech32:fA', amount: 500n });
  const run = jest.fn(async (signer: RawSigner) => signer);
  await expect(withEffectCheckedSigner(incoming, sign, run)).resolves.toBe(sign);
  expect(refreshVerificationBaseFee).not.toHaveBeenCalled();
  expect(SigningInputs.deserialize).not.toHaveBeenCalled();
});

describe('reviewed USDCx signing fee budget', () => {
  const burn = (maximum = '5') =>
    row({
      type: 'bridged-send',
      faucetId: 'bech32:usdcx',
      amount: 100n,
      approvedOutputNoteIds: ['burn'],
      extraInputs: {
        provider: 'usdcx',
        usdcxBurn: {
          noteId: 'burn',
          destinationDomain: 6,
          phase: 'pending',
          networkFeeBudget: {
            faucetId: 'bech32:usdcx',
            maxAmount: maximum,
            scope: '0eab4363008ac48565a556005f9429c4a85838ec79dc00c463d15dcbb4c14c5c'
          }
        }
      }
    });
  const sponsored = () =>
    summary('acct-a', {
      removed: [fa('usdcx', 105n)],
      added: [],
      inputs: [],
      outputs: [note([fa('usdcx', 100n)], 'burn'), note([fa('usdcx', 3n)], 'sponsor'), feeNote(2n)]
    });

  it('signs the unchanged principal when both canonical native fees fit the reviewed cap', async () => {
    givenSigning(summaryInputs(sponsored()));
    const sign = baseSigner();
    await expect(withEffectCheckedSigner(burn(), sign, signer => signer('pk', 'aa'))).resolves.toBe(SIGNATURE);
    expect(sign.mock.calls).toEqual([['pk', 'aa']]);
  });

  it('does not delegate signing when the combined native fee exceeds the cap', async () => {
    givenSigning(summaryInputs(sponsored()));
    const sign = baseSigner();
    const refused = await withEffectCheckedSigner(burn('4'), sign, signer => signer('pk', 'aa')).catch(
      (error: unknown) => error
    );
    expect(refused).toBeInstanceOf(ProposalEffectRefusedError);
    expect(snapshotProposalEffectRefusal(refused)).toBe('sponsored_fee_exceeded');
    expect(sign).not.toHaveBeenCalled();
  });

  it('tags invalid sponsorship approval as sponsored_fee_unreadable without changing detail', async () => {
    givenSigning(summaryInputs(sponsored()));
    const sign = baseSigner();
    const refused = await withEffectCheckedSigner(burn('invalid'), sign, signer => signer('pk', 'aa')).catch(
      (error: unknown) => error
    );
    expect(refused).toBeInstanceOf(ProposalEffectRefusedError);
    expect((refused as Error).message).toBe(
      'Refused to sign this bridged-send transaction: the transaction summary could not be read'
    );
    expect(snapshotProposalEffectRefusal(refused)).toBe('sponsored_fee_unreadable');
    expect(sign).not.toHaveBeenCalled();
  });

  it('preserves a reconstruction trap even when the SDK replaces it with an ordinary callback error', async () => {
    const trap = new WebAssembly.RuntimeError('unreachable');
    givenSigning(summaryInputs(sponsored()));
    jest.mocked(canonicalFeeSponsorshipNoteId).mockImplementationOnce(() => {
      throw trap;
    });
    const sign = baseSigner();
    await expect(
      withEffectCheckedSigner(burn(), sign, async signer => {
        await refusalOf(signer, 'aa');
        throw new Error('SDK callback failed');
      })
    ).rejects.toBe(trap);
    expect(sign).not.toHaveBeenCalled();
  });
});

describe('register-name signing', () => {
  const registerTx = (networkFeeBaseUnits = 210n) =>
    new RegisterNameTransaction({
      accountId: 'bech32:acct-a',
      label: 'alice',
      network: 'testnet',
      paymentFaucetId: 'bech32:usdcx',
      registryAccountId: 'bech32:registry',
      priceBaseUnits: 1000n,
      networkFeeBaseUnits,
      requestBytes: new Uint8Array([1, 2, 3]),
      registrationNoteId: 'reg-note',
      reclaimHeight: 1300,
      builtAtBlock: 1000
    });

  it('signs when canonical companion fits networkFeeBaseUnits even when kernel 0xfee is larger', async () => {
    givenSigning(
      summaryInputs(
        summary('acct-a', {
          removed: [fa('usdcx', 1000n + 10n + 50n)],
          added: [],
          inputs: [],
          outputs: [note([fa('usdcx', 1000n)], 'reg-note'), note([fa('usdcx', 10n)], 'sponsor'), feeNote(50n)]
        })
      )
    );
    const sign = baseSigner();
    await expect(withEffectCheckedSigner(registerTx(10n), sign, signer => signer('pk', 'aa'))).resolves.toBe(SIGNATURE);
    expect(sign).toHaveBeenCalledWith('pk', 'aa');
  });

  it('refuses signing without delegating when companion exceeds networkFeeBaseUnits or creates an unapproved note', async () => {
    givenSigning(
      summaryInputs(
        summary('acct-a', {
          removed: [fa('usdcx', 1000n + 11n + 50n)],
          added: [],
          inputs: [],
          outputs: [note([fa('usdcx', 1000n)], 'reg-note'), note([fa('usdcx', 11n)], 'sponsor'), feeNote(50n)]
        })
      )
    );
    const sign = baseSigner();
    await expect(withEffectCheckedSigner(registerTx(10n), sign, signer => signer('pk', 'aa'))).rejects.toBeInstanceOf(
      ProposalEffectRefusedError
    );
    expect(sign).not.toHaveBeenCalled();

    givenSigning(
      summaryInputs(
        summary('acct-a', {
          removed: [fa('usdcx', 1000n + 10n + 50n)],
          added: [],
          inputs: [],
          outputs: [note([fa('usdcx', 1000n)], 'reg-note'), note([fa('usdcx', 10n)], 'other-note'), feeNote(50n)]
        })
      )
    );
    await expect(withEffectCheckedSigner(registerTx(10n), sign, signer => signer('pk', 'aa'))).rejects.toBeInstanceOf(
      ProposalEffectRefusedError
    );
    expect(sign).not.toHaveBeenCalled();
  });
});

const guardedTransfers: ITransaction['type'][] = ['send', 'swap'];

it.each(guardedTransfers)('refuses %s signing above its persisted approval', async type => {
  const sign = baseSigner();
  givenSigning(summaryInputs(pswapFill('acct-a')));
  const transfer = row({ type, faucetId: 'bech32:fA', amount: 499n });
  await expect(withEffectCheckedSigner(transfer, sign, signer => signer('pk', 'aa'))).rejects.toBeInstanceOf(
    ProposalEffectRefusedError
  );
  expect(sign).not.toHaveBeenCalled();
});

it.each(guardedTransfers)('passes %s signing within its persisted approval', async type => {
  const sign = baseSigner();
  givenSigning(summaryInputs(pswapFill('acct-a')));
  const transfer = row({ type, faucetId: 'bech32:fA', amount: 500n });
  await expect(withEffectCheckedSigner(transfer, sign, signer => signer('pk', 'aa'))).resolves.toBe(SIGNATURE);
  expect(sign).toHaveBeenCalledTimes(1);
});

// A bridged send or Earn deposit signs its pre-built request, so it may also create only the note that request built.
const prebuiltTransfers: ITransaction['type'][] = ['bridged-send', 'earn-deposit'];
const builtNote = (id: string) => ({ approvedOutputNoteIds: [id] });
/** The row as its build recorded it: reviewed to move 500 fA in the one note `builtNoteId`. */
const prebuilt = (type: ITransaction['type'], builtNoteId: string, amount = 500n) =>
  row({ type, faucetId: 'bech32:fA', amount, ...builtNote(builtNoteId) });

it.each(prebuiltTransfers)('passes %s signing that creates only the note it was built with', async type => {
  const sign = baseSigner();
  givenSigning(summaryInputs(pswapFill('acct-a')));
  await expect(withEffectCheckedSigner(prebuilt(type, 'payback'), sign, signer => signer('pk', 'aa'))).resolves.toBe(
    SIGNATURE
  );
  expect(sign).toHaveBeenCalledTimes(1);
});

it.each(prebuiltTransfers)('refuses %s signing above its persisted approval', async type => {
  const sign = baseSigner();
  givenSigning(summaryInputs(pswapFill('acct-a')));
  await expect(
    withEffectCheckedSigner(prebuilt(type, 'payback', 499n), sign, signer => signer('pk', 'aa'))
  ).rejects.toMatchObject({
    message: `Refused to sign this ${type} transaction: 500 of bech32:fA leaves (approved 499)`
  });
  expect(sign).not.toHaveBeenCalled();
});

it.each(prebuiltTransfers)(
  'refuses %s signing that creates another note than the one it was built with',
  async type => {
    const sign = baseSigner();
    givenSigning(summaryInputs(pswapFill('acct-a')));
    const refused = await withEffectCheckedSigner(prebuilt(type, 'built-note'), sign, signer =>
      signer('pk', 'aa')
    ).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ProposalEffectRefusedError);
    expect(refused).toMatchObject({
      message: `Refused to sign this ${type} transaction: creates a note that was not approved (payback)`
    });
    expect(sign).not.toHaveBeenCalled();
  }
);

it.each(prebuiltTransfers)('refuses %s signing when its row recorded no built note', async type => {
  const sign = baseSigner();
  givenSigning(summaryInputs(pswapFill('acct-a')));
  const transfer = row({ type, faucetId: 'bech32:fA', amount: 500n });
  await expect(withEffectCheckedSigner(transfer, sign, signer => signer('pk', 'aa'))).rejects.toBeInstanceOf(
    ProposalEffectRefusedError
  );
  expect(sign).not.toHaveBeenCalled();
});

it('passes a summary within the approval to the base signer and returns what run returned', async () => {
  const sign = baseSigner();
  givenSigning(summaryInputs(pswapFill('acct-a')));
  const signatures: Uint8Array[] = [];
  const outcome = withEffectCheckedSigner(execute, sign, async signer => {
    signatures.push(await signer('pk', 'aa'));
    return 'done';
  });
  await expect(outcome).resolves.toBe('done');
  expect(signatures).toEqual([SIGNATURE]);
  expect(sign).toHaveBeenCalledWith('pk', 'aa');
  expect(SigningInputs.deserialize).toHaveBeenCalledWith(new Uint8Array([0xaa]));
  expect(refreshVerificationBaseFee).toHaveBeenCalledTimes(1);
});

it('refuses a summary that moves more than the row allows, and rejects with the same error the signer threw', async () => {
  const sign = baseSigner();
  givenSigning(summaryInputs(pswapFill('acct-a')));
  let thrown: unknown;
  const outcome = withEffectCheckedSigner(claim, sign, async signer => {
    thrown = await refusalOf(signer, 'aa');
    // The SDK forwards only the message, so what reaches the write is another error.
    throw new Error(`Sign callback failed (internal): ${String(thrown)}`);
  });
  const refused = await outcome.catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(ProposalEffectRefusedError);
  expect(refused).toBe(thrown);
  expect(refused).toMatchObject({
    transactionType: 'consume',
    message: 'Refused to sign this consume transaction: 500 of bech32:fA leaves (approved 0)'
  });
  expect(sign).not.toHaveBeenCalled();
});

it('rejects with the first refusal even when run swallows it, and signs nothing after it', async () => {
  const sign = baseSigner();
  givenSigningByHex({ aa: summaryInputs(pswapFill('acct-a')), bb: summaryInputs(tokenPayment('acct-a')) });
  const thrown: unknown[] = [];
  const outcome = withEffectCheckedSigner(claim, sign, async signer => {
    thrown.push(await refusalOf(signer, 'aa'));
    thrown.push(await refusalOf(signer, 'bb'));
    return 'signed';
  });
  const refused = await outcome.catch((error: unknown) => error);
  expect(thrown[0]).toBeInstanceOf(ProposalEffectRefusedError);
  expect(refused).toBe(thrown[0]);
  expect(thrown[1]).toBe(thrown[0]);
  expect(sign).not.toHaveBeenCalled();
  // The second summary alone signs: the write's earlier refusal is what stopped it.
  await expect(withEffectCheckedSigner(claim, sign, signer => signer('pk', 'bb'))).resolves.toBe(SIGNATURE);
});

it('keeps the refusal that landed first when two signs of one write fail at once', async () => {
  // The non-summary is refused at once, before the over-allowance summary's check settles.
  givenSigningByHex({ aa: summaryInputs(pswapFill('acct-a')), bb: { variantType: 2 } });
  const settled: unknown[] = [];
  const outcome = withEffectCheckedSigner(claim, baseSigner(), async signer => {
    await Promise.all(['aa', 'bb'].map(hex => refusalOf(signer, hex).then(error => settled.push(error))));
    return 'signed';
  });
  const refused = await outcome.catch((error: unknown) => error);
  expect(settled).toHaveLength(2);
  expect(settled[0]).not.toBe(settled[1]);
  expect(settled[0]).toMatchObject({ message: expect.stringContaining('not a transaction summary') });
  expect(refused).toBe(settled[0]);
});

it('refuses a summary within the approval whose check was still running when a sibling sign failed', async () => {
  givenSigningByHex({ aa: summaryInputs(tokenPayment('acct-a')), bb: { variantType: 2 } });
  // The passing summary's check is still awaiting its decode when the non-summary, refused at once, records its
  // refusal.
  const sign = baseSigner();
  const settled: unknown[] = [];
  const outcome = withEffectCheckedSigner(claim, sign, async signer => {
    const passing = refusalOf(signer, 'aa');
    settled.push(await refusalOf(signer, 'bb'));
    settled.push(await passing);
    return 'signed';
  });
  const refused = await outcome.catch((error: unknown) => error);
  expect(settled[0]).toMatchObject({ message: expect.stringContaining('not a transaction summary') });
  expect(settled[1]).toBe(settled[0]);
  expect(refused).toBe(settled[0]);
  expect(sign).not.toHaveBeenCalled();
  expect(refreshVerificationBaseFee).toHaveBeenCalledTimes(1);
});

it("leaves the base signer's own failure unrecorded, so the write rejects with run's error and signs again", async () => {
  givenSigning(summaryInputs(tokenPayment('acct-a')));
  const locked = Object.assign(new Error('Wallet is locked'), { reason: 'locked' });
  const sign = baseSigner();
  sign.mockRejectedValueOnce(locked);
  // What an inline write rejects with: the SDK's own error, which the lock tags with its hold's sign reason.
  const wrapped = Object.assign(new Error('failed to execute transaction: Sign callback failed (locked)'), {
    reason: 'locked'
  });
  const outcome = withEffectCheckedSigner(claim, sign, async signer => {
    expect(await refusalOf(signer, 'aa')).toBe(locked);
    await expect(signer('pk', 'aa')).resolves.toBe(SIGNATURE);
    throw wrapped;
  });
  await expect(outcome).rejects.toBe(wrapped);
  expect(sign).toHaveBeenCalledTimes(2);
});

it("passes run's own rejection through unchanged when no check failed", async () => {
  givenSigning(summaryInputs(tokenPayment('acct-a')));
  const own = new Error('the node rejected the transaction');
  const sign = baseSigner();
  const outcome = withEffectCheckedSigner(claim, sign, async signer => {
    await signer('pk', 'aa');
    throw own;
  });
  await expect(outcome).rejects.toBe(own);
  expect(sign).toHaveBeenCalledTimes(1);
});

it('frees the deserialized inputs and summary once each sign is judged, after the decode read them', async () => {
  const freeable = <T extends object>(stub: T) => Object.assign(stub, { free: jest.fn() });
  const within = freeable(tokenPayment('acct-a'));
  const beyond = freeable(pswapFill('acct-a'));
  const inputs = {
    aa: freeable(summaryInputs(within)),
    bb: freeable(summaryInputs(beyond)),
    cc: freeable({ variantType: 1 })
  };
  givenSigningByHex(inputs);
  await expect(withEffectCheckedSigner(claim, baseSigner(), signer => signer('pk', 'aa'))).resolves.toBe(SIGNATURE);
  await expect(withEffectCheckedSigner(claim, baseSigner(), signer => signer('pk', 'bb'))).rejects.toBeInstanceOf(
    ProposalEffectRefusedError
  );
  await expect(withEffectCheckedSigner(claim, baseSigner(), signer => signer('pk', 'cc'))).rejects.toBeInstanceOf(
    ProposalEffectRefusedError
  );
  for (const freed of [within, beyond, inputs.aa, inputs.bb, inputs.cc]) expect(freed.free).toHaveBeenCalledTimes(1);
  for (const summary of [within, beyond]) {
    expect(summary.free.mock.invocationCallOrder[0]).toBeGreaterThan(
      Math.max(...summary.vault.mock.invocationCallOrder)
    );
  }
});

it.each([
  [
    'a signature over anything but a transaction summary',
    { variantType: 1 },
    'the signature asked for is not a transaction summary',
    'not_transaction_summary'
  ],
  [
    'a summary of another account',
    summaryInputs(tokenPayment('acct-b')),
    'the summary is for another account',
    'wrong_account'
  ]
])('refuses %s', async (_case, inputs, detail, expectedReason) => {
  const sign = baseSigner();
  givenSigning(inputs);
  const outcome = withEffectCheckedSigner(execute, sign, signer => signer('pk', 'aa'));
  await expect(outcome).rejects.toThrow(`Refused to sign this execute transaction: ${detail}`);
  const refused = await outcome.catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(ProposalEffectRefusedError);
  expect(snapshotProposalEffectRefusal(refused)).toBe(expectedReason);
  expect(sign).not.toHaveBeenCalled();
});

it.each([
  [
    'deserialize',
    (trap: WebAssembly.RuntimeError) => {
      jest.mocked(SigningInputs.deserialize).mockImplementation(() => {
        throw trap;
      });
    }
  ],
  [
    'a summary read the view decode touches',
    (trap: WebAssembly.RuntimeError) => {
      const payload = tokenPayment('acct-a');
      payload.vault.mockImplementation(() => {
        throw trap;
      });
      const freeing = (value: object): object =>
        Object.assign(value, {
          free: () => {
            throw new Error('free replaced the trap');
          }
        });
      givenSigning(freeing(summaryInputs(payload)));
      freeing(payload);
    }
  ]
])('rethrows a WebAssembly.RuntimeError from %s as that same error', async (_case, arrange) => {
  const trap = new WebAssembly.RuntimeError('unreachable');
  arrange(trap);
  const sign = baseSigner();
  const refused = await withEffectCheckedSigner(execute, sign, signer => signer('pk', 'aa')).catch(
    (error: unknown) => error
  );
  expect(refused).toBe(trap);
  expect(sign).not.toHaveBeenCalled();
});

const unreadable = new Error('unexpected end of input');

it.each([
  [
    'the signing inputs do not deserialize',
    () =>
      jest.mocked(SigningInputs.deserialize).mockImplementation(() => {
        throw unreadable;
      })
  ],
  [
    "the summary's account cannot be read",
    () =>
      givenSigning(
        summaryInputs({
          accountDelta: () => {
            throw unreadable;
          }
        })
      )
  ]
])('refuses when %s', async (_case, arrange) => {
  arrange();
  const sign = baseSigner();
  const refused = await withEffectCheckedSigner(execute, sign, signer => signer('pk', 'aa')).catch(
    (error: unknown) => error
  );
  expect(refused).toBeInstanceOf(ProposalEffectRefusedError);
  expect(snapshotProposalEffectRefusal(refused)).toBe('summary_unreadable');
  expect(refused).toMatchObject({
    message: 'Refused to sign this execute transaction: the transaction summary could not be read',
    cause: unreadable
  });
  expect(sign).not.toHaveBeenCalled();
});

it('rejects an unknown fee with ProposalFeeUnknownError and run is not called', async () => {
  const sign = baseSigner();
  const fill = pswapFill('acct-a');
  givenSigning(summaryInputs(fill));
  jest.mocked(refreshVerificationBaseFee).mockResolvedValue(null);
  const run = jest.fn(async (signer: RawSigner) => signer('pk', 'aa'));
  const refused = await withEffectCheckedSigner(execute, sign, run).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(ProposalFeeUnknownError);
  expect(refused).toMatchObject({ displayMessage: 'copy:chainFeeUnknown' });
  expect(run).not.toHaveBeenCalled();
  expect(fill.vault).not.toHaveBeenCalled();
  expect(sign).not.toHaveBeenCalled();
  expect(SigningInputs.deserialize).not.toHaveBeenCalled();
});

it('propagates a fee lookup rejection before the write runs', async () => {
  const failure = new Error('node down');
  jest.mocked(refreshVerificationBaseFee).mockRejectedValue(failure);
  const run = jest.fn();
  await expect(withEffectCheckedSigner(execute, baseSigner(), run)).rejects.toBe(failure);
  expect(run).not.toHaveBeenCalled();
});

const INDEFINITE_SUBMIT =
  'submission of transaction 0x' +
  'ab'.repeat(32) +
  ' came back without a definite outcome, so the node may or may not have accepted it; nothing was recorded locally';

it.each<[string, () => Error]>([
  ['WasmClientPoisonedError', () => new WasmClientPoisonedError('watchdog')],
  ['OperationAbortedError', () => new OperationAbortedError('op-1', 'deadline')],
  ['indefinite submit', () => new Error(INDEFINITE_SUBMIT)]
])('rejects with the %s from run after the sign recorded an unknown fee', async (_label, killOf) => {
  // Known before the write, so run starts. Unknown on the sign's cache read, and on a second lookup.
  const kill = killOf();
  let feeLookups = 0;
  jest.mocked(refreshVerificationBaseFee).mockImplementation(async () => {
    feeLookups += 1;
    return feeLookups === 1 ? 2 : null;
  });
  jest.mocked(getVerificationBaseFeeSync).mockReturnValue(null);
  jest.mocked(isVerificationBaseFeeKnownAbsent).mockReturnValue(false);
  givenSigning(summaryInputs(tokenPayment('acct-a')));
  const sign = baseSigner();
  let recorded: unknown;
  const outcome = withEffectCheckedSigner(execute, sign, async signer => {
    recorded = await signer('pk', 'aa').catch((error: unknown) => error);
    throw kill;
  });
  await expect(outcome).rejects.toBe(kill);
  expect(recorded).toBeInstanceOf(ProposalFeeUnknownError);
  expect(sign).not.toHaveBeenCalled();
});

it('rejects from the signer when the cached fee is unknown, without decoding the summary', async () => {
  const fill = pswapFill('acct-a');
  givenSigning(summaryInputs(fill));
  jest.mocked(getVerificationBaseFeeSync).mockReturnValue(null);
  const sign = baseSigner();
  const run = jest.fn(async (signer: RawSigner) => signer('pk', 'aa'));
  const refused = await withEffectCheckedSigner(execute, sign, run).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(ProposalFeeUnknownError);
  expect(run).toHaveBeenCalledTimes(1);
  expect(fill.vault).not.toHaveBeenCalled();
  expect(sign).not.toHaveBeenCalled();
  expect(refreshVerificationBaseFee).toHaveBeenCalledTimes(1);
});

it('rejects from the signer when the endpoint moved after the fee read, without decoding the summary', async () => {
  const fill = pswapFill('acct-a');
  givenSigning(summaryInputs(fill));
  const sign = baseSigner();
  const refused = await withEffectCheckedSigner(execute, sign, async signer => {
    // The cache still holds a fee, read for another endpoint.
    jest.mocked(cacheScope).mockReturnValue('rpc-b|testnet');
    return signer('pk', 'aa');
  }).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(ProposalFeeUnknownError);
  expect(getVerificationBaseFeeSync()).toBe(2);
  expect(fill.vault).not.toHaveBeenCalled();
  expect(sign).not.toHaveBeenCalled();
});

// The signer reads the cache inside the WASM hold, so the write re-reads the chain first rather than trusting a fee
// another realm cached, and a failed re-read stops the write even with a fee cached.
it('reads a fresh chain fee once, before the write runs, and stops the write when that read fails', async () => {
  const order: string[] = [];
  jest.mocked(refreshVerificationBaseFee).mockImplementation(async () => {
    order.push('fee');
    return 2;
  });
  givenSigning(summaryInputs(pswapFill('acct-a')));
  await expect(
    withEffectCheckedSigner(execute, baseSigner(), async signer => {
      order.push('run');
      return signer('pk', 'aa');
    })
  ).resolves.toBe(SIGNATURE);
  expect(order).toEqual(['fee', 'run']);
  expect(refreshVerificationBaseFee).toHaveBeenCalledTimes(1);
  expect(getVerificationBaseFee).not.toHaveBeenCalled();

  jest.mocked(refreshVerificationBaseFee).mockResolvedValueOnce(null);
  const run = jest.fn();
  await expect(withEffectCheckedSigner(execute, baseSigner(), run)).rejects.toBeInstanceOf(ProposalFeeUnknownError);
  expect(getVerificationBaseFeeSync()).toBe(2);
  expect(run).not.toHaveBeenCalled();
});

it('refuses a custom transaction that creates a note its approval did not record', async () => {
  const sign = baseSigner();
  givenSigning(summaryInputs(pswapFill('acct-a')));
  const unrecorded = { ...execute, approvedEffects: { ...executeEffects, approvedOutputNoteIds: ['other'] } };
  await expect(withEffectCheckedSigner(unrecorded, sign, signer => signer('pk', 'aa'))).rejects.toThrow(
    'Refused to sign this execute transaction: creates a note that was not approved (payback)'
  );
  expect(sign).not.toHaveBeenCalled();
});

it('checks each write of one account against its own row while both run', async () => {
  const sign = baseSigner();
  givenSigningByHex({ aa: summaryInputs(pswapFill('acct-a')) });
  // Both writes are open before either signs: the execute allows the 500 fA, the claim allows none.
  let release: () => void = () => undefined;
  const bothOpen = new Promise<void>(resolve => {
    release = resolve;
  });
  const opened: string[] = [];
  const write = (transaction: ITransaction) =>
    withEffectCheckedSigner(transaction, sign, async signer => {
      opened.push(transaction.id);
      if (opened.length === 2) release();
      await bothOpen;
      return signer('pk', 'aa');
    });
  const [executed, claimed] = await Promise.allSettled([write(execute), write(claim)]);
  expect(opened).toEqual(['execute', 'claim']);
  expect(executed).toEqual({ status: 'fulfilled', value: SIGNATURE });
  expect(claimed).toMatchObject({
    status: 'rejected',
    reason: { message: 'Refused to sign this consume transaction: 500 of bech32:fA leaves (approved 0)' }
  });
  expect(sign).toHaveBeenCalledTimes(1);
});

it('tags ProposalFeeUnknownError and sepoliaApproval failures as errorBeforeSubmit for Sepolia burns', async () => {
  const { hasErrorBeforeSubmit } = jest.requireActual<typeof import('../sdk/sdk-error-code')>('../sdk/sdk-error-code');
  const { store } = jest.requireMock('lib/miden/back/store') as {
    store: { getState: () => { status: number; unlockId: string } };
  };
  const sepolia = {
    ...execute,
    id: 'sepolia-burn-1',
    type: 'bridged-send' as const,
    extraInputs: {
      provider: 'usdcx',
      destinationNetwork: 11155111,
      bridgeOperation: {
        owner: 'wallet',
        version: 1,
        operationId: 'op-1',
        revision: 'rev-1',
        review: { quote: { validity: { kind: 'time', expiresAt: Date.now() + 60_000 } } },
        sepoliaBurn: {
          unlockId: 'unlock-1',
          noteId: '0x1',
          requestHash: '0x2',
          expiresAt: Date.now() + 60_000
        }
      }
    }
  };
  jest.mocked(refreshVerificationBaseFee).mockResolvedValueOnce(null);
  jest.mocked(isVerificationBaseFeeKnownAbsent).mockReturnValueOnce(false);
  const feeErr = await withEffectCheckedSigner(sepolia, baseSigner(), jest.fn()).catch((error: unknown) => error);
  expect(feeErr).toBeInstanceOf(ProposalFeeUnknownError);
  expect(hasErrorBeforeSubmit(feeErr)).toBe(true);

  const prevGetState = store.getState;
  store.getState = () => ({ status: 0, unlockId: 'unlock-rotated' });
  try {
    jest.mocked(refreshVerificationBaseFee).mockResolvedValueOnce(2);
    const approvalErr = await withEffectCheckedSigner(sepolia, baseSigner(), jest.fn()).catch(
      (error: unknown) => error
    );
    expect(hasErrorBeforeSubmit(approvalErr)).toBe(true);
  } finally {
    store.getState = prevGetState;
  }
});

it('preserves errorBeforeSubmit when check.failed replaces a tagged wrapper or ProposalFeeUnknownError on Sepolia', async () => {
  const { hasErrorBeforeSubmit, markErrorBeforeSubmit } =
    jest.requireActual<typeof import('../sdk/sdk-error-code')>('../sdk/sdk-error-code');
  const sepolia = row({
    id: 'sepolia-burn-inside-signer',
    type: 'bridged-send',
    faucetId: 'bech32:usdcx',
    amount: 100n,
    approvedOutputNoteIds: ['burn'],
    extraInputs: {
      provider: 'usdcx',
      destinationNetwork: 11155111,
      usdcxBurn: {
        noteId: 'burn',
        destinationDomain: 0,
        phase: 'pending',
        networkFeeBudget: {
          faucetId: 'bech32:usdcx',
          maxAmount: '5',
          scope: '0eab4363008ac48565a556005f9429c4a85838ec79dc00c463d15dcbb4c14c5c'
        }
      },
      bridgeOperation: {
        owner: 'wallet',
        version: 1,
        operationId: 'op-2',
        revision: 'rev-1',
        review: { quote: { validity: { kind: 'time', expiresAt: Date.now() + 60_000 } } },
        sepoliaBurn: {
          unlockId: 'unlock-1',
          noteId: 'burn',
          requestHash: '0x2',
          expiresAt: Date.now() + 60_000
        }
      }
    }
  });
  givenSigning(
    summaryInputs(
      summary('acct-a', {
        removed: [fa('usdcx', 105n)],
        added: [],
        inputs: [],
        outputs: [note([fa('usdcx', 100n)], 'burn'), note([fa('usdcx', 3n)], 'sponsor'), feeNote(2n)]
      })
    )
  );
  let shouldVetoInSigner = false;
  let beforeSignCalls = 0;
  mockSepoliaApprovalOverride = () => ({
    expiresAt: Date.now() + 60_000,
    assertCurrent: () => {
      beforeSignCalls += 1;
      if (shouldVetoInSigner) throw new Error('Circle withdrawal requires a new review');
    }
  });

  try {
    // 1. beforeSign throws inside signer while run throws a separate tagged wrapper.
    shouldVetoInSigner = true;
    beforeSignCalls = 0;
    const taggedWrapper = markErrorBeforeSubmit(new Error('wrapped veto'));
    const caughtTagged = await withEffectCheckedSigner(sepolia, baseSigner(), async signer => {
      await signer('pk', 'aa').catch(() => undefined);
      throw taggedWrapper;
    }).catch((error: unknown) => error);
    expect(beforeSignCalls).toBe(1);
    expect(hasErrorBeforeSubmit(caughtTagged)).toBe(true);

    // 2. Late ProposalFeeUnknownError inside assertSignable is tagged even if run throws an untagged wrapper.
    shouldVetoInSigner = false;
    beforeSignCalls = 0;
    jest.mocked(getVerificationBaseFeeSync).mockReturnValueOnce(null);
    jest.mocked(isVerificationBaseFeeKnownAbsent).mockReturnValueOnce(false);
    const caughtFee = await withEffectCheckedSigner(sepolia, baseSigner(), async signer => {
      await signer('pk', 'aa').catch(() => undefined);
      throw new Error('untagged wrapper');
    }).catch((error: unknown) => error);
    expect(beforeSignCalls).toBe(0);
    expect(caughtFee).toBeInstanceOf(ProposalFeeUnknownError);
    expect(hasErrorBeforeSubmit(caughtFee)).toBe(true);

    // 3. Untagged non-ProposalFeeUnknownError wrapper does not tag check.failed.error.
    shouldVetoInSigner = true;
    beforeSignCalls = 0;
    const caughtUntagged = await withEffectCheckedSigner(sepolia, baseSigner(), async signer => {
      await signer('pk', 'aa').catch(() => undefined);
      throw new Error('untagged non-veto wrapper');
    }).catch((error: unknown) => error);
    expect(beforeSignCalls).toBe(1);
    expect(hasErrorBeforeSubmit(caughtUntagged)).toBe(false);
  } finally {
    mockSepoliaApprovalOverride = undefined;
  }
});
