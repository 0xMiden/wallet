import { Account, AuthSecretKey, PublicKey } from '@miden-sdk/miden-sdk';
import { GuardianHttpClient, GuardianHttpError } from '@openzeppelin/guardian-client';
import { AccountInspector, createMultisigAccount, FalconSigner } from '@openzeppelin/miden-multisig-client';

const ENDPOINT = 'https://guardian-testnet.openzeppelin.com';
const ACK = '0x6b3e7eda3e144c8f58980385492da4cc1e474a691771704b8f99da441609990f';
const REVISION = '88a0f14f9f81';
const originalFetch = globalThis.fetch;
const report = { phase: 'startup', configureAttempts: 0, authenticatedStateReads: 0 };

class ProbeFailure extends Error {}

function requireCondition(condition, reason) {
  if (!condition) throw new ProbeFailure(reason);
}

const normalize = value => value.replace(/^0x/i, '').toLowerCase();
const sameCommitment = (left, right) => typeof left === 'string' && normalize(left) === normalize(right);

function requireAccountShape(account, signers) {
  requireCondition(account.isPrivate() && account.isNew() && account.nonce().asInt() === 0n, 'not-private-nonce-zero');
  requireCondition(account.vault().assets().length === 0, 'vault-not-empty');
  const policy = AccountInspector.fromAccount(account);
  requireCondition(policy.guardianScheme === 'ecdsa' && sameCommitment(policy.guardianCommitment, ACK), 'ack-mismatch');
  requireCondition(
    policy.threshold === 1 && policy.numSigners === 2 && policy.signers.length === 2,
    'wrong-threshold-or-signer-count'
  );
  requireCondition(
    policy.signers.every(
      (signer, index) => signer.scheme === 'falcon' && sameCommitment(signer.commitment, signers[index].commitment)
    ),
    'wrong-signer-set'
  );
}

let expected;
function requireFalconAuth(init, expectedPublicKey) {
  const headers = new Headers(init.headers);
  requireCondition(
    headers.get('x-pubkey') === expectedPublicKey && !headers.has('x-auth-format'),
    'not-wallet-falcon-auth'
  );
  requireCondition(/^(?:0x)?[a-f0-9]{3048}$/i.test(headers.get('x-signature') ?? ''), 'wrong-signature-format');
}

// The installed SDK may retry rejected replay requests. The network boundary enforces one POST.
globalThis.fetch = async (input, init) => {
  requireCondition(typeof input === 'string' && init, 'unexpected-sdk-fetch');
  const url = new URL(input);
  requireCondition(url.origin === ENDPOINT && !url.username && !url.password && !url.hash, 'unexpected-service');
  const route = `${init.method} ${url.pathname}${url.search}`;
  if (route === 'POST /configure') {
    requireCondition(expected && report.configureAttempts === 0, 'duplicate-or-unprepared-configure');
    requireFalconAuth(init, expected.hotPublicKey);
    const body = JSON.parse(init.body);
    requireCondition(
      body.account_id === expected.accountId &&
        body.initial_state.account_id === expected.accountId &&
        body.initial_state.data === expected.state &&
        JSON.stringify(body.auth) === JSON.stringify(expected.auth),
      'unexpected-registration-payload'
    );
    ++report.configureAttempts;
  } else if (expected && route === `GET /state?account_id=${expected.accountId}`) {
    requireCondition(report.status === 'accepted' && report.authenticatedStateReads === 0, 'unexpected-state-read');
    requireFalconAuth(init, expected.coldPublicKey);
    ++report.authenticatedStateReads;
  } else {
    requireCondition(route === 'GET /status' || route === 'GET /pubkey?scheme=ecdsa', 'unexpected-route');
  }
  return originalFetch(input, { ...init, redirect: 'error', signal: AbortSignal.timeout(15_000) });
};

