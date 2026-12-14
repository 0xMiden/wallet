import { FaucetType, MidenClient } from '@miden-sdk/miden-sdk';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

import { buildSiteData } from './build-data.mjs';
import { parseRunnerArgs, spawnWithTimeout } from './run.mjs';
import * as snapshot from './snapshot.mjs';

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

test('loadHdKey lazily bundles @miden/hd-key and derives deterministic seeds', async () => {
  const hdKey = await snapshot.loadHdKey();
  const phrase = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
  assert.equal(hdKey.validateMnemonic(phrase), true);
  assert.equal(hdKey.validateMnemonic('not a valid mnemonic'), false);
  const master = hdKey.mnemonicToSeed(phrase);
  try {
    const derived = hdKey.deriveMidenAccountSeed(master, {
      keyDerivation: 'v1',
      walletTypeIndex: 0,
      authSchemeIndex: 1,
      accountIndex: 0
    });
    assert.ok(derived instanceof Uint8Array && derived.length === 32);
    derived.fill(0);
  } finally {
    master.fill(0);
  }
});

test('withTimeout aborts in-flight work via AbortSignal on deadline', async () => {
  let aborted = false;
  await assert.rejects(
    () =>
      snapshot.withTimeout(
        signal =>
          new Promise((_, reject) => {
            signal.addEventListener('abort', () => {
              aborted = true;
              reject(signal.reason);
            });
          }),
        'rpc probe',
        20
      ),
    /rpc probe: no answer in 0\.02 s/
  );
  assert.equal(aborted, true);

  const ok = await snapshot.withTimeout(
    async signal => {
      assert.equal(signal.aborted, false);
      return 42;
    },
    'fast probe',
    500
  );
  assert.equal(ok, 42);
});

test('run.mjs parses runner timeout and kills hung child processes cleanly', async () => {
  assert.deepEqual(parseRunnerArgs(['--timeout-ms', '480000', '--phase', 'start', '--out', '/tmp/out.json']), {
    timeoutMs: 480000,
    forwardArgs: ['--phase', 'start', '--out', '/tmp/out.json']
  });
  assert.deepEqual(parseRunnerArgs(['--timeout-ms=5000', '--phase', 'end']), {
    timeoutMs: 5000,
    forwardArgs: ['--phase', 'end']
  });
  assert.throws(() => parseRunnerArgs(['--timeout-ms', '0']), /positive/);

  const timedOut = await spawnWithTimeout({
    args: ['-e', 'setTimeout(() => {}, 10000)'],
    timeoutMs: 50,
    graceMs: 50
  });
  assert.deepEqual(timedOut, { status: 124, timedOut: true });

  const fast = await spawnWithTimeout({
    args: ['-e', 'process.exit(0)'],
    timeoutMs: 5000
  });
  assert.deepEqual(fast, { status: 0, timedOut: false });
});

