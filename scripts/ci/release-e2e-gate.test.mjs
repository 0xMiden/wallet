import assert from 'node:assert/strict';
import test from 'node:test';

import {
  NIGHTLY_SUITE,
  RELEASE_SUITES,
  evaluateResults,
  findReusableGreenRun,
  formatSummaryMarkdown,
  runReleaseE2eGate,
  selectSuitesForEvent
} from './release-e2e-gate.mjs';

const TARGET_SHA = '1234567890abcdef1234567890abcdef12345678';
const OTHER_SHA = 'abcdef1234567890abcdef1234567890abcdef12';

test('requires live mobile notifications in Release E2E', () => {
  for (const event of ['schedule', 'workflow_dispatch', 'release']) {
    const push = selectSuitesForEvent(event, 'release-e2e 42-1').find(suite => suite.file === 'e2e-live-push.yml');
    assert.equal(push?.run, true, `live push proof is required for ${event}`);
  }
});

test('manual feature branch builds keep existing suites without protected push credentials', () => {
  const files = [...RELEASE_SUITES, NIGHTLY_SUITE].map(suite => suite.file);
  for (const [ref, isTag] of [
    ['feature/push', false],
    ['v1.20.0', false],
    ['v1.20.0-rc.1', false],
    ['v1.20.0', true],
    ['v1.20.0-rc.1', true]
  ]) {
    const selection = selectSuitesForEvent('workflow_dispatch', 'release-e2e 42-1', RELEASE_SUITES, { ref, isTag });
    const expected = files.map(file =>
      !isTag && file === 'e2e-live-push.yml'
        ? { file, run: false, skippedReason: 'requires main or a Wallet release tag' }
        : { file, run: true, skippedReason: undefined }
    );
    assert.deepEqual(
      selection.map(({ file, run, skippedReason }) => ({ file, run, skippedReason })),
      expected,
      ref
    );
  }
});

test('dispatches a release tag to the protected main workflow and binds its receipt to the tag commit', async t => {
  const suite = RELEASE_SUITES.find(candidate => candidate.file === 'e2e-live-push.yml');
  assert.ok(suite);
  const workflowSha = 'e'.repeat(40);
  for (const [headBranch, testedSha, passed] of [
    ['main', TARGET_SHA, true],
    ['main', OTHER_SHA, false],
    ['feature/push', TARGET_SHA, false]
  ]) {
    await t.test(`${headBranch}: ${passed ? 'matching receipt' : 'rejected receipt'}`, async () => {
      const result = await runReleaseE2eGate({
        repo: '0xMiden/wallet',
        ref: 'v1.20.0',
        event: 'release',
        request: 'release-e2e 42-1',
        suites: [suite],
        dispatchDelayMs: 0,
        pollIntervalMs: 0,
        warn: () => {},
        log: () => {},
        gh: async args => {
          if (args[1]?.includes('/commits/')) return { stdout: TARGET_SHA };
          if (args[1]?.includes('/git/ref/tags/')) throw new Error('HTTP 502');
          if (args[1]?.includes('/e2e-live-push.yml/dispatches')) {
            assert.ok(args.includes('ref=main'));
            assert.ok(args.includes('inputs[source_ref]=v1.20.0'));
            assert.ok(args.includes(`inputs[source_sha]=${TARGET_SHA}`));
            return { stdout: '{"workflow_run_id":301}' };
          }
          if (args[1]?.includes('/nightly-e2e.yml/dispatches')) {
            return { stdout: '{"workflow_run_id":302}' };
          }
          assert.equal(args[0], 'run');
          return {
            stdout: JSON.stringify({
              status: 'completed',
              conclusion: 'success',
              ...(args[2] === '301'
                ? { headBranch, displayTitle: `Live Android push ${testedSha}`, headSha: workflowSha }
                : { headSha: TARGET_SHA })
            })
          };
        }
      });
      assert.equal(result.passed, passed);
      const testedCommit = headBranch === 'main' ? `\`${testedSha.slice(0, 9)}\`` : '-';
      const commitCell = passed ? testedCommit : `${testedCommit} (expected \`${TARGET_SHA.slice(0, 9)}\`)`;
      const pushRow = result.summary.split('\n').find(line => line.startsWith('| [e2e-live-push.yml]'));
      assert.ok(pushRow?.includes(`| ${commitCell} |`), `live push summary must show tested source ${commitCell}`);
    });
  }
});

