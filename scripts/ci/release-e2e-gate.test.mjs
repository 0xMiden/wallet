import assert from 'node:assert/strict';
import test from 'node:test';

import {
  NIGHTLY_SUITE,
  RELEASE_SUITES,
  evaluateResults,
  formatSummaryMarkdown,
  matchDispatchedRun,
  parseSuiteManifest,
  runReleaseE2eGate,
  selectSuitesForEvent
} from './release-e2e-gate.mjs';

const TARGET_SHA = '1234567890abcdef1234567890abcdef12345678';
const OTHER_SHA = 'abcdef1234567890abcdef1234567890abcdef12';

test('parseSuiteManifest skips blanks and comments and extracts workflow + flags', () => {
  const parsed = parseSuiteManifest(`
    # comment
    e2e-android.yml -f network=testnet

    e2e-multi-device.yml -f long_holds=true
    e2e-stress.yml
  `);
  assert.deepEqual(parsed, [
    { file: 'e2e-android.yml', args: ['-f', 'network=testnet'] },
    { file: 'e2e-multi-device.yml', args: ['-f', 'long_holds=true'] },
    { file: 'e2e-stress.yml', args: [] }
  ]);
});

test('selectSuitesForEvent skips cron-owned suites only on schedule and includes all 21 on dispatch/release', () => {
  const scheduled = selectSuitesForEvent('schedule', 'release-e2e 1-1');
  const skippedFiles = scheduled.filter(item => !item.run).map(item => item.file);
  assert.deepEqual(skippedFiles, ['e2e-resilience.yml', 'e2e-stress.yml', 'e2e-usdcx-live.yml', 'nightly-e2e.yml']);
  assert.equal(scheduled.filter(item => item.run).length, RELEASE_SUITES.length - 3);

  for (const event of ['workflow_dispatch', 'release']) {
    const selected = selectSuitesForEvent(event, 'release-e2e 42-1');
    assert.equal(selected.length, RELEASE_SUITES.length + 1);
    assert.equal(selected.filter(item => item.run).length, RELEASE_SUITES.length + 1);
    assert.ok(selected.some(item => item.file === 'e2e-stress.yml' && item.run));
    const nightly = selected.find(item => item.file === NIGHTLY_SUITE.file);
    assert.deepEqual(nightly?.args, ['-f', 'request=release-e2e 42-1']);
  }
});

test('matchDispatchedRun matches nightly-e2e by displayTitle and targetSha', () => {
  const runs = [
    { databaseId: 10, displayTitle: 'nightly-e2e other-run', headSha: TARGET_SHA, createdAt: '2026-12-01T02:00:00Z' },
    {
      databaseId: 11,
      displayTitle: 'nightly-e2e release-e2e 99-1',
      headSha: TARGET_SHA,
      createdAt: '2026-12-01T02:01:00Z'
    }
  ];
  const matched = matchDispatchedRun({
    file: 'nightly-e2e.yml',
    targetSha: TARGET_SHA,
    request: 'release-e2e 99-1',
    dispatchStartedAtMs: Date.parse('2026-12-01T02:00:30Z'),
    existingRunIds: new Set([10]),
    runs
  });
  assert.equal(matched.kind, 'matched');
  assert.equal(matched.run.databaseId, 11);

  const mismatched = matchDispatchedRun({
    file: 'nightly-e2e.yml',
    targetSha: TARGET_SHA,
    request: 'release-e2e 99-1',
    dispatchStartedAtMs: Date.parse('2026-12-01T02:00:30Z'),
    existingRunIds: new Set(),
    runs: [
      {
        databaseId: 12,
        displayTitle: 'nightly-e2e release-e2e 99-1',
        headSha: OTHER_SHA,
        createdAt: '2026-12-01T02:01:00Z'
      }
    ]
  });
  assert.equal(mismatched.kind, 'candidate_sha_mismatch');
  assert.equal(mismatched.run.databaseId, 12);
});