test('midenVaultBalances records faucet metadata errors and evicts transient RPC failures from cache', async () => {
  const mock = await MidenClient.createMock();
  try {
    const faucet = await mock.accounts.create({
      type: FaucetType.FungibleFaucet,
      symbol: 'TST',
      decimals: 6,
      maxSupply: 1000000n,
      storage: 'public',
      auth: 'ecdsa'
    });
    const faucetId = faucet.id();
    const hex = faucetId.toString();
    const accountStub = {
      vault: () => ({
        fungibleAssets: () => [{ faucetId: () => faucetId, amount: () => 500n }]
      })
    };
    let attempt = 0;
    const rpc = {
      async getAccountDetails() {
        attempt += 1;
        if (attempt === 1) throw new Error('faucet rpc offline');
        if (attempt === 2) return { account: () => undefined };
        return { account: () => faucet };
      }
    };

    const errors1 = [];
    const bal1 = await snapshot.midenVaultBalances(accountStub, 'testnet', errors1, rpc);
    assert.equal(errors1.length, 1);
    assert.match(errors1[0], new RegExp(`^faucet ${hex}: faucet rpc offline`));
    assert.equal(bal1[0].symbol, hex);
    assert.equal(bal1[0].decimals, null);
    assert.equal(bal1[0].amount, '500');

    const errors2 = [];
    const bal2 = await snapshot.midenVaultBalances(accountStub, 'testnet', errors2, rpc);
    assert.equal(errors2.length, 1);
    assert.match(errors2[0], new RegExp(`^faucet ${hex}: the node returned no faucet account state`));
    assert.equal(bal2[0].decimals, null);

    const errors3 = [];
    const bal3 = await snapshot.midenVaultBalances(accountStub, 'testnet', errors3, rpc);
    assert.deepEqual(errors3, []);
    assert.equal(bal3[0].symbol, 'TST');
    assert.equal(bal3[0].decimals, 6);
    assert.equal(bal3[0].amount, '500');

    const accountId = snapshot.accountIdFromText('0x916e2fe7d4345ed10a9976cf32bb5f');
    const pubErrors = [];
    const pubBalances = await snapshot.publicMidenBalances(accountId, 'testnet', pubErrors, {
      async getAccountDetails(id) {
        if (id.toString() === accountId.toString()) {
          return { isPrivate: () => false, account: () => accountStub };
        }
        throw new Error('pub faucet down');
      }
    });
    assert.equal(pubBalances[0].symbol, 'TST');
    assert.deepEqual(pubErrors, []);

    const missErrors = [];
    const missingRpc = {
      async getAccountDetails(id) {
        if (id.toString() === accountId.toString()) {
          return { isPrivate: () => false, account: () => accountStub };
        }
        throw new Error('faucet still down');
      }
    };
    const faucet2 = await mock.accounts.create({
      type: FaucetType.FungibleFaucet,
      symbol: 'ERR',
      decimals: 6,
      maxSupply: 1000000n,
      storage: 'public',
      auth: 'ecdsa'
    });
    const otherFaucetId = faucet2.id();
    const missAccountStub = {
      vault: () => ({
        fungibleAssets: () => [{ faucetId: () => otherFaucetId, amount: () => 10n }]
      })
    };
    const missBalances = await snapshot.publicMidenBalances(accountId, 'testnet', missErrors, {
      async getAccountDetails(id) {
        if (id.toString() === accountId.toString()) {
          return { isPrivate: () => false, account: () => missAccountStub };
        }
        return missingRpc.getAccountDetails(id);
      }
    });
    assert.equal(missBalances[0].decimals, null);
    assert.equal(missErrors.length, 1);
    assert.match(missErrors[0], /faucet still down/);
  } finally {
    mock.terminate();
  }
});

