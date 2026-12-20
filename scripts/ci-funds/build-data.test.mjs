import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { MAX_RUN_ROWS, SITE_SCHEMA, buildSiteData, rowsFromRunsDir, runRow } from './build-data.mjs';

const run = {
  workflow: 'E2E USDCx',
  job: 'chrome-usdcx-arc',
  jobLabel: null,
  runId: '100',
  runAttempt: '1',
  runNumber: '7',
  url: 'https://github.com/0xMiden/wallet/actions/runs/100'
};

/** @param {string} phase @param {string} takenAt @param {Record<string, string>} amounts @param {string[]} [errors] */
function snapshot(phase, takenAt, amounts, errors = []) {
  return {
    schema: 'ci-funds-snapshot/v1',
    phase,
    takenAt,
    run: { ...run, jobStatus: phase === 'end' ? 'success' : null },
    accounts: [
      {
        source: 'testnet-usdcx-harness-evm',
        network: 'testnet',
        label: 'USDCx harness key',
        kind: 'evm',
        address: '0x0000000000000000000000000000000000000001',
        errors,
        balances: Object.entries(amounts).map(([asset, amount]) => ({
          chainId: 5042002,
          chain: 'Arc Testnet',
          symbol: asset === 'native' ? 'ETH' : 'USDC',
          asset,
          decimals: asset === 'native' ? 18 : 6,
          amount,
          usd: asset === 'native' ? 'ETH' : 'stable'
        }))
      }
    ]
  };
}

test('a run row holds each changed balance as end less start', () => {
  const row = runRow(
    snapshot('start', '2026-12-11T10:00:00Z', { native: '1000', '0xusdc': '5000000' }),
    snapshot('end', '2026-12-11T10:30:00Z', { native: '1000', '0xusdc': '3500000' })
  );
  assert.ok(row);
  assert.equal(row.key, '100/1/chrome-usdcx-arc');
  assert.equal(row.status, 'success');
  assert.deepEqual(
    row.changes.map(change => [change.asset, change.delta]),
    [['0xusdc', '-1500000']]
  );
  assert.deepEqual(row.networks, ['testnet']);
});

test('a run row lists every balance both snapshots read, the unchanged ones too', () => {
  const row = runRow(
    snapshot('start', '2026-12-11T10:00:00Z', { native: '1000', '0xusdc': '5000000' }),
    snapshot('end', '2026-12-11T10:30:00Z', { native: '1000', '0xusdc': '3500000', '0xnew': '1' })
  );
  assert.ok(row);
  assert.deepEqual(row.read, ['testnet-usdcx-harness-evm|5042002|native', 'testnet-usdcx-harness-evm|5042002|0xusdc']);
});

test('a token that one snapshot could not read gives no change, and the error is kept', () => {
  const row = runRow(
    snapshot('start', '2026-12-11T10:00:00Z', { native: '1000' }),
    snapshot('end', '2026-12-11T10:30:00Z', { native: '900', '0xusdc': '1' }, ['Arc Testnet USDC: timeout'])
  );
  assert.ok(row);
  assert.deepEqual(
    row.changes.map(change => change.asset),
    ['native']
  );
  assert.deepEqual(row.unread, ['USDCx harness key: Arc Testnet USDC: timeout']);
});

test('snapshots of two different jobs make no row', () => {
  const end = snapshot('end', '2026-12-11T10:30:00Z', { native: '1' });
  end.run.job = 'chrome-usdcx-l2';
  assert.equal(runRow(snapshot('start', '2026-12-11T10:00:00Z', { native: '1' }), end), undefined);
  assert.equal(runRow(undefined, end), undefined);
});

test('rows are read from the nested directories gh run download makes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-funds-'));
  try {
    const artifact = join(dir, '100-1', 'ci-funds-run-100-1-chrome-usdcx-arc');
    mkdirSync(artifact, { recursive: true });
    writeFileSync(
      join(artifact, 'start.json'),
      JSON.stringify(snapshot('start', '2026-12-11T10:00:00Z', { native: '5' }))
    );
    writeFileSync(join(artifact, 'end.json'), JSON.stringify(snapshot('end', '2026-12-11T10:30:00Z', { native: '2' })));
    const rows = rowsFromRunsDir(dir);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].changes[0].delta, '-3');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('site data keeps earlier rows, replaces a row of the same key, and keeps the last inventory', () => {
  const start = snapshot('start', '2026-12-11T10:00:00Z', { native: '5' });
  const end = snapshot('end', '2026-12-11T10:30:00Z', { native: '2' });
  const first = buildSiteData(undefined, end, [runRow(start, end)], ['100/1'], '2026-12-11T11:00:00Z');
  assert.equal(first.schema, SITE_SCHEMA);
  assert.equal(first.runs.length, 1);

  const older = { ...runRow(start, end), key: '99/1/chrome-usdcx-arc', endedAt: '2026-12-10T10:00:00Z' };
  const second = buildSiteData(first, undefined, [older, runRow(start, end)], ['99/1'], '2026-12-11T12:00:00Z');
  assert.deepEqual(
    second.runs.map(row => row.key),
    ['100/1/chrome-usdcx-arc', '99/1/chrome-usdcx-arc']
  );
  assert.equal(second.inventory.takenAt, end.takenAt);
  assert.deepEqual(second.processedRuns, ['100/1', '99/1']);
});

