import {
  AccountId,
  Endpoint,
  Felt,
  FeltArray,
  FungibleAsset,
  Note,
  NoteId,
  NoteArray,
  NoteAssets,
  NoteAttachment,
  NoteAttachmentScheme,
  NoteMetadata,
  NoteRecipient,
  NoteScript,
  NoteStorage,
  NoteTag,
  NoteType,
  RpcClient,
  TransactionRequestBuilder,
  Word
} from '@miden-sdk/miden-sdk';
import { inspectTestMainnetSwapRequest, type TestMainnetSwapScope } from '../../../src/lib/miden/sdk/test-send-request';
import { withRpcTimeout } from '../../../src/lib/miden-chain/rpc-timeout';
import { TxStatus, type TransactionRowSnapshot } from './history';
import { verifyMainnetMidenNoteInclusion } from './mainnet-miden-read';
import {
  minimumFirstSwapRecoveryReturn,
  SWAP_RECOVERY_WALLET_SHORTFALL_MICROS,
  type MainnetSwapClaimAuthority,
  type MainnetSwapCheckpoint
} from './mainnet-swap-checkpoint';
import {
  realizedSwapLoss,
  SWAP_LOSS_CAP,
  SWAP_TX_FEE_MULTIPLE,
  swapValue,
  type SwapHolding
} from './mainnet-swap-plan';
import { isRecord } from '../../../src/lib/update/guards';

export interface MainnetSwapPaybackScope extends TestMainnetSwapScope {
  noteId: string;
  orderId: string;
}

export function inspectMainnetSwapPayback(original: Note, payback: Note, scope: MainnetSwapPaybackScope): bigint {
  return inspectFirstSwapPayback(original, payback, scope, false);
}

function inspectFirstSwapPayback(
  original: Note,
  payback: Note,
  scope: MainnetSwapPaybackScope,
  partial: boolean
): bigint {
  if (original.id().toString() !== scope.noteId) throw new Error('Original PSWAP identity changed');
  const request = new TransactionRequestBuilder()
    .withOwnOutputNotes(new NoteArray([original]))
    .withExpirationDelta(600)
    .build();
  const inspected = inspectTestMainnetSwapRequest(scope, Uint8Array.from(request.serialize()));
  if (inspected.orderId !== scope.orderId) throw new Error('Original protocol order changed');
  const actor = AccountId.fromHex(scope.accountId);
  const assets = payback.assets().fungibleAssets();
  if (
    assets.length !== 1 ||
    payback.assets().assets().length !== 1 ||
    assets[0]?.faucetId().toString() !== scope.requestedFaucetId ||
    assets[0].amount() <= 0n ||
    assets[0].amount() < BigInt(scope.requestedAmount) !== partial ||
    payback.metadata().sender().toString() === scope.accountId
  )
    throw new Error('Payback asset, minimum or maker differs from the original scope');
  const amount = assets[0].amount();
  const [entropy, orderId, salt, depthEntropy] = original.recipient().serialNum().toU64s();
  if (entropy === undefined || orderId === undefined || salt === undefined || depthEntropy === undefined)
    throw new Error('Incomplete original PSWAP serial');
  const expected = Note.withAttachments(
    new NoteAssets([new FungibleAsset(AccountId.fromHex(scope.requestedFaucetId), amount)]),
    new NoteMetadata(payback.metadata().sender(), NoteType.Public, NoteTag.withAccountTarget(actor)),
    new NoteRecipient(
      new Word(new BigUint64Array([(entropy + 1n) % 0xffffffff00000001n, orderId, salt, depthEntropy])),
      NoteScript.p2id(),
      new NoteStorage(new FeltArray([actor.suffix(), actor.prefix(), new Felt(0n), new Felt(0n)]))
    ),
    [NoteAttachment.fromWord(new NoteAttachmentScheme(3), new Word(new BigUint64Array([amount, orderId, 1n, 0n])))]
  );
  if (expected.id().toString() !== payback.id().toString())
    throw new Error('Payback differs from the exact original protocol note');
  return amount;
}

