/** @jest-environment node */
import { readMainnetJson } from './mainnet-read-json.mjs';
import {
  chooseSwapCheckpoint,
  github,
  knownUnspentScheduledSwap,
  swapStepAttempted
} from './mainnet-swap-artifacts.mjs';

const baseline = 42966766471;
const run = (id: number) => ({ id });
const artifact = (name: string, expired = false) => ({ name, expired });
const steps = (name: string, conclusion: string | null = 'success') => ({
  jobs: [{ steps: [{ name, status: 'completed', conclusion }] }]
});

describe('cancelled schedule reconciliation', () => {
  const digest = '0c865198fefc4e4146bb026195f60f1758ceaf63752eda34513bacf31d47d8c3';
  const source = {
    id: 45118679621,
    workflow_id: 391951744,
    event: 'schedule',
    head_branch: 'main',
    head_sha: '78290ae5ed11aa3a87dd32e47f7cb27c5e93c4bc',
    run_attempt: 1,
    status: 'completed',
    conclusion: 'cancelled',
    repository: { id: 853430876 }
  };
  const audit = {
    id: 45119437266,
    workflow_id: 415130600,
    event: 'push',
    head_branch: 'wiktor/scheduled-45118679621-readonly',
    head_sha: '2bdde361fcc6f341640d2574e80ba90ae6c058fe',
    run_attempt: 1,
    status: 'completed',
    conclusion: 'success',
    repository: { id: 853430876 }
  };
  const jobs = {
    jobs: [
      {
        steps: [
          ...steps('Upload swap SDK forward authority', 'cancelled').jobs[0].steps,
          ...steps('Upload swap SDK forward claim authority', 'skipped').jobs[0].steps,
          ...steps('Retain mainnet swap checkpoint').jobs[0].steps
        ]
      }
    ]
  };
  it('reconciles only the exact cancelled checkpoint with its successful independent custody audit', () => {
    expect(knownUnspentScheduledSwap(digest, source, jobs, audit)).toBe(true);
    expect(knownUnspentScheduledSwap('0'.repeat(64), source, jobs, audit)).toBe(false);
    expect(knownUnspentScheduledSwap(digest, { ...source, run_attempt: 2 }, jobs, audit)).toBe(false);
    expect(knownUnspentScheduledSwap(digest, source, steps('Upload swap SDK forward authority'), audit)).toBe(false);
    expect(knownUnspentScheduledSwap(digest, source, jobs, { ...audit, conclusion: 'failure' })).toBe(false);
  });
});

