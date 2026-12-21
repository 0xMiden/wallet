/* eslint-env node, es2021 */
// Runs `computeGuardianAuthDigest` on the SDK's browser WASM build, the one the wallet ships. Node resolves
// `@miden-sdk/miden-sdk` to the N-API build, where a call that takes an object by value leaves the JS handle usable;
// the wasm-bindgen glue destroys it, so only this build fails on a handle that is freed or reused after such a call.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { before, test } from 'node:test';
import ts from 'typescript';

const browserSdkUrl = import.meta.resolve('@miden-sdk/miden-sdk/lazy');
const dataModule = source => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;

let sdk;
let digestMod;

before(async () => {
  sdk = await import(browserSdkUrl);
  sdk.initSync({ module: await readFile(new URL('./assets/miden_client_web.wasm', browserSdkUrl)) });

  const stubHelpers = dataModule(`export function u8ToB64(u8) { return Buffer.from(u8).toString('base64'); }`);
  const stubConstants = dataModule(
    `import { NetworkId } from ${JSON.stringify(browserSdkUrl)}; export function getNetworkId() { return NetworkId.testnet(); }`
  );
  const stubFungibleSlot = dataModule(`export function selectFungibleAssetSlot() { return null; }`);

  const transpile = async (path, specMap) => {
    const sourceText = await readFile(new URL(path, import.meta.url), 'utf8');
    return dataModule(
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
      }).outputText
    );
  };

  const normalizeUrl = await transpile('../src/lib/miden/sdk/normalize-miden-address.ts', {});
  const wasmHandleUrl = await transpile('../src/lib/miden/sdk/wasm-handle.ts', {});
  const helpersUrl = await transpile('../src/lib/miden/sdk/helpers.ts', {
    '@miden-sdk/miden-sdk/lazy': browserSdkUrl,
    'lib/miden-chain/constants': stubConstants,
    './fungible-asset-slot': stubFungibleSlot,
    './normalize-miden-address': normalizeUrl,
    './wasm-handle': wasmHandleUrl
  });
  digestMod = await import(
    await transpile('../src/lib/miden/guardian-auth/digest.ts', {
      '@miden-sdk/miden-sdk/lazy': browserSdkUrl,
      'lib/shared/helpers': stubHelpers,
      'lib/miden/sdk/helpers': helpersUrl,
      'lib/miden/sdk/normalize-miden-address': normalizeUrl,
      'lib/miden/sdk/wasm-handle': wasmHandleUrl
    })
  );
});

const ORIGIN = 'https://multisig.miden.xyz';
const SIGNER_COMMIT = '0x' + '11'.repeat(32);
const GUARDIAN_COMMIT = '0x' + '22'.repeat(32);
const SESSION_PUB = '0x02' + '33'.repeat(32);
const ACCOUNT_HEX = '0x' + '1'.repeat(30);
const b64 = text => Buffer.from(text, 'utf8').toString('base64');

// The vectors test/guardian-auth-digest.node.test.mjs pins against @openzeppelin/miden-multisig-client.
const VECTORS = {
  lookup: '0x0a5665724a61f609cb0094a9e2b2cde7d1fa04162edd3577ee664c3a8eb2c75a',
  sessionGrant: '0x9f795bacbc19c9823f0ea13952bf2bbe25af36defd8020a2faaa7b95c41f82b1',
  sessionRevokeAll: '0xb8563ec945725d30ad35b5395531cbe94457cd7a985dc9b44ba72ecb904108b1',
  accountDefault: '0x5af5c2d1fcd221786591669cd7886c23f05c63dd028a16f5e16039b3325b9b73',
  accountLegacy: '0x7dd9b0a05b9d782c2b4ebd8e4b8ec7aad1d3c8cfd3ab1bc62fdbd4d9c4537d15'
};

test('control: this SDK build destroys a handle passed by value', () => {
  const felts = new sdk.FeltArray([new sdk.Felt(1n), new sdk.Felt(2n)]);
  sdk.Rpo256.hashElements(felts).free();
  assert.throws(() => felts.free(), /null pointer passed to rust/);
});

