import { Account, AuthSecretKey, PublicKey } from '@miden-sdk/miden-sdk';
import { GuardianHttpClient, GuardianHttpError } from '@openzeppelin/guardian-client';
import { AccountInspector, createMultisigAccount, FalconSigner } from '@openzeppelin/miden-multisig-client';

// Wallet Config Testnet v19 candidate. OpenZeppelin is verified independently.
const OPERATORS = [
  ["gateway", "https://miden-guardian.dev.eu-north-3.gateway.fm"],
  ["lambda-class", "https://miden-guardian.lambdaclass.com"],
  ["kodax", "https://guardian-testnet.kodax.com"],
  ["para", "https://miden-guardian.beta.getpara.com"],
];
const originalFetch = globalThis.fetch;
const attempted = new Set();

class ProbeFailure extends Error {}

function requireCondition(condition, reason) {
  if (!condition) throw new ProbeFailure(reason);
}

const normalize = value => value.replace(/^0x/i, '').toLowerCase();
const sameCommitment = (left, right) => typeof left === 'string' && normalize(left) === normalize(right);

function requireAccountShape(account, signers, ack) {
  requireCondition(account.isPrivate() && account.isNew() && account.nonce().asInt() === 0n, 'not-private-nonce-zero');
  requireCondition(account.vault().assets().length === 0, 'vault-not-empty');
  const policy = AccountInspector.fromAccount(account);
  requireCondition(policy.guardianScheme === 'ecdsa' && sameCommitment(policy.guardianCommitment, ack), 'ack-mismatch');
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

function requireFalconAuth(init, expectedPublicKey) {
  const headers = new Headers(init.headers);
  requireCondition(
    headers.get('x-pubkey') === expectedPublicKey && !headers.has('x-auth-format'),
    'not-wallet-falcon-auth'
  );
  requireCondition(/^(?:0x)?[a-f0-9]{3048}$/i.test(headers.get('x-signature') ?? ''), 'wrong-signature-format');
}

async function probe(operator, endpoint) {
  const report = { operator, phase: 'startup', configureAttempts: 0, authenticatedStateReads: 0 };
  let expected;

  // The installed SDK may retry rejected replay requests. The network boundary enforces one POST.
  globalThis.fetch = async (input, init) => {
    requireCondition(typeof input === 'string' && init, 'unexpected-sdk-fetch');
    const url = new URL(input);
    requireCondition(url.origin === endpoint && !url.username && !url.password && !url.hash, 'unexpected-service');
    const route = `${init.method} ${url.pathname}${url.search}`;
    if (route === 'POST /configure') {
      requireCondition(expected && !attempted.has(endpoint), 'duplicate-or-unprepared-configure');
      requireFalconAuth(init, expected.hotPublicKey);
      const body = JSON.parse(init.body);
      requireCondition(
        body.account_id === expected.accountId &&
          body.initial_state.account_id === expected.accountId &&
          body.initial_state.data === expected.state &&
          JSON.stringify(body.auth) === JSON.stringify(expected.auth),
        'unexpected-registration-payload'
      );
      attempted.add(endpoint);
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
    const guardian = new GuardianHttpClient(endpoint);
    const status = await guardian.getStatus();
    requireCondition(
      status.status === 'ok' && status.environment === 'testnet' && status.version === '0.19.1',
      'unexpected-guardian-version-or-network'
    );
    report.guardianVersion = status.version;
    const key = await guardian.getPubkey('ecdsa');
    requireCondition(/^0x[0-9a-f]{64}$/i.test(key.commitment), 'unexpected-ecdsa-ack-encoding');
    const ack = key.commitment;
    requireCondition(/^0x[0-9a-f]{66}$/.test(key.pubkey), 'unexpected-ecdsa-public-key-encoding');
    const ecdsaKey = PublicKey.deserialize(Uint8Array.from([1, ...Buffer.from(normalize(key.pubkey), 'hex')]));
    requireCondition(sameCommitment(ecdsaKey.toCommitment().toHex(), ack), 'live-public-key-does-not-match-ack');
    report.ecdsaAckVerified = true;

    report.phase = 'local-account-build';
    const hot = new FalconSigner(AuthSecretKey.rpoFalconWithRNG());
    const cold = new FalconSigner(AuthSecretKey.rpoFalconWithRNG());
    const signers = [hot, cold].map(signer => ({ commitment: signer.commitment, scheme: 'falcon' }));
    const { account } = await createMultisigAccount(
      { accounts: { insert: async () => {} } },
      {
        threshold: 1,
        signerCommitments: signers,
        guardianCommitment: ack,
        guardianPublicKey: key.pubkey,
        signatureScheme: 'ecdsa',
        storageMode: 'private',
        procedureThresholds: [
          { procedure: 'update_guardian', threshold: 2 },
          { procedure: 'update_procedure_threshold', threshold: 2 }
        ]
      }
    );
    requireAccountShape(account, signers, ack);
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
      configured.ackCommitment === undefined || sameCommitment(configured.ackCommitment, ack),
      'configure-returned-a-different-ack'
    );

    report.phase = 'falcon-state-read';
    const reader = new GuardianHttpClient(endpoint);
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
    requireAccountShape(decoded, signers, ack);
    requireCondition(report.configureAttempts === 1 && report.authenticatedStateReads === 1, 'unexpected-request-count');
    return { ...report, phase: 'complete', ackCommitment: ack.toLowerCase(), verdict: 'admitted-and-falcon-readable' };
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
    return { ...report, ...diagnostic, ...policy, verdict: policyDenied ? 'policy-refused' : 'inconclusive' };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

requireCondition(new Set(OPERATORS.map(([, endpoint]) => endpoint)).size === 4, 'wrong-operator-count');
for (const [operator, endpoint] of OPERATORS) {
  const result = await probe(operator, endpoint);
  console.log(JSON.stringify(result));
  if (result.verdict === 'inconclusive') process.exitCode = 1;
}
