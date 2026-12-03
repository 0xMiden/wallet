import assert from 'node:assert/strict';
import { test } from 'node:test';

import { configureGuardianAccount, ecdsaCosigners } from '../src/lib/miden/guardian/configure.ts';

const detected = {
  numSigners: 2,
  signerCommitments: ['0x01', '0x02'],
  signers: [
    { commitment: '0x01', scheme: 'ecdsa' },
    { commitment: '0x02', scheme: 'ecdsa' }
  ],
  guardianScheme: 'ecdsa'
};

test('Bread accepts the ECDSA control and refuses a Falcon approver or Guardian ACK', () => {
  assert.deepEqual(ecdsaCosigners(detected), detected.signerCommitments);
  assert.throws(
    () => ecdsaCosigners({ ...detected, signers: [...detected.signers.slice(0, 1), { ...detected.signers[1], scheme: 'falcon' }] }),
    /signer set that is not all ECDSA/
  );
  assert.throws(() => ecdsaCosigners({ ...detected, guardianScheme: 'falcon' }), /guardian scheme reads falcon/);
});

test('Bread configures the original 0.20-compatible ECDSA registration policy', async () => {
  let body;
  const guardian = { configure: async input => { body = input; return { success: true }; } };
  await configureGuardianAccount(guardian, {
    accountIdHex: '0x01',
    stateBase64: 'AQ==',
    signerCommitments: detected.signerCommitments
  });
  assert.deepEqual(body.auth, { MidenEcdsa: { cosigner_commitments: detected.signerCommitments } });
});