export interface MainnetSwapPaybackEvidence {
  originalNoteId: string;
  orderId: string;
  serialZeroOrderId: string;
  noteId: string;
  amount: bigint;
  originalCreatedAtBlock: number;
  createdAtBlock: number;
  claimedAtBlock?: number;
}

export interface MainnetSwapBalances {
  offer: bigint;
  request: bigint;
  native: bigint;
}

export function requireRecoveredCanaryClaimRow(
  claim: MainnetSwapClaimAuthority,
  payback: Pick<MainnetSwapPaybackEvidence, 'noteId' | 'amount' | 'claimedAtBlock'>,
  walletAddresses: readonly string[],
  rows: readonly TransactionRowSnapshot[]
): TransactionRowSnapshot {
  const [receipt] = rows;
  if (
    payback.claimedAtBlock === undefined ||
    claim.noteId !== payback.noteId ||
    BigInt(claim.amount) !== payback.amount ||
    rows.length !== 1 ||
    !claim.walletRowId ||
    receipt?.id !== claim.walletRowId ||
    receipt.type !== 'consume' ||
    !receipt.accountId ||
    !walletAddresses.includes(receipt.accountId) ||
    receipt.noteIds?.length !== 1 ||
    receipt.noteIds[0] !== payback.noteId
  ) {
    throw new Error('Original canary claim outcome is unresolved');
  }
  if (receipt.status !== TxStatus.Completed)
    throw new Error('Missing exact recovered consume receipt or authorized native fee');
  return receipt;
}

// The wallet UI refuses to offer under 1 USD at the live price; refuse here, before a one-shot grant is spent on it.
export function assertRecoveryOfferMeetsWalletMinimum(offered: SwapHolding, amount: bigint): void {
  if (swapValue(offered, amount, false) < 1_000_000n)
    throw new Error('Recovery return offered amount is below the wallet minimum at the live price');
}

