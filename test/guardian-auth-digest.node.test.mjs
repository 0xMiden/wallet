/* eslint-env node, es2021 */
import {
  SESSION_GRANT_SCOPE,
  lookupAuthDigest,
  sessionGrantDigest,
  sessionRevokeAllDigest
} from '@openzeppelin/miden-multisig-client';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { before, test } from 'node:test';
import ts from 'typescript';

const sdkUrl = import.meta.resolve('@miden-sdk/miden-sdk');
const dataModule = source => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;

let digestMod;
let helpersMod;

before(async () => {
  const lazySdk = dataModule(`export * from ${JSON.stringify(sdkUrl)};`);
  const stubHelpers = dataModule(`export function u8ToB64(u8) { return Buffer.from(u8).toString('base64'); }`);
  const stubConstants = dataModule(
    `import { NetworkId } from ${JSON.stringify(sdkUrl)}; export function getNetworkId() { return NetworkId.testnet(); }`
  );
  const stubFungibleSlot = dataModule(`export function selectFungibleAssetSlot() { return null; }`);
  const normalizeSource = await readFile(
    new URL('../src/lib/miden/sdk/normalize-miden-address.ts', import.meta.url),
    'utf8'
  );
  const compiledNormalize = ts.transpileModule(normalizeSource, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
  });
  const normalizeModUrl = dataModule(compiledNormalize.outputText);

  const transpileWithMap = (sourceText, specMap) =>
    ts.transpileModule(sourceText, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      transformers: {
        before: [
          context => root =>
            ts.visitNode(root, function visit(node) {
              if (ts.isImportDeclaration(node)) {
                const target = specMap[node.moduleSpecifier.text];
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
    }).outputText;

  const wasmHandleSource = await readFile(new URL('../src/lib/miden/sdk/wasm-handle.ts', import.meta.url), 'utf8');
  const wasmHandleUrl = dataModule(transpileWithMap(wasmHandleSource, {}));

  const helpersSource = await readFile(new URL('../src/lib/miden/sdk/helpers.ts', import.meta.url), 'utf8');
  const helpersUrl = dataModule(
    transpileWithMap(helpersSource, {
      '@miden-sdk/miden-sdk/lazy': lazySdk,
      'lib/miden-chain/constants': stubConstants,
      './fungible-asset-slot': stubFungibleSlot,
      './normalize-miden-address': normalizeModUrl,
      './wasm-handle': wasmHandleUrl
    })
  );
  helpersMod = await import(helpersUrl);

  const source = await readFile(new URL('../src/lib/miden/guardian-auth/digest.ts', import.meta.url), 'utf8');
  digestMod = await import(
    dataModule(
      transpileWithMap(source, {
        '@miden-sdk/miden-sdk/lazy': lazySdk,
        'lib/shared/helpers': stubHelpers,
        'lib/miden/sdk/helpers': helpersUrl,
        'lib/miden/sdk/normalize-miden-address': normalizeModUrl,
        'lib/miden/sdk/wasm-handle': wasmHandleUrl
      })
    )
  );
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
      version: 1,
      kind: 'lookup',
      guardianEndpoint: 'https://guardian-testnet.openzeppelin.com/',
      signerCommitment: SIGNER_COMMIT,
      keyCommitment: SIGNER_COMMIT,
      timestampMs: 1797500123456,
      digest: VECTORS.lookup
    },
    'https://multisig.miden.xyz'
  );
  assert.equal(actual.wordHex, VECTORS.lookup);
});

test('matches pinned sessionGrantDigest vector (binding caller origin and Unix seconds)', () => {
  const actual = digestMod.computeGuardianAuthDigest(
    {
      version: 1,
      kind: 'sessionGrant',
      signerCommitment: SIGNER_COMMIT,
      grant: {
        guardianCommitment: GUARDIAN_COMMIT,
        signerCommitment: SIGNER_COMMIT,
        sessionPublicKey: SESSION_PUB,
        origin: 'https://multisig.miden.xyz',
        issuedAt: 1797500000,
        expiresAt: 1797528800,
        network: 'testnet'
      },
      digest: VECTORS.sessionGrant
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
      timestampMs: 1797500999888,
      digest: VECTORS.sessionRevokeAll
    },
    'https://multisig.miden.xyz'
  );
  assert.equal(actual.wordHex, VECTORS.sessionRevokeAll);
});

test('matches pinned AuthDigest.fromRequest and fromAccountIdWithTimestamp vectors and empty payload', async () => {
  const tsMs = 1797500555666;
  const canonicalJson = '{"a":42,"z":[1,{"a":"hello","b":true}]}';

  assert.equal(
    digestMod.computeGuardianAuthDigest(
      {
        version: 1,
        kind: 'accountRequest',
        guardianEndpoint: 'https://guardian-testnet.openzeppelin.com',
        signerCommitment: SIGNER_COMMIT,
        accountId: ACCOUNT_HEX,
        timestamp: tsMs,
        requestPayload: Buffer.from(canonicalJson, 'utf8').toString('base64'),
        digest: VECTORS.accountDefault
      },
      'https://multisig.miden.xyz'
    ).wordHex,
    VECTORS.accountDefault
  );

  assert.equal(
    digestMod.computeGuardianAuthDigest(
      {
        kind: 'accountRequest',
        signerCommitment: SIGNER_COMMIT,
        accountId: ACCOUNT_HEX,
        timestamp: tsMs,
        requestPayload: Buffer.from(`guardian.ExecuteDeltaProposal\0${canonicalJson}`, 'utf8').toString('base64'),
        digest: VECTORS.accountExec
      },
      'https://multisig.miden.xyz'
    ).wordHex,
    VECTORS.accountExec
  );

  assert.equal(
    digestMod.computeGuardianAuthDigest(
      {
        kind: 'accountRequest',
        signerCommitment: SIGNER_COMMIT,
        accountId: ACCOUNT_HEX,
        timestamp: tsMs,
        requestPayload: Buffer.from(`guardian.CheckDeltaProposal\0${canonicalJson}`, 'utf8').toString('base64'),
        digest: VECTORS.accountCheck
      },
      'https://multisig.miden.xyz'
    ).wordHex,
    VECTORS.accountCheck
  );

  assert.equal(
    digestMod.computeGuardianAuthDigest(
      {
        kind: 'accountRequest',
        signerCommitment: SIGNER_COMMIT,
        accountId: ACCOUNT_HEX,
        timestamp: tsMs,
        digest: VECTORS.accountLegacy
      },
      'https://multisig.miden.xyz'
    ).wordHex,
    VECTORS.accountLegacy
  );

  // Empty requestPayload (Uint8Array(0) -> '') hashes 7 felts [prefix, suffix, ts, 0, 0, 0, 0], distinct from 4-felt bodyless.
  const sdk = await import(sdkUrl);
  const parsedAccountId = sdk.AccountId.fromHex(ACCOUNT_HEX);
  const expectedEmpty = sdk.Rpo256.hashElements(
    new sdk.FeltArray([
      parsedAccountId.prefix(),
      parsedAccountId.suffix(),
      new sdk.Felt(digestMod.feltFromU64Reduced(BigInt(tsMs))),
      new sdk.Felt(0n),
      new sdk.Felt(0n),
      new sdk.Felt(0n),
      new sdk.Felt(0n)
    ])
  ).toHex();
  assert.notEqual(expectedEmpty, VECTORS.accountLegacy);
  assert.equal(
    digestMod.computeGuardianAuthDigest(
      {
        kind: 'accountRequest',
        signerCommitment: SIGNER_COMMIT,
        accountId: ACCOUNT_HEX,
        timestamp: tsMs,
        requestPayload: '',
        digest: expectedEmpty
      },
      'https://multisig.miden.xyz'
    ).wordHex,
    expectedEmpty
  );

  // Fail closed on client digest mismatch or spoofed grant origin.
  assert.throws(
    () =>
      digestMod.computeGuardianAuthDigest(
        {
          kind: 'accountRequest',
          signerCommitment: SIGNER_COMMIT,
          accountId: ACCOUNT_HEX,
          timestamp: tsMs,
          digest: '0x' + 'ff'.repeat(32)
        },
        'https://multisig.miden.xyz'
      ),
    /does not match/
  );
  assert.throws(
    () =>
      digestMod.computeGuardianAuthDigest(
        {
          kind: 'sessionGrant',
          signerCommitment: SIGNER_COMMIT,
          grant: {
            guardianCommitment: GUARDIAN_COMMIT,
            signerCommitment: SIGNER_COMMIT,
            sessionPublicKey: SESSION_PUB,
            origin: 'https://multisig.miden.xyz/ignored-path',
            issuedAt: 1797500000,
            expiresAt: 1797528800,
            network: 'testnet'
          }
        },
        'https://multisig.miden.xyz'
      ),
    /canonical origin/
  );
  assert.throws(
    () =>
      digestMod.computeGuardianAuthDigest(
        {
          kind: 'sessionGrant',
          signerCommitment: SIGNER_COMMIT,
          grant: {
            guardianCommitment: GUARDIAN_COMMIT,
            signerCommitment: SIGNER_COMMIT,
            sessionPublicKey: SESSION_PUB,
            origin: 'https://evil.example',
            issuedAt: 1797500000,
            expiresAt: 1797528800,
            network: 'testnet'
          }
        },
        'https://multisig.miden.xyz'
      ),
    /origin does not match/
  );
});

test('matches real SDK sameWalletAccountId and accountRequest digest across hex and Bech32', async () => {
  const sdk = await import(sdkUrl);
  const parsedAccountId = sdk.AccountId.fromHex(ACCOUNT_HEX);
  const bech32 = sdk.Address.fromAccountId(parsedAccountId, 'BasicWallet').toBech32(sdk.NetworkId.testnet());
  const composite = `${bech32}_qruqqypuyph`;

  assert.equal(helpersMod.sameWalletAccountId(composite, ACCOUNT_HEX), true);
  assert.equal(helpersMod.sameWalletAccountId(bech32.toUpperCase(), ACCOUNT_HEX.toUpperCase()), true);

  const payloadB64 = Buffer.from('{"a":42,"z":[1,{"a":"hello","b":true}]}', 'utf8').toString('base64');
  const fromBech32 = digestMod.computeGuardianAuthDigest(
    {
      kind: 'accountRequest',
      signerCommitment: SIGNER_COMMIT,
      accountId: composite,
      timestamp: 1797500555666,
      requestPayload: payloadB64
    },
    'https://multisig.miden.xyz'
  );
  assert.equal(fromBech32.wordHex, VECTORS.accountDefault);
});

test('matches live @openzeppelin/miden-multisig-client scope and digest helpers', () => {
  assert.equal(digestMod.SESSION_GRANT_SCOPE, SESSION_GRANT_SCOPE);

  const lookupWord = lookupAuthDigest(1797500123456, SIGNER_COMMIT);
  try {
    assert.equal(lookupWord.toHex(), VECTORS.lookup);
  } finally {
    lookupWord.free?.();
  }

  const grantWord = sessionGrantDigest({
    signerCommitment: SIGNER_COMMIT,
    sessionPublicKey: SESSION_PUB,
    origin: 'https://multisig.miden.xyz',
    issuedAt: 1797500000,
    expiresAt: 1797528800,
    guardianCommitment: GUARDIAN_COMMIT,
    network: 'testnet'
  });
  try {
    assert.equal(grantWord.toHex(), VECTORS.sessionGrant);
  } finally {
    grantWord.free?.();
  }

  const revokeWord = sessionRevokeAllDigest(SIGNER_COMMIT, 1797500999888);
  try {
    assert.equal(revokeWord.toHex(), VECTORS.sessionRevokeAll);
  } finally {
    revokeWord.free?.();
  }
});
