import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { Account, AccountId, Address, AuthSecretKey } from '@miden-sdk/miden-sdk';
import { AccountId as RpcAccountId, Endpoint, NoteId, NoteScript, NoteTag, RpcClient, initSync } from '@miden-sdk/miden-sdk/lazy';
import { GuardianHttpClient } from '@openzeppelin/guardian-client';
import { EcdsaSigner } from '@openzeppelin/miden-multisig-client';

import { parsePrivateKeyPair } from '../src/lib/miden/guardian/private-key-pair.ts';

const GUARDIAN = 'https://guardian.cedar.internal.lambdaclass.com';
const RPC = 'https://rpc.mainnet.miden.io';
const RUN = '49221248529';
const EARLIEST = Date.parse('2026-12-14T05:40:59Z');
const CHECKPOINT_DIGEST = '9dba3fe69cfcb020aa03752aa1e159abac1dd02e8989bf805652f4f609757230';
const CONTROL_BLOCKS = 32_768;
const CONTROL_WINDOWS = 3;
const MAX_TIP_OBSERVATIONS = 5;
const GUARDIAN_ROUTES = {
  '/state': ['account_id'],
  '/state/tail': ['account_id'],
  '/state/nonce': ['account_id'],
  '/delta/history': ['account_id', 'limit'],
  '/delta/proposal': ['account_id']
};
const RPC_ROUTES = new Set([
  '/miden.node.v1.NodeService/GetAccount',
  '/miden.node.v1.NodeService/GetBlockHeaderByNumber',
  '/miden.node.v1.NodeService/GetLimits',
  '/miden.node.v1.NodeService/GetNotesById',
  '/miden.node.v1.NodeService/SyncNotes',
  '/miden.node.v1.NodeService/SyncTransactions'
]);
const VERIFIED_TOPUP_NOTE = {
  id: '0x85ee9001ebc2947a73efc27caa066c74236071a98b5f9ab4427869969b702409',
  block: 1749737,
  sender: '0xdd4080b371067f0157cfc7cdbc6be4',
  faucet: '0xe69e6ca6e39df1b10c1e5399399feb',
  amount: 110_000_000n,
  reclaimHeight: 1951334n,
  timelockHeight: 0n,
  nullifier: '0x5aa7fe502bd61a324414250916f1c5b0e8f450000f659af548af4c0860380ec3'
};

class EvidenceMismatch extends Error {}

function requireEvidence(condition, reason) {
  if (!condition) throw reason ? new EvidenceMismatch(reason) : new Error('inconclusive');
}

function allows(url, method, accountId) {
  if (url.username || url.password || url.hash) return false;
  if (url.origin === RPC) return method === 'POST' && !url.search && RPC_ROUTES.has(url.pathname);
  if (url.origin !== GUARDIAN || method !== 'GET' || !Object.hasOwn(GUARDIAN_ROUTES, url.pathname)) return false;
  const keys = GUARDIAN_ROUTES[url.pathname];
  return (
    url.searchParams.size === keys.length &&
    keys.every(key => url.searchParams.getAll(key).length === 1) &&
    url.searchParams.get('account_id') === accountId &&
    (!keys.includes('limit') || url.searchParams.get('limit') === '1')
  );
}

function readOnlyFetch(fetchImpl, accountId) {
  return async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const url = new URL(request ? request.url : input);
    const method = init?.method ?? request?.method ?? 'GET';
    requireEvidence(allows(url, method, accountId));
    const response = await fetchImpl(input, { ...init, redirect: 'error' });
    requireEvidence(!response.redirected && (response.status < 300 || response.status >= 400));
    return response;
  };
}

function readCheckpoint(bytes) {
  requireEvidence(createHash('sha256').update(bytes).digest('hex') === CHECKPOINT_DIGEST);
  const state = JSON.parse(bytes.toString('utf8'));
  const time = Date.parse(state.createdAt);
  requireEvidence(
    state.version === 1 &&
      state.network === 'mainnet' &&
      state.phase === 'forward-authorized' &&
      state.sourceRunId === RUN &&
      state.authorizationRunId === RUN &&
      state.paidFees === '0' &&
      Number.isFinite(time) &&
      time > EARLIEST &&
      !['forwardRequestAuthority', 'forwardOrderId', 'forwardClaimAuthority', 'forwardReceived'].some(
        field => Object.hasOwn(state, field)
      )
  );
  for (const asset of [state.offer, state.request, state.native]) {
    requireEvidence(/^0x[0-9a-f]{30}$/.test(asset?.hex) && /^(?:0|[1-9][0-9]*)$/.test(asset?.balance));
  }
  return state;
}

