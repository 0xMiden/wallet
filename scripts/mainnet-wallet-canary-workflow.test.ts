/** @jest-environment node */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import YAML from 'yaml';

import {
  walletCanarySourceFromEnvironment,
  writeWalletCanaryReport,
  type WalletCanaryReportInput
} from '../playwright/e2e/reporting/wallet-canary-report';
import {
  acknowledgeWalletCanaryAuthorization,
  snapshotWalletCanaryAuthorization
} from './mainnet-wallet-canary-ack.mjs';
import { requireCanaryDispatchSlot, verifyCanaryDispatch } from './mainnet-wallet-canary-dispatch.mjs';

const PROTECTED_ENV = {
  GITHUB_REPOSITORY: '0xMiden/wallet',
  GITHUB_REPOSITORY_ID: '853430876',
  GITHUB_WORKFLOW_REF: '0xMiden/wallet/.github/workflows/e2e-mainnet-wallet-canary.yml@refs/heads/main',
  GITHUB_REF: 'refs/heads/main',
  GITHUB_SHA: 'a'.repeat(40),
  GITHUB_JOB: 'wallet-canary',
  GITHUB_RUN_ID: '100',
  GITHUB_RUN_ATTEMPT: '1',
  MAINNET_CANARY_WORKFLOW_ID: '123'
};
const START = '2026-11-23T12:00:00Z';
const ADMISSION = '2026-11-23T12:00:10Z';
const RELEASE = '2026-11-23T12:00:30Z';
const SUBMISSION = '2026-11-23T12:00:40Z';
const RECEIPT = '2026-11-23T12:12:15Z';
const WORKFLOW_PATH = '.github/workflows/e2e-mainnet-wallet-canary.yml';
const REPOSITORY = { id: 853430876, full_name: '0xMiden/wallet' };
const NOW = Date.parse(ADMISSION);
let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'wallet-canary-report-'));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

function input(): WalletCanaryReportInput {
  return {
    source: walletCanarySourceFromEnvironment(PROTECTED_ENV),
    original: { runId: '100', runAttempt: '1', slotStart: START, lineageId: 'd'.repeat(32) },
    slot: {
      slotStart: START,
      status: 'unknown',
      reason: 'submission_unconfirmed',
      admittedAt: ADMISSION,
      submittedAt: null,
      usableReceiptAt: null,
      claimMode: 'manual',
      runId: '100',
      runAttempt: '1'
    },
    observations: [
      { stage: 'admission', at: ADMISSION },
      { stage: 'authorization_released', at: RELEASE },
      { stage: 'timed_out', at: '2026-11-23T12:08:00Z' }
    ],
    pair: { offered: 'USDCx', requested: 'MIDEN' },
    terms: { offeredBaseUnits: '1000001', minimumBaseUnits: '30000000', offeredDecimals: 6, requestedDecimals: 8 }
  };
}