test('guardianAccount verifies state commitments against chain tip and fails closed on stale or proof errors', async () => {
  const mock = await MidenClient.createMock();
  try {
    const wallet = await mock.accounts.create({ storage: 'private', auth: 'ecdsa' });
    const walletBase64 = Buffer.from(wallet.serialize()).toString('base64');
    const walletCommitment = wallet.to_commitment().toHex();
    const accountId = wallet.id();
    const accountIdHex = accountId.toString();
    const otherTipHex = `0x${'ab'.repeat(32)}`;
    assert.notEqual(walletCommitment.toLowerCase(), otherTipHex);

    const hotKey = `0x${'01'.repeat(32)}`;
    const makeClientMap = handlers => endpoint => {
      const host = new URL(endpoint).host;
      return {
        setSigner() {},
        async lookupAccountByKeyCommitment() {
          return handlers[host].lookup();
        },
        async getState(id) {
          return handlers[host].getState(id);
        }
      };
    };

    const makeFakeAccount = (tag, nonceValue, commitmentHex, freedTags) => ({
      id: () => accountId,
      nonce: () => ({ asInt: () => nonceValue }),
      to_commitment: () => ({ toHex: () => commitmentHex }),
      free() {
        freedTags.push(tag);
      }
    });

    // 1. Real Account.deserialize path: active operator outage + superseded former operator fails closed.
    const staleErrors = [];
    await assert.rejects(
      () =>
        snapshot.guardianAccount(hotKey, 'TEST_GUARDIAN_KEY_PAIR', 'testnet', staleErrors, {
          endpoints: ['https://active.example', 'https://former.example'],
          createGuardianClient: makeClientMap({
            'active.example': {
              lookup() {
                throw new Error('operator offline');
              }
            },
            'former.example': {
              lookup: () => ({ accounts: [{ accountId: accountIdHex }] }),
              getState: () => ({ stateJson: { data: walletBase64 } })
            }
          }),
          rpcClient: {
            async getAccountProof() {
              return { accountCommitment: () => ({ toHex: () => otherTipHex }) };
            }
          }
        }),
      /no Guardian operator holds the current on-chain account state/
    );
    assert.ok(staleErrors.some(line => line.includes('active.example: operator offline')));

    // 2. Tip-matching lower-nonce operator beats stale higher-nonce operator, caches tip, and frees rejected handle.
    let proofCalls = 0;
    const mixedErrors = [];
    const mixedFreed = [];
    const currentTipHex = `0x${'cd'.repeat(32)}`;
    const staleHighHex = `0x${'ef'.repeat(32)}`;
    const bestMatch = await snapshot.guardianAccount(hotKey, 'TEST_GUARDIAN_KEY_PAIR', 'testnet', mixedErrors, {
      endpoints: ['https://stale-high.example', 'https://current.example'],
      createGuardianClient: makeClientMap({
        'stale-high.example': {
          lookup: () => ({ accounts: [{ accountId: accountIdHex }] }),
          getState: () => ({ stateJson: { data: Buffer.from('stale').toString('base64') } })
        },
        'current.example': {
          lookup: () => ({ accounts: [{ accountId: accountIdHex }] }),
          getState: () => ({ stateJson: { data: Buffer.from('current').toString('base64') } })
        }
      }),
      deserializeAccount: bytes => {
        const tag = Buffer.from(bytes).toString('utf8');
        return tag === 'stale'
          ? makeFakeAccount('stale', 2n, staleHighHex, mixedFreed)
          : makeFakeAccount('current', 1n, currentTipHex, mixedFreed);
      },
      rpcClient: {
        async getAccountProof() {
          proofCalls += 1;
          return { accountCommitment: () => ({ toHex: () => currentTipHex.toUpperCase() }) };
        }
      }
    });
    assert.equal(bestMatch.endpoint, 'current.example');
    assert.equal(bestMatch.nonce, 1n);
    assert.equal(bestMatch.account.to_commitment().toHex(), currentTipHex);
    assert.equal(proofCalls, 1);
    assert.deepEqual(mixedFreed, ['stale']);
    assert.deepEqual(mixedErrors, []);

    // 3. Undeployed all-zero chain commitment allows highest nonce to win and frees replaced candidate handle.
    const undeployedErrors = [];
    const undeployedFreed = [];
    const zeroTip = `0x${'00'.repeat(32)}`;
    const undeployedBest = await snapshot.guardianAccount(
      hotKey,
      'TEST_GUARDIAN_KEY_PAIR',
      'testnet',
      undeployedErrors,
      {
        endpoints: ['https://op1.example', 'https://op2.example'],
        createGuardianClient: makeClientMap({
          'op1.example': {
            lookup: () => ({ accounts: [{ accountId: accountIdHex }] }),
            getState: () => ({ stateJson: { data: Buffer.from('n1').toString('base64') } })
          },
          'op2.example': {
            lookup: () => ({ accounts: [{ accountId: accountIdHex }] }),
            getState: () => ({ stateJson: { data: Buffer.from('n2').toString('base64') } })
          }
        }),
        deserializeAccount: bytes => {
          const tag = Buffer.from(bytes).toString('utf8');
          return tag === 'n1'
            ? makeFakeAccount('n1', 1n, staleHighHex, undeployedFreed)
            : makeFakeAccount('n2', 2n, currentTipHex, undeployedFreed);
        },
        rpcClient: {
          async getAccountProof() {
            return { accountCommitment: () => ({ toHex: () => zeroTip }) };
          }
        }
      }
    );
    assert.equal(undeployedBest.endpoint, 'op2.example');
    assert.equal(undeployedBest.nonce, 2n);
    assert.deepEqual(undeployedFreed, ['n1']);

    // 4. getAccountProof failure fails closed rather than accepting unverified operator state, and frees candidate.
    const rpcFailErrors = [];
    const rpcFailFreed = [];
    await assert.rejects(
      () =>
        snapshot.guardianAccount(hotKey, 'TEST_GUARDIAN_KEY_PAIR', 'testnet', rpcFailErrors, {
          endpoints: ['https://op1.example'],
          createGuardianClient: makeClientMap({
            'op1.example': {
              lookup: () => ({ accounts: [{ accountId: accountIdHex }] }),
              getState: () => ({ stateJson: { data: Buffer.from('unverified').toString('base64') } })
            }
          }),
          deserializeAccount: () => makeFakeAccount('unverified', 5n, currentTipHex, rpcFailFreed),
          rpcClient: {
            async getAccountProof() {
              throw new Error('proof rpc unavailable');
            }
          }
        }),
      /no Guardian operator holds the current on-chain account state/
    );
    assert.ok(rpcFailErrors.some(line => line.includes('proof rpc unavailable')));
    assert.deepEqual(rpcFailFreed, ['unverified']);
  } finally {
    mock.terminate();
  }
});