async function getEmptyQueue(guardian, accountId, current) {
  const { queue, state } = await guardian.getStateTail(accountId);
  requireEvidence(Array.isArray(queue) && state?.accountId === accountId);
  requireEvidence(queue.length === 0, 'pending_guardian_candidate');
  requireEvidence(state.commitment === current);
}

async function initReadTransport() {
  // The SDK's Node entry uses native RPC, which would bypass the fetch allowlist.
  const wasm = new URL('./assets/miden_client_web.wasm', import.meta.resolve('@miden-sdk/miden-sdk/lazy'));
  initSync({ module: await readFile(wasm) });
}

async function beforeAttempt(rpc, tip) {
  const cutoff = Math.floor(EARLIEST / 1000);
  let lower = 0;
  let upper = tip;
  while (upper - lower > 1) {
    const middle = Math.floor((lower + upper) / 2);
    const header = await rpc.getBlockHeaderByNumber(middle);
    requireEvidence(header.blockNum() === middle && Number.isSafeInteger(header.timestamp()));
    if (header.timestamp() < cutoff) lower = middle;
    else upper = middle;
  }
  requireEvidence(lower > 0);
  const before = await rpc.getBlockHeaderByNumber(lower);
  const after = await rpc.getBlockHeaderByNumber(upper);
  requireEvidence(
    before.blockNum() === lower &&
      after.blockNum() === upper &&
      before.timestamp() < cutoff &&
      after.timestamp() >= cutoff &&
      after.prevBlockCommitment().toHex() === before.commitment().toHex()
  );
  return lower;
}

async function assertChainCommitment(rpc, accountId, block, commitment, historical = false) {
  let proof;
  try {
    proof = await rpc.getAccountProof(accountId, null, block);
  } catch (error) {
    if (!historical) throw error;
    const message = String(error);
    if (
      message.includes('grpc request failed for get_account: invalid request parameters (block pruned)') ||
      message.includes(`block ${block} has been pruned`)
    ) return false;
    throw new EvidenceMismatch('historical_chain_proof_unavailable');
  }
  requireEvidence(
    proof.blockNum() === block &&
      proof.accountId().toString() === accountId.toString() &&
      proof.accountCommitment().toHex() === commitment,
    historical ? 'historical_chain_proof_mismatch' : undefined
  );
  return true;
}

async function assertTransactionHistory(rpc, accountHex, first, last, positiveControl = false) {
  const records = await rpc.syncTransactions(first, last, [RpcAccountId.fromHex(accountHex)]);
  requireEvidence(records.every(record => {
    const block = record.blockNum();
    return record.accountId().toString() === accountHex && Number.isSafeInteger(block) && block >= first && block <= last;
  }));
  if (positiveControl) requireEvidence(records.length > 0, 'prior_transaction_control_missing');
  else requireEvidence(records.length === 0, 'new_account_transaction');
}

async function assertPriorTransactionControl(rpc, accountHex, anchor) {
  let last = anchor;
  for (let window = 0; window < CONTROL_WINDOWS && last > 0; window++) {
    const first = Math.max(1, last - CONTROL_BLOCKS + 1);
    try {
      await assertTransactionHistory(rpc, accountHex, first, last, true);
      return;
    } catch (error) {
      if (!(error instanceof EvidenceMismatch) || error.message !== 'prior_transaction_control_missing') throw error;
    }
    last = first - 1;
  }
  throw new EvidenceMismatch('prior_transaction_control_missing');
}