export function authorizeMainnetSwapRecoveryReturn(
  state: MainnetSwapCheckpoint,
  evidence: MainnetSwapPaybackEvidence,
  balances: MainnetSwapBalances,
  runId: string,
  authorizedAt: string,
  reviewedMinimum = BigInt(state.reverseMinimum),
  walletShortfall = SWAP_RECOVERY_WALLET_SHORTFALL_MICROS
): MainnetSwapCheckpoint {
  const original = state.forwardRequestAuthority;
  // A pre-submission failure can retain the unsigned plan without retaining a return authority.
  const retainedUnsignedPlan =
    state.phase === 'forward-settled' &&
    state.authorizationRunId === state.sourceRunId &&
    state.returnAmount === evidence.amount.toString() &&
    state.returnBaseline?.offer === balances.offer.toString() &&
    state.returnBaseline.request === balances.request.toString() &&
    state.returnBaseline.native === balances.native.toString();
  if (
    (state.phase !== 'forward-authorized' && state.phase !== 'forward-settled') ||
    !original ||
    state.recoveryReturnAuthorizedAt !== undefined ||
    state.recoveryReturnMinimum !== undefined ||
    state.reverseRequestAuthority !== undefined ||
    state.reverseOrderId !== undefined ||
    (!retainedUnsignedPlan && (state.returnAmount !== undefined || state.returnBaseline !== undefined))
  )
    throw new Error('Recovery return already prepared or issued; never renew its authority');
  if (
    !/^\d{1,25}$/.test(runId) ||
    runId === state.sourceRunId ||
    !Number.isFinite(Date.parse(authorizedAt)) ||
    Date.parse(authorizedAt) < Date.parse(state.updatedAt)
  )
    throw new Error('Invalid first recovery grant identity or time');
  if (
    evidence.originalNoteId !== original.noteId ||
    ![evidence.orderId, evidence.serialZeroOrderId].includes(original.orderId) ||
    state.forwardOrderId !== original.orderId ||
    evidence.claimedAtBlock === undefined ||
    ![evidence.originalCreatedAtBlock, evidence.createdAtBlock, evidence.claimedAtBlock].every(
      height => Number.isSafeInteger(height) && height > 0
    ) ||
    evidence.createdAtBlock < evidence.originalCreatedAtBlock ||
    evidence.claimedAtBlock < evidence.createdAtBlock ||
    evidence.amount < BigInt(original.minimumReceive)
  )
    throw new Error('Original recovery proceeds or protocol identity are not proved');
  if (
    state.offer.hex !== state.native.hex ||
    state.request.hex === state.native.hex ||
    state.offer.balance !== state.native.balance ||
    state.offer.usdMicros !== state.native.usdMicros ||
    state.offer.decimals !== state.native.decimals ||
    balances.offer !== balances.native ||
    balances.request - BigInt(state.request.balance) !== evidence.amount ||
    (state.forwardRefunded !== undefined && state.forwardRefunded !== '0') ||
    (state.forwardReceived !== undefined && state.forwardReceived !== evidence.amount.toString())
  )
    throw new Error('Original recovery vault balances contain unrelated proceeds or debits');
  const costs = BigInt(state.native.balance) - balances.native - BigInt(state.principal);
  if (
    costs < 0n ||
    costs < BigInt(state.paidFees) ||
    costs > BigInt(state.feeBudget) ||
    BigInt(state.feeBudget) - costs < 2n * SWAP_TX_FEE_MULTIPLE * BigInt(state.baseFee)
  )
    throw new Error('Original recovery cost or remaining native fee reserve is unsafe');
  const unit = 10n ** BigInt(state.native.decimals);
  const price = BigInt(state.native.usdMicros);
  const originalMinimum = BigInt(state.reverseMinimum);
  const recoveryMinimum = reviewedMinimum < originalMinimum ? reviewedMinimum : originalMinimum;
  if (recoveryMinimum < minimumFirstSwapRecoveryReturn(state))
    throw new Error('Recovery return quote exceeds the allowed shortfall');
  const loss = BigInt(state.principal) - recoveryMinimum;
  const projected =
    ((loss > 0n ? loss : 0n) * price + unit - 1n) / unit + (BigInt(state.feeBudget) * price + unit - 1n) / unit;
  if (
    projected > BigInt(state.lossBudgetUsdMicros ?? SWAP_LOSS_CAP) ||
    (recoveryMinimum * price) / unit < 1_000_000n - walletShortfall
  )
    throw new Error('Original recovery price envelope exceeds the loss budget or wallet minimum');
  return {
    ...state,
    phase: 'reverse-authorized',
    authorizationRunId: runId,
    recoveredRunId: runId,
    recoveryReturnAuthorizedAt: authorizedAt,
    ...(recoveryMinimum < originalMinimum ? { recoveryReturnMinimum: recoveryMinimum.toString() } : {}),
    updatedAt: authorizedAt,
    forwardOrderId: evidence.orderId,
    forwardRequestAuthority: { ...original, orderId: evidence.orderId },
    forwardReceived: evidence.amount.toString(),
    forwardRefunded: '0',
    paidFees: costs.toString(),
    returnAmount: evidence.amount.toString(),
    returnBaseline: {
      offer: balances.offer.toString(),
      request: balances.request.toString(),
      native: balances.native.toString()
    }
  };
}

export interface MainnetSwapReturnAbsence {
  noteId: string;
  atBlock: number;
  atTime: number;
  previousRunId: string;
  noteCount: number;
  approvalAnchor?: { blockNumber: number; timestamp: number };
}

