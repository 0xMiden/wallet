import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test, { before } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const bundlePath = join(root, 'node_modules', '.cache', 'ci-funds', 'snapshot.test.bundle.mjs');
/** @type {typeof import('./snapshot.mjs')} */
let snapshot;

before(async () => {
  mkdirSync(dirname(bundlePath), { recursive: true });
  await build({
    entryPoints: [join(root, 'scripts', 'ci-funds', 'snapshot.mjs')],
    outfile: bundlePath,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    logLevel: 'warning',
    plugins: [
      {
        name: 'external-packages-but-hd-key',
        setup(builder) {
          builder.onResolve({ filter: /^[^./]/ }, args =>
            args.path === '@miden/hd-key' ? undefined : { path: args.path, external: true }
          );
        }
      }
    ]
  });
  snapshot = await import(pathToFileURL(bundlePath).href);
});

test('evmAddressFromKey derives checksummed address and redacts invalid keys', () => {
  const address = snapshot.evmAddressFromKey(
    '0x0000000000000000000000000000000000000000000000000000000000000001',
    'TEST_EVM_KEY'
  );
  assert.equal(address, '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf');

  const secret = '0x0000000000000000000000000000000000000000000000000000000000000000';
  assert.throws(
    () => snapshot.evmAddressFromKey(secret, 'TEST_EVM_KEY'),
    error => {
      assert.match(error.message, /^TEST_EVM_KEY:/);
      assert.equal(error.message.includes('0000000000000000'), false);
      return true;
    }
  );
});

test('splitKeyPair rejects malformed payloads without exposing secrets', () => {
  const secretHot = 'deadbeefdeadbeefdeadbeefdeadbeef';
  assert.throws(
    () => snapshot.splitKeyPair(secretHot, 'E2E_MAINNET_GUARDIAN_KEY_PAIR'),
    error => {
      assert.match(error.message, /^E2E_MAINNET_GUARDIAN_KEY_PAIR:/);
      assert.equal(error.message.includes(secretHot), false);
      return true;
    }
  );
  assert.deepEqual(snapshot.splitKeyPair('abc:def', 'PAIR'), { hot: 'abc', evm: 'def' });
});

test('accountIdFromText accepts hex, bech32, and routing-suffixed bech32', () => {
  const hex = '0x916e2fe7d4345ed10a9976cf32bb5f';
  const fromHex = snapshot.accountIdFromText(hex);
  const fromSuffixed = snapshot.accountIdFromText('mm1azgkutl86s69a5g2n9mv7v4mtupqhmxn_qr7qqq9wr6w');
  const fromBare = snapshot.accountIdFromText('mm1azgkutl86s69a5g2n9mv7v4mtupqhmxn');
  assert.equal(fromHex.toString(), hex);
  assert.equal(fromSuffixed.toString(), hex);
  assert.equal(fromBare.toString(), hex);
});

test('takeSnapshot redacts invalid mnemonic and EVM key secrets in inventory errors', async () => {
  const fakeSeed = 'not a valid mnemonic secret words one two three four five six';
  const fakeKey = 'badsecretkey12345';
  const result = await snapshot.takeSnapshot(
    {
      E2E_MAINNET_PLAIN_SEED: fakeSeed,
      USDCX_LIVE_EVM_PRIVATE_KEY: fakeKey
    },
    'inventory'
  );
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(fakeSeed), false);
  assert.equal(serialized.includes(fakeKey), false);
  assert.equal(result.accounts.length, 2);
  assert.ok(result.accounts.every(account => account.errors.length === 1));
});

test('takeSnapshot start phase rejects unknown source ids', async () => {
  await assert.rejects(
    () => snapshot.takeSnapshot({ CI_FUNDS_SOURCES: 'nonexistent-source' }, 'start'),
    /unknown CI funds sources: nonexistent-source/
  );
});