test('matchDispatchedRun ignores pre-existing IDs and stale timestamps and prefers exact headSha', () => {
  const dispatchStartedAtMs = Date.parse('2026-12-01T02:13:00Z');
  const runs = [
    { databaseId: 100, headSha: TARGET_SHA, createdAt: '2026-12-01T02:13:05Z' },
    { databaseId: 101, headSha: TARGET_SHA, createdAt: '2026-12-01T02:12:00Z' },
    { databaseId: 102, headSha: OTHER_SHA, createdAt: '2026-12-01T02:13:04Z' },
    { databaseId: 103, headSha: TARGET_SHA, createdAt: '2026-12-01T02:13:06Z' }
  ];
  const matched = matchDispatchedRun({
    file: 'e2e-android.yml',
    targetSha: TARGET_SHA,
    request: 'release-e2e 1-1',
    dispatchStartedAtMs,
    existingRunIds: new Set([100]),
    runs
  });
  assert.equal(matched.kind, 'matched');
  assert.equal(matched.run.databaseId, 103);

  const onlyWrongSha = matchDispatchedRun({
    file: 'e2e-android.yml',
    targetSha: TARGET_SHA,
    request: 'release-e2e 1-1',
    dispatchStartedAtMs,
    existingRunIds: new Set([100]),
    runs: [runs[0], runs[1], runs[2]]
  });
  assert.equal(onlyWrongSha.kind, 'candidate_sha_mismatch');
  assert.equal(onlyWrongSha.run.databaseId, 102);

  const pending = matchDispatchedRun({
    file: 'e2e-android.yml',
    targetSha: TARGET_SHA,
    request: 'release-e2e 1-1',
    dispatchStartedAtMs,
    existingRunIds: new Set([100]),
    runs: [runs[0], runs[1]]
  });
  assert.equal(pending.kind, 'pending');
});