async function verifyPinnedExternalTopUpNote(rpc, accountId, headerNote) {
  requireEvidence(
    headerNote.noteId().toString() === VERIFIED_TOPUP_NOTE.id &&
      headerNote.inclusionProof()?.location()?.blockNum?.() === VERIFIED_TOPUP_NOTE.block &&
      headerNote.metadata().sender().toString() === VERIFIED_TOPUP_NOTE.sender &&
      VERIFIED_TOPUP_NOTE.sender !== accountId.toString(),
    'new_account_tagged_note'
  );
  const fetched = await rpc.getNotesById([NoteId.fromHex(VERIFIED_TOPUP_NOTE.id)]);
  const note = Array.isArray(fetched) && fetched.length === 1 ? fetched[0]?.note : undefined;
  if (!note) throw new EvidenceMismatch('new_account_tagged_note');
  const assets = note.assets().fungibleAssets();
  const storage = note.recipient().storage().items();
  requireEvidence(
    note.id().toString() === VERIFIED_TOPUP_NOTE.id &&
      note.metadata().sender().toString() === VERIFIED_TOPUP_NOTE.sender &&
      String(note.metadata().noteType()) === '1' &&
      note.recipient().script().root().toHex() === NoteScript.p2ide().root().toHex() &&
      note.assets().assets().length === 1 &&
      assets.length === 1 &&
      assets[0].faucetId().toString() === VERIFIED_TOPUP_NOTE.faucet &&
      assets[0].amount() === VERIFIED_TOPUP_NOTE.amount &&
      note.nullifier().toHex() === VERIFIED_TOPUP_NOTE.nullifier &&
      storage.length === 6 &&
      storage[2].asInt() === accountId.suffix().asInt() &&
      storage[3].asInt() === accountId.prefix().asInt() &&
      storage[4].asInt() === VERIFIED_TOPUP_NOTE.reclaimHeight &&
      storage[5].asInt() === VERIFIED_TOPUP_NOTE.timelockHeight,
    'new_account_tagged_note'
  );
}

async function assertNoTargetedNotes(rpc, accountId, fromBlock, toBlock, allowVerifiedTopUp = false) {
  let verifiedTopUpSeen = false;
  for (let first = fromBlock; first <= toBlock; first += 1024) {
    const last = Math.min(toBlock, first + 1023);
    const sync = await rpc.syncNotes(first, last, [NoteTag.withAccountTarget(accountId)]);
    requireEvidence(sync.blockTo() === last);
    for (const note of sync.notes()) {
      requireEvidence(allowVerifiedTopUp && !verifiedTopUpSeen, 'new_account_tagged_note');
      await verifyPinnedExternalTopUpNote(rpc, accountId, note);
      verifiedTopUpSeen = true;
    }
  }
}

function sameBlock(left, right) {
  return left.blockNum() === right.blockNum() && left.commitment().toHex() === right.commitment().toHex();
}

async function observeStableTip(rpc, guardian, nonce, tip) {
  const accountHex = nonce.accountId;
  const accountId = RpcAccountId.fromHex(accountHex);
  let previous = tip;
  let candidate = await rpc.getBlockHeaderByNumber();
  for (let attempt = 0; attempt < MAX_TIP_OBSERVATIONS; attempt++) {
    const previousBlock = previous.blockNum();
    const auditedBlock = candidate.blockNum();
    requireEvidence(Number.isSafeInteger(auditedBlock) && auditedBlock >= previousBlock, 'chain_tip_incompatible');
    const pinned = auditedBlock === previousBlock ? candidate : await rpc.getBlockHeaderByNumber(previousBlock);
    requireEvidence(sameBlock(previous, pinned), 'chain_tip_incompatible');
    if (auditedBlock === previousBlock + 1) {
      requireEvidence(candidate.prevBlockCommitment().toHex() === pinned.commitment().toHex(), 'chain_tip_incompatible');
    }
    await assertChainCommitment(rpc, accountId, auditedBlock, nonce.commitment);
    if (auditedBlock > previousBlock) {
      await assertTransactionHistory(rpc, accountHex, previousBlock + 1, auditedBlock);
      await assertNoTargetedNotes(rpc, accountId, previousBlock + 1, auditedBlock);
    }
    const stable = await guardian.getCanonicalNonce(accountHex);
    requireEvidence(
      stable.accountId === accountHex && stable.commitment === nonce.commitment && stable.nonce === nonce.nonce
    );
    await getEmptyQueue(guardian, accountHex, nonce.commitment);
    requireEvidence((await guardian.getDeltaProposals(accountHex)).length === 0, 'pending_guardian_proposal');

    const latest = await rpc.getBlockHeaderByNumber();
    if (sameBlock(candidate, latest)) return auditedBlock;
    requireEvidence(Number.isSafeInteger(latest.blockNum()) && latest.blockNum() > auditedBlock, 'chain_tip_incompatible');
    previous = candidate;
    candidate = latest;
  }
  throw new EvidenceMismatch('chain_tip_retry_exhausted');
}