describe('sanitized wallet canary artifact', () => {
  it('pins the workflow source and exposes only the permitted per-slot fields', () => {
    const report = input();
    Object.assign(report, { privateCheckpoint: { privateWallet: 'private-wallet' } });
    for (const nested of [
      report.slot,
      report.original,
      report.source,
      report.pair,
      report.terms,
      ...report.observations
    ]) {
      if (nested) Object.assign(nested, { privateOrder: 'private-order' });
    }
    const path = writeWalletCanaryReport(directory, report);
    const output = readFileSync(path, 'utf8');
    expect(path).toBe(join(directory, 'wallet-canary-report-v1.json'));
    expect(output).not.toContain('private-');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(output)).toMatchObject({
      schemaVersion: 'wallet-e2e/canary-report-v1',
      source: { repositoryId: '853430876', workflowId: '123', jobKey: 'wallet-canary' },
      slot: { status: 'unknown', reason: 'submission_unconfirmed', submittedAt: null, usableReceiptAt: null },
      observations: [{ stage: 'admission' }, { stage: 'authorization_released' }, { stage: 'timed_out' }],
      terms: { offeredBaseUnits: '1000001', minimumBaseUnits: '30000000' }
    });
    expect(readdirSync(directory)).toEqual(['wallet-canary-report-v1.json']);
  });

  it.each([
    ['GITHUB_REPOSITORY_ID', '99999'],
    ['GITHUB_WORKFLOW_REF', '0xMiden/wallet/.github/workflows/e2e-mainnet-nightly.yml@refs/heads/main'],
    ['MAINNET_CANARY_WORKFLOW_ID', 'not-a-registration-id'],
    ['GITHUB_REF', 'refs/heads/other'],
    ['GITHUB_JOB', 'mainnet-nightly']
  ])('rejects untrusted source metadata at %s', (key, value) => {
    expect(() => walletCanarySourceFromEnvironment({ ...PROTECTED_ENV, [key]: value })).toThrow(
      'Invalid wallet canary'
    );
  });

  it('keeps the original slot when a later attempt sees its usable receipt', () => {
    const report = input();
    report.source.runId = '101';
    report.slot = {
      ...report.slot,
      status: 'usable_receipt',
      reason: null,
      submittedAt: SUBMISSION,
      usableReceiptAt: RECEIPT
    };
    report.observations = [
      { stage: 'payback', at: '2026-11-23T12:12:00Z' },
      { stage: 'claim', at: '2026-11-23T12:12:14Z' },
      { stage: 'usable_receipt', at: RECEIPT }
    ];
    const output = JSON.parse(readFileSync(writeWalletCanaryReport(directory, report), 'utf8'));
    expect(output.original).toEqual(report.original);
    expect(output.source.runId).toBe('101');
    expect(output.slot.runId).toBe('100');
    expect(output.slot.usableReceiptAt).toBe(RECEIPT);
  });

  it('cannot turn release alone into a submitted order', () => {
    const report = input();
    report.slot = { ...report.slot, status: 'submitted', reason: null, submittedAt: SUBMISSION };
    expect(() => writeWalletCanaryReport(directory, report)).toThrow('unsupported milestone');
    expect(readdirSync(directory)).toHaveLength(0);
  });

  it('cannot claim an admission for an elapsed slot or a fresh authorization in recovery', () => {
    const elapsed = input();
    elapsed.slot.admittedAt = '2026-11-23T12:05:00Z';
    expect(() => writeWalletCanaryReport(directory, elapsed)).toThrow('chronology');
    const recovery = input();
    recovery.source.runId = '101';
    expect(() => writeWalletCanaryReport(directory, recovery)).toThrow('Invalid wallet canary observation');
  });
});

function authorization() {
  const checkpoint = join(directory, 'checkpoint.json');
  const gate = join(directory, 'authorization');
  const bytes = '{"privateWallet":"never upload this","privateOrder":"never upload this either"}';
  const digest = createHash('sha256').update(bytes).digest('hex') + '\n';
  writeFileSync(checkpoint, bytes, { mode: 0o600 });
  writeFileSync(`${gate}.ready`, digest, { mode: 0o600 });
  const snapshot = snapshotWalletCanaryAuthorization(checkpoint, gate, join(directory, 'snapshot'));
  const downloaded = join(directory, 'downloaded.sha256');
  writeFileSync(downloaded, digest, { mode: 0o600 });
  return {
    checkpoint,
    gate,
    snapshot,
    downloaded,
    stage: 'send',
    runId: 100,
    runAttempt: 1,
    artifactId: 700,
    headSha: 'a'.repeat(40),
    artifact: {
      id: 700,
      name: 'wallet-canary-send-ack-100-1',
      expired: false,
      size_in_bytes: 220,
      workflow_run: {
        id: 100,
        repository_id: 853430876,
        head_repository_id: 853430876,
        head_branch: 'main',
        head_sha: 'a'.repeat(40)
      }
    },
    digest
  };
}

describe('wallet canary authorization acknowledgment', () => {
  it('uploads only the digest and releases after matching source and digest', () => {
    const fixture = authorization();
    expect(readFileSync(fixture.snapshot, 'utf8')).toBe(fixture.digest);
    expect(existsSync(fixture.gate)).toBe(false);
    acknowledgeWalletCanaryAuthorization(fixture);
    expect(readFileSync(fixture.gate, 'utf8')).toBe(fixture.digest);
    expect(() => acknowledgeWalletCanaryAuthorization(fixture)).toThrow();
  });

  it('leaves the request held if run provenance or checkpoint changes', () => {
    const fixture = authorization();
    expect(() => acknowledgeWalletCanaryAuthorization({ ...fixture, runAttempt: 2 })).toThrow('workflow attempt');
    writeFileSync(fixture.checkpoint, 'changed');
    expect(() => acknowledgeWalletCanaryAuthorization(fixture)).toThrow('differs from the private checkpoint');
    expect(existsSync(fixture.gate)).toBe(false);
  });

  it('leaves the request held if the downloaded digest differs', () => {
    const fixture = authorization();
    writeFileSync(fixture.downloaded, 'b'.repeat(64) + '\n');
    expect(() => acknowledgeWalletCanaryAuthorization(fixture)).toThrow('Uploaded digest differs');
    expect(existsSync(fixture.gate)).toBe(false);
  });
});