describe.each([
  {
    label: 'scheduled nightly',
    digest: '67982ddfbe34a08e5ffaf46e33530efb9b3fc8d06d52148b74152d3ca0bc0775',
    runId: 48937151251,
    event: 'schedule',
    head: '36787b498c9ab83dc7b585ad502ea4cb46ea1cf8',
    jobId: 150513123937,
    auditId: 49041024143,
    auditWorkflowId: 451620432,
    auditBranch: 'audit/swap-custody-stable-48937151251',
    auditHead: '89d57347ae33184a001fbb88f9baf1dcf7f6711b'
  },
  {
    label: 'private recording',
    digest: '6b83ed8cdefa6175150aac9332eeec528fa0a9f34307190c0b19b23bca708cbd',
    runId: 49134684242,
    event: 'workflow_dispatch',
    head: '36555f5db41ca2594b8c89e4942a1e5fb5718ee9',
    jobId: 151145598672,
    auditId: 49136942572,
    auditWorkflowId: 452484227,
    auditBranch: 'audit/swap-custody-extended2-49134684242',
    auditHead: 'c71b06c5ca1d71079504034be7a36174541ff1d4'
  },
  {
    label: 'carried-over scheduled nightly 49221248529',
    digest: '5087dc38eb67895b10c8787f8d60c50b69cc05a414484dacd752f8cfaef2bfa7',
    runId: 49221248529,
    event: 'schedule',
    head: 'be8834beb6cc838ba79c14427718640cc9cf64b5',
    jobId: 151423150442,
    auditId: 49859655112,
    auditWorkflowId: 456849119,
    auditBranch: 'audit/swap-custody-v2-49221248529',
    auditHead: 'a7929da403151de6d24224cd7725c5ee14d14f65'
  }
])('interrupted Swap reconciliation for $label', proof => {
  const { digest } = proof;
  const source = {
    id: proof.runId,
    workflow_id: 391951744,
    event: proof.event,
    head_branch: 'main',
    head_sha: proof.head,
    run_attempt: 1,
    status: 'completed',
    conclusion: 'failure',
    repository: { id: 853430876 }
  };
  const audit = {
    id: proof.auditId,
    workflow_id: proof.auditWorkflowId,
    event: 'push',
    head_branch: proof.auditBranch,
    head_sha: proof.auditHead,
    run_attempt: 1,
    status: 'completed',
    conclusion: 'success',
    repository: { id: 853430876 }
  };
  const jobs = {
    jobs: [{
      id: proof.jobId,
      name: 'Chrome mainnet round trip',
      conclusion: 'failure',
      steps: [
        ...steps('Upload mainnet swap forward authorization').jobs[0].steps,
        ...steps('Run mainnet swap forward').jobs[0].steps,
        ...steps('Upload swap SDK forward authority', 'failure').jobs[0].steps,
        ...steps('Upload swap SDK forward claim authority', 'skipped').jobs[0].steps,
        ...steps('Wait for mainnet swap forward', 'skipped').jobs[0].steps,
        ...steps('Retain mainnet swap checkpoint').jobs[0].steps
      ]
    }]
  };

  it('accepts the exact interrupted checkpoint and successful custody audit', () => {
    expect(knownUnspentScheduledSwap(digest, source, jobs, audit)).toBe(true);
  });

  it('rejects altered checkpoint bytes, an attempt with SDK authority, and an unqualified audit', () => {
    const withAuthority = {
      jobs: [{ ...jobs.jobs[0], steps: jobs.jobs[0].steps.map(step =>
        step.name === 'Upload swap SDK forward authority' ? { ...step, conclusion: 'success' } : step
      ) }]
    };
    expect(knownUnspentScheduledSwap('0'.repeat(64), source, jobs, audit)).toBe(false);
    expect(knownUnspentScheduledSwap(digest, { ...source, run_attempt: 2 }, jobs, audit)).toBe(false);
    expect(knownUnspentScheduledSwap(digest, source, withAuthority, audit)).toBe(false);
    expect(knownUnspentScheduledSwap(digest, source, jobs, { ...audit, conclusion: 'failure' })).toBe(false);
    expect(knownUnspentScheduledSwap(digest, { ...source, event: 'push' }, jobs, audit)).toBe(false);
    expect(knownUnspentScheduledSwap(digest, source, jobs, { ...audit, id: proof.auditId + 1 })).toBe(false);
    expect(knownUnspentScheduledSwap(digest, source, jobs, { ...audit, head_sha: source.head_sha })).toBe(false);
  });
});