test('does not skip live push when a manual release tag lookup fails ambiguously', async () => {
  await assert.rejects(
    runReleaseE2eGate({
      repo: '0xMiden/wallet',
      ref: 'v1.20.0',
      event: 'workflow_dispatch',
      request: 'release-e2e 42-1',
      log: () => {},
      warn: () => {},
      gh: async args => {
        if (args[1]?.includes('/commits/')) return { stdout: TARGET_SHA };
        assert.match(args[1], /\/git\/ref\/tags\//);
        throw new Error('HTTP 502');
      }
    }),
    /could not verify the Wallet release tag/
  );
});

test('requires the Falcon rotation journey on Chrome and iOS', () => {
  const suites = selectSuitesForEvent('workflow_dispatch', 'release-e2e 42-1');
  const ios = suites.find(candidate => candidate.file === 'e2e-blockchain.yml');
  assert.equal(ios?.run, true);
  assert.deepEqual(ios.inputs, {
    network: 'testnet',
    release_falcon_signature: 'true',
    falcon_guardian_url: 'https://guardian-testnet.openzeppelin.com'
  });
  const android = suites.find(candidate => candidate.file === 'e2e-android.yml');
  assert.equal(android?.run, true);
  assert.deepEqual(android.inputs, { network: 'testnet' });
  assert.equal(suites.find(candidate => candidate.file === 'pr-e2e-guardian-lifecycle.yml')?.run, true);
});

test('selectSuitesForEvent skips cron-owned suites only on schedule and includes every suite on dispatch/release', () => {
  const scheduled = selectSuitesForEvent('schedule', 'release-e2e 1-1');
  const skippedFiles = scheduled.filter(item => !item.run).map(item => item.file);
  assert.deepEqual(skippedFiles, ['e2e-resilience.yml', 'e2e-stress.yml', 'e2e-usdcx-live.yml', 'nightly-e2e.yml']);
  assert.equal(scheduled.filter(item => item.run).length, RELEASE_SUITES.length - 3);

  for (const event of ['workflow_dispatch', 'release']) {
    const selected = selectSuitesForEvent(event, 'release-e2e 42-1');
    assert.equal(selected.length, RELEASE_SUITES.length + 1);
    assert.equal(selected.filter(item => item.run).length, RELEASE_SUITES.length + 1);
    assert.ok(selected.some(item => item.file === 'e2e-red-packets.yml' && item.run));
    assert.ok(selected.some(item => item.file === 'e2e-stress.yml' && item.run));
    const nightly = selected.find(item => item.file === NIGHTLY_SUITE.file);
    assert.deepEqual(nightly?.inputs, { request: 'release-e2e 42-1' });
  }
});

test('evaluateResults and formatSummaryMarkdown cover success and all failure states', () => {
  const entries = [
    { file: 'e2e-resilience.yml', skippedReason: 'its own nightly cron' },
    { file: 'e2e-bridge.yml', run: null, error: 'boom' },
    {
      file: 'e2e-stress.yml',
      shaMismatch: true,
      run: { databaseId: 50, headSha: OTHER_SHA, status: 'completed', conclusion: 'success', url: 'https://gh/50' }
    },
    {
      file: 'e2e-android.yml',
      shaMismatch: false,
      run: { databaseId: 51, headSha: TARGET_SHA, status: 'in_progress', conclusion: null, url: 'https://gh/51' }
    },
    {
      file: 'nightly-e2e.yml',
      shaMismatch: false,
      run: { databaseId: 52, headSha: TARGET_SHA, status: 'completed', conclusion: 'cancelled', url: 'https://gh/52' }
    },
    {
      file: 'e2e-telemetry.yml',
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

test('runReleaseE2eGate preserves dispatch inputs and polls exact IDs through transient errors', async () => {
  const suites = [
    { file: 'e2e-android.yml', inputs: { network: 'testnet' } },
    { file: 'e2e-multi-device.yml', inputs: { long_holds: 'true' } }
  ];
  let clock = 0;
  const calls = [];
  const dispatches = [];
  const viewCounts = new Map();
  const warnings = [];
  const logs = [];

  const result = await runReleaseE2eGate({
    repo: '0xMiden/wallet',
    ref: 'v1.18.4',
    event: 'release',
    request: 'release-e2e 5-1',
    suites,
    gh: async (args, { timeoutMs }) => {
      calls.push(timeoutMs);
      if (args[0] === 'api' && args[1].endsWith('/commits/v1.18.4')) {
        return { stdout: `${TARGET_SHA}\n` };
      }
      if (args[0] === 'api' && args[1].endsWith('/git/ref/tags/v1.18.4')) {
        return { stdout: '' };
      }
      if (args[0] === 'api' && args[1].endsWith('/dispatches')) {
        dispatches.push(args.slice(1));
        return { stdout: JSON.stringify({ workflow_run_id: 1000 + dispatches.length }) };
      }
      if (args[0] === 'run' && args[1] === 'view') {
        const id = args[2];
        const n = (viewCounts.get(id) ?? 0) + 1;
        viewCounts.set(id, n);
        if (id === '1001' && n === 1) throw new Error('502 Bad Gateway');
        return {
          stdout: JSON.stringify({
            status: n < 2 ? 'in_progress' : 'completed',
            conclusion: n < 2 ? null : 'success',
            headSha: TARGET_SHA
          })
        };
      }
      throw new Error(`Unexpected gh call: ${args.join(' ')}`);
    },
    sleep: async ms => {
      clock += ms;
    },
    now: () => clock,
    log: msg => logs.push(msg),
    warn: msg => warnings.push(msg),
    dispatchDelayMs: 0,
    pollIntervalMs: 1,
    waitTimeoutMs: 60_000
  });

  assert.equal(result.passed, true);
  assert.equal(result.isTag, true);
  assert.deepEqual(warnings, []);
  const options = [
    '--method',
    'POST',
    '-H',
    'X-GitHub-Api-Version: 2026-03-10',
    '-f',
    'ref=v1.18.4'
  ];
  assert.deepEqual(dispatches, [
    ['repos/0xMiden/wallet/actions/workflows/e2e-android.yml/dispatches', ...options, '-f', 'inputs[network]=testnet'],
    [
      'repos/0xMiden/wallet/actions/workflows/e2e-multi-device.yml/dispatches',
      ...options,
      '-f',
      'inputs[long_holds]=true'
    ],
    [
      'repos/0xMiden/wallet/actions/workflows/nightly-e2e.yml/dispatches',
      ...options,
      '-f',
      'inputs[request]=release-e2e 5-1'
    ]
  ]);
  assert.deepEqual([...viewCounts.entries()], [
    ['1001', 2],
    ['1002', 2],
    ['1003', 2]
  ]);
  assert.ok(calls.every(timeoutMs => timeoutMs === 30_000));
  assert.match(result.summary, /^### Release E2E on tag `v1\.18\.4` \(123456789\), release/m);
  assert.ok(logs.some(l => l.includes('Release E2E progress:')));
});

test('runReleaseE2eGate fails when any child suite fails and skips cron-owned suites on schedule', async () => {
  const suites = [
    { file: 'e2e-android.yml', inputs: { network: 'testnet' } },
    { file: 'e2e-stress.yml', inputs: {}, cronOwned: true }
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
    if (args[0] === 'api' && args[1].endsWith('/dispatches')) {
      dispatched.push(args[1].split('/').at(-2));
      return { stdout: JSON.stringify({ workflow_run_id: 2001 }) };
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
    pollIntervalMs: 1,
    waitTimeoutMs: 1000
  });

  assert.deepEqual(dispatched, ['e2e-android.yml']);
  assert.match(result.summary, /^### Release E2E on branch `main`, head 123456789 at dispatch, schedule/m);
  assert.equal(result.passed, false);
  assert.match(result.summary, /\| e2e-stress\.yml \| - \| its own nightly cron \|/);
  assert.match(result.summary, /\| nightly-e2e\.yml \| - \| its own nightly cron \|/);
  assert.match(
    result.summary,
    /\| \[e2e-android\.yml\]\(https:\/\/github\.com\/0xMiden\/wallet\/actions\/runs\/2001\) \| `123456789` \| \*\*failure\*\* \|/
  );
  assert.ok(warnings.some(w => w.includes('e2e-android.yml failure on main')));
});

test('runReleaseE2eGate rejects invalid refs', async () => {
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
});

test('runReleaseE2eGate rejects commits/${ref} errors even after the gate deadline expires on schedule', async () => {
  let clock = 0;
  const warnings = [];
  await assert.rejects(
    () =>
      runReleaseE2eGate({
        repo: '0xMiden/wallet',
        ref: 'main',
        event: 'schedule',
        request: 'r-1',
        suites: [{ file: 'e2e-stress.yml', inputs: {}, cronOwned: true }],
        now: () => clock,
        waitTimeoutMs: 100,
        gh: async () => {
          clock += 200;
          throw new Error('404 Not Found');
        },
        warn: msg => warnings.push(msg)
      }),
    /404 Not Found/
  );
  assert.deepEqual(warnings, []);
});

async function runDispatchFixture({
  responses,
  childStatus = { headSha: TARGET_SHA, status: 'completed', conclusion: 'success' },
  readChildStatus = () => childStatus,
  setupMs = 0,
  firstPollMs = 0,
  pollIntervalMs = 100,
  expectedDispatches = responses.length
}) {
  const repo = '0xMiden/wallet';
  const start = Date.parse('2026-12-01T02:13:00Z');
  const suites = ['e2e-android.yml', 'e2e-telemetry.yml']
    .slice(0, responses.length)
    .map(file => ({ file, inputs: {} }));
  const dispatched = [];
  const polls = [];
  const timeouts = [];
  const unexpected = [];
  let elapsed = 0;
  let listCalls = 0;
  const output = value => ({ stdout: JSON.stringify(value) });

  const result = await runReleaseE2eGate({
    repo,
    ref: 'main',
    event: 'schedule',
    suites,
    gh: async (args, { timeoutMs } = {}) => {
      timeouts.push(timeoutMs);
      const [command, subcommand, argument] = args;
      if (command === 'api' && subcommand.includes('/commits/')) {
        elapsed += setupMs / 2;
        return { stdout: TARGET_SHA };
      }
      if (command === 'api' && subcommand.includes('/git/ref/tags/')) throw new Error('not a tag');
      const dispatchFile =
        command === 'api'
          ? args.join(' ').match(/\/actions\/workflows\/([^/ ]+)\/dispatches/)?.[1]
          : command === 'workflow' && subcommand === 'run'
            ? argument
            : undefined;
      if (dispatchFile) {
        if (dispatched.length === 0) elapsed += setupMs / 2;
        dispatched.push(dispatchFile);
        const response = responses[suites.findIndex(suite => suite.file === dispatchFile)];
        return response === undefined ? { stdout: '' } : output(response);
      }
      if (command === 'run' && subcommand === 'list') {
        listCalls++;
        if (args.includes('databaseId')) return output([]);
        const file = args[args.indexOf('--workflow') + 1];
        const index = suites.findIndex(suite => suite.file === file);
        return output([
          {
            databaseId: 9001 + index,
            headSha: TARGET_SHA,
            createdAt: new Date(start + elapsed).toISOString(),
            status: childStatus.status,
            conclusion: childStatus.status === 'completed' ? 'success' : null
          }
        ]);
      }
      const runId =
        command === 'run' && subcommand === 'view'
          ? argument
          : command === 'api'
            ? args.join(' ').match(/\/actions\/runs\/(\d+)\b/)?.[1]
            : undefined;
      if (runId) {
        polls.push([Number(runId), elapsed]);
        if (polls.length === 1) elapsed += firstPollMs;
        const observed = readChildStatus(Number(runId), elapsed);
        const status = Number(runId) < 9001 ? observed : { ...observed, headSha: TARGET_SHA };
        return output({ ...status, head_sha: status.headSha });
      }
      unexpected.push(args);
      throw new Error(`Unexpected gh call: ${args.join(' ')}`);
    },
    now: () => start + elapsed,
    sleep: async ms => {
      elapsed += ms;
    },
    log: () => {},
    warn: () => {},
    dispatchDelayMs: 0,
    pollIntervalMs,
    waitTimeoutMs: 100
  });

  assert.deepEqual(unexpected, []);
  assert.deepEqual(dispatched, suites.slice(0, expectedDispatches).map(suite => suite.file));
  return { result, elapsed, polls, listCalls, timeouts };
}

test('runReleaseE2eGate rejects missing or invalid dispatch IDs despite a successful same-SHA run', async t => {
  for (const [name, response] of [
    ['empty response', undefined],
    ['missing ID', {}],
    ['zero ID', { workflow_run_id: 0 }],
    ['string ID', { workflow_run_id: '1001' }],
    ['unsafe ID', { workflow_run_id: Number.MAX_SAFE_INTEGER + 1 }]
  ]) {
    await t.test(name, async () => {
      const { result, polls, listCalls } = await runDispatchFixture({ responses: [response] });
      assert.equal(result.passed, false, 'a successful same-SHA run cannot stand in for the dispatch response');
      assert.deepEqual(polls, []);
      assert.equal(listCalls, 0);
      assert.match(result.summary, /\*\*not dispatched\*\*/);
    });
  }
});

test('runReleaseE2eGate uses only the returned dispatch ID and validates its terminal result', async t => {
  for (const [conclusion, headSha, verdict] of [
    ['success', TARGET_SHA, null],
    ['failure', TARGET_SHA, 'failure'],
    ['cancelled', TARGET_SHA, 'cancelled'],
    ['success', OTHER_SHA, 'sha mismatch']
  ]) {
    await t.test(verdict ?? 'success', async () => {
      const { result, polls, listCalls } = await runDispatchFixture({
        responses: [{ workflow_run_id: 1001 }],
        childStatus: { status: 'completed', conclusion, headSha }
      });
      assert.equal(result.passed, verdict === null);
      assert.deepEqual(polls.map(([id]) => id), [1001]);
      assert.equal(listCalls, 0);
      assert.match(result.summary, /\/actions\/runs\/1001\)/);
      if (verdict) assert.ok(result.failures[0].status.startsWith(verdict));
    });
  }
});

test('runReleaseE2eGate rejects the same run ID returned for distinct dispatches', async () => {
  const { result, polls } = await runDispatchFixture({
    responses: [{ workflow_run_id: 1001 }, { workflow_run_id: 1001 }]
  });
  assert.equal(result.passed, false);
  assert.deepEqual(polls, [[1001, 0]]);
  assert.match(result.summary, /\| e2e-telemetry\.yml \| - \| \*\*not dispatched\*\*/);
});

test('runReleaseE2eGate observes a successful retry of the same child before the other suites finish', async () => {
  const { result, polls } = await runDispatchFixture({
    responses: [{ workflow_run_id: 1001 }, { workflow_run_id: 1002 }],
    pollIntervalMs: 10,
    readChildStatus: (id, elapsed) => ({
      headSha: TARGET_SHA,
      ...(elapsed === 0 && id === 1001
        ? { status: 'completed', conclusion: 'failure' }
        : elapsed < 20
          ? { status: 'in_progress', conclusion: null }
          : { status: 'completed', conclusion: 'success' })
    })
  });
  assert.equal(result.passed, true);
  assert.deepEqual(polls.filter(([id]) => id === 1001).map(([, time]) => time), [0, 10, 20]);
});

test('runReleaseE2eGate rechecks a failure discovered during the last active poll pass', async () => {
  const failure = { headSha: TARGET_SHA, status: 'completed', conclusion: 'failure' };
  const success = { headSha: TARGET_SHA, status: 'completed', conclusion: 'success' };
  const active = { headSha: TARGET_SHA, status: 'in_progress', conclusion: null };
  const runCase = (...retryViews) => {
    const views = new Map([[1001, [failure, ...retryViews]], [1002, [success]]]);
    return runDispatchFixture({
      responses: [{ workflow_run_id: 1001 }, { workflow_run_id: 1002 }],
      pollIntervalMs: 10,
      readChildStatus: id => {
        const view = views.get(id)?.shift();
        assert.ok(view, `Unexpected view of ${id}`);
        if (view instanceof Error) throw view;
        return view;
      }
    });
  };

  const retried = await runCase(active, success);
  assert.deepEqual(retried.polls, [[1001, 0], [1002, 0], [1001, 0], [1001, 10]]);
  assert.equal(retried.result.passed, true);

  const terminalPolls = [[1001, 0], [1002, 0], [1001, 0]];
  const failed = await runCase(failure);
  assert.deepEqual(failed.polls, terminalPolls);
  assert.equal(failed.result.failures[0]?.status, 'failure');

  const wrongSha = await runCase({ ...success, headSha: OTHER_SHA });
  assert.deepEqual(wrongSha.polls, terminalPolls);
  assert.equal(wrongSha.result.failures[0]?.status, 'sha mismatch');

  const unavailable = await runCase(new Error('gh: Service Unavailable (HTTP 503)'));
  assert.deepEqual(unavailable.polls, terminalPolls);
  assert.equal(unavailable.result.failures[0]?.status, 'failure');
  assert.equal(unavailable.result.failures[0]?.detail, 'conclusion=failure');
  assert.doesNotMatch(unavailable.result.summary, /run lookup failed|timed out|HTTP 503/);
});

test('runReleaseE2eGate includes setup and dispatch in its total deadline', async () => {
  const { result, elapsed, timeouts } = await runDispatchFixture({
    responses: [{ workflow_run_id: 1001 }],
    childStatus: { headSha: TARGET_SHA, status: 'in_progress', conclusion: null },
    setupMs: 70
  });
  assert.ok(elapsed <= 100, `the 100 ms gate budget took ${elapsed} ms`);
  assert.deepEqual(timeouts, [100, 65, 65, 30]);
  assert.equal(result.passed, false);
  assert.match(result.summary, /\/actions\/runs\/1001\).*\*\*timed out \(in_progress\)\*\*/);
});

test('runReleaseE2eGate marks suites that could not start before the deadline', async () => {
  const { result, elapsed, polls } = await runDispatchFixture({
    responses: [{ workflow_run_id: 1001 }, { workflow_run_id: 1002 }],
    setupMs: 100,
    expectedDispatches: 1
  });
  assert.equal(elapsed, 100);
  assert.deepEqual(polls, []);
  assert.equal(result.passed, false);
  assert.match(result.summary, /\/actions\/runs\/1001\).*timed out/);
  assert.match(result.summary, /\| e2e-telemetry\.yml \| - \| \*\*not dispatched \(deadline expired\)\*\*/);
});

test('runReleaseE2eGate does not start another poll after the deadline expires mid-lap', async () => {
  const { result, elapsed, polls } = await runDispatchFixture({
    responses: [{ workflow_run_id: 1001 }, { workflow_run_id: 1002 }],
    childStatus: { headSha: TARGET_SHA, status: 'in_progress', conclusion: null },
    setupMs: 70,
    firstPollMs: 30
  });
  assert.ok(polls.every(([, startedAt]) => startedAt < 100), `polls started at ${JSON.stringify(polls)}`);
  assert.deepEqual(polls, [[1001, 70]]);
  assert.ok(elapsed <= 100, `the 100 ms gate budget took ${elapsed} ms`);
  assert.equal(result.passed, false);
  assert.match(result.summary, /\/actions\/runs\/1002\).*timed out/);
});

test('runReleaseE2eGate does not overwrite timeout status or HTTP diagnostics when poll fails on deadline', async () => {
  const repo = '0xMiden/wallet';
  const runCase = async pollErrors => {
    let clock = 0;
    let pollIndex = 0;
    const warnings = [];
    const result = await runReleaseE2eGate({
      repo,
      ref: 'main',
      event: 'schedule',
      request: '',
      suites: [{ file: 'e2e-android.yml', inputs: { network: 'testnet' } }],
      now: () => clock,
      sleep: async ms => {
        clock += ms;
      },
      gh: async args => {
        if (args[1] === `repos/${repo}/commits/main`) return { stdout: TARGET_SHA };
        if (args[1] === `repos/${repo}/git/ref/tags/main`) throw new Error('not a tag');
        if (args[1] === `repos/${repo}/actions/workflows/e2e-android.yml/dispatches`) {
          return { stdout: JSON.stringify({ workflow_run_id: 1001 }) };
        }
        if (args[0] === 'run' && args[1] === 'view') {
          const step = pollErrors[pollIndex++];
          clock += step.advanceMs;
          if (step.error) throw step.error;
          return { stdout: JSON.stringify(step.value) };
        }
        throw new Error(`unexpected command ${args.join(' ')}`);
      },
      log: () => {},
      warn: msg => warnings.push(msg),
      dispatchDelayMs: 0,
      pollIntervalMs: 95,
      waitTimeoutMs: 100
    });
    return { result, warnings };
  };

  // Poll 1 sees in_progress; poll 2 is killed by SIGKILL right at the deadline (remainingMs() === 0).
  const killedAfterProgress = await runCase([
    { advanceMs: 0, value: { status: 'in_progress', conclusion: null, headSha: TARGET_SHA } },
    { advanceMs: 5, error: Object.assign(new Error('Command killed'), { killed: true }) }
  ]);
  assert.equal(killedAfterProgress.result.failures[0]?.status, 'timed out (in_progress)');
  assert.equal(
    killedAfterProgress.result.failures[0]?.detail,
    'run did not complete before the gate wait timeout'
  );
  assert.match(killedAfterProgress.result.summary, /\*\*timed out \(in_progress\)\*\*/);

  // Poll 1 fails with HTTP 503; poll 2 finishes past the deadline with a generic error.
  const pastDeadlineAfterHttp = await runCase([
    { advanceMs: 0, error: new Error('gh: Service Unavailable (HTTP 503)') },
    { advanceMs: 10, error: new Error('aborted past deadline') }
  ]);
  assert.equal(pastDeadlineAfterHttp.result.failures[0]?.detail, 'run lookup failed (HTTP 503)');
  assert.match(
    pastDeadlineAfterHttp.result.failures[0]?.status ?? '',
    /timed out \(unknown\); run lookup failed \(HTTP 503\)/
  );

  // Poll 1 sees in_progress; poll 2 expires between the for-loop check and runGh.
  let postSleepNowCalls = 0;
  let slept = false;
  let clock2 = 0;
  const expiredInRunGh = await runReleaseE2eGate({
    repo,
    ref: 'main',
    event: 'schedule',
    request: '',
    suites: [{ file: 'e2e-android.yml', inputs: { network: 'testnet' } }],
    now: () => {
      if (slept) {
        postSleepNowCalls += 1;
        if (postSleepNowCalls === 3) clock2 = 100;
      }
      return clock2;
    },
    sleep: async ms => {
      clock2 += ms;
      slept = true;
    },
    gh: async args => {
      if (args[1] === `repos/${repo}/commits/main`) return { stdout: TARGET_SHA };
      if (args[1] === `repos/${repo}/git/ref/tags/main`) throw new Error('not a tag');
      if (args[1] === `repos/${repo}/actions/workflows/e2e-android.yml/dispatches`) {
        return { stdout: JSON.stringify({ workflow_run_id: 1001 }) };
      }
      if (args[0] === 'run' && args[1] === 'view') {
        return { stdout: JSON.stringify({ status: 'in_progress', conclusion: null, headSha: TARGET_SHA }) };
      }
      throw new Error(`unexpected command ${args.join(' ')}`);
    },
    log: () => {},
    warn: () => {},
    dispatchDelayMs: 0,
    pollIntervalMs: 95,
    waitTimeoutMs: 100
  });
  assert.equal(expiredInRunGh.failures[0]?.status, 'timed out (in_progress)');
  assert.equal(expiredInRunGh.failures[0]?.detail, 'run did not complete before the gate wait timeout');
});

test('runReleaseE2eGate classifies pre-invocation dispatch deadline expiration without a warning', async () => {
  const repo = '0xMiden/wallet';
  let postTagNowCalls = 0;
  let clock = 0;
  const warnings = [];
  const result = await runReleaseE2eGate({
    repo,
    ref: 'main',
    event: 'schedule',
    request: '',
    suites: [{ file: 'e2e-android.yml', inputs: { network: 'testnet' } }],
    now: () => {
      // 1: dispatch loop remainingMs() === 0 check; 2: runGh timeoutMs check -> expires right at runGh.
      if (postTagNowCalls > 0) {
        postTagNowCalls += 1;
        if (postTagNowCalls === 3) clock = 100;
      }
      return clock;
    },
    sleep: async ms => {
      clock += ms;
    },
    gh: async args => {
      if (args[1] === `repos/${repo}/commits/main`) return { stdout: TARGET_SHA };
      if (args[1] === `repos/${repo}/git/ref/tags/main`) {
        postTagNowCalls = 1;
        throw new Error('not a tag');
      }
      throw new Error(`unexpected command ${args.join(' ')}`);
    },
    log: () => {},
    warn: msg => warnings.push(msg),
    dispatchDelayMs: 0,
    pollIntervalMs: 50,
    waitTimeoutMs: 100
  });
  assert.equal(result.passed, false);
  assert.equal(result.failures[0]?.status, 'not dispatched (deadline expired)');
  assert.equal(result.failures[0]?.detail, 'gate deadline expired before dispatch');
  assert.equal(warnings.some(w => w.includes('could not dispatch')), false);
});

test('runReleaseE2eGate reuses recent green bot-dispatched and cronOwned schedule runs on the exact SHA', async () => {
  const repo = '0xMiden/wallet';
  const nowMs = Date.UTC(2026, 11, 15, 12, 0, 0);
  const freshUpdatedAt = new Date(nowMs - 2 * 60 * 60_000).toISOString();
  const staleUpdatedAt = new Date(nowMs - 26 * 60 * 60_000).toISOString();
  const dispatched = [];

  const result = await runReleaseE2eGate({
    repo,
    ref: 'main',
    event: 'workflow_dispatch',
    request: 'release-e2e reuse-1',
    suites: [
      { file: 'e2e-dapp.yml', inputs: { network: 'testnet' } },
      { file: 'e2e-stress.yml', inputs: {}, cronOwned: true },
      { file: 'e2e-bridge.yml', inputs: {} },
      { file: 'e2e-blockchain.yml', inputs: { network: 'testnet' } },
      { file: 'e2e-upgrade.yml', inputs: {} },
      { file: 'e2e-live-push.yml', inputs: {}, trustedReleaseRefOnly: true }
    ],
    nowWall: () => nowMs,
    gh: async args => {
      if (args[1] === `repos/${repo}/commits/main`) return { stdout: TARGET_SHA };
      if (args[1] === `repos/${repo}/git/ref/tags/main`) throw new Error('HTTP 404');
      if (args[0] === 'api' && args[1]?.includes('/runs?')) {
        if (args[1].includes('e2e-dapp.yml')) {
          return {
            stdout: JSON.stringify({
              workflow_runs: [
                {
                  id: 901,
                  status: 'completed',
                  conclusion: 'success',
                  event: 'workflow_dispatch',
                  head_branch: 'main',
                  head_sha: TARGET_SHA,
                  actor: { login: 'github-actions[bot]' },
                  triggering_actor: { login: 'github-actions[bot]' },
                  updated_at: freshUpdatedAt,
                  html_url: 'https://github.com/0xMiden/wallet/actions/runs/901'
                }
              ]
            })
          };
        }
        if (args[1].includes('e2e-stress.yml')) {
          return {
            stdout: JSON.stringify({
              workflow_runs: [
                {
                  id: 902,
                  status: 'completed',
                  conclusion: 'success',
                  event: 'schedule',
                  head_branch: 'main',
                  head_sha: TARGET_SHA,
                  updated_at: freshUpdatedAt
                }
              ]
            })
          };
        }
        if (args[1].includes('e2e-bridge.yml')) {
          return {
            stdout: JSON.stringify({
              workflow_runs: [
                {
                  id: 903,
                  status: 'completed',
                  conclusion: 'success',
                  event: 'workflow_dispatch',
                  head_branch: 'main',
                  head_sha: TARGET_SHA,
                  actor: { login: 'human-dev' },
                  updated_at: freshUpdatedAt
                },
                {
                  id: 904,
                  status: 'completed',
                  conclusion: 'success',
                  event: 'schedule',
                  head_branch: 'main',
                  head_sha: TARGET_SHA,
                  updated_at: freshUpdatedAt
                },
                {
                  id: 905,
                  status: 'completed',
                  conclusion: 'success',
                  event: 'workflow_dispatch',
                  head_branch: 'main',
                  head_sha: TARGET_SHA,
                  actor: { login: 'github-actions[bot]' },
                  updated_at: staleUpdatedAt
                }
              ]
            })
          };
        }
        if (args[1].includes('e2e-blockchain.yml')) {
          return {
            stdout: JSON.stringify({
              workflow_runs: [
                {
                  id: 906,
                  status: 'completed',
                  conclusion: 'success',
                  event: 'workflow_dispatch',
                  head_branch: 'next',
                  head_sha: TARGET_SHA,
                  actor: { login: 'github-actions[bot]' },
                  updated_at: freshUpdatedAt
                }
              ]
            })
          };
        }
        if (args[1].includes('e2e-upgrade.yml')) {
          throw new Error('HTTP 502 Bad Gateway');
        }
        if (args[1].includes('e2e-live-push.yml')) {
          return {
            stdout: JSON.stringify({
              workflow_runs: [
                {
                  id: 907,
                  status: 'completed',
                  conclusion: 'success',
                  event: 'workflow_dispatch',
                  head_branch: 'main',
                  head_sha: OTHER_SHA,
                  display_title: `Live Android push ${TARGET_SHA}`,
                  actor: { login: 'github-actions[bot]' },
                  updated_at: freshUpdatedAt
                }
              ]
            })
          };
        }
      }
      if (args[0] === 'api' && args[1]?.endsWith('/dispatches')) {
        const wf = args[1].split('/workflows/')[1].split('/')[0];
        dispatched.push(wf);
        const runId = 1000 + dispatched.length;
        return { stdout: JSON.stringify({ workflow_run_id: runId }) };
      }
      if (args[0] === 'run' && args[1] === 'view') {
        return { stdout: JSON.stringify({ status: 'completed', conclusion: 'success', headSha: TARGET_SHA }) };
      }
      throw new Error(`unexpected command ${args.join(' ')}`);
    },
    log: () => {},
    warn: () => {},
    dispatchDelayMs: 0,
    pollIntervalMs: 1
  });

  assert.equal(result.passed, true);
  assert.deepEqual(dispatched, ['e2e-bridge.yml', 'e2e-blockchain.yml', 'e2e-upgrade.yml', 'nightly-e2e.yml']);
  assert.match(
    result.summary,
    /\| \[e2e-dapp\.yml\]\(https:\/\/github\.com\/0xMiden\/wallet\/actions\/runs\/901\) \| `123456789` \| reused \(success\) \|/
  );
  assert.match(
    result.summary,
    /\| \[e2e-stress\.yml\]\(https:\/\/github\.com\/0xMiden\/wallet\/actions\/runs\/902\) \| `123456789` \| reused \(success\) \|/
  );
  assert.match(
    result.summary,
    /\| \[e2e-live-push\.yml\]\(https:\/\/github\.com\/0xMiden\/wallet\/actions\/runs\/907\) \| `123456789` \| reused \(success\) \|/
  );
  assert.match(result.summary, /\| \[e2e-bridge\.yml\].*\| success \|/);
});

test('findReusableGreenRun and runReleaseE2eGate restrict reuse to trusted refs and main/verified-tag branches', async t => {
  const repo = '0xMiden/wallet';
  const nowMs = Date.UTC(2026, 11, 15, 12, 0, 0);
  const freshUpdatedAt = new Date(nowMs - 2 * 60 * 60_000).toISOString();

  const makeRun = (id, overrides = {}) => ({
    id,
    status: 'completed',
    conclusion: 'success',
    event: 'workflow_dispatch',
    head_branch: 'main',
    head_sha: TARGET_SHA,
    actor: { login: 'github-actions[bot]' },
    triggering_actor: { login: 'github-actions[bot]' },
    updated_at: freshUpdatedAt,
    ...overrides
  });

  // 1. Direct findReusableGreenRun guard checks
  const directCases = [
    {
      name: 'untrusted feature branch ref cannot reuse main green run',
      ref: 'feat/branch',
      isTag: false,
      entry: { file: 'e2e-dapp.yml', inputs: {}, cronOwned: false },
      runs: [makeRun(101, { head_branch: 'main' })]
    },
    {
      name: 'next ref cannot reuse cronOwned schedule run on head_branch next',
      ref: 'next',
      isTag: false,
      entry: { file: 'e2e-stress.yml', inputs: {}, cronOwned: true },
      runs: [makeRun(102, { event: 'schedule', head_branch: 'next', actor: undefined, triggering_actor: undefined })]
    },
    {
      name: 'main ref cannot reuse cronOwned schedule run from non-main branch feat/other',
      ref: 'main',
      isTag: false,
      entry: { file: 'e2e-stress.yml', inputs: {}, cronOwned: true },
      runs: [
        makeRun(103, { event: 'schedule', head_branch: 'feat/other', actor: undefined, triggering_actor: undefined })
      ]
    },
    {
      name: 'main ref cannot reuse bot-dispatched run from feat/other or tag branch',
      ref: 'main',
      isTag: false,
      entry: { file: 'e2e-dapp.yml', inputs: {}, cronOwned: false },
      runs: [makeRun(104, { head_branch: 'feat/other' }), makeRun(105, { head_branch: 'v1.19.5' })]
    },
    {
      name: 'unverified tag-like branch ref cannot reuse main run when isTag is false',
      ref: 'v1.19.5',
      isTag: false,
      entry: { file: 'e2e-dapp.yml', inputs: {}, cronOwned: false },
      runs: [makeRun(106, { head_branch: 'main' })]
    }
  ];

  for (const tc of directCases) {
    await t.test(tc.name, async () => {
      const found = await findReusableGreenRun({
        runGh: async () => ({ stdout: JSON.stringify({ workflow_runs: tc.runs }) }),
        repo,
        ref: tc.ref,
        isTag: tc.isTag,
        entry: tc.entry,
        targetSha: TARGET_SHA,
        serverUrl: 'https://github.com',
        nowWall: () => nowMs,
        reuseMaxAgeMs: 24 * 60 * 60_000,
        usedRunIds: new Set()
      });
      assert.equal(found, null, tc.name);
    });
  }

  await t.test('verified release tag rejects feat/other and allows main or matching tag head_branch', async () => {
    const tagRejectFeat = await findReusableGreenRun({
      runGh: async () => ({ stdout: JSON.stringify({ workflow_runs: [makeRun(201, { head_branch: 'feat/other' })] }) }),
      repo,
      ref: 'v1.19.5',
      isTag: true,
      entry: { file: 'e2e-dapp.yml', inputs: {}, cronOwned: false },
      targetSha: TARGET_SHA,
      serverUrl: 'https://github.com',
      nowWall: () => nowMs,
      reuseMaxAgeMs: 24 * 60 * 60_000,
      usedRunIds: new Set()
    });
    assert.equal(tagRejectFeat, null, 'verified release tag must reject feat/other bot run');

    const tagAllowOwnHead = await findReusableGreenRun({
      runGh: async () => ({ stdout: JSON.stringify({ workflow_runs: [makeRun(202, { head_branch: 'v1.19.5' })] }) }),
      repo,
      ref: 'v1.19.5',
      isTag: true,
      entry: { file: 'e2e-dapp.yml', inputs: {}, cronOwned: false },
      targetSha: TARGET_SHA,
      serverUrl: 'https://github.com',
      nowWall: () => nowMs,
      reuseMaxAgeMs: 24 * 60 * 60_000,
      usedRunIds: new Set()
    });
    assert.equal(tagAllowOwnHead?.databaseId, 202, 'verified release tag may reuse green bot run from matching tag');

    const releaseEventAllowMain = await findReusableGreenRun({
      runGh: async () => ({ stdout: JSON.stringify({ workflow_runs: [makeRun(203, { head_branch: 'main' })] }) }),
      repo,
      ref: 'v1.19.5',
      event: 'release',
      isTag: false,
      entry: { file: 'e2e-dapp.yml', inputs: {}, cronOwned: false },
      targetSha: TARGET_SHA,
      serverUrl: 'https://github.com',
      nowWall: () => nowMs,
      reuseMaxAgeMs: 24 * 60 * 60_000,
      usedRunIds: new Set()
    });
    assert.equal(releaseEventAllowMain?.databaseId, 203, 'release event may reuse green bot run from main');
  });

  // 2. End-to-end runReleaseE2eGate rejects reuse on untrusted refs even when main green runs share TARGET_SHA
  for (const untrustedRef of ['feat/branch', 'v1.19.5']) {
    await t.test(`untrusted ref ${untrustedRef} dispatches fresh instead of reusing main`, async () => {
      const dispatched = [];
      const reuseQueries = [];
      const result = await runReleaseE2eGate({
        repo,
        ref: untrustedRef,
        event: 'workflow_dispatch',
        request: 'release-e2e untrusted-1',
        suites: [
          { file: 'e2e-dapp.yml', inputs: {} },
          { file: 'e2e-stress.yml', inputs: {}, cronOwned: true }
        ],
        nowWall: () => nowMs,
        gh: async args => {
          if (args[0] === 'api' && args[1] === `repos/${repo}/commits/${untrustedRef}`) {
            return { stdout: TARGET_SHA };
          }
          if (args[0] === 'api' && args[1] === `repos/${repo}/git/ref/tags/${untrustedRef}`) {
            throw new Error('HTTP 404: Not Found');
          }
          if (args[0] === 'api' && args[1]?.includes('/runs?')) {
            reuseQueries.push(args[1]);
            return {
              stdout: JSON.stringify({
                workflow_runs: [
                  makeRun(301, { head_branch: 'main' }),
                  makeRun(302, {
                    event: 'schedule',
                    head_branch: 'main',
                    actor: undefined,
                    triggering_actor: undefined
                  })
                ]
              })
            };
          }
          if (args[0] === 'api' && args[1]?.endsWith('/dispatches')) {
            const wf = args[1].split('/workflows/')[1].split('/')[0];
            dispatched.push(wf);
            return { stdout: JSON.stringify({ workflow_run_id: 2000 + dispatched.length }) };
          }
          if (args[0] === 'run' && args[1] === 'view') {
            return { stdout: JSON.stringify({ status: 'completed', conclusion: 'success', headSha: TARGET_SHA }) };
          }
          throw new Error(`unexpected command ${args.join(' ')}`);
        },
        log: () => {},
        warn: () => {},
        dispatchDelayMs: 0,
        pollIntervalMs: 1
      });
      assert.equal(result.passed, true);
      assert.deepEqual(reuseQueries, [], `${untrustedRef} should not even query reusable runs`);
      assert.deepEqual(
        dispatched,
        ['e2e-dapp.yml', 'e2e-stress.yml', 'nightly-e2e.yml'],
        `${untrustedRef} must dispatch fresh instead of reusing main`
      );
    });
  }

  // 3. End-to-end verified release tag v1.19.5 reuses main (including trustedReleaseRefOnly) and rejects feat/other
  await t.test('verified release tag v1.19.5 reuses main and rejects feat/other', async () => {
    const tagDispatched = [];
    const tagResult = await runReleaseE2eGate({
      repo,
      ref: 'v1.19.5',
      event: 'workflow_dispatch',
      request: 'release-e2e tag-1',
      suites: [
        { file: 'e2e-dapp.yml', inputs: {} },
        { file: 'e2e-bridge.yml', inputs: {} },
        { file: 'e2e-live-push.yml', inputs: {}, trustedReleaseRefOnly: true }
      ],
      nowWall: () => nowMs,
      gh: async args => {
        if (args[0] === 'api' && args[1] === `repos/${repo}/commits/v1.19.5`) {
          return { stdout: TARGET_SHA };
        }
        if (args[0] === 'api' && args[1] === `repos/${repo}/git/ref/tags/v1.19.5`) {
          return { stdout: '' };
        }
        if (args[0] === 'api' && args[1]?.includes('/workflows/e2e-dapp.yml/runs?')) {
          return { stdout: JSON.stringify({ workflow_runs: [makeRun(401, { head_branch: 'main' })] }) };
        }
        if (args[0] === 'api' && args[1]?.includes('/workflows/e2e-bridge.yml/runs?')) {
          return { stdout: JSON.stringify({ workflow_runs: [makeRun(402, { head_branch: 'feat/other' })] }) };
        }
        if (args[0] === 'api' && args[1]?.includes('/workflows/e2e-live-push.yml/runs?')) {
          return {
            stdout: JSON.stringify({
              workflow_runs: [
                makeRun(403, {
                  head_branch: 'main',
                  head_sha: OTHER_SHA,
                  display_title: `Live Android push ${TARGET_SHA}`
                })
              ]
            })
          };
        }
        if (args[0] === 'api' && args[1]?.endsWith('/dispatches')) {
          const wf = args[1].split('/workflows/')[1].split('/')[0];
          tagDispatched.push(wf);
          return { stdout: JSON.stringify({ workflow_run_id: 3000 + tagDispatched.length }) };
        }
        if (args[0] === 'run' && args[1] === 'view') {
          return {
            stdout: JSON.stringify({
              status: 'completed',
              conclusion: 'success',
              headSha: TARGET_SHA,
              headBranch: 'main',
              displayTitle: `Live Android push ${TARGET_SHA}`
            })
          };
        }
        throw new Error(`unexpected command ${args.join(' ')}`);
      },
      log: () => {},
      warn: () => {},
      dispatchDelayMs: 0,
      pollIntervalMs: 1
    });
    assert.equal(tagResult.passed, true);
    assert.deepEqual(tagDispatched, ['e2e-bridge.yml', 'nightly-e2e.yml']);
    assert.match(tagResult.summary, /\/runs\/401\).*reused \(success\)/);
    assert.match(tagResult.summary, /\/runs\/403\).*reused \(success\)/);
  });
});

test('runReleaseE2eGate never reuses runs when forceRerun is true or on schedule', async () => {
  const repo = '0xMiden/wallet';
  for (const scenario of [
    {
      event: 'workflow_dispatch',
      forceRerun: true,
      request: 'release-e2e force-1',
      expected: ['e2e-dapp.yml', 'nightly-e2e.yml']
    },
    { event: 'schedule', forceRerun: false, request: '', expected: ['e2e-dapp.yml'] }
  ]) {
    let runLookups = 0;
    const dispatched = [];
    const result = await runReleaseE2eGate({
      repo,
      ref: 'main',
      event: scenario.event,
      request: scenario.request,
      forceRerun: scenario.forceRerun,
      suites: [{ file: 'e2e-dapp.yml', inputs: { network: 'testnet' } }],
      gh: async args => {
        if (args[1] === `repos/${repo}/commits/main`) return { stdout: TARGET_SHA };
        if (args[1] === `repos/${repo}/git/ref/tags/main`) throw new Error('HTTP 404');
        if (args[0] === 'api' && args[1]?.includes('/runs?')) {
          runLookups += 1;
          return { stdout: JSON.stringify({ workflow_runs: [] }) };
        }
        if (args[0] === 'api' && args[1]?.endsWith('/dispatches')) {
          dispatched.push(args[1].split('/workflows/')[1].split('/')[0]);
          return { stdout: JSON.stringify({ workflow_run_id: 2000 + dispatched.length }) };
        }
        if (args[0] === 'run' && args[1] === 'view') {
          return { stdout: JSON.stringify({ status: 'completed', conclusion: 'success', headSha: TARGET_SHA }) };
        }
        throw new Error(`unexpected command ${args.join(' ')}`);
      },
      log: () => {},
      warn: () => {},
      dispatchDelayMs: 0,
      pollIntervalMs: 1
    });
    assert.equal(result.passed, true);
    assert.equal(runLookups, 0);
    assert.deepEqual(dispatched, scenario.expected);
  }
});