describe('dedicated wallet canary workflow', () => {
  const workflowText = readFileSync('.github/workflows/e2e-mainnet-wallet-canary.yml', 'utf8');
  const workflow = YAML.parse(workflowText);
  const job = workflow.jobs['wallet-canary'];
  const actionText = readFileSync('.github/actions/mainnet-wallet-canary-ack/action.yml', 'utf8');

  it('gates the dedicated runner on protected dispatch and repository opt-in', () => {
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
    expect(job.if).toContain("github.event_name == 'workflow_dispatch'");
    expect(job.if).toContain("github.repository_id == '853430876'");
    expect(job.if).toContain("github.ref == 'refs/heads/main'");
    expect(job.if).toContain('github.ref_protected &&');
    expect(job.if).toContain("github.run_attempt == '1'");
    expect(job.if).toContain("vars.MAINNET_CANARY_POLICY == 'active' && inputs.mode == 'canary'");
    expect(job.if).toContain("vars.MAINNET_CANARY_POLICY == 'recovery-only') && inputs.mode == 'canary-recover'");
    expect(job['runs-on']).toEqual({
      group: 'wallet-canary-protected',
      labels: ['self-hosted', 'linux', 'wallet-canary']
    });
    expect(job.environment).toBe('mainnet-wallet-canary');
    expect(workflow['run-name']).toBe('Wallet canary ${{ inputs.mode }} ${{ inputs.slot_start }}');
  });

  it('verifies dispatch metadata before installing or accessing private state', () => {
    const names = job.steps.map((step: { name?: string }) => step.name);
    expect(names.indexOf('Verify the protected dispatch')).toBeLessThan(names.indexOf('Install dependencies'));
    expect(names.indexOf('Verify the protected dispatch')).toBeLessThan(
      names.indexOf('Use private paths for this run')
    );
    expect(workflowText).toContain('node scripts/mainnet-wallet-canary-dispatch.mjs verify');
    expect(workflowText).toContain('node scripts/mainnet-wallet-canary-dispatch.mjs check-slot');
    expect(workflowText).toContain('git diff --exit-code HEAD -- package.json yarn.lock');
  });

  it('uses separate private state, authorization, and slot artifact paths', () => {
    expect(workflowText).not.toContain('E2E_MAINNET_GUARDIAN_KEY_PAIR');
    expect(workflowText).toContain('wallet-canary-v1-${{ github.run_id }}-${{ github.run_attempt }}');
    expect(workflowText).toContain('/wallet-canary-report-v1.json');
    expect(workflowText).toContain('stage: send');
    expect(workflowText).toContain('stage: claim');
    expect(actionText).toContain('authorization.sha256');
    expect(actionText).not.toContain('roundtrip.json');
  });

  it.each([
    ['claim_captured_unreleased', true],
    ['claim_release_started_unproved', true],
    ['claim_release_ambiguous', true],
    ['partial_fill_unresolved', true],
    ['claim_captured_unreleased\nprivate diagnostic text', false]
  ])('prints only an allowlisted operator failure status (%s)', (message, allowed) => {
    const browserWait: string = job.steps.find(
      (step: { name?: string }) => step.name === 'Wait for the browser result'
    ).run;
    writeFileSync(join(directory, 'browser.exit'), '1\n');
    writeFileSync(join(directory, 'operator-status'), message + '\n', { mode: 0o600 });
    const result = spawnSync('bash', ['-c', browserWait], {
      env: { ...process.env, MAINNET_CANARY_RUN_DIR: directory },
      encoding: 'utf8'
    });
    expect(result.status).toBe(1);
    expect(allowed ? result.stdout : result.stderr).toContain(
      allowed ? message : 'Wallet canary did not complete. The ledger retains the original disposition.'
    );
    const output = result.stdout + result.stderr;
    expect(output).not.toContain('private diagnostic text');
    if (!allowed) expect(output).not.toContain('claim_captured_unreleased');
  });

  it('uses a valid shell launcher with inherited wallet locking and no retry', () => {
    const path = 'scripts/run-mainnet-wallet-canary.sh';
    const launcher = readFileSync(path, 'utf8');
    expect(spawnSync('bash', ['-n', path]).status).toBe(0);
    expect(launcher).toContain('flock --exclusive --nonblock 9');
    expect(launcher).toContain('export MAINNET_CANARY_LOCK_HELD=true');
    expect(launcher).toContain('export E2E_WALLET_B_PROFILE="$profile"');
    expect(launcher).toContain('export DEBUG= DEBUG_FILE= PWDEBUG=\nexec xvfb-run');
    expect(launcher).toContain('--workers=1 --retries=0');
  });
});