describe('mainnet swap recovery artifact discovery', () => {
  const readOnlyLegacyRun = {
    id: 43562192705,
    head_sha: '46d7fcf8ac612ca48997753574b53b308e365070',
    head_branch: 'main',
    event: 'schedule',
    run_attempt: 1
  };
  const readOnlyLegacyReport = {
    id: 14100963457,
    name: 'mainnet-agglayer-43562192705',
    expired: false,
    digest: 'sha256:dbf7bc5943653fc30cb53f633fc9db1e059f6ab06b17f850e9cfe5135cbcaedb',
    workflow_run: {
      id: readOnlyLegacyRun.id,
      head_sha: readOnlyLegacyRun.head_sha,
      head_branch: 'main',
      repository_id: 853430876,
      head_repository_id: 853430876
    }
  };
  const retainedSwapRun = 43527071078;
  const legacyHistory = (
    candidate = readOnlyLegacyRun,
    report = readOnlyLegacyReport,
    duplicate = false,
    conclusion = 'failure',
    stage = 'Run the mainnet AggLayer loop'
  ) =>
    chooseSwapCheckpoint(
      [candidate, run(retainedSwapRun), run(baseline)],
      async id => ({
        artifacts:
          id === candidate.id ? (duplicate ? [report, report] : [report]) : [artifact(`mainnet-swap-final-${id}`)]
      }),
      async id => (id === candidate.id ? steps(stage, conclusion) : { jobs: [] }),
      baseline
    );
  it('reconciles the exact immutable pre-deposit indexer failure without losing the older funded swap checkpoint', async () => {
    await expect(legacyHistory()).resolves.toEqual({
      runId: retainedSwapRun,
      name: `mainnet-swap-final-${retainedSwapRun}`,
      bootstrap: false
    });
  });
  it('reconciles the finalized reverted AggLayer deposit without discarding the original swap checkpoint', async () => {
    const source = {
      id: 46847058321,
      head_sha: '33437f36ff2f0ea9009d61cb8279920e7c211788',
      head_branch: 'main',
      event: 'workflow_dispatch',
      run_attempt: 1
    };
    const report = {
      id: 15591820224,
      name: 'mainnet-agglayer-46847058321',
      expired: false,
      digest: 'sha256:c4d5cea75fb3555f48cf90c2e6947ed903cb1648988a8362c2c7873fac966d80',
      workflow_run: {
        id: source.id,
        head_sha: source.head_sha,
        head_branch: 'main',
        repository_id: 853430876,
        head_repository_id: 853430876
      }
    };

    await expect(legacyHistory(source, report)).resolves.toEqual({
      runId: retainedSwapRun,
      name: `mainnet-swap-final-${retainedSwapRun}`,
      bootstrap: false
    });
    await expect(legacyHistory({ ...source, run_attempt: 2 }, report)).rejects.toThrow(/legacy|unresolved/i);
    await expect(legacyHistory({ ...source, event: 'schedule' }, report)).rejects.toThrow(/legacy|unresolved/i);
    await expect(legacyHistory(source, { ...report, expired: true })).rejects.toThrow(/legacy|unresolved/i);
  });

  it.each([
    ['different run', { id: 43562192706 }, {}],
    ['different source', { head_sha: '0'.repeat(40) }, {}],
    ['different branch', { head_branch: 'other' }, {}],
    ['different event', { event: 'workflow_dispatch' }, {}],
    ['different artifact', {}, { id: 14100963458 }],
    ['different digest', {}, { digest: 'sha256:' + '0'.repeat(64) }],
    ['expired report', {}, { expired: true }],
    ['different report name', {}, { name: 'mainnet-agglayer-other' }],
    ['different artifact origin', {}, { workflow_run: { ...readOnlyLegacyReport.workflow_run, id: 43562192706 } }],
    ['different repository', {}, { workflow_run: { ...readOnlyLegacyReport.workflow_run, repository_id: 1 } }],
    ['forked source', {}, { workflow_run: { ...readOnlyLegacyReport.workflow_run, head_repository_id: 1 } }],
    [
      'different report source',
      {},
      { workflow_run: { ...readOnlyLegacyReport.workflow_run, head_sha: '0'.repeat(40) } }
    ],
    ['different report branch', {}, { workflow_run: { ...readOnlyLegacyReport.workflow_run, head_branch: 'other' } }]
  ])('still blocks an uncertified legacy outcome: %s', async (_label, source, report) => {
    await expect(
      legacyHistory({ ...readOnlyLegacyRun, ...source }, { ...readOnlyLegacyReport, ...report })
    ).rejects.toThrow(/legacy|unresolved/i);
  });
  it('keeps a cancelled operation at the known source blocked', async () => {
    await expect(legacyHistory(readOnlyLegacyRun, readOnlyLegacyReport, false, 'cancelled')).rejects.toThrow(
      /legacy|unresolved/i
    );
  });
  it('never applies the AggLayer receipt to another legacy operation', async () => {
    await expect(
      legacyHistory(readOnlyLegacyRun, readOnlyLegacyReport, false, 'failure', 'Run USDCx bridge loops')
    ).rejects.toThrow(/legacy|unresolved/i);
  });
  it('rejects duplicate read-only reconciliation artifacts', async () => {
    await expect(legacyHistory(readOnlyLegacyRun, readOnlyLegacyReport, true)).rejects.toThrow(/legacy|unresolved/i);
  });
  describe('the pre-body native round trip failure', () => {
    const fixtureRun = {
      id: 45762536645,
      head_sha: '1838f5af5b61314c7d54389f27eb11755a49f594',
      head_branch: 'main',
      event: 'schedule',
      run_attempt: 1
    };
    const fixtureReport = {
      id: 15090921188,
      name: 'wallet-e2e-v1-45762536645-1-mainnet',
      expired: false,
      digest: 'sha256:35eedd0ea6211a2032d96d4c567bd9bab4d3ed2733a91563562fbeaf1ee608aa',
      workflow_run: {
        id: fixtureRun.id,
        head_sha: fixtureRun.head_sha,
        head_branch: 'main',
        repository_id: 853430876,
        head_repository_id: 853430876
      }
    };
    const nativeHistory = (
      candidate: typeof fixtureRun = fixtureRun,
      report: typeof fixtureReport = fixtureReport,
      duplicate = false,
      conclusion = 'failure',
      stage = 'Run native mainnet round trip'
    ) => legacyHistory(candidate, report as typeof readOnlyLegacyReport, duplicate, conclusion, stage);
    it('reconciles the exact immutable failure without losing the older funded swap checkpoint', async () => {
      await expect(nativeHistory()).resolves.toEqual({
        runId: retainedSwapRun,
        name: `mainnet-swap-final-${retainedSwapRun}`,
        bootstrap: false
      });
    });
    it.each([
      ['different run', { id: 45762536646 }, {}],
      ['different source', { head_sha: '0'.repeat(40) }, {}],
      ['different branch', { head_branch: 'other' }, {}],
      ['different event', { event: 'workflow_dispatch' }, {}],
      ['different artifact', {}, { id: 15090921189 }],
      ['different digest', {}, { digest: 'sha256:' + '0'.repeat(64) }],
      ['expired report', {}, { expired: true }],
      ['different report name', {}, { name: 'wallet-e2e-v1-45762536645-1-agglayer' }],
      ['different artifact origin', {}, { workflow_run: { ...fixtureReport.workflow_run, id: 45762536646 } }],
      ['forked source', {}, { workflow_run: { ...fixtureReport.workflow_run, head_repository_id: 1 } }]
    ])('still blocks an uncertified outcome: %s', async (_label, source, report) => {
      await expect(nativeHistory({ ...fixtureRun, ...source }, { ...fixtureReport, ...report })).rejects.toThrow(
        /legacy|unresolved/i
      );
    });
    it('keeps a cancelled native round trip blocked', async () => {
      await expect(nativeHistory(fixtureRun, fixtureReport, false, 'cancelled')).rejects.toThrow(/legacy|unresolved/i);
    });
    it('never applies its receipt to another legacy operation of the same run', async () => {
      await expect(
        nativeHistory(fixtureRun, fixtureReport, false, 'failure', 'Run USDCx bridge loops')
      ).rejects.toThrow(/legacy|unresolved/i);
    });
    it('never lets one pinned receipt excuse the other pinned run', async () => {
      await expect(legacyHistory(readOnlyLegacyRun, fixtureReport as typeof readOnlyLegacyReport)).rejects.toThrow(
        /legacy|unresolved/i
      );
    });
    it('rejects duplicate reconciliation artifacts', async () => {
      await expect(nativeHistory(fixtureRun, fixtureReport, true)).rejects.toThrow(/legacy|unresolved/i);
    });
  });
  it('reconciles run 49896058787 native round trip failure after concurrent top-up settled cleanly', async () => {
    const source = {
      id: 49896058787,
      head_sha: '6a02857c3a9d46758fb2c1e6130940563ade0cfa',
      head_branch: 'main',
      event: 'workflow_dispatch',
      run_attempt: 1
    };
    const report = {
      id: 17044583018,
      name: 'wallet-e2e-v1-49896058787-1-mainnet',
      expired: false,
      digest: 'sha256:5834c4764b2c4551f93c71041d1cbc8f8112fd37eb4a9434e614b7e20cc4703a',
      workflow_run: {
        id: source.id,
        head_sha: source.head_sha,
        head_branch: 'main',
        repository_id: 853430876,
        head_repository_id: 853430876
      }
    };
    const runHistory = (
      candidate: typeof source = source,
      artifactReport: typeof report = report,
      conclusion = 'failure',
      stage = 'Run native mainnet round trip'
    ) => legacyHistory(candidate, artifactReport as typeof readOnlyLegacyReport, false, conclusion, stage);

    await expect(runHistory()).resolves.toEqual({
      runId: retainedSwapRun,
      name: `mainnet-swap-final-${retainedSwapRun}`,
      bootstrap: false
    });
    await expect(runHistory({ ...source, run_attempt: 2 })).rejects.toThrow(/legacy|unresolved/i);
    await expect(runHistory({ ...source, event: 'schedule' })).rejects.toThrow(/legacy|unresolved/i);
    await expect(runHistory(source, { ...report, expired: true })).rejects.toThrow(/legacy|unresolved/i);
    await expect(runHistory(source, report, 'cancelled')).rejects.toThrow(/legacy|unresolved/i);
    await expect(runHistory(source, { ...report, digest: 'sha256:' + '0'.repeat(64) })).rejects.toThrow(
      /legacy|unresolved/i
    );
    await expect(runHistory(source, report, 'failure', 'Run USDCx bridge loops')).rejects.toThrow(/legacy|unresolved/i);
  });
  it('reconciles run 49984721311 native round trip failure after reclaimed Epoch 49884307688 collateral settled', async () => {
    const source = {
      id: 49984721311,
      head_sha: '32f9e02b4585c0456805a2a276f8628c0ac9e152',
      head_branch: 'main',
      event: 'schedule',
      run_attempt: 1
    };
    const report = {
      id: 17083684495,
      name: 'wallet-e2e-v1-49984721311-1-mainnet',
      expired: false,
      digest: 'sha256:3c96558844e9c066b17405ebd260a50ee43633b5ab3e8e4d458fdf8fce7321d4',
      workflow_run: {
        id: source.id,
        head_sha: source.head_sha,
        head_branch: 'main',
        repository_id: 853430876,
        head_repository_id: 853430876
      }
    };
    const runHistory = (
      candidate: typeof source = source,
      artifactReport: typeof report = report,
      conclusion = 'failure',
      stage = 'Run native mainnet round trip'
    ) => legacyHistory(candidate, artifactReport as typeof readOnlyLegacyReport, false, conclusion, stage);

    await expect(runHistory()).resolves.toEqual({
      runId: retainedSwapRun,
      name: `mainnet-swap-final-${retainedSwapRun}`,
      bootstrap: false
    });
    await expect(runHistory({ ...source, run_attempt: 2 })).rejects.toThrow(/legacy|unresolved/i);
    await expect(runHistory({ ...source, event: 'workflow_dispatch' })).rejects.toThrow(/legacy|unresolved/i);
    await expect(runHistory(source, { ...report, expired: true })).rejects.toThrow(/legacy|unresolved/i);
    await expect(runHistory(source, report, 'cancelled')).rejects.toThrow(/legacy|unresolved/i);
    await expect(runHistory(source, { ...report, digest: 'sha256:' + '0'.repeat(64) })).rejects.toThrow(
      /legacy|unresolved/i
    );
    await expect(runHistory(source, report, 'failure', 'Run USDCx bridge loops')).rejects.toThrow(/legacy|unresolved/i);
  });
  it.each([
    'Run native mainnet round trip',
    'Run USDCx bridge loops',
    'Run the mainnet AggLayer loop',
    'Run mainnet round trip, USDCx bridge loops, and read-only 1Click preflight'
  ])('blocks fresh spending after an interrupted legacy stage: %s', async name => {
    const id = baseline + 1;
    await expect(
      chooseSwapCheckpoint(
        [run(id), run(baseline)],
        async () => ({ artifacts: [artifact(`mainnet-swap-final-${id}`)] }),
        async () => steps(name, 'cancelled'),
        baseline
      )
    ).rejects.toThrow(/legacy|unresolved/i);
  });
  it('does not hide an older failed legacy operation behind a newer complete swap artifact', async () => {
    const id = baseline + 2;
    await expect(
      chooseSwapCheckpoint(
        [run(id), run(id - 1), run(baseline)],
        async () => ({ artifacts: [artifact(`mainnet-swap-final-${id}`)] }),
        async prior => (prior === id ? { jobs: [] } : steps('Run USDCx bridge loops', 'failure')),
        baseline
      )
    ).rejects.toThrow(/legacy|unresolved/i);
  });
  it.each(['success', 'skipped'])('allows proven terminal or unused legacy activity: %s', async conclusion => {
    const id = baseline + 1;
    await expect(
      chooseSwapCheckpoint(
        [run(id), run(baseline)],
        async () => ({ artifacts: [artifact(`mainnet-swap-final-${id}`)] }),
        async () => steps('Run the mainnet AggLayer loop', conclusion),
        baseline
      )
    ).resolves.toEqual({ runId: id, name: `mainnet-swap-final-${id}`, bootstrap: false });
  });
  it.each(['failure', 'success'])(
    'never downgrades a recovery claim with missing durable evidence: %s',
    async conclusion => {
      const id = baseline + 2;
      await expect(
        chooseSwapCheckpoint(
          [run(id), run(id - 1), run(baseline)],
          async prior => ({ artifacts: prior === id ? [] : [artifact(`mainnet-swap-final-${prior}`)] }),
          async prior =>
            prior === id ? steps('Upload original swap recovery claim authority', conclusion) : { jobs: [] },
          baseline
        )
      ).rejects.toThrow(/claim|checkpoint|authority/i);
    }
  );
  it('allows a recovery claim no-op only with its retained final checkpoint', async () => {
    const id = baseline + 1;
    await expect(
      chooseSwapCheckpoint(
        [run(id)],
        async () => ({ artifacts: [artifact(`mainnet-swap-final-${id}`)] }),
        async () => steps('Upload original swap recovery claim authority'),
        baseline
      )
    ).resolves.toEqual({ runId: id, name: `mainnet-swap-final-${id}`, bootstrap: false });
  });
  it('prefers final then reverse authorization within the latest run, including failed runs', async () => {
    const result = await chooseSwapCheckpoint(
      [run(baseline + 2), run(baseline + 1), run(baseline)],
      async id => ({
        artifacts: [
          artifact(`mainnet-swap-forward-authorized-${id}`),
          artifact(`mainnet-swap-reverse-authorized-${id}`),
          artifact(`mainnet-swap-final-${id}`)
        ]
      }),
      async () => steps('Run mainnet swap forward'),
      baseline
    );
    expect(result).toEqual({ runId: baseline + 2, name: `mainnet-swap-final-${baseline + 2}`, bootstrap: false });
  });
  it.each(['forward', 'reverse'])('prefers the actual %s SDK snapshot over its older reviewed terms', async leg => {
    const id = baseline + 1;
    const name = `mainnet-swap-${leg}-sdk-authorized-${id}`;
    const found = await chooseSwapCheckpoint(
      [run(id)],
      async () => ({ artifacts: [artifact(`mainnet-swap-${leg}-authorized-${id}`), artifact(name)] }),
      async () => steps(`Run mainnet swap ${leg}`),
      baseline
    );
    expect(found).toEqual({ runId: id, name, bootstrap: false });
  });
  it.each(['forward', 'reverse'])('prefers the actual %s claim snapshot over earlier create authority', async leg => {
    const id = baseline + 1;
    const name = `mainnet-swap-${leg}-claim-sdk-authorized-${id}`;
    const found = await chooseSwapCheckpoint(
      [run(id)],
      async () => ({ artifacts: [artifact(`mainnet-swap-${leg}-sdk-authorized-${id}`), artifact(name)] }),
      async () => steps(`Run mainnet swap ${leg}`),
      baseline
    );
    expect(found).toEqual({ runId: id, name, bootstrap: false });
  });
  it.each([
    ['Upload swap SDK forward claim authority', 'forward'],
    ['Upload swap SDK reverse claim authority', 'reverse'],
    ['Upload recovered swap SDK return claim authority', 'reverse']
  ])('never falls back to create-only evidence after %s', async (name, leg) => {
    const id = baseline + 1;
    await expect(
      chooseSwapCheckpoint(
        [run(id)],
        async () => ({ artifacts: [artifact(`mainnet-swap-${leg}-sdk-authorized-${id}`)] }),
        async () => steps(name),
        baseline
      )
    ).rejects.toThrow(/claim|missing|downgrade/i);
  });
  it.each(['forward', 'reverse'])('does not ignore an expired %s claim snapshot', async leg => {
    const id = baseline + 1;
    await expect(
      chooseSwapCheckpoint(
        [run(id)],
        async () => ({
          artifacts: [
            artifact(`mainnet-swap-${leg}-sdk-authorized-${id}`),
            artifact(`mainnet-swap-${leg}-claim-sdk-authorized-${id}`, true)
          ]
        }),
        async () => steps(`Run mainnet swap ${leg}`),
        baseline
      )
    ).rejects.toThrow(/expired/i);
  });
  it('never downgrades an expired actual SDK snapshot to earlier symbolic terms', async () => {
    const id = baseline + 1;
    await expect(
      chooseSwapCheckpoint(
        [run(id)],
        async () => ({
          artifacts: [
            artifact(`mainnet-swap-forward-authorized-${id}`),
            artifact(`mainnet-swap-forward-sdk-authorized-${id}`, true)
          ]
        }),
        async () => steps('Run mainnet swap forward'),
        baseline
      )
    ).rejects.toThrow(/expired/i);
  });
  it.each([
    ['Upload swap SDK forward authority', 'forward'],
    ['Upload swap SDK reverse authority', 'reverse'],
    ['Upload recovered swap SDK return authority', 'reverse']
  ])('refuses missing actual authority after %s instead of falling back to a pre-SDK plan', async (upload, leg) => {
    const id = baseline + 1;
    await expect(
      chooseSwapCheckpoint(
        [run(id)],
        async () => ({ artifacts: [artifact(`mainnet-swap-${leg}-authorized-${id}`)] }),
        async () => steps(upload),
        baseline
      )
    ).rejects.toThrow(/SDK|missing|downgrade/i);
  });
  it('does not skip a newer potentially funded run in favor of an older complete one', async () => {
    await expect(
      chooseSwapCheckpoint(
        [run(baseline + 2), run(baseline + 1)],
        async id => ({ artifacts: id === baseline + 1 ? [artifact(`mainnet-swap-final-${id}`)] : [] }),
        async () => steps('Run mainnet swap forward', 'cancelled'),
        baseline
      )
    ).rejects.toThrow(/missing/);
  });
  it('does not fall back from expired authorization', async () => {
    await expect(
      chooseSwapCheckpoint(
        [run(baseline + 1)],
        async id => ({ artifacts: [artifact(`mainnet-swap-forward-authorized-${id}`, true)] }),
        async () => steps('Run mainnet swap forward'),
        baseline
      )
    ).rejects.toThrow(/expired/);
  });
  it('skips a failed setup that provably never reached either funded stage', async () => {
    const result = await chooseSwapCheckpoint(
      [run(baseline + 1), run(baseline)],
      async () => ({ artifacts: [] }),
      async () => steps('Run mainnet swap forward', 'skipped'),
      baseline
    );
    expect(result.bootstrap).toBe(true);
  });
  it('refuses to bootstrap when the bounded history does not reach the verified pre-swap baseline', async () => {
    await expect(
      chooseSwapCheckpoint(
        [run(baseline + 1)],
        async () => ({ artifacts: [] }),
        async () => ({ jobs: [] }),
        baseline
      )
    ).rejects.toThrow(/baseline/);
  });
  it('treats a running or cancelled funded stage as attempted, but not a skipped stage', () => {
    expect(swapStepAttempted(steps('Run mainnet swap reverse', 'cancelled'), 'reverse')).toBe(true);
    expect(swapStepAttempted(steps('Run mainnet swap reverse', 'skipped'), 'reverse')).toBe(false);
    expect(
      swapStepAttempted(
        { jobs: [{ steps: [{ name: 'Run mainnet swap forward', status: 'in_progress', conclusion: null }] }] },
        'forward'
      )
    ).toBe(true);
  });
});