async function main() {
  let stage = 'checkpoint';
  let sampledBlock;
  try {
    const state = readCheckpoint(await readFile(process.argv[2]));
    const accountId = Address.fromBech32(state.account).accountId();
    const accountHex = accountId.toString();
    requireEvidence(/^0x[0-9a-f]{30}$/.test(accountHex));

    stage = 'read-guard';
    const originalFetch = globalThis.fetch;
    globalThis.fetch = readOnlyFetch(originalFetch, accountHex);

    stage = 'signer';
    const hotPrivateKey = parsePrivateKeyPair(process.env.E2E_MAINNET_GUARDIAN_KEY_PAIR ?? '')?.hotPrivateKey;
    delete process.env.E2E_MAINNET_GUARDIAN_KEY_PAIR;
    requireEvidence(hotPrivateKey?.length === 64);
    const raw = Buffer.from(`01${hotPrivateKey}`, 'hex');
    let key;
    try {
      key = AuthSecretKey.deserialize(raw);
    } finally {
      raw.fill(0);
    }
    const signer = new EcdsaSigner(key);
    const guardian = new GuardianHttpClient(GUARDIAN);
    guardian.setSigner(signer);

    stage = 'guardian-state';
    const nonce = await guardian.getCanonicalNonce(accountHex);
    const stored = await guardian.getState(accountHex);
    requireEvidence(
      nonce.accountId === accountHex &&
        Number.isSafeInteger(nonce.nonce) &&
        nonce.nonce > 0 &&
        stored.accountId === accountHex &&
        stored.commitment === nonce.commitment &&
        /^0x[0-9a-f]{64}$/.test(stored.commitment)
    );
    const account = Account.deserialize(Buffer.from(stored.stateJson.data, 'base64'));
    requireEvidence(
      account.id().toString() === accountHex &&
        account.nonce().asInt() === BigInt(nonce.nonce) &&
        account.to_commitment().toHex() === nonce.commitment
    );

    stage = 'custody-balances';
    const vault = account.vault();
    for (const asset of [state.offer, state.request, state.native]) {
      requireEvidence(
        vault.getBalance(AccountId.fromHex(asset.hex)) === BigInt(asset.balance),
        'checkpoint_balance_differs'
      );
    }

    stage = 'guardian-history';
    const history = await guardian.getDeltaHistory(accountHex, { limit: 1 });
    const latest = history.entries[0];
    requireEvidence(
      history.entries.length === 1 &&
        latest.nonce === nonce.nonce &&
        latest.status === 'canonical' &&
        latest.newCommitment === nonce.commitment &&
        Array.isArray(latest.decodeWarnings) &&
        latest.decodeWarnings.length === 0 &&
        Number.isFinite(Date.parse(latest.timestamp)) &&
        Date.parse(latest.timestamp) < EARLIEST
    );

    stage = 'guardian-pending';
    const proposals = await guardian.getDeltaProposals(accountHex);
    requireEvidence(Array.isArray(proposals));
    requireEvidence(proposals.length === 0, 'pending_guardian_proposal');
    await getEmptyQueue(guardian, accountHex, nonce.commitment);

    stage = 'chain-account';
    await initReadTransport();
    const rpc = new RpcClient(new Endpoint(RPC));
    const rpcAccountId = RpcAccountId.fromHex(accountHex);
    const tip = await rpc.getBlockHeaderByNumber();
    const tipNumber = tip.blockNum();
    requireEvidence(
      Number.isSafeInteger(tipNumber) &&
        tipNumber > 1 &&
        Number.isSafeInteger(tip.timestamp()) &&
        tip.timestamp() > Math.floor(EARLIEST / 1000)
    );
    await assertChainCommitment(rpc, rpcAccountId, tipNumber, nonce.commitment);
    sampledBlock = tipNumber;

    stage = 'historical-chain-account';
    const anchor = await beforeAttempt(rpc, tipNumber);
    const historicalProof = await assertChainCommitment(rpc, rpcAccountId, anchor, nonce.commitment, true);
    if (!historicalProof) {
      stage = 'historical-transaction-control';
      await assertPriorTransactionControl(rpc, accountHex, anchor);
      stage = 'chain-transactions';
      await assertTransactionHistory(rpc, accountHex, anchor + 1, tipNumber);
    }

    stage = 'chain-targeted-notes';
    await assertNoTargetedNotes(rpc, rpcAccountId, anchor + 1, tipNumber, true);

    stage = 'stable-observation';
    const auditedBlock = await observeStableTip(rpc, guardian, nonce, tip);
    console.log(JSON.stringify({
      run: RUN,
      result: 'custody-observed-unchanged',
      auditedBlock,
      historicalEvidence: historicalProof ? 'account-commitment-proof' : 'node-transaction-index-with-prior-control',
      observedAt: new Date().toISOString()
    }));
  } catch (error) {
    const reason = error instanceof EvidenceMismatch ? error.message : undefined;
    console.log(JSON.stringify({ run: RUN, result: 'inconclusive', stage, reason, sampledBlock }));
    process.exitCode = 1;
  }
}