function dispatch(mode = 'canary', policy: string | undefined = 'active') {
  const env = {
    ...PROTECTED_ENV,
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF_PROTECTED: 'true',
    GITHUB_WORKFLOW_SHA: PROTECTED_ENV.GITHUB_SHA,
    RUNNER_ENVIRONMENT: 'self-hosted',
    RUNNER_OS: 'Linux',
    RUNNER_NAME: 'wallet-canary-fixture-runner',
    MAINNET_CANARY_POLICY: policy,
    MAINNET_SWAP_MODE: mode,
    MAINNET_CANARY_SLOT: START
  };
  const event = { ref: 'main', repository: REPOSITORY, inputs: { mode, slot_start: START } };
  const branch = { name: 'main', protected: true };
  const workflow = { id: 123, path: WORKFLOW_PATH, state: 'active' };
  const run = {
    id: 100,
    run_attempt: 1,
    workflow_id: 123,
    path: WORKFLOW_PATH,
    event: 'workflow_dispatch',
    head_branch: 'main',
    head_sha: PROTECTED_ENV.GITHUB_SHA,
    display_title: `Wallet canary ${mode} ${START}`,
    repository: REPOSITORY,
    head_repository: REPOSITORY
  };
  const job = {
    name: 'wallet-canary',
    run_id: 100,
    run_attempt: 1,
    head_branch: 'main',
    head_sha: PROTECTED_ENV.GITHUB_SHA,
    status: 'in_progress',
    runner_name: env.RUNNER_NAME,
    runner_group_name: 'wallet-canary-protected',
    labels: ['self-hosted', 'Linux', 'wallet-canary']
  };
  const jobs = { total_count: 1, jobs: [job] };
  const metadata: Record<string, unknown> = {
    'repos/0xMiden/wallet/branches/main': branch,
    'repos/0xMiden/wallet/actions/workflows/123': workflow,
    'repos/0xMiden/wallet/actions/runs/100/attempts/1': run,
    'repos/0xMiden/wallet/actions/runs/100/attempts/1/jobs?per_page=2': jobs
  };
  const read = jest.fn(async (path: string) => {
    if (!Object.hasOwn(metadata, path)) throw new Error('Unexpected metadata request');
    return metadata[path];
  });
  return { env, event, branch, workflow, run, job, jobs, read };
}