try {
  const guardian = new GuardianHttpClient(ENDPOINT);
  const status = await guardian.getStatus();
  requireCondition(
    status.status === 'ok' &&
      status.environment === 'testnet' &&
      status.version === '0.20.0' &&
      status.gitCommit === REVISION,
    'unexpected-guardian-version-or-network'
  );
  report.guardian = { version: status.version, gitCommit: status.gitCommit, startedAt: status.startedAt };
  const key = await guardian.getPubkey('ecdsa');
  requireCondition(sameCommitment(key.commitment, ACK), 'unexpected-live-ack');
  requireCondition(/^0x[0-9a-f]{66}$/.test(key.pubkey), 'unexpected-ecdsa-public-key-encoding');
  const ecdsaKey = PublicKey.deserialize(Uint8Array.from([1, ...Buffer.from(normalize(key.pubkey), 'hex')]));
  requireCondition(sameCommitment(ecdsaKey.toCommitment().toHex(), ACK), 'live-public-key-does-not-match-ack');
  report.ecdsaAckPinned = true;

  report.phase = 'local-account-build';
  const hot = new FalconSigner(AuthSecretKey.rpoFalconWithRNG());
  const cold = new FalconSigner(AuthSecretKey.rpoFalconWithRNG());
  const signers = [hot, cold].map(signer => ({ commitment: signer.commitment, scheme: 'falcon' }));
  const { account } = await createMultisigAccount(
    { accounts: { insert: async () => {} } },
    {
      threshold: 1,
      signerCommitments: signers,
      guardianCommitment: ACK,
      guardianPublicKey: key.pubkey,
      signatureScheme: 'ecdsa',
      storageMode: 'private',
      procedureThresholds: [
        { procedure: 'update_guardian', threshold: 2 },
        { procedure: 'update_procedure_threshold', threshold: 2 }
      ]
    }
  );
  requireAccountShape(account, signers);
  const accountId = account.id().toString();
  const auth = { Miden: { cosigners: signers, guardian_scheme: 'ecdsa' } };
  const state = Buffer.from(account.serialize()).toString('base64');
  expected = { accountId, auth, state, hotPublicKey: hot.publicKey, coldPublicKey: cold.publicKey };
  report.initialState = {
    nonce: 0,
    vaultAssets: 0,
    isPrivate: true,
    walletSchemes: ['falcon', 'falcon'],
    ackScheme: 'ecdsa'
  };

  report.phase = 'configure';
  guardian.setSigner(hot);
  const configured = await guardian.configure({ accountId, auth, initialState: { data: state, accountId } });
  requireCondition(configured.success === true, 'guardian-did-not-confirm-registration');
  report.status = 'accepted';
  requireCondition(
    configured.ackCommitment === undefined || sameCommitment(configured.ackCommitment, ACK),
    'configure-returned-a-different-ack'
  );

  report.phase = 'falcon-state-read';
  const reader = new GuardianHttpClient(ENDPOINT);
  reader.setSigner(cold);
  const served = await reader.getState(accountId);
  requireCondition(sameCommitment(served.accountId, accountId), 'wrong-account-returned');
  requireCondition(sameCommitment(served.commitment, account.to_commitment().toHex()), 'wrong-commitment-returned');
  requireCondition(served.authScheme === undefined || served.authScheme === 'mixed', 'unexpected-auth-policy-returned');
  const decoded = Account.deserialize(Buffer.from(served.stateJson.data, 'base64'));
  requireCondition(
    sameCommitment(decoded.to_commitment().toHex(), account.to_commitment().toHex()),
    'returned-state-does-not-match'
  );
  requireAccountShape(decoded, signers);
  requireCondition(report.configureAttempts === 1 && report.authenticatedStateReads === 1, 'unexpected-request-count');
  console.log(JSON.stringify({ ...report, phase: 'complete', verdict: 'admitted-and-falcon-readable' }));
} catch (error) {
  const policyDenied =
    error instanceof GuardianHttpError &&
    report.phase === 'configure' &&
    error.status === 403 &&
    error.code === 'signature_scheme_not_allowed';
  const diagnostic =
    error instanceof ProbeFailure
      ? { reason: error.message }
      : error instanceof GuardianHttpError
        ? { httpStatus: error.status, ...(/^[a-z_]+$/.test(error.code ?? '') ? { code: error.code } : {}) }
        : { reason: 'unexpected-sdk-or-transport-error' };
  const policy = policyDenied
    ? {
        rejectedScheme: error.meta?.scheme === 'falcon' || error.meta?.scheme === 'ecdsa' ? error.meta.scheme : null,
        allowedSchemes: error.meta?.allowedSchemes?.filter(scheme => scheme === 'ecdsa' || scheme === 'falcon') ?? []
      }
    : {};
  console.error(
    JSON.stringify({ ...report, ...diagnostic, ...policy, verdict: policyDenied ? 'policy-refused' : 'inconclusive' })
  );
  process.exitCode = 1;
} finally {
  globalThis.fetch = originalFetch;
}
