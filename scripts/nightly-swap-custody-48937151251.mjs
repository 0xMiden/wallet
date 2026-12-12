import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { Account, AccountId, Address, AuthSecretKey } from '@miden-sdk/miden-sdk';
import { AccountId as RpcAccountId, Endpoint, NoteTag, RpcClient, initSync } from '@miden-sdk/miden-sdk/lazy';
import { GuardianHttpClient } from '@openzeppelin/guardian-client';
import { EcdsaSigner } from '@openzeppelin/miden-multisig-client';

import { parsePrivateKeyPair } from '../src/lib/miden/guardian/private-key-pair.ts';

const GUARDIAN = 'https://guardian.cedar.internal.lambdaclass.com';
const RPC = 'https://rpc.mainnet.miden.io';
const RUN = '48937151251';
const EARLIEST = Date.parse('2026-12-12T05:39:30Z');
const CHECKPOINT_DIGEST = '67982ddfbe34a08e5ffaf46e33530efb9b3fc8d06d52148b74152d3ca0bc0775';
const CONTROL_BLOCKS = 32_768;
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
  '/miden.node.v1.NodeService/SyncNotes',
  '/miden.node.v1.NodeService/SyncTransactions'
]);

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

async function assertNoTargetedNotes(rpc, accountId, fromBlock, toBlock) {
  for (let first = fromBlock; first <= toBlock; first += 1024) {
    const last = Math.min(toBlock, first + 1023);
    const sync = await rpc.syncNotes(first, last, [NoteTag.withAccountTarget(accountId)]);
    requireEvidence(sync.blockTo() === last);
    requireEvidence(sync.notes().length === 0, 'new_account_tagged_note');
  }
}

function sameBlock(left, right) {
  return left.blockNum() === right.blockNum() && left.commitment().toHex() === right.commitment().toHex();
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
      await assertTransactionHistory(rpc, accountHex, Math.max(1, anchor - CONTROL_BLOCKS + 1), anchor, true);
      stage = 'chain-transactions';
      await assertTransactionHistory(rpc, accountHex, anchor + 1, tipNumber);
    }

    stage = 'chain-targeted-notes';
    await assertNoTargetedNotes(rpc, rpcAccountId, anchor + 1, tipNumber);

    stage = 'chain-latest-tip';
    const latestTip = await rpc.getBlockHeaderByNumber();
    const auditedBlock = latestTip.blockNum();
    requireEvidence(Number.isSafeInteger(auditedBlock) && auditedBlock >= tipNumber);
    const pinned = auditedBlock === tipNumber ? latestTip : await rpc.getBlockHeaderByNumber(tipNumber);
    requireEvidence(sameBlock(tip, pinned));
    await assertChainCommitment(rpc, rpcAccountId, auditedBlock, nonce.commitment);
    if (!historicalProof && auditedBlock > tipNumber) {
      stage = 'chain-transactions-suffix';
      await assertTransactionHistory(rpc, accountHex, tipNumber + 1, auditedBlock);
    }
    stage = 'chain-targeted-notes-suffix';
    await assertNoTargetedNotes(rpc, rpcAccountId, tipNumber + 1, auditedBlock);
    stage = 'stable-observation';
    const stable = await guardian.getCanonicalNonce(accountHex);
    requireEvidence(
      stable.accountId === accountHex && stable.commitment === nonce.commitment && stable.nonce === nonce.nonce
    );
    await getEmptyQueue(guardian, accountHex, nonce.commitment);
    requireEvidence((await guardian.getDeltaProposals(accountHex)).length === 0, 'pending_guardian_proposal');

    const finalTip = await rpc.getBlockHeaderByNumber();
    requireEvidence(sameBlock(latestTip, finalTip), 'chain_tip_changed');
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
  const noteRpc = {
    async syncNotes(first, last) {
      requireEvidence(first === 101 && last === 101);
      return { blockTo: () => last, notes: () => [{}] };
    }
  };
  await assertNoTargetedNotes(noteRpc, RpcAccountId.fromHex(example), 101, 101).then(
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
  servePrunedAccount = true;
  requireEvidence(!await assertChainCommitment(rpc, RpcAccountId.fromHex(example), 101, '', true));
} else {
  await main();
}
