/* eslint-env node, es2021 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { before, test } from 'node:test';
import ts from 'typescript';

const sdkUrl = import.meta.resolve('@miden-sdk/miden-sdk');
const dataModule = source => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;

let digestMod;

before(async () => {
  const lazySdk = dataModule(`export * from ${JSON.stringify(sdkUrl)};`);
  const stubHelpers = dataModule(`export function u8ToB64(u8) { return Buffer.from(u8).toString('base64'); }`);
  const stubAccountHelpers = dataModule(
    `import { Address } from ${JSON.stringify(sdkUrl)}; export function accountIdStringToSdk(s) { return Address.fromBech32(s).accountId(); }`
  );
  const stubNormalize = dataModule(`export function normalizeMidenAddress(a) { return a; }`);

  const source = await readFile(new URL('../src/lib/miden/guardian-auth/digest.ts', import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    transformers: {
      before: [
        context => root =>
          ts.visitNode(root, function visit(node) {
            if (ts.isImportDeclaration(node)) {
              const spec = node.moduleSpecifier.text;
              const target =
                spec === '@miden-sdk/miden-sdk/lazy'
                  ? lazySdk
                  : spec === 'lib/shared/helpers'
                    ? stubHelpers
                    : spec === 'lib/miden/sdk/helpers'
                      ? stubAccountHelpers
                      : spec === 'lib/miden/sdk/normalize-miden-address'
                        ? stubNormalize
                        : null;
              if (target) {
                return context.factory.updateImportDeclaration(
                  node,
                  node.modifiers,
                  node.importClause,
                  context.factory.createStringLiteral(target),
                  node.attributes
                );
              }
            }
            return ts.visitEachChild(node, visit, context);
          })
      ]
    }
  });
  digestMod = await import(dataModule(compiled.outputText));
});

const SIGNER_COMMIT = '0x' + '11'.repeat(32);
const GUARDIAN_COMMIT = '0x' + '22'.repeat(32);
const SESSION_PUB = '0x02' + '33'.repeat(32);
const ACCOUNT_HEX = '0x' + '1'.repeat(30);

// Pinned reference vectors verified against @openzeppelin/miden-multisig-client@0.21.0 and @openzeppelin/guardian-client@0.20.0.
const VECTORS = {
  lookup: '0x0a5665724a61f609cb0094a9e2b2cde7d1fa04162edd3577ee664c3a8eb2c75a',
  sessionGrant: '0x9f795bacbc19c9823f0ea13952bf2bbe25af36defd8020a2faaa7b95c41f82b1',
  sessionRevokeAll: '0xb8563ec945725d30ad35b5395531cbe94457cd7a985dc9b44ba72ecb904108b1',
  accountDefault: '0x5af5c2d1fcd221786591669cd7886c23f05c63dd028a16f5e16039b3325b9b73',
  accountExec: '0x3c5de9b36d37fc04a344513d9a49672c51f3cc71d2aa2f91668d0e79e0243b31',
  accountCheck: '0x961d8a7c439e6f0d9125ee8359cd53cebd77440250a7e0f8851be5ad8de36d8a',
  accountLegacy: '0x7dd9b0a05b9d782c2b4ebd8e4b8ec7aad1d3c8cfd3ab1bc62fdbd4d9c4537d15'
};

test('matches pinned lookupAuthDigest vector', () => {
  const actual = digestMod.computeGuardianAuthDigest(
    {
      kind: 'lookup',
      guardianEndpoint: 'https://guardian-testnet.openzeppelin.com/',
      keyCommitmentHex: SIGNER_COMMIT,
      timestampMs: 1797500123456
    },
    'https://multisig.miden.xyz'
  );
  assert.equal(actual.wordHex, VECTORS.lookup);
});

test('matches pinned sessionGrantDigest vector (binding caller origin and Unix seconds)', () => {
  const actual = digestMod.computeGuardianAuthDigest(
    {
      kind: 'sessionGrant',
      guardianEndpoint: 'https://guardian-testnet.openzeppelin.com',
      guardianCommitment: GUARDIAN_COMMIT,
      signerCommitment: SIGNER_COMMIT,
      sessionPublicKey: SESSION_PUB,
      issuedAt: 1797500000,
      expiresAt: 1797528800,
      network: 'testnet'
    },
    'https://multisig.miden.xyz/dashboard'
  );
  assert.equal(actual.wordHex, VECTORS.sessionGrant);
});

test('matches pinned sessionRevokeAllDigest vector', () => {
  const actual = digestMod.computeGuardianAuthDigest(
    {
      kind: 'sessionRevokeAll',
      guardianEndpoint: 'https://guardian.openzeppelin.com',
      signerCommitment: SIGNER_COMMIT,
      timestampMs: 1797500999888
    },
    'https://multisig.miden.xyz'
  );
  assert.equal(actual.wordHex, VECTORS.sessionRevokeAll);
});

test('matches pinned AuthDigest.fromRequest and fromAccountIdWithTimestamp vectors', () => {
  const tsMs = 1797500555666;
  const samplePayload = { z: [1, { b: true, a: 'hello' }], a: 42 };

  assert.equal(
    digestMod.computeGuardianAuthDigest(
      {
        kind: 'accountRequest',
        guardianEndpoint: 'https://guardian-testnet.openzeppelin.com',
        accountId: ACCOUNT_HEX,
        timestampMs: tsMs,
        payload: samplePayload
      },
      'https://multisig.miden.xyz'
    ).wordHex,
    VECTORS.accountDefault
  );

  assert.equal(
    digestMod.computeGuardianAuthDigest(
      {
        kind: 'accountRequest',
        guardianEndpoint: 'https://guardian-testnet.openzeppelin.com',
        accountId: ACCOUNT_HEX,
        timestampMs: tsMs,
        operation: 'ExecuteDeltaProposal',
        payload: samplePayload
      },
      'https://multisig.miden.xyz'
    ).wordHex,
    VECTORS.accountExec
  );

  assert.equal(
    digestMod.computeGuardianAuthDigest(
      {
        kind: 'accountRequest',
        guardianEndpoint: 'https://guardian-testnet.openzeppelin.com',
        accountId: ACCOUNT_HEX,
        timestampMs: tsMs,
        operation: 'CheckDeltaProposal',
        payload: samplePayload
      },
      'https://multisig.miden.xyz'
    ).wordHex,
    VECTORS.accountCheck
  );

  assert.equal(
    digestMod.computeGuardianAuthDigest(
      {
        kind: 'accountRequest',
        guardianEndpoint: 'https://guardian-testnet.openzeppelin.com',
        accountId: ACCOUNT_HEX,
        timestampMs: tsMs,
        legacyAccountTimestampOnly: true
      },
      'https://multisig.miden.xyz'
    ).wordHex,
    VECTORS.accountLegacy
  );
});