test('evaluateResults and formatSummaryMarkdown cover success and all failure states', () => {
  const entries = [
    { file: 'e2e-resilience.yml', skippedReason: 'its own nightly cron' },
    { file: 'e2e-bridge.yml', dispatched: false, error: 'boom' },
    { file: 'e2e-dapp.yml', dispatched: true, run: null },
    {
      file: 'e2e-stress.yml',
      dispatched: true,
      shaMismatch: true,
      run: { databaseId: 50, headSha: OTHER_SHA, status: 'completed', conclusion: 'success', url: 'https://gh/50' }
    },
    {
      file: 'e2e-android.yml',
      dispatched: true,
      shaMismatch: false,
      run: { databaseId: 51, headSha: TARGET_SHA, status: 'in_progress', conclusion: null, url: 'https://gh/51' }
    },
    {
      file: 'nightly-e2e.yml',
      dispatched: true,
      shaMismatch: false,
      run: { databaseId: 52, headSha: TARGET_SHA, status: 'completed', conclusion: 'cancelled', url: 'https://gh/52' }
    },
    {
      file: 'e2e-telemetry.yml',
      dispatched: true,
      shaMismatch: false,
      run: { databaseId: 53, headSha: TARGET_SHA, status: 'completed', conclusion: 'success', url: 'https://gh/53' }
    }
  ];

  const evalResult = evaluateResults(entries, TARGET_SHA);
  assert.equal(evalResult.passed, false);
  assert.deepEqual(
    evalResult.failures.map(f => [f.file, f.status]),
    [
      ['e2e-bridge.yml', 'not dispatched'],
      ['e2e-dapp.yml', 'run not found'],
      ['e2e-stress.yml', 'sha mismatch'],
      ['e2e-android.yml', 'timed out (in_progress)'],
      ['nightly-e2e.yml', 'cancelled (cancelled while queued or by hand; dispatch Release E2E again)']
    ]
  );

  const md = formatSummaryMarkdown({
    ref: 'v1.18.4',
    targetSha: TARGET_SHA,
    isTag: true,
    event: 'release',
    entries
  });
  assert.match(md, /^### Release E2E on tag `v1\.18\.4` \(123456789\), release/m);
  assert.match(md, /\| e2e-resilience\.yml \| - \| its own nightly cron \|/);
  assert.match(md, /\| e2e-bridge\.yml \| - \| \*\*not dispatched\*\* \|/);
  assert.match(md, /\| e2e-dapp\.yml \| - \| \*\*run not found\*\* \|/);
  assert.match(
    md,
    /\| \[e2e-stress\.yml\]\(https:\/\/gh\/50\) \| `abcdef123` \(expected `123456789`\) \| \*\*sha mismatch\*\* \|/
  );
  assert.match(
    md,
    /\| \[e2e-android\.yml\]\(https:\/\/gh\/51\) \| `123456789` \| \*\*timed out \(in_progress\)\*\* \|/
  );
  assert.match(
    md,
    /\| \[nightly-e2e\.yml\]\(https:\/\/gh\/52\) \| `123456789` \| \*\*cancelled\*\* \(cancelled while queued or by hand; dispatch Release E2E again\) \|/
  );
  assert.match(md, /\| \[e2e-telemetry\.yml\]\(https:\/\/gh\/53\) \| `123456789` \| success \|/);
});

test('runReleaseE2eGate dispatches, discovers with retries, polls past transient errors, and passes when all succeed', async () => {
  const suites = [
    { file: 'e2e-android.yml', args: ['-f', 'network=testnet'] },
    { file: 'e2e-stress.yml', args: [], cronOwned: true }
  ];
  let clock = Date.parse('2026-12-01T02:13:00Z');
  const calls = [];
  const listCounts = new Map();
  const viewCounts = new Map();
  const warnings = [];
  const logs = [];

  const gh = async args => {
    calls.push(args);
    if (args[0] === 'api' && args[1] === 'repos/0xMiden/wallet/commits/main') {
      return { stdout: `${TARGET_SHA}\n`, stderr: '' };
    }
    if (args[0] === 'api' && args[1] === 'repos/0xMiden/wallet/git/ref/tags/main') {
      throw new Error('not a tag');
    }
    if (args[0] === 'run' && args[1] === 'list') {
      const wf = args[args.indexOf('--workflow') + 1];
      const n = (listCounts.get(wf) ?? 0) + 1;
      listCounts.set(wf, n);
      if (n === 1) {
        return { stdout: JSON.stringify([{ databaseId: 900 }]), stderr: '' };
      }
      if (wf === 'e2e-android.yml' && n === 2) {
        return { stdout: '[]', stderr: '' };
      }
      const id = wf === 'e2e-android.yml' ? 1001 : wf === 'e2e-stress.yml' ? 1002 : 1003;
      return {
        stdout: JSON.stringify([
          {
            databaseId: id,
            displayTitle: wf === 'nightly-e2e.yml' ? 'nightly-e2e release-e2e 5-1' : wf,
            headSha: TARGET_SHA,
            createdAt: '2026-12-01T02:13:01Z',
            status: 'queued',
            conclusion: null
          }
        ]),
        stderr: ''
      };
    }
    if (args[0] === 'workflow' && args[1] === 'run') {
      return { stdout: '', stderr: '' };
    }
    if (args[0] === 'run' && args[1] === 'view') {
      const id = args[2];
      const n = (viewCounts.get(id) ?? 0) + 1;
      viewCounts.set(id, n);
      if (id === '1001' && n === 1) {
        throw new Error('502 Bad Gateway');
      }
      if (n < 2) {
        return { stdout: JSON.stringify({ status: 'in_progress', conclusion: null, headSha: TARGET_SHA }), stderr: '' };
      }
      return {
        stdout: JSON.stringify({
          status: 'completed',
          conclusion: 'success',
          headSha: TARGET_SHA,
          url: `https://github.com/0xMiden/wallet/actions/runs/${id}`
        }),
        stderr: ''
      };
    }
    throw new Error(`Unexpected gh call: ${args.join(' ')}`);
  };

  const result = await runReleaseE2eGate({
    repo: '0xMiden/wallet',
    ref: 'main',
    event: 'workflow_dispatch',
    request: 'release-e2e 5-1',
    suites,
    gh,
    sleep: async ms => {
      clock += ms;
    },
    now: () => clock,
    log: msg => logs.push(msg),
    warn: msg => warnings.push(msg),
    dispatchDelayMs: 0,
    discoveryPollMs: 1,
    discoveryTimeoutMs: 1000,
    pollIntervalMs: 1,
    waitTimeoutMs: 1000
  });

  assert.equal(result.passed, true);
  assert.equal(result.isTag, false);
  assert.deepEqual(warnings, []);
  const dispatched = calls.filter(c => c[0] === 'workflow' && c[1] === 'run').map(c => c.slice(2));
  assert.deepEqual(dispatched, [
    ['e2e-android.yml', '--repo', '0xMiden/wallet', '--ref', 'main', '-f', 'network=testnet'],
    ['e2e-stress.yml', '--repo', '0xMiden/wallet', '--ref', 'main'],
    ['nightly-e2e.yml', '--repo', '0xMiden/wallet', '--ref', 'main', '-f', 'request=release-e2e 5-1']
  ]);
  assert.match(result.summary, /^### Release E2E on branch `main`, head 123456789 at dispatch, workflow_dispatch/m);
  assert.ok(logs.some(l => l.includes('Release E2E progress:')));
});

test('runReleaseE2eGate fails when any child suite fails and skips cron-owned suites on schedule', async () => {
  const suites = [
    { file: 'e2e-android.yml', args: ['-f', 'network=testnet'] },
    { file: 'e2e-stress.yml', args: [], cronOwned: true }
  ];
  let clock = Date.parse('2026-12-01T02:13:00Z');
  const warnings = [];
  const dispatched = [];

  const gh = async args => {
    if (args[0] === 'api' && args[1] === 'repos/0xMiden/wallet/commits/main') {
      return { stdout: `${TARGET_SHA}\n`, stderr: '' };
    }
    if (args[0] === 'api' && args[1] === 'repos/0xMiden/wallet/git/ref/tags/main') {
      throw new Error('not a tag');
    }
    if (args[0] === 'run' && args[1] === 'list') {
      const wf = args[args.indexOf('--workflow') + 1];
      if (!dispatched.includes(wf)) return { stdout: '[]', stderr: '' };
      return {
        stdout: JSON.stringify([
          { databaseId: 2001, headSha: TARGET_SHA, createdAt: '2026-12-01T02:13:01Z', status: 'in_progress' }
        ]),
        stderr: ''
      };
    }
    if (args[0] === 'workflow' && args[1] === 'run') {
      dispatched.push(args[2]);
      return { stdout: '', stderr: '' };
    }
    if (args[0] === 'run' && args[1] === 'view') {
      return {
        stdout: JSON.stringify({
          status: 'completed',
          conclusion: 'failure',
          headSha: TARGET_SHA,
          url: 'https://github.com/0xMiden/wallet/actions/runs/2001'
        }),
        stderr: ''
      };
    }
    throw new Error(`Unexpected gh call: ${args.join(' ')}`);
  };

  const result = await runReleaseE2eGate({
    repo: '0xMiden/wallet',
    ref: 'main',
    event: 'schedule',
    request: '',
    suites,
    gh,
    sleep: async ms => {
      clock += ms;
    },
    now: () => clock,
    log: () => {},
    warn: msg => warnings.push(msg),
    dispatchDelayMs: 0,
    discoveryPollMs: 1,
    discoveryTimeoutMs: 1000,
    pollIntervalMs: 1,
    waitTimeoutMs: 1000
  });

  assert.deepEqual(dispatched, ['e2e-android.yml']);
  assert.equal(result.passed, false);
  assert.match(result.summary, /\| e2e-stress\.yml \| - \| its own nightly cron \|/);
  assert.match(result.summary, /\| nightly-e2e\.yml \| - \| its own nightly cron \|/);
  assert.match(
    result.summary,
    /\| \[e2e-android\.yml\]\(https:\/\/github\.com\/0xMiden\/wallet\/actions\/runs\/2001\) \| `123456789` \| \*\*failure\*\* \|/
  );
  assert.ok(warnings.some(w => w.includes('e2e-android.yml failure on main')));
});

test('runReleaseE2eGate flags sha mismatch and rejects invalid refs', async () => {
  let clock = Date.parse('2026-12-01T02:13:00Z');
  const warnings = [];
  await assert.rejects(() =>
    runReleaseE2eGate({
      repo: '0xMiden/wallet',
      ref: 'does-not-exist',
      event: 'workflow_dispatch',
      request: 'r-1',
      suites: [],
      gh: async () => {
        throw new Error('404 Not Found');
      },
      warn: msg => warnings.push(msg)
    })
  );
  assert.ok(warnings.some(w => w.includes('does-not-exist does not name a commit')));

  const mismatchWarnings = [];
  const dispatched = new Set();
  const res = await runReleaseE2eGate({
    repo: '0xMiden/wallet',
    ref: 'main',
    event: 'workflow_dispatch',
    request: 'r-2',
    suites: [{ file: 'e2e-telemetry.yml', args: [] }],
    gh: async args => {
      if (args[0] === 'api' && args[1].includes('/commits/')) return { stdout: `${TARGET_SHA}\n`, stderr: '' };
      if (args[0] === 'api' && args[1].includes('/git/ref/tags/')) throw new Error('not a tag');
      if (args[0] === 'workflow' && args[1] === 'run') {
        dispatched.add(args[2]);
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'run' && args[1] === 'list') {
        const wf = args[args.indexOf('--workflow') + 1];
        if (!dispatched.has(wf)) return { stdout: '[]', stderr: '' };
        if (wf === 'nightly-e2e.yml') {
          return {
            stdout: JSON.stringify([
              {
                databaseId: 3002,
                displayTitle: 'nightly-e2e r-2',
                headSha: TARGET_SHA,
                createdAt: '2026-12-01T02:13:01Z',
                status: 'completed',
                conclusion: 'success',
                url: 'https://gh/3002'
              }
            ]),
            stderr: ''
          };
        }
        return {
          stdout: JSON.stringify([
            {
              databaseId: 3001,
              headSha: OTHER_SHA,
              createdAt: '2026-12-01T02:13:01Z',
              status: 'completed',
              conclusion: 'success',
              url: 'https://gh/3001'
            }
          ]),
          stderr: ''
        };
      }
      if (args[0] === 'run' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            status: 'completed',
            conclusion: 'success',
            headSha: TARGET_SHA,
            url: 'https://gh/3002'
          }),
          stderr: ''
        };
      }
      throw new Error(`Unexpected gh call: ${args.join(' ')}`);
    },
    sleep: async ms => {
      clock += ms;
    },
    now: () => clock,
    log: () => {},
    warn: msg => mismatchWarnings.push(msg),
    dispatchDelayMs: 0,
    discoveryPollMs: 1,
    discoveryTimeoutMs: 2,
    pollIntervalMs: 1,
    waitTimeoutMs: 100
  });
  assert.equal(res.passed, false);
  assert.deepEqual(
    res.failures.map(f => [f.file, f.status]),
    [['e2e-telemetry.yml', 'sha mismatch']]
  );
  assert.ok(mismatchWarnings.some(w => w.includes('e2e-telemetry.yml tested')));
});