if (process.argv[2] === '--self-check') {
  const accountId = 'test-account';
  const address = path => new URL(path, GUARDIAN);
  for (const [url, method, expected] of [
    [address('/state?account_id=test-account'), 'GET', true],
    [address('/state/tail?account_id=test-account'), 'GET', true],
    [address('/state/tail?account_id=test-account'), 'POST', false],
    [address('/delta/history?account_id=test-account&limit=1'), 'GET', true],
    [address('/delta/history?account_id=test-account&limit=2'), 'GET', false],
    [address('/state?account_id=other-account'), 'GET', false],
    [address('/state?account_id=test-account&account_id=test-account'), 'GET', false],
    [address('/delta/proposal?account_id=test-account'), 'POST', false],
    [new URL('/miden.node.v1.NodeService/GetAccount', RPC), 'POST', true],
    [new URL('/miden.node.v1.NodeService/GetNotesById', RPC), 'POST', true],
    [new URL('/miden.node.v1.NodeService/GetNotesById', RPC), 'GET', false],
    [new URL('/miden.node.v1.NodeService/SyncNotes', RPC), 'POST', true],
    [new URL('/miden.node.v1.NodeService/SyncTransactions', RPC), 'POST', true],
    [new URL('/miden.node.v1.NodeService/SyncTransactions', RPC), 'GET', false],
    [new URL('/miden.node.v1.NodeService/SubmitProvenTransaction', RPC), 'POST', false],
    [new URL('/miden.node.v1.NodeService/GetAccount', 'https://example.com'), 'POST', false]
  ]) requireEvidence(allows(url, method, accountId) === expected);
  let calls = 0;
  const read = readOnlyFetch(async (_url, init) => {
    calls++;
    requireEvidence(init.redirect === 'error');
    return Response.redirect('https://example.com');
  }, accountId);
  await read(address('/state?account_id=test-account')).then(
    () => requireEvidence(false),
    () => requireEvidence(calls === 1)
  );
  await read(address('/delta/proposal?account_id=test-account'), { method: 'POST' }).then(
    () => requireEvidence(false),
    () => requireEvidence(calls === 1)
  );

  const example = '0x7b7b7b7a7b7b7b017b7b7b7b7b7b7b';
  requireEvidence(AccountId.fromHex(example).toString() === example);
  await initReadTransport();
  const controlWindows = [];
  await assertPriorTransactionControl({
    syncTransactions: async (first, last) => {
      controlWindows.push([first, last]);
      return last === CONTROL_BLOCKS ? [{ blockNum: () => last, accountId: () => ({ toString: () => example }) }] : [];
    }
  }, example, 2 * CONTROL_BLOCKS);
  requireEvidence(JSON.stringify(controlWindows) === JSON.stringify([
    [CONTROL_BLOCKS + 1, 2 * CONTROL_BLOCKS],
    [1, CONTROL_BLOCKS]
  ]));
  const header = (height, commitment = `block-${height}`) => ({
    blockNum: () => height,
    commitment: () => ({ toHex: () => commitment }),
    prevBlockCommitment: () => ({ toHex: () => `block-${height - 1}` }),
  });
  const auditNonce = { accountId: example, commitment: 'custody', nonce: 1 };
  const observationFailures = [];
  for (const [name, heads, changes, expected, suffixes, proofs, observations] of [
    ['new tip stays quiet', [100, 101, 101], {}, 101, ['tx:101-101', 'note:101-101'], [100, 101], 2],
    ['checks every contiguous range', [100, 102, 103, 103], {}, 103,
      ['tx:101-102', 'note:101-102', 'tx:103-103', 'note:103-103'], [100, 102, 103], 3],
    ['new transaction', [100, 101], { tx: true }, 'new_account_transaction', ['tx:101-101'], [100, 101], 1],
    ['new targeted note', [100, 101], { note: true }, 'new_account_tagged_note',
      ['tx:101-101', 'note:101-101'], [100, 101], 1],
    ['retry limit', [100, 101, 102, 103, 104, 105], {}, 'chain_tip_retry_exhausted',
      ['tx:101-101', 'note:101-101', 'tx:102-102', 'note:102-102', 'tx:103-103', 'note:103-103', 'tx:104-104', 'note:104-104'],
      [100, 101, 102, 103, 104], 5],
    ['same-height conflict', [100, 100], { reorg: true }, 'chain_tip_incompatible', [], [100], 1]
  ]) {
    const suffixReads = [];
    const proofReads = [];
    const guardianReads = [];
    const reader = {
      getBlockHeaderByNumber: async height => height === undefined
        ? header(heads.shift(), changes.reorg && heads.length === 0 ? 'conflicting-header' : undefined)
        : header(height),
      async getAccountProof(account, _storage, height) {
        requireEvidence(account.toString() === example);
        proofReads.push(height);
        return { blockNum: () => height, accountId: () => account, accountCommitment: () => ({ toHex: () => 'custody' }) };
      },
      async syncTransactions(first, last, [account]) {
        requireEvidence(account.toString() === example);
        suffixReads.push(`tx:${first}-${last}`);
        return changes.tx ? [{ accountId: () => account, blockNum: () => first }] : [];
      },
      async syncNotes(first, last) {
        suffixReads.push(`note:${first}-${last}`);
        return { blockTo: () => last, notes: () => changes.note ? [{}] : [] };
      },
    };
    const custody = {
      async getCanonicalNonce(account) {
        requireEvidence(account === example);
        guardianReads.push('nonce');
        return auditNonce;
      },
      async getStateTail(account) {
        requireEvidence(account === example);
        guardianReads.push('queue');
        return { queue: [], state: auditNonce };
      },
      async getDeltaProposals(account) {
        requireEvidence(account === example);
        guardianReads.push('proposals');
        return [];
      },
    };
    const actual = await observeStableTip(reader, custody, auditNonce, header(100)).catch(error => error.message);
    if (actual !== expected || heads.length !== 0 || suffixReads.join() !== suffixes.join() ||
        proofReads.join() !== proofs.join() || guardianReads.join() !== 'nonce,queue,proposals,'.repeat(observations).slice(0, -1)) {
      observationFailures.push(`${name}: wanted ${expected}, got ${actual}`);
    }
  }
  if (observationFailures.length) throw new Error(observationFailures.join('\n'));

  const selfAccount = RpcAccountId.fromHex(example);
  const p2ideRoot = NoteScript.p2ide().root().toHex();
  const p2idRoot = NoteScript.p2id().root().toHex();
  const topUpHeader = (overrides = {}) => ({
    noteId: () => ({ toString: () => overrides.id ?? VERIFIED_TOPUP_NOTE.id }),
    inclusionProof: () => ({ location: () => ({ blockNum: () => overrides.block ?? VERIFIED_TOPUP_NOTE.block }) }),
    metadata: () => ({ sender: () => ({ toString: () => overrides.sender ?? VERIFIED_TOPUP_NOTE.sender }) })
  });
  const topUpBody = (overrides = {}) => ({
    note: {
      id: () => ({ toString: () => overrides.id ?? VERIFIED_TOPUP_NOTE.id }),
      metadata: () => ({
        sender: () => ({ toString: () => overrides.sender ?? VERIFIED_TOPUP_NOTE.sender }),
        noteType: () => '1'
      }),
      recipient: () => ({
        script: () => ({ root: () => ({ toHex: () => overrides.scriptRoot ?? p2ideRoot }) }),
        storage: () => ({
          items: () => [
            { asInt: () => 0n },
            { asInt: () => 0n },
            { asInt: () => selfAccount.suffix().asInt() },
            { asInt: () => selfAccount.prefix().asInt() },
            { asInt: () => VERIFIED_TOPUP_NOTE.reclaimHeight },
            { asInt: () => VERIFIED_TOPUP_NOTE.timelockHeight }
          ]
        })
      }),
      assets: () => ({
        assets: () => [{}],
        fungibleAssets: () => [
          {
            faucetId: () => ({ toString: () => overrides.faucet ?? VERIFIED_TOPUP_NOTE.faucet }),
            amount: () => overrides.amount ?? VERIFIED_TOPUP_NOTE.amount
          }
        ]
      }),
      nullifier: () => ({ toHex: () => overrides.nullifier ?? VERIFIED_TOPUP_NOTE.nullifier })
    }
  });
  const noteRpc = {
    async syncNotes(first, last) {
      requireEvidence(first === 101 && last === 101);
      return { blockTo: () => last, notes: () => [topUpHeader()] };
    },
    async getNotesById() {
      return [topUpBody()];
    }
  };
  await assertNoTargetedNotes(noteRpc, selfAccount, 101, 101).then(
    () => requireEvidence(false),
    error => requireEvidence(error instanceof EvidenceMismatch && error.message === 'new_account_tagged_note')
  );
  await assertNoTargetedNotes(noteRpc, selfAccount, 101, 101, true);
  for (const [label, hdrOverride, bodyOverride] of [
    ['wrong id', { id: '0x00' }, {}],
    ['wrong sender', { sender: example }, { sender: example }],
    ['wrong script', {}, { scriptRoot: p2idRoot }],
    ['wrong amount', {}, { amount: VERIFIED_TOPUP_NOTE.amount + 1n }]
  ]) {
    await assertNoTargetedNotes(
      {
        async syncNotes(_first, last) {
          return { blockTo: () => last, notes: () => [topUpHeader(hdrOverride)] };
        },
        async getNotesById() {
          return [topUpBody(bodyOverride)];
        }
      },
      selfAccount,
      101,
      101,
      true
    ).then(
      () => { throw new Error(`expected top-up mismatch rejection for ${label}`); },
      error => requireEvidence(error instanceof EvidenceMismatch && error.message === 'new_account_tagged_note')
    );
  }
  await assertNoTargetedNotes(
    {
      async syncNotes(_first, last) {
        return { blockTo: () => last, notes: () => [topUpHeader(), topUpHeader()] };
      },
      async getNotesById() {
        return [topUpBody()];
      }
    },
    selfAccount,
    101,
    101,
    true
  ).then(
    () => requireEvidence(false),
    error => requireEvidence(error instanceof EvidenceMismatch && error.message === 'new_account_tagged_note')
  );

  const tx = { accountId: () => RpcAccountId.fromHex(example), blockNum: () => 101 };
  const invalidHistory = await Promise.allSettled([
    [[], true, 'prior_transaction_control_missing'],
    [[tx], false, 'new_account_transaction']
  ].map(async ([records, positiveControl, reason]) => {
    const historyRpc = { syncTransactions: async () => records };
    await assertTransactionHistory(historyRpc, example, 101, 101, positiveControl).then(
      () => { throw new Error(`expected history rejection: ${reason}`); },
      error => requireEvidence(error instanceof EvidenceMismatch && error.message === reason)
    );
  }));
  const failures = invalidHistory.flatMap(result => result.status === 'rejected' ? [result.reason.message] : []);
  if (failures.length) throw new Error(failures.join(', '));
  await assertTransactionHistory({ syncTransactions: async () => [tx] }, example, 101, 101, true);
  await assertTransactionHistory({ syncTransactions: async () => [] }, example, 102, 103);
  const unavailable = message => ({ getAccountProof: async () => { throw new Error(message); } });
  requireEvidence(!await assertChainCommitment(
    unavailable('failed to get account proof: grpc request failed for get_account: invalid request parameters (block pruned)'),
    RpcAccountId.fromHex(example), 101, '', true
  ));
  await assertChainCommitment(unavailable('invalid account proof'), RpcAccountId.fromHex(example), 101, '', true).then(
    () => requireEvidence(false),
    error => requireEvidence(error instanceof EvidenceMismatch && error.message === 'historical_chain_proof_unavailable')
  );

  const routes = [];
  const field = (tag, value) => Buffer.concat([Buffer.from([tag, Buffer.byteLength(value)]), Buffer.from(value)]);
  const limits = Buffer.concat([
    ['GetNotesById', 'note_id'],
    ['SyncNullifiers', 'nullifier_prefix'],
    ['SyncTransactions', 'account_id'],
    ['SyncNotes', 'note_tag'],
    ['GetAccount', 'vault_asset'],
  ].map(([endpoint, name]) => {
    const param = Buffer.concat([field(0x0a, name), Buffer.from([0x10, 1])]);
    return field(0x0a, Buffer.concat([field(0x0a, endpoint), field(0x12, field(0x0a, param))]));
  }));
  const frame = (type, payload) => {
    const header = Buffer.alloc(5);
    header[0] = type;
    header.writeUInt32BE(payload.length, 1);
    return Buffer.concat([header, payload]);
  };
  const grpcResponse = (...frames) => new Response(Buffer.concat(frames), {
    headers: { 'content-type': 'application/grpc-web+proto' }
  });
  let serveLimits = false;
  let servePrunedAccount = false;
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const url = new URL(request ? request.url : input);
    requireEvidence(url.origin === 'https://audit-transport.invalid');
    const rpcUrl = new URL(url.pathname, RPC);
    rpcUrl.search = url.search;
    requireEvidence(allows(rpcUrl, init?.method ?? request?.method, accountId));
    routes.push(url.pathname);
    if (serveLimits && url.pathname.endsWith('/GetLimits')) {
      return grpcResponse(frame(0, limits), frame(0x80, Buffer.from('grpc-status: 0\r\n')));
    }
    if (servePrunedAccount && url.pathname.endsWith('/GetAccount')) {
      return grpcResponse(frame(0x80, Buffer.from(
        'grpc-status: 3\r\ngrpc-message: block 101 has been pruned\r\ngrpc-status-details-bin: BQ==\r\n'
      )));
    }
    throw new Error('test transport');
  };
  const rpc = new RpcClient(new Endpoint('https://audit-transport.invalid'));
  for (const [run, route] of [
    [() => rpc.getBlockHeaderByNumber(), 'GetBlockHeaderByNumber'],
    [() => rpc.getAccountProof(RpcAccountId.fromHex(example), null, 1), 'GetAccount'],
    [() => rpc.syncNotes(1, 2, [new NoteTag(1)]), 'GetLimits']
  ]) {
    const before = routes.length;
    await run().then(
      () => requireEvidence(false),
      error => {
        if (routes.length === before || routes.slice(before).some(path => path !== `/miden.node.v1.NodeService/${route}`)) {
          throw new Error(`SDK read transport test failed for ${route}: ${String(error)}`);
        }
      }
    );
  }
  serveLimits = true;
  const before = routes.length;
  await rpc.syncTransactions(1, 2, [RpcAccountId.fromHex(example)]).then(
    () => requireEvidence(false),
    error => {
      const calls = routes.slice(before).map(path => path.split('/').at(-1));
      if (calls[0] !== 'GetLimits' || calls.length < 2 || calls.slice(1).some(call => call !== 'SyncTransactions')) {
        throw new Error(`SDK transaction read transport test failed: ${String(error)}`);
      }
    }
  );
  const beforeNotes = routes.length;
  await rpc.getNotesById([NoteId.fromHex(VERIFIED_TOPUP_NOTE.id)]).then(
    () => requireEvidence(false),
    error => {
      const calls = routes.slice(beforeNotes).map(path => path.split('/').at(-1));
      if (calls.length === 0 || !calls.includes('GetNotesById') || calls.some(call => call !== 'GetLimits' && call !== 'GetNotesById')) {
        throw new Error(`SDK notes read transport test failed: ${String(error)}`);
      }
    }
  );
  servePrunedAccount = true;
  requireEvidence(!await assertChainCommitment(rpc, RpcAccountId.fromHex(example), 101, '', true));
} else {
  await main();
}