describe('the default history baseline', () => {
  // The 45762536645 pin's report expires 2026-12-26; the default walk must stop before that run.
  it('does not walk back to a legacy failure whose pinned report has expired', async () => {
    const latest = Number.MAX_SAFE_INTEGER;
    const jobs = (id: number) =>
      Promise.resolve(
        id === 45762536645 ? steps('Run native mainnet round trip', 'failure') : steps('Run native mainnet round trip')
      );
    const artifacts = (id: number) =>
      Promise.resolve({
        artifacts:
          id === latest
            ? [artifact(`mainnet-swap-final-${latest}`)]
            : [{ ...artifact('wallet-e2e-v1-45762536645-1-mainnet', true), id: 15090921188 }]
      });
    await expect(chooseSwapCheckpoint([run(latest), run(45762536645)], artifacts, jobs)).resolves.toEqual({
      runId: latest,
      name: `mainnet-swap-final-${latest}`,
      bootstrap: false
    });
  });
});

describe('GitHub API reads', () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.GITHUB_REPOSITORY = '0xMiden/wallet';
    process.env.GH_TOKEN = 'test';
  });
  afterEach(() => {
    process.env = { ...env };
  });
  const ok = (body: unknown) => ({ ok: true, status: 200, json: () => Promise.resolve(body) });
  const status = (code: number) => ({ ok: false, status: code, json: () => Promise.resolve({}) });
  const delays = [0, 0, 0];
  it('retries transient server, rate-limit and network failures', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(status(502))
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce({ ...status(429), headers: new Headers({ 'retry-after': '0' }) })
      .mockResolvedValueOnce(ok({ id: 1 }));
    await expect(github('actions/runs/1', { fetchImpl, delays })).resolves.toEqual({ id: 1 });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });
  it('gives up after the bounded retries', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(status(503));
    await expect(github('actions/runs/1', { fetchImpl, delays })).rejects.toThrow('HTTP 503');
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });
  it('never retries a client error', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(status(404));
    await expect(github('actions/runs/1', { fetchImpl, delays })).rejects.toThrow('HTTP 404');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it('retries a GitHub rate response only when a bounded wait is explicitly provided', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce({ ...status(403), headers: new Headers({ 'retry-after': '0' }) })
      .mockResolvedValueOnce(ok({ id: 1 }));
    await expect(github('actions/runs/1', { fetchImpl, delays })).resolves.toEqual({ id: 1 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
  it('retries a successful response whose body read timed out', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce({ ...ok({}), json: () => Promise.reject(new DOMException('aborted', 'TimeoutError')) })
      .mockResolvedValueOnce(ok({ id: 1 }));
    await expect(github('actions/runs/1', { fetchImpl, delays })).resolves.toEqual({ id: 1 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
  it('does not retry bad successful JSON or a forbidden request without a rate limit', async () => {
    const invalidJson = jest
      .fn()
      .mockResolvedValue({ ...ok({}), json: () => Promise.reject(new SyntaxError('invalid JSON')) });
    const permissionDenied = jest.fn().mockResolvedValue(status(403));
    await expect(github('actions/runs/1', { fetchImpl: invalidJson, delays })).rejects.toThrow('invalid JSON');
    await expect(github('actions/runs/1', { fetchImpl: permissionDenied, delays })).rejects.toThrow('HTTP 403');
    expect(invalidJson).toHaveBeenCalledTimes(1);
    expect(permissionDenied).toHaveBeenCalledTimes(1);
  });
  it.each([
    new Headers({ 'retry-after': '60' }),
    new Headers({ 'retry-after': '0', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '9999999999' })
  ])('respects a rate window outside the retry budget', async headers => {
    const fetchImpl = jest.fn().mockResolvedValue({ ...status(403), headers });
    await expect(github('actions/runs/1', { fetchImpl, delays })).rejects.toThrow('HTTP 403');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('HTTP-date Retry-After', () => {
  const serverTime = Date.UTC(2040, 0, 1);
  const serverDate = new Date(serverTime).toUTCString();
  const laterDate = new Date(serverTime + 1_000).toUTCString();
  const url = 'https://fixture.invalid/status';
  const bounds = { label: 'Fixture API', timeoutMs: 1_000, delays: [0] };

  it.each([429, 503])('retries a bounded HTTP-date from the server Date (HTTP %i)', async status => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(serverTime - 60_000);
    try {
      const fetchImpl = jest
        .fn()
        .mockResolvedValueOnce(new Response(null, { status, headers: { date: serverDate, 'retry-after': serverDate } }))
        .mockResolvedValueOnce(Response.json({ id: 1 }));
      await expect(readMainnetJson(url, { ...bounds, fetchImpl })).resolves.toEqual({ id: 1 });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it.each<{ reason: string; headers: Record<string, string> }>([
    { reason: 'the advertised date exceeds the budget', headers: { 'retry-after': laterDate } },
    {
      reason: 'the header is an ISO timestamp instead of an HTTP-date',
      headers: { 'retry-after': new Date(serverTime).toISOString() }
    },
    {
      reason: 'the exhausted rate-limit reset is later than Retry-After',
      headers: {
        'retry-after': serverDate,
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(serverTime / 1_000 + 1)
      }
    },
    {
      reason: 'Retry-After is later than the exhausted rate-limit reset',
      headers: {
        'retry-after': laterDate,
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(serverTime / 1_000)
      }
    }
  ])('does not retry when $reason', async ({ headers }) => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { date: serverDate, ...headers } }))
      .mockResolvedValueOnce(Response.json({ id: 1 }));
    await expect(readMainnetJson(url, { ...bounds, fetchImpl })).rejects.toThrow('HTTP 429');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