export function authorizeMainnetSwapReturnReplacement(
  state: MainnetSwapCheckpoint,
  evidence: MainnetSwapPaybackEvidence,
  balances: MainnetSwapBalances,
  runId: string,
  authorizedAt: string,
  absence: MainnetSwapReturnAbsence
): MainnetSwapCheckpoint {
  const previous = state.reverseRequestAuthority;
  const baseline = state.returnBaseline;
  if (
    state.phase !== 'reverse-authorized' ||
    !previous ||
    !state.recoveryReturnAuthorizedAt ||
    state.recoveryReturnReplacement !== undefined ||
    state.reverseClaimAuthority !== undefined ||
    state.reverseReceived !== undefined ||
    state.reverseOrderId !== previous.orderId ||
    !state.authorizationRunId ||
    runId === state.authorizationRunId ||
    !Number.isFinite(Date.parse(authorizedAt)) ||
    Date.parse(authorizedAt) <= previous.expiresAt ||
    absence.previousRunId !== state.authorizationRunId ||
    absence.noteId !== previous.noteId ||
    absence.noteCount !== 0 ||
    !Number.isSafeInteger(absence.atBlock) ||
    absence.atBlock <= 0 ||
    absence.atBlock < (evidence.claimedAtBlock ?? 0) ||
    !Number.isSafeInteger(absence.atTime) ||
    absence.atTime <= previous.expiresAt ||
    absence.atTime > Date.parse(authorizedAt) ||
    Date.parse(authorizedAt) - absence.atTime > 120_000 ||
    !baseline ||
    baseline.offer !== balances.offer.toString() ||
    baseline.request !== balances.request.toString() ||
    baseline.native !== balances.native.toString()
  )
    throw new Error('Expired return replacement lacks exact unsubmitted original authority or unchanged balances');
  const prepared = authorizeMainnetSwapRecoveryReturn(
    {
      ...state,
      phase: 'forward-authorized',
      reverseRequestAuthority: undefined,
      reverseOrderId: undefined,
      recoveryReturnAuthorizedAt: undefined,
      recoveryReturnMinimum: undefined,
      returnAmount: undefined,
      returnBaseline: undefined
    },
    evidence,
    balances,
    runId,
    authorizedAt,
    undefined,
    0n
  );
  return {
    ...prepared,
    recoveryReturnAuthorizedAt: state.recoveryReturnAuthorizedAt,
    reverseMinimum:
      BigInt(state.reverseMinimum) > BigInt(previous.minimumReceive) ? state.reverseMinimum : previous.minimumReceive,
    recoveryReturnReplacement: {
      authorizedAt,
      previous: { ...previous },
      previousRunId: state.authorizationRunId,
      absentAtBlock: absence.atBlock
    }
  };
}

export function assertFailedMainnetSwapReturnUpload(
  run: unknown,
  jobs: unknown,
  previousRunId: string,
  workflowId: number,
  absence?: MainnetSwapReturnAbsence
): void {
  if (
    !/^\d{1,25}$/.test(previousRunId) ||
    !Number.isSafeInteger(Number(previousRunId)) ||
    !isRecord(run) ||
    run.id !== Number(previousRunId) ||
    run.workflow_id !== workflowId ||
    run.status !== 'completed' ||
    run.conclusion !== 'failure' ||
    !isRecord(jobs) ||
    !Array.isArray(jobs.jobs) ||
    jobs.jobs.length < 1 ||
    jobs.jobs.length > 100
  )
    throw new Error('Original return workflow is unresolved or foreign');
  const steps = jobs.jobs.flatMap(job => (isRecord(job) && Array.isArray(job.steps) ? job.steps.filter(isRecord) : []));
  // This reviewed source binds swap approvals for 180 blocks; the later canonical anchor bounds its old approval.
  const expiredPostAck =
    run.id === 43596925757 &&
    run.head_sha === '10cb2d586e483de224ab8f342b36e47668a57968' &&
    absence?.previousRunId === previousRunId &&
    absence.noteId === '0xf41d27eecb4f68ee60bb1e7d84165f8b7e81366caaae2e054ceef6acdf63ccf5' &&
    absence.noteCount === 0 &&
    absence.approvalAnchor?.blockNumber === 885224 &&
    absence.approvalAnchor.timestamp === 1794662213000 &&
    Date.parse(typeof run.updated_at === 'string' ? run.updated_at : '') < absence.approvalAnchor.timestamp &&
    Number.isSafeInteger(absence.atBlock) &&
    absence.atBlock > 885224 + 180 &&
    Number.isSafeInteger(absence.atTime) &&
    absence.atTime >= absence.approvalAnchor.timestamp;
  for (const [name, conclusion] of [
    ['Upload recovered swap SDK return authority', expiredPostAck ? 'success' : 'failure'],
    ['Upload recovered swap SDK return claim authority', expiredPostAck ? 'failure' : 'skipped'],
    ['Wait for recovered swap return', 'skipped']
  ]) {
    const matches = steps.filter(step => step.name === name);
    if (matches.length !== 1 || matches[0]?.status !== 'completed' || matches[0]?.conclusion !== conclusion)
      throw new Error('Original return upload or execution outcome is ambiguous');
  }
}