test('site data keeps at most MAX_RUN_ROWS rows, newest first', () => {
  const start = snapshot('start', '2026-12-11T10:00:00Z', { native: '5' });
  const end = snapshot('end', '2026-12-11T10:30:00Z', { native: '2' });
  const base = runRow(start, end);
  const rows = Array.from({ length: MAX_RUN_ROWS + 5 }, (_, index) => ({
    ...base,
    key: `${index}/1/job`,
    endedAt: new Date(Date.UTC(2026, 0, 1) + index * 60000).toISOString()
  }));
  const data = buildSiteData(undefined, end, rows, [], '2026-12-11T12:00:00Z');
  assert.equal(data.runs.length, MAX_RUN_ROWS);
  assert.equal(data.runs[0].key, `${MAX_RUN_ROWS + 4}/1/job`);
});

/** @param {'start' | 'end'} phase @param {Array<{ asset: string, amount: string }>} assets @param {string[]} [errors] */
function midenSnapshot(phase, assets, errors = []) {
  return {
    schema: 'ci-funds-snapshot/v1',
    phase,
    takenAt: phase === 'start' ? '2026-12-11T10:00:00Z' : '2026-12-11T10:30:00Z',
    run: { ...run, jobStatus: phase === 'end' ? 'success' : null },
    accounts: [
      {
        source: 'testnet-usdcx-relayer',
        network: 'testnet',
        label: 'USDCx relayer account',
        kind: 'miden',
        address: 'mtst1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq',
        errors,
        balances: assets.map(({ asset, amount }) => ({
          chainId: null,
          chain: 'Miden Testnet',
          symbol: 'USDCX',
          asset,
          decimals: 6,
          amount,
          usd: 'stable'
        }))
      }
    ]
  };
}

test('a clean Miden vault records assets that started at 0 or drained to 0', () => {
  const row = runRow(
    midenSnapshot('start', [{ asset: '0xspent', amount: '500' }]),
    midenSnapshot('end', [{ asset: '0xgained', amount: '250' }])
  );
  assert.ok(row);
  assert.deepEqual(
    row.changes.map(change => [change.asset, change.delta]),
    [
      ['0xgained', '250'],
      ['0xspent', '-500']
    ]
  );
  assert.deepEqual(row.read, ['testnet-usdcx-relayer|miden|0xgained', 'testnet-usdcx-relayer|miden|0xspent']);
});

test('a Miden account with read errors does not assume missing assets are 0', () => {
  const row = runRow(
    midenSnapshot('start', [{ asset: '0xspent', amount: '500' }]),
    midenSnapshot('end', [], ['Miden account: timeout'])
  );
  assert.ok(row);
  assert.deepEqual(row.changes, []);
  assert.deepEqual(row.read, []);
  assert.deepEqual(row.unread, ['USDCx relayer account: Miden account: timeout']);
});

test('runRow drops non-https or non-github run URLs', () => {
  const start = snapshot('start', '2026-12-11T10:00:00Z', { native: '5' });
  const scriptUrl = `${'javascript'}:alert(1)`;
  for (const unsafeUrl of [scriptUrl, 'http://github.com/0xMiden/wallet/actions/runs/1', 'https://evil.test/x']) {
    const end = snapshot('end', '2026-12-11T10:30:00Z', { native: '2' });
    end.run.url = unsafeUrl;
    const row = runRow(start, end);
    assert.ok(row);
    assert.equal(row.url, null);
  }
});