test('takeSnapshot start phase validates CI_FUNDS_CHAINS before reading published addresses', async () => {
  let addressReads = 0;
  const server = createServer((_req, res) => {
    addressReads += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ inventory: { accounts: [] } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const addressesUrl = `http://127.0.0.1:${port}/data.json`;

    const invalidCases = [
      { sources: 'testnet-usdcx-harness-evm', chains: 'abc' },
      { sources: 'testnet-usdcx-harness-evm', chains: '1.5' },
      { sources: 'testnet-usdcx-harness-evm', chains: '0' },
      { sources: 'testnet-usdcx-harness-evm', chains: '-1' },
      { sources: 'testnet-usdcx-harness-evm', chains: '0x1' },
      { sources: 'testnet-usdcx-harness-evm', chains: '9007199254740992' },
      { sources: 'testnet-usdcx-harness-evm', chains: '999999' },
      { sources: 'testnet-usdcx-harness-evm', chains: '1' },
      { sources: 'testnet-usdcx-live-evm,mainnet-evm', chains: '5042002' },
      { sources: 'testnet-usdcx-relayer', chains: '5042002' }
    ];

    for (const { sources, chains } of invalidCases) {
      await assert.rejects(
        () =>
          snapshot.takeSnapshot(
            { CI_FUNDS_SOURCES: sources, CI_FUNDS_CHAINS: chains, CI_FUNDS_ADDRESSES_URL: addressesUrl },
            'start'
          ),
        /CI_FUNDS_CHAINS/,
        `expected SafeError naming CI_FUNDS_CHAINS for sources=${sources} chains=${chains}`
      );
    }
    assert.equal(addressReads, 0);

    const validSingle = await snapshot.takeSnapshot(
      {
        CI_FUNDS_SOURCES: 'testnet-usdcx-live-evm,testnet-usdcx-relayer',
        CI_FUNDS_CHAINS: '5042002',
        CI_FUNDS_ADDRESSES_URL: addressesUrl
      },
      'start'
    );
    assert.equal(validSingle.accounts.length, 2);

    const validMixed = await snapshot.takeSnapshot(
      {
        CI_FUNDS_SOURCES: 'testnet-usdcx-live-evm,mainnet-evm',
        CI_FUNDS_CHAINS: '5042002, 1',
        CI_FUNDS_ADDRESSES_URL: addressesUrl
      },
      'start'
    );
    assert.equal(validMixed.accounts.length, 2);

    const validEmpty = await snapshot.takeSnapshot(
      {
        CI_FUNDS_SOURCES: 'testnet-usdcx-relayer',
        CI_FUNDS_CHAINS: '   ',
        CI_FUNDS_ADDRESSES_URL: addressesUrl
      },
      'start'
    );
    assert.equal(validEmpty.accounts.length, 1);
    assert.equal(addressReads, 3);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('guardianAccount buffers non-fatal operator and proof probe errors so empty vaults update cleanly', async () => {
  const mock = await MidenClient.createMock();
  try {
    const liveWallet = await mock.accounts.create({ storage: 'private', auth: 'ecdsa' });
    const proofFailWallet = await mock.accounts.create({ storage: 'private', auth: 'ecdsa' });
    const staleWallet = await mock.accounts.create({ storage: 'private', auth: 'ecdsa' });

    const liveIdHex = liveWallet.id().toString();
    const proofFailIdHex = proofFailWallet.id().toString();
    const liveTipHex = liveWallet.to_commitment().toHex();
    const liveBase64 = Buffer.from(liveWallet.serialize()).toString('base64');
    const proofFailBase64 = Buffer.from(proofFailWallet.serialize()).toString('base64');
    const staleBase64 = Buffer.from(staleWallet.serialize()).toString('base64');
    assert.notEqual(staleWallet.to_commitment().toHex(), liveTipHex);

    const hotKey = `0x${'01'.repeat(32)}`;
    const handlers = {
      'offline.example': {
        lookup() {
          throw new Error('operator offline');
        }
      },
      'proof-fail.example': {
        lookup: () => ({ accounts: [{ accountId: proofFailIdHex }] }),
        getState: () => ({ stateJson: { data: proofFailBase64 } })
      },
      'stale.example': {
        lookup: () => ({ accounts: [{ accountId: liveIdHex }] }),
        getState: () => ({ stateJson: { data: staleBase64 } })
      },
      'live.example': {
        lookup: () => ({ accounts: [{ accountId: liveIdHex }] }),
        getState: () => ({ stateJson: { data: liveBase64 } })
      }
    };
    const errors = [];
    const found = await snapshot.guardianAccount(hotKey, 'TEST_GUARDIAN_KEY_PAIR', 'testnet', errors, {
      endpoints: [
        'https://offline.example',
        'https://proof-fail.example',
        'https://stale.example',
        'https://live.example'
      ],
      createGuardianClient: endpoint => {
        const host = new URL(endpoint).host;
        return {
          setSigner() {},
          async lookupAccountByKeyCommitment() {
            return handlers[host].lookup();
          },
          async getState(id) {
            return handlers[host].getState(id);
          }
        };
      },
      rpcClient: {
        async getAccountProof(id) {
          if (id.toString() === proofFailIdHex) throw new Error('proof rpc down');
          return { accountCommitment: () => ({ toHex: () => liveTipHex }) };
        }
      }
    });

    assert.equal(found.endpoint, 'live.example');
    assert.deepEqual(errors, []);

    const balances = await snapshot.midenVaultBalances(found.account, 'mainnet', errors);
    assert.deepEqual(balances, []);
    assert.deepEqual(errors, []);

    const prior = buildSiteData(
      undefined,
      {
        schema: snapshot.SNAPSHOT_SCHEMA,
        phase: 'inventory',
        takenAt: '2026-12-11T10:00:00Z',
        run: null,
        accounts: [
          {
            source: 'mainnet-guardian',
            env: 'E2E_MAINNET_GUARDIAN_KEY_PAIR',
            network: 'mainnet',
            label: 'Mainnet Guardian',
            kind: 'miden',
            address: 'mm1q',
            explorer: null,
            workflows: [],
            balances: [
              {
                chainId: null,
                chain: 'Miden',
                symbol: 'MIDEN',
                asset: '0xfaucet',
                decimals: 6,
                amount: '900',
                usd: null
              }
            ],
            errors: []
          }
        ]
      },
      [],
      [],
      '2026-12-11T10:01:00Z'
    );

    const updated = buildSiteData(
      prior,
      {
        schema: snapshot.SNAPSHOT_SCHEMA,
        phase: 'inventory',
        takenAt: '2026-12-11T11:00:00Z',
        run: null,
        accounts: [
          {
            source: 'mainnet-guardian',
            env: 'E2E_MAINNET_GUARDIAN_KEY_PAIR',
            network: 'mainnet',
            label: 'Mainnet Guardian',
            kind: 'miden',
            address: 'mm1q',
            explorer: null,
            workflows: [],
            balances,
            errors
          }
        ]
      },
      [],
      [],
      '2026-12-11T11:01:00Z'
    );
    assert.deepEqual(updated.inventory.accounts[0].balances, []);
    assert.deepEqual(updated.inventory.accounts[0].errors, []);
  } finally {
    mock.terminate();
  }
});