export async function readMainnetSwapReturnAbsence(
  rpcUrl: string,
  state: MainnetSwapCheckpoint
): Promise<MainnetSwapReturnAbsence> {
  const previousRunId = state.authorizationRunId;
  const authority = state.reverseRequestAuthority;
  if (
    !previousRunId ||
    !/^\d{1,25}$/.test(previousRunId) ||
    !authority ||
    !process.env.GH_TOKEN ||
    process.env.GITHUB_REPOSITORY !== '0xMiden/wallet'
  )
    throw new Error('Missing original return workflow identity or read-only metadata access');
  const get = async (path: string): Promise<unknown> => {
    const response = await fetch(`https://api.github.com/repos/0xMiden/wallet/${path}`, {
      headers: { Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(30_000)
    });
    if (!response.ok) throw new Error(`Original return metadata unavailable: HTTP ${response.status}`);
    return response.json();
  };
  const workflow = await get('actions/workflows/e2e-mainnet-nightly.yml');
  if (!isRecord(workflow) || typeof workflow.id !== 'number' || !Number.isSafeInteger(workflow.id))
    throw new Error('Invalid original workflow metadata');
  const sourceRun = await get(`actions/runs/${previousRunId}`);
  const sourceJobs = await get(`actions/runs/${previousRunId}/jobs?per_page=100`);
  const url = new URL(rpcUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw new Error('Invalid public return outcome RPC');
  const rpc = new RpcClient(new Endpoint(rpcUrl));
  const header = await withRpcTimeout(() => rpc.getBlockHeaderByNumber(), 'latest return outcome block', {
    retries: 0
  });
  const notes = await withRpcTimeout(
    () => rpc.getNotesById([NoteId.fromHex(authority.noteId)]),
    'exact previous return outcome',
    { retries: 0 }
  );
  let approvalAnchor: MainnetSwapReturnAbsence['approvalAnchor'];
  if (previousRunId === '43596925757') {
    const anchor = await withRpcTimeout(() => rpc.getBlockHeaderByNumber(885224), 'original approval lifetime anchor', {
      retries: 0
    });
    approvalAnchor = { blockNumber: anchor.blockNum(), timestamp: anchor.timestamp() * 1000 };
  }
  const absence: MainnetSwapReturnAbsence = {
    previousRunId,
    noteId: authority.noteId,
    atBlock: header.blockNum(),
    atTime: header.timestamp() * 1000,
    noteCount: notes.length,
    ...(approvalAnchor ? { approvalAnchor } : {})
  };
  assertFailedMainnetSwapReturnUpload(sourceRun, sourceJobs, previousRunId, workflow.id, absence);
  return absence;
}

export async function readMainnetSwapCommitHeight(
  rpc: Pick<RpcClient, 'getNullifierCommitHeight'>,
  note: Note,
  fromBlock: number
): Promise<number | undefined> {
  const height = await withRpcTimeout(
    () => rpc.getNullifierCommitHeight(note.nullifier(), fromBlock),
    'swap note consumption',
    { retries: 0 }
  );
  if (height === null || height === undefined) return undefined;
  if (!Number.isSafeInteger(height) || height <= 0 || height < fromBlock)
    throw new Error('Invalid swap nullifier commit height');
  return height;
}

export function prepareMainnetSwapClaimRecovery(
  state: MainnetSwapCheckpoint,
  payback: MainnetSwapPaybackEvidence,
  balances: MainnetSwapBalances,
  leg: 'forward' | 'reverse' = 'reverse'
): bigint {
  const forward = leg === 'forward';
  const offerNative = state.offer.hex === state.native.hex;
  const requestNative = state.request.hex === state.native.hex;
  const authority = forward ? state.forwardRequestAuthority : state.reverseRequestAuthority;
  const baseline = forward
    ? { offer: state.offer.balance, request: state.request.balance, native: state.native.balance }
    : state.returnBaseline;
  if (
    state.phase !== `${leg}-authorized` ||
    !authority ||
    !baseline ||
    (forward ? state.forwardClaimAuthority : state.reverseClaimAuthority) !== undefined ||
    (offerNative && (state.offer.faucetId !== state.native.faucetId || balances.offer !== balances.native)) ||
    (requestNative && (state.request.faucetId !== state.native.faucetId || balances.request !== balances.native)) ||
    balances.offer < 0n ||
    balances.native < 0n ||
    balances.request < 0n ||
    (forward ? state.forwardOrderId : state.reverseOrderId) !== authority.orderId ||
    payback.originalNoteId !== authority.noteId ||
    payback.orderId !== authority.orderId ||
    payback.claimedAtBlock !== undefined ||
    payback.amount < BigInt(authority.minimumReceive) ||
    state.recoveryClaimNativeBefore !== undefined
  )
    throw new Error('Existing swap payout, claim outcome or original portfolio is unresolved');
  const principal = BigInt(forward ? state.principal : (state.returnAmount ?? '0'));
  const priorCosts = forward
    ? 0n
    : BigInt(state.native.balance) -
      BigInt(baseline.native) -
      (offerNative ? BigInt(state.principal) : 0n) +
      (requestNative ? BigInt(state.forwardReceived ?? '0') : 0n);
  if (priorCosts < 0n || BigInt(state.paidFees) !== priorCosts)
    throw new Error('Previously paid native fees differ from the immutable portfolio');
  // A missing local parent does not erase an actual vault debit or license a fabricated receipt.
  const offeredNative = forward ? offerNative : requestNative;
  const costs = BigInt(baseline.native) - balances.native - (offeredNative ? principal : 0n);
  const reserve = SWAP_TX_FEE_MULTIPLE * BigInt(state.baseFee);
  if (
    costs <= 0n ||
    costs > reserve ||
    balances.offer !== BigInt(baseline.offer) - (forward ? principal : 0n) - (offerNative ? costs : 0n) ||
    balances.request !== BigInt(baseline.request) - (forward ? 0n : principal) - (requestNative ? costs : 0n) ||
    BigInt(state.paidFees) + costs + reserve > BigInt(state.feeBudget)
  )
    throw new Error('No attributable native debit or original claim fee reserve remains');
  const after = {
    offer: balances.offer - (offerNative ? reserve : 0n) + (forward ? 0n : payback.amount),
    request: balances.request - (requestNative ? reserve : 0n) + (forward ? payback.amount : 0n),
    native: balances.native - reserve + ((forward ? requestNative : offerNative) ? payback.amount : 0n)
  };
  const loss = realizedSwapLoss(
    (
      [
        [state.offer, after.offer],
        [state.request, after.request],
        [state.native, after.native]
      ] as const
    ).map(([saved, amount]) => ({
      before: { ...saved, balance: BigInt(saved.balance), usdMicros: BigInt(saved.usdMicros) },
      after: amount
    }))
  );
  if (loss > BigInt(state.lossBudgetUsdMicros ?? SWAP_LOSS_CAP))
    throw new Error('Existing payout claim exceeds the remaining original loss allowance');
  return costs;
}

export async function readMainnetSwapPayback(
  rpcUrl: string,
  scope: MainnetSwapPaybackScope,
  onOriginalIncluded?: () => void,
  observeCanary?: { originalConsumed: () => void; partialFill: () => void }
): Promise<MainnetSwapPaybackEvidence | undefined> {
  const url = new URL(rpcUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw new Error('Invalid public swap evidence RPC');
  const rpc = new RpcClient(new Endpoint(rpcUrl));
  const originals = await withRpcTimeout(() => rpc.getNotesById([NoteId.fromHex(scope.noteId)]), 'original PSWAP', {
    retries: 0
  });
  if (originals.length === 0) return undefined;
  const original = originals[0];
  if (
    originals.length !== 1 ||
    !original?.note ||
    original.noteId.toString() !== scope.noteId ||
    original.metadata.sender().toString() !== scope.accountId
  )
    throw new Error('Missing exact original public PSWAP');
  const originalNote = original.note;
  const [serialZero, protocolOrder] = originalNote.recipient().serialNum().toU64s();
  if (
    serialZero === undefined ||
    protocolOrder === undefined ||
    ![serialZero.toString(), protocolOrder.toString()].includes(scope.orderId)
  )
    throw new Error('Original recorded protocol identity is not committed by its exact note');
  const exactScope = { ...scope, orderId: protocolOrder.toString() };
  const originalHeight = original.inclusionProof.location().blockNum();
  await verifyMainnetMidenNoteInclusion(rpcUrl, scope.noteId, originalHeight, scope.accountId);
  if (onOriginalIncluded) {
    try {
      if (originalNote.id().toString() === scope.noteId) onOriginalIncluded();
    } catch {
      // A reporting failure cannot change settlement or recovery.
    }
  }
  const consumedHeight = await readMainnetSwapCommitHeight(rpc, originalNote, originalHeight);
  if (consumedHeight === undefined) return undefined;
  if (!Number.isSafeInteger(consumedHeight) || consumedHeight < originalHeight)
    throw new Error('Invalid original PSWAP consumption block');
  observeCanary?.originalConsumed();
  const notes = await withRpcTimeout(
    () =>
      rpc.syncNotes(consumedHeight, consumedHeight, [NoteTag.withAccountTarget(AccountId.fromHex(scope.accountId))]),
    'exact maker-block payback candidates',
    { retries: 0 }
  );
  const ids = notes.notes().map(note => note.noteId().toString());
  if (notes.blockTo() !== consumedHeight || ids.length > 64 || new Set(ids).size !== ids.length)
    throw new Error('Ambiguous or oversized maker-block note evidence');
  if (!ids.length) return undefined;
  const fetched = await withRpcTimeout(
    () => rpc.getNotesById(ids.map(id => NoteId.fromHex(id))),
    'maker-block public notes',
    { retries: 0 }
  );
  if (
    fetched.length !== ids.length ||
    new Set(fetched.map(note => note.noteId.toString())).size !== ids.length ||
    fetched.some(note => !ids.includes(note.noteId.toString()))
  )
    throw new Error('Maker-block public note identities changed');
  const candidates = fetched.filter(
    note => note.note?.recipient().serialNum().toU64s()[1]?.toString() === exactScope.orderId
  );
  if (candidates.length > 1) throw new Error('Multiple paybacks for the original full-fill order');
  const candidate = candidates[0];
  if (!candidate?.note) return undefined;
  const candidateNote = candidate.note;
  if (candidateNote.id().toString() !== candidate.noteId.toString())
    throw new Error('Public payback body differs from its committed identity');
  const candidateAmount = candidateNote.assets().fungibleAssets()[0]?.amount();
  const partial = !!observeCanary && candidateAmount !== undefined && candidateAmount < BigInt(scope.requestedAmount);
  const amount = inspectFirstSwapPayback(originalNote, candidateNote, exactScope, partial);
  if (candidate.inclusionProof.location().blockNum() !== consumedHeight)
    throw new Error('Payback does not share the original consumption block');
  const noteId = candidate.noteId.toString();
  await verifyMainnetMidenNoteInclusion(rpcUrl, noteId, consumedHeight, candidate.metadata.sender().toString());
  if (partial) {
    observeCanary?.partialFill();
    return undefined;
  }
  const claimedAtBlock = await readMainnetSwapCommitHeight(rpc, candidateNote, consumedHeight);
  const serialZeroOrderId = originalNote.recipient().serialNum().toU64s()[0]?.toString();
  if (serialZeroOrderId === undefined) throw new Error('Missing original serial identity');
  return {
    originalNoteId: scope.noteId,
    orderId: exactScope.orderId,
    serialZeroOrderId,
    noteId,
    amount,
    originalCreatedAtBlock: originalHeight,
    createdAtBlock: consumedHeight,
    ...(claimedAtBlock === undefined ? {} : { claimedAtBlock })
  };
}