describe('wallet canary dispatch provenance', () => {
  it.each([undefined, '', 'false', 'true', 'Active', 'unknown'])('keeps new orders off for policy %s', async policy => {
    const { env, event, read } = dispatch();
    env.MAINNET_CANARY_POLICY = policy;
    await expect(verifyCanaryDispatch(env, event, read, NOW)).rejects.toThrow('policy');
    expect(read).not.toHaveBeenCalled();
  });

  it('admits a current protected dispatch under the active policy', async () => {
    const { env, event, read } = dispatch();
    await expect(verifyCanaryDispatch(env, event, read, NOW)).resolves.toBeUndefined();
    expect(read).toHaveBeenCalledTimes(4);
  });

  it('permits explicit original-slot recovery while fresh admissions are paused', async () => {
    const fresh = dispatch('canary', 'recovery-only');
    await expect(verifyCanaryDispatch(fresh.env, fresh.event, fresh.read, NOW)).rejects.toThrow('policy');
    const recovery = dispatch('canary-recover', 'recovery-only');
    await expect(
      verifyCanaryDispatch(recovery.env, recovery.event, recovery.read, Date.parse(RECEIPT))
    ).resolves.toBeUndefined();
  });

  it.each([
    ['GITHUB_EVENT_NAME', 'schedule'],
    ['GITHUB_REPOSITORY', 'fork/wallet'],
    ['GITHUB_REPOSITORY_ID', '1'],
    ['GITHUB_REF', 'refs/heads/topic'],
    ['GITHUB_REF_PROTECTED', 'false'],
    ['GITHUB_WORKFLOW_REF', '0xMiden/wallet/.github/workflows/e2e-mainnet-nightly.yml@refs/heads/main'],
    ['GITHUB_WORKFLOW_SHA', '2'.repeat(40)],
    ['GITHUB_SHA', 'bad-sha'],
    ['GITHUB_JOB', 'mainnet-nightly'],
    ['GITHUB_RUN_ID', '../100'],
    ['GITHUB_RUN_ATTEMPT', '2'],
    ['RUNNER_ENVIRONMENT', 'github-hosted'],
    ['MAINNET_CANARY_WORKFLOW_ID', 'demo']
  ])('rejects an untrusted %s before a metadata read', async (key, value) => {
    const { env, event, read } = dispatch();
    await expect(verifyCanaryDispatch({ ...env, [key]: value }, event, read, NOW)).rejects.toThrow('protected');
    expect(read).not.toHaveBeenCalled();
  });

  it.each(['2026-11-23T12:03:00Z', '2026-02-30T12:00:00Z', '2026-11-23T12:05:00Z'])(
    'rejects a malformed, noncalendar, or future slot %s',
    slot => {
      expect(() => requireCanaryDispatchSlot('canary', slot, NOW)).toThrow('valid');
    }
  );

  it('skips an elapsed fresh slot before even reading GitHub metadata', async () => {
    const { env, event, read } = dispatch();
    await expect(verifyCanaryDispatch(env, event, read, Date.parse(RECEIPT))).rejects.toThrow('elapsed');
    expect(read).not.toHaveBeenCalled();
  });

  it('rejects a slot that differs from the dispatch payload', async () => {
    const { env, event, read } = dispatch();
    event.inputs.slot_start = '2026-11-23T11:55:00Z';
    await expect(verifyCanaryDispatch(env, event, read, NOW)).rejects.toThrow('protected');
    expect(read).not.toHaveBeenCalled();
  });

  it('rejects inconsistent authenticated GitHub metadata', async () => {
    const contexts = [
      (fixture: ReturnType<typeof dispatch>) => {
        fixture.branch.protected = false;
      },
      (fixture: ReturnType<typeof dispatch>) => {
        fixture.workflow.id = 124;
      },
      (fixture: ReturnType<typeof dispatch>) => {
        fixture.workflow.path = '.github/workflows/other.yml';
      },
      (fixture: ReturnType<typeof dispatch>) => {
        fixture.run.workflow_id = 124;
      },
      (fixture: ReturnType<typeof dispatch>) => {
        fixture.run.head_sha = 'b'.repeat(40);
      },
      (fixture: ReturnType<typeof dispatch>) => {
        fixture.run.display_title = 'Wallet canary canary 2026-11-23T12:05:00Z';
      },
      (fixture: ReturnType<typeof dispatch>) => {
        fixture.job.name = 'mainnet-nightly';
      },
      (fixture: ReturnType<typeof dispatch>) => {
        fixture.job.runner_name = 'other-runner';
      },
      (fixture: ReturnType<typeof dispatch>) => {
        fixture.job.runner_group_name = 'Default';
      },
      (fixture: ReturnType<typeof dispatch>) => {
        fixture.job.labels = ['self-hosted', 'Linux'];
      },
      (fixture: ReturnType<typeof dispatch>) => {
        fixture.jobs.jobs.push({ ...fixture.job });
      }
    ];
    for (const change of contexts) {
      const fixture = dispatch();
      change(fixture);
      await expect(verifyCanaryDispatch(fixture.env, fixture.event, fixture.read, NOW)).rejects.toThrow('GitHub');
    }
  });
});