test('buildSiteData preserves prior per-token and whole-account balances on errored inventory reads', () => {
  const evmPrev = snapshot('inventory', '2026-12-11T10:00:00Z', { native: '500', '0xusdc': '900' });
  const midenPrev = midenSnapshot('inventory', [{ asset: '0xusdcx', amount: '700' }]);
  midenPrev.accounts[0].explorer = 'https://testnet.midenscan.com/account/mtst1';
  const prior = buildSiteData(
    undefined,
    { ...evmPrev, accounts: [...evmPrev.accounts, ...midenPrev.accounts] },
    [],
    [],
    '2026-12-11T10:01:00Z'
  );

  // Partial EVM read: native updated to 400, 0xusdc failed and fell out of fresh balances; Miden read threw completely.
  const evmPartial = snapshot('inventory', '2026-12-11T11:00:00Z', { native: '400' }, [
    'Arc Testnet USDC: RPC timeout'
  ]);
  const midenFailed = midenSnapshot('inventory', [], ['Miden account: no answer in 20 s']);
  midenFailed.accounts[0].address = null;
  const partialData = buildSiteData(
    prior,
    { ...evmPartial, accounts: [...evmPartial.accounts, ...midenFailed.accounts] },
    [],
    [],
    '2026-12-11T11:01:00Z'
  );

  const mergedEvm = partialData.inventory.accounts.find(account => account.source === 'testnet-usdcx-harness-evm');
  assert.ok(mergedEvm);
  assert.deepEqual(
    mergedEvm.balances.map(b => [b.asset, b.amount]),
    [
      ['native', '400'],
      ['0xusdc', '900']
    ]
  );
  assert.deepEqual(mergedEvm.errors, ['Arc Testnet USDC: RPC timeout']);

  const mergedMiden = partialData.inventory.accounts.find(account => account.source === 'testnet-usdcx-relayer');
  assert.ok(mergedMiden);
  assert.equal(mergedMiden.address, 'mtst1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq');
  assert.equal(mergedMiden.explorer, 'https://testnet.midenscan.com/account/mtst1');
  assert.deepEqual(
    mergedMiden.balances.map(b => [b.asset, b.amount]),
    [['0xusdcx', '700']]
  );
  assert.deepEqual(mergedMiden.errors, ['Miden account: no answer in 20 s']);

  // A subsequent clean read (errors empty) updates balances to empty/0 without keeping stale fallbacks.
  const cleanZero = buildSiteData(
    partialData,
    {
      ...snapshot('inventory', '2026-12-11T12:00:00Z', { native: '0' }),
      accounts: [
        snapshot('inventory', '2026-12-11T12:00:00Z', { native: '0' }).accounts[0],
        ...midenSnapshot('inventory', []).accounts
      ]
    },
    [],
    [],
    '2026-12-11T12:01:00Z'
  );
  assert.deepEqual(
    cleanZero.inventory.accounts.find(account => account.source === 'testnet-usdcx-relayer')?.balances,
    []
  );
});

test('buildSiteData preserves prior faucet metadata when fresh Miden inventory has metadata error and runRow falls back to prior decimals', () => {
  const cleanInv = midenSnapshot('inventory', [{ asset: '0xusdcx', amount: '700' }]);
  const prior = buildSiteData(undefined, cleanInv, [], [], '2026-12-11T10:01:00Z');

  const metadataFailed = midenSnapshot(
    'inventory',
    [{ asset: '0xusdcx', amount: '650' }],
    ['faucet 0xusdcx: RPC timeout']
  );
  metadataFailed.accounts[0].balances[0].symbol = '0xusdcx';
  metadataFailed.accounts[0].balances[0].decimals = null;

  const merged = buildSiteData(prior, metadataFailed, [], [], '2026-12-11T11:01:00Z');
  const mergedMiden = merged.inventory.accounts[0];
  assert.equal(mergedMiden.balances[0].symbol, 'USDCX');
  assert.equal(mergedMiden.balances[0].decimals, 6);
  assert.equal(mergedMiden.balances[0].amount, '650');
  assert.deepEqual(mergedMiden.errors, ['faucet 0xusdcx: RPC timeout']);

  const start = midenSnapshot('start', [{ asset: '0xusdcx', amount: '700' }]);
  const end = midenSnapshot('end', [{ asset: '0xusdcx', amount: '650' }], ['faucet 0xusdcx: RPC timeout']);
  end.accounts[0].balances[0].symbol = '0xusdcx';
  end.accounts[0].balances[0].decimals = null;
  const row = runRow(start, end);
  assert.ok(row);
  assert.equal(row.changes.length, 1);
  assert.equal(row.changes[0].symbol, 'USDCX');
  assert.equal(row.changes[0].decimals, 6);
  assert.equal(row.changes[0].delta, '-50');
  assert.deepEqual(row.unread, ['USDCx relayer account: faucet 0xusdcx: RPC timeout']);
});