test('accountRequest with a payload: the request a dApp sent to Bread 1.19.6', () => {
  const payload = '{"account_id":"0xc4c9201df4904841170c0284346b13"}';
  assert.equal(Buffer.byteLength(payload), 49);
  const digest = '0x19772b8151dc18c9b8a25c5bcc0a64b9a4ae5ccaf69ab5181bd7096d4fc3f5de';

  const actual = digestMod.computeGuardianAuthDigest(
    {
      version: 1,
      kind: 'accountRequest',
      guardianEndpoint: 'https://guardian-testnet.openzeppelin.com',
      signerCommitment: '0x6a0337e1a883df83a8c5a71f34168fd522c1162c8b5353eb19b291e7bc6936e1',
      accountId: '0xc4c9201df4904841170c0284346b13',
      timestamp: 1797851249752,
      requestPayload: b64(payload),
      digest
    },
    ORIGIN
  );

  assert.equal(actual.wordHex, digest);
  assert.equal(Buffer.from(actual.wordBytesB64, 'base64').length, 32);
  assert.equal(Buffer.from(actual.requestPayloadBytes).toString('utf8'), payload);
});

test('accountRequest with a payload matches the pinned vector', () => {
  const actual = digestMod.computeGuardianAuthDigest(
    {
      version: 1,
      kind: 'accountRequest',
      guardianEndpoint: 'https://guardian-testnet.openzeppelin.com',
      signerCommitment: SIGNER_COMMIT,
      accountId: ACCOUNT_HEX,
      timestamp: 1797500555666,
      requestPayload: b64('{"a":42,"z":[1,{"a":"hello","b":true}]}'),
      digest: VECTORS.accountDefault
    },
    ORIGIN
  );
  assert.equal(actual.wordHex, VECTORS.accountDefault);
});

test('accountRequest without a payload matches the pinned vector, by hex and by Bech32 account id', () => {
  const operation = {
    kind: 'accountRequest',
    signerCommitment: SIGNER_COMMIT,
    accountId: ACCOUNT_HEX,
    timestamp: 1797500555666,
    digest: VECTORS.accountLegacy
  };
  assert.equal(digestMod.computeGuardianAuthDigest(operation, ORIGIN).wordHex, VECTORS.accountLegacy);

  const accountId = sdk.AccountId.fromHex(ACCOUNT_HEX);
  const address = sdk.Address.fromAccountId(accountId, 'BasicWallet');
  const bech32 = address.toBech32(sdk.NetworkId.testnet());
  address.free();
  accountId.free();
  assert.equal(
    digestMod.computeGuardianAuthDigest({ ...operation, accountId: bech32 }, ORIGIN).wordHex,
    VECTORS.accountLegacy
  );
});

test('lookup matches the pinned vector', () => {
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
    ORIGIN
  );
  assert.equal(actual.wordHex, VECTORS.lookup);
});

test('sessionGrant matches the pinned vector', () => {
  const actual = digestMod.computeGuardianAuthDigest(
    {
      version: 1,
      kind: 'sessionGrant',
      signerCommitment: SIGNER_COMMIT,
      grant: {
        guardianCommitment: GUARDIAN_COMMIT,
        signerCommitment: SIGNER_COMMIT,
        sessionPublicKey: SESSION_PUB,
        origin: ORIGIN,
        issuedAt: 1797500000,
        expiresAt: 1797528800,
        network: 'testnet'
      },
      digest: VECTORS.sessionGrant
    },
    `${ORIGIN}/dashboard`
  );
  assert.equal(actual.wordHex, VECTORS.sessionGrant);
});

test('sessionRevokeAll matches the pinned vector', () => {
  const actual = digestMod.computeGuardianAuthDigest(
    {
      kind: 'sessionRevokeAll',
      guardianEndpoint: 'https://guardian.openzeppelin.com',
      signerCommitment: SIGNER_COMMIT,
      timestampMs: 1797500999888,
      digest: VECTORS.sessionRevokeAll
    },
    ORIGIN
  );
  assert.equal(actual.wordHex, VECTORS.sessionRevokeAll);
});

test('a digest that differs from the reconstructed request is refused', () => {
  assert.throws(
    () =>
      digestMod.computeGuardianAuthDigest(
        {
          kind: 'accountRequest',
          signerCommitment: SIGNER_COMMIT,
          accountId: ACCOUNT_HEX,
          timestamp: 1797500555666,
          digest: '0x' + 'ff'.repeat(32)
        },
        ORIGIN
      ),
    /does not match the reconstructed request/
  );
});
