/** @jest-environment node */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { nativeNearNoFeeFixture, nativeNearQuote } from './helpers/mainnet-near-fixture';
import {
  chooseSwapCheckpoint,
  swapStepAttempted,
  knownUnspentEpochPreAuthorization,
  knownReclaimedEpochCollateral,
  knownUnspentNearPreAuthorization,
  knownUnspentNearPreflight,
  github,
  provenUnspentNearPreSend
} from './mainnet-swap-artifacts.mjs';

const baseline = 42966766471;
const runs = [{ id: baseline + 2 }, { id: baseline + 1 }, { id: baseline }];
const artifact = (name: string, expired = false) => ({ name, expired });
const jobs = (name: string, conclusion = 'cancelled') => ({
  jobs: [{ steps: [{ name, status: 'completed', conclusion }] }]
});

describe('known failed Epoch pre-authorization', () => {
  const digest = '8ec4e65e7f1f912ef290881fe65b69158af56838b0afd3b93bb6fb73f65646ef';
  const now = Date.parse('2026-11-14T17:25:00Z');
  const run = () => ({
    id: 43619310746,
    repository: { id: 853430876 },
    workflow_id: 391951744,
    head_sha: '9fbe3807bcdd68ce728ed15bc3ab98c63815fba4',
    head_branch: 'wiktor/nightly-swap-loop',
    event: 'workflow_dispatch',
    run_attempt: 1,
    status: 'completed',
    conclusion: 'failure'
  });
  const originalJobs = () => ({
    jobs: [
      {
        name: 'Chrome mainnet round trip',
        status: 'completed',
        conclusion: 'failure',
        steps: [
          ['Prepare mainnet Epoch loop', 'success'],
          ['Run mainnet epoch forward', 'success'],
          ['Upload Epoch native forward authority', 'failure'],
          ['Upload Epoch SDK forward authority', 'skipped'],
          ['Wait for mainnet Epoch forward', 'skipped'],
          ['Run mainnet epoch reverse', 'skipped'],
          ['Upload Epoch reverse authority', 'skipped'],
          ['Upload mainnet epoch signed EVM 1', 'skipped'],
          ['Upload mainnet epoch signed EVM 2', 'skipped'],
          ['Upload mainnet epoch signed EVM 3', 'skipped'],
          ['Upload mainnet epoch native return claim', 'skipped'],
          ['Wait for mainnet Epoch return', 'skipped']
        ]
          .concat([
            ['Upload mainnet epoch signed EVM 1', 'skipped'],
            ['Upload mainnet epoch signed EVM 2', 'skipped'],
            ['Upload mainnet epoch signed EVM 3', 'skipped'],
            ['Upload mainnet epoch native return claim', 'skipped']
          ])
          .map(([name, conclusion]) => ({ name, status: 'completed', conclusion }))
      }
    ]
  });
  it('recognizes only the exact expired no-authority checkpoint and original failed first gate', () => {
    expect(knownUnspentEpochPreAuthorization(digest, run(), originalJobs(), now)).toBe(true);
  });
  it.each([
    { id: 43619310747 },
    { repository: { id: 1 } },
    { workflow_id: 1 },
    { head_sha: 'a'.repeat(40) },
    { head_branch: 'main' },
    { event: 'schedule' },
    { run_attempt: 2 },
    { status: 'in_progress' },
    { conclusion: 'cancelled' }
  ])('rejects changed original run metadata %j', changed => {
    expect(knownUnspentEpochPreAuthorization(digest, { ...run(), ...changed }, originalJobs(), now)).toBe(false);
  });
  it('rejects any changed raw checkpoint, including hidden authority, amount, nonce or deadline fields', () => {
    expect(knownUnspentEpochPreAuthorization('a'.repeat(64), run(), originalJobs(), now)).toBe(false);
  });
  it.each(['success', 'skipped', 'cancelled'])('rejects a %s first native gate', conclusion => {
    const result = originalJobs();
    result.jobs[0]!.steps[2]!.conclusion = conclusion;
    expect(knownUnspentEpochPreAuthorization(digest, run(), result, now)).toBe(false);
  });
  it.each([3, 4, 5, 6, 7, 8, 9, 10, 11])('rejects attempted downstream step %i', index => {
    const result = originalJobs();
    result.jobs[0]!.steps[index]!.conclusion = 'success';
    expect(knownUnspentEpochPreAuthorization(digest, run(), result, now)).toBe(false);
  });
  it('rejects duplicate or missing native gates and jobs', () => {
    const result = originalJobs();
    result.jobs[0]!.steps.push({ ...result.jobs[0]!.steps[2]! });
    expect(knownUnspentEpochPreAuthorization(digest, run(), result, now)).toBe(false);
    result.jobs[0]!.steps = result.jobs[0]!.steps.filter(step => step.name !== 'Upload Epoch native forward authority');
    expect(knownUnspentEpochPreAuthorization(digest, run(), result, now)).toBe(false);
    expect(knownUnspentEpochPreAuthorization(digest, run(), { jobs: [] }, now)).toBe(false);
    expect(
      knownUnspentEpochPreAuthorization(digest, run(), { jobs: [...originalJobs().jobs, ...originalJobs().jobs] }, now)
    ).toBe(false);
  });
  it('requires exactly both skipped recovery and fresh EVM uploads, not missing or extra occurrences', () => {
    const missing = originalJobs();
    missing.jobs[0]!.steps = missing.jobs[0]!.steps.slice(0, 12);
    expect(knownUnspentEpochPreAuthorization(digest, run(), missing, now)).toBe(false);
    const extra = originalJobs();
    extra.jobs[0]!.steps.push({ ...extra.jobs[0]!.steps[7]! });
    expect(knownUnspentEpochPreAuthorization(digest, run(), extra, now)).toBe(false);
  });
  it('requires exactly both skipped native return-claim uploads', () => {
    const missing = originalJobs();
    missing.jobs[0]!.steps.pop();
    expect(knownUnspentEpochPreAuthorization(digest, run(), missing, now)).toBe(false);
    const extra = originalJobs();
    extra.jobs[0]!.steps.push({ ...extra.jobs[0]!.steps[10]! });
    expect(knownUnspentEpochPreAuthorization(digest, run(), extra, now)).toBe(false);
  });
  it('does not recognize a live original window or invalid observation time', () => {
    for (const time of [Date.parse('2026-11-14T17:24:34.674Z'), NaN])
      expect(knownUnspentEpochPreAuthorization(digest, run(), originalJobs(), time)).toBe(false);
  });
});

describe('known reclaimed Epoch collateral in legacy run', () => {
  const digest = '01c23405ecafd3035e3a3af78d0c9a7aff8b91cc06722dd6f05c907bae188d7a';
  const run = () => ({
    id: 49884307688,
    repository: { id: 853430876 },
    workflow_id: 391951744,
    head_sha: '23d3142974eeed84eaeaf693c62594fd5aee8aad',
    head_branch: 'main',
    event: 'workflow_dispatch',
    run_attempt: 1,
    status: 'completed',
    conclusion: 'failure'
  });
  const originalJobs = () => ({
    jobs: [
      {
        id: 153727995239,
        name: 'Chrome mainnet round trip',
        status: 'completed',
        conclusion: 'failure',
        steps: [
          ['Prepare mainnet Epoch loop', 'success'],
          ['Run mainnet epoch forward', 'success'],
          ['Upload Epoch native forward authority', 'success'],
          ['Upload Epoch SDK forward authority', 'success'],
          ['Wait for mainnet Epoch forward', 'failure'],
          ['Run mainnet epoch reverse', 'skipped'],
          ['Upload Epoch reverse authority', 'skipped'],
          ['Upload mainnet epoch signed EVM 1', 'skipped'],
          ['Upload mainnet epoch signed EVM 2', 'skipped'],
          ['Upload mainnet epoch signed EVM 3', 'skipped'],
          ['Upload mainnet epoch native return claim', 'skipped'],
          ['Wait for mainnet Epoch return', 'skipped'],
          ['Upload mainnet epoch signed EVM 1', 'skipped'],
          ['Upload mainnet epoch signed EVM 2', 'skipped'],
          ['Upload mainnet epoch signed EVM 3', 'skipped'],
          ['Upload mainnet epoch native return claim', 'skipped'],
          ['Retain mainnet Epoch checkpoint', 'success']
        ].map(([name, conclusion]) => ({ name, status: 'completed', conclusion }))
      }
    ]
  });
  const reclaimRun = () => ({
    id: 49984721311,
    repository: { id: 853430876 },
    workflow_id: 391951744,
    head_sha: '32f9e02b4585c0456805a2a276f8628c0ac9e152',
    head_branch: 'main',
    event: 'schedule',
    run_attempt: 1,
    status: 'completed',
    conclusion: 'failure'
  });
  const reclaimJobs = () => ({
    jobs: [
      {
        id: 154073941182,
        name: 'Chrome mainnet round trip',
        status: 'completed',
        conclusion: 'failure',
        steps: [
          ['Recover prior mainnet Epoch', 'skipped'],
          ['Run native mainnet round trip', 'failure']
        ].map(([name, conclusion]) => ({ name, status: 'completed', conclusion }))
      }
    ]
  });
  const reclaimArtifacts = () => ({
    artifacts: [
      {
        id: 17083684495,
        name: 'wallet-e2e-v1-49984721311-1-mainnet',
        expired: false,
        digest: 'sha256:3c96558844e9c066b17405ebd260a50ee43633b5ab3e8e4d458fdf8fce7321d4',
        workflow_run: {
          id: 49984721311,
          head_sha: '32f9e02b4585c0456805a2a276f8628c0ac9e152',
          head_branch: 'main',
          repository_id: 853430876,
          head_repository_id: 853430876
        }
      }
    ]
  });

  it('recognizes only the exact pinned 49884307688 checkpoint and 49984721311 reclaim provenance', () => {
    expect(
      knownReclaimedEpochCollateral(digest, run(), originalJobs(), reclaimRun(), reclaimJobs(), reclaimArtifacts())
    ).toBe(true);
  });

  it('rejects any changed raw checkpoint digest', () => {
    expect(
      knownReclaimedEpochCollateral(
        '0'.repeat(64),
        run(),
        originalJobs(),
        reclaimRun(),
        reclaimJobs(),
        reclaimArtifacts()
      )
    ).toBe(false);
  });

  it.each([
    { id: 49884307689 },
    { repository: { id: 1 } },
    { workflow_id: 1 },
    { head_sha: 'a'.repeat(40) },
    { head_branch: 'other' },
    { event: 'schedule' },
    { run_attempt: 2 },
    { status: 'in_progress' },
    { conclusion: 'cancelled' }
  ])('rejects changed source run metadata %j', changed => {
    expect(
      knownReclaimedEpochCollateral(
        digest,
        { ...run(), ...changed },
        originalJobs(),
        reclaimRun(),
        reclaimJobs(),
        reclaimArtifacts()
      )
    ).toBe(false);
  });

  it('rejects wrong source job id, duplicate jobs, or altered source steps', () => {
    const wrongJob = originalJobs();
    wrongJob.jobs[0]!.id = 1;
    expect(
      knownReclaimedEpochCollateral(digest, run(), wrongJob, reclaimRun(), reclaimJobs(), reclaimArtifacts())
    ).toBe(false);

    const extraJob = originalJobs();
    extraJob.jobs.push({ ...extraJob.jobs[0]! });
    expect(
      knownReclaimedEpochCollateral(digest, run(), extraJob, reclaimRun(), reclaimJobs(), reclaimArtifacts())
    ).toBe(false);

    const badStep = originalJobs();
    badStep.jobs[0]!.steps[4]!.conclusion = 'success';
    expect(
      knownReclaimedEpochCollateral(digest, run(), badStep, reclaimRun(), reclaimJobs(), reclaimArtifacts())
    ).toBe(false);

    const missingDup = originalJobs();
    missingDup.jobs[0]!.steps.splice(15, 1);
    expect(
      knownReclaimedEpochCollateral(digest, run(), missingDup, reclaimRun(), reclaimJobs(), reclaimArtifacts())
    ).toBe(false);
  });

  it.each([
    { id: 49984721312 },
    { repository: { id: 1 } },
    { workflow_id: 1 },
    { head_sha: 'b'.repeat(40) },
    { head_branch: 'other' },
    { event: 'workflow_dispatch' },
    { run_attempt: 2 },
    { status: 'in_progress' },
    { conclusion: 'success' }
  ])('rejects changed reclaim run metadata %j', changed => {
    expect(
      knownReclaimedEpochCollateral(
        digest,
        run(),
        originalJobs(),
        { ...reclaimRun(), ...changed },
        reclaimJobs(),
        reclaimArtifacts()
      )
    ).toBe(false);
  });

  it('rejects wrong reclaim job id, steps, or report artifact metadata', () => {
    const wrongJob = reclaimJobs();
    wrongJob.jobs[0]!.id = 2;
    expect(
      knownReclaimedEpochCollateral(digest, run(), originalJobs(), reclaimRun(), wrongJob, reclaimArtifacts())
    ).toBe(false);

    const ranEpochRecover = reclaimJobs();
    ranEpochRecover.jobs[0]!.steps[0]!.conclusion = 'success';
    expect(
      knownReclaimedEpochCollateral(digest, run(), originalJobs(), reclaimRun(), ranEpochRecover, reclaimArtifacts())
    ).toBe(false);

    const expired = reclaimArtifacts();
    expired.artifacts[0]!.expired = true;
    expect(
      knownReclaimedEpochCollateral(digest, run(), originalJobs(), reclaimRun(), reclaimJobs(), expired)
    ).toBe(false);

    const badDigest = reclaimArtifacts();
    badDigest.artifacts[0]!.digest = `sha256:${'f'.repeat(64)}`;
    expect(
      knownReclaimedEpochCollateral(digest, run(), originalJobs(), reclaimRun(), reclaimJobs(), badDigest)
    ).toBe(false);

    const badId = reclaimArtifacts();
    badId.artifacts[0]!.id = 999;
    expect(
      knownReclaimedEpochCollateral(digest, run(), originalJobs(), reclaimRun(), reclaimJobs(), badId)
    ).toBe(false);

    const badWorkflowRun = reclaimArtifacts();
    badWorkflowRun.artifacts[0]!.workflow_run.head_sha = 'c'.repeat(40);
    expect(
      knownReclaimedEpochCollateral(digest, run(), originalJobs(), reclaimRun(), reclaimJobs(), badWorkflowRun)
    ).toBe(false);
  });
});

describe('known unsigned NEAR quote reconciliation', () => {
  const digest = 'd2283bdd2372696ebe109c6b31ce5190ac7b29be07901e2ede142ba8c1f18524';
  const now = Date.parse('2026-11-16T18:30:00Z');
  const run = () => ({
    id: 43811169447,
    repository: { id: 853430876 },
    workflow_id: 391951744,
    head_sha: '7fccdbfc371cdefc542b45af51de192032a8d415',
    head_branch: 'main',
    event: 'schedule',
    run_attempt: 1,
    status: 'completed',
    conclusion: 'failure'
  });
  const audit = () => ({
    id: 43925502671,
    repository: { id: 853430876 },
    workflow_id: 415130600,
    head_sha: '748558a9438ecbbaf73639c4c4b81c303609a068',
    head_branch: 'wiktor/mainnet-438111-audit',
    event: 'push',
    run_attempt: 1,
    status: 'completed',
    conclusion: 'success'
  });
  const auditJobs = () => ({
    jobs: ['public-sdk', 'private-inventory'].map(name => ({ name, status: 'completed', conclusion: 'success' }))
  });
  const originalJobs = () => ({
    jobs: [
      {
        name: 'Chrome mainnet round trip',
        status: 'completed',
        conclusion: 'failure',
        steps: [
          ['Prepare mainnet NEAR loop', 'success'],
          ['Upload native NEAR read-only preflight', 'success'],
          ['Run mainnet near forward', 'success'],
          ['Upload NEAR native forward authority', 'failure'],
          ['Wait for mainnet NEAR forward', 'skipped'],
          ['Run mainnet near reverse', 'skipped'],
          ['Upload NEAR reverse authority', 'skipped'],
          ['Upload mainnet near signed EVM 1', 'skipped'],
          ['Upload mainnet near signed EVM 1', 'skipped'],
          ['Upload mainnet near native return claim', 'skipped'],
          ['Upload mainnet near native return claim', 'skipped'],
          ['Authorize original near return claim', 'skipped'],
          ['Authorize original near refund', 'skipped'],
          ['Wait for mainnet NEAR return', 'skipped']
        ].map(([name, conclusion]) => ({ name, status: 'completed', conclusion }))
      }
    ]
  });
  const freshDigest = 'a4546b4126ba6c81bc19272117d60ac904eedcea65add3ed7ff7d990817d2b12';
  const freshNow = Date.parse('2026-11-17T03:00:00Z');
  const freshRun = () => ({
    ...run(),
    id: 43999834254,
    head_sha: 'c3b9997f069267a02a8e1715f691d0187982e23d',
    head_branch: 'wiktor/nightly-main-green-01',
    event: 'workflow_dispatch'
  });
  const freshAudit = () => ({
    ...audit(),
    id: 44005625246,
    head_sha: 'cca4608ecc222693a9f04124c671f06b48cd850f',
    head_branch: 'wiktor/nightly-green-01-outcome'
  });
  it.each([
    [
      8,
      'e0bf79730133f18a5c96629ce54edeb8fbbf322b99199f6e0c58259daf3767c4',
      44970377919,
      '77014fbfff1e297a144eb959f0e0d59553c11a2a',
      44972260190,
      '2de8aa885c2208fb24bd208d16a572cf81017cb5',
      '2026-11-22T01:34:00Z'
    ],
    [
      11,
      '82aa24b5e2ca2c999103d2bda5482dfb2ba21645d9089d4043199a66fe701847',
      45055827591,
      '4cda551849cdc69c9990d6943696fbbbc34ac468',
      45059426340,
      '1c512f88dd7010175a4060ae59760a0079e5c1ce',
      '2026-11-22T18:54:41Z'
    ],
    [
      12,
      'b3c2a1e3068644497325cbb3d39bbdccdeba04876bcff6e781f01ecc794405c4',
      45072272341,
      '239ada789a8f2fc06ce2afdec8896d4f2dbcd977',
      45075171185,
      'd0d014848aba5f291855fdd605e6e523e81b3f42',
      '2026-11-22T21:47:09Z'
    ],
    [
      13,
      '5c71be7ebac3e379684182de9d120994193d0a7d1ba7cee5dc503bf0e214fa1e',
      45092013711,
      '22a5d73c0d09630b9075d574a4e3f4ad81cc7dbc',
      45095113595,
      'da07676ad625c2b1fb604b7df065377eea54cc8f',
      '2026-11-23T01:20:03Z'
    ]
  ])(
    'accepts only the exact audited Green%s pre-ACK stop after expiry',
    (attempt, digest, producerId, producerSha, auditId, auditSha, afterExpiry) => {
      const producer = {
        ...freshRun(),
        id: producerId,
        head_sha: producerSha,
        head_branch: 'main'
      };
      const proof = {
        ...freshAudit(),
        id: auditId,
        head_sha: auditSha,
        head_branch: `wiktor/green${String(attempt).padStart(2, '0')}-near-readonly`
      };
      const evidence = {
        jobs: [
          {
            name: 'audit',
            status: 'completed',
            conclusion: 'success',
            steps: [
              { name: 'Verify exact settlement archive', status: 'completed', conclusion: 'success' },
              {
                name: 'Observe NEAR custody and Send review without arming',
                status: 'completed',
                conclusion: 'success'
              }
            ]
          }
        ]
      };
      const jobs = originalJobs();
      jobs.jobs[0]!.steps.push({ name: 'Retain mainnet NEAR checkpoint', status: 'completed', conclusion: 'success' });
      const expired = Date.parse(afterExpiry);
      expect(knownUnspentNearPreAuthorization(digest, producer, jobs, proof, evidence, expired)).toBe(true);
      expect(knownUnspentNearPreAuthorization(digest, producer, jobs, proof, evidence, expired - 60_000)).toBe(false);
      expect(
        knownUnspentNearPreAuthorization(digest, producer, jobs, { ...proof, run_attempt: 2 }, evidence, expired)
      ).toBe(false);
      expect(knownUnspentNearPreAuthorization(digest, producer, jobs, proof, auditJobs(), expired)).toBe(false);
      expect(knownUnspentNearPreAuthorization('b'.repeat(64), producer, jobs, proof, evidence, expired)).toBe(false);
    }
  );
  it('recognizes only the exact independently audited unsigned attempt01 after its original windows expire', () => {
    expect(
      knownUnspentNearPreAuthorization(freshDigest, freshRun(), originalJobs(), freshAudit(), auditJobs(), freshNow)
    ).toBe(true);
  });
  it.each([
    { id: 43999834255 },
    { repository: { id: 1 } },
    { head_sha: 'a'.repeat(40) },
    { head_branch: 'main' },
    { event: 'schedule' },
    { run_attempt: 2 }
  ])('rejects changed attempt01 producer provenance %j', changed => {
    expect(
      knownUnspentNearPreAuthorization(
        freshDigest,
        { ...freshRun(), ...changed },
        originalJobs(),
        freshAudit(),
        auditJobs(),
        freshNow
      )
    ).toBe(false);
  });
  it('never mixes the two known source/audit/checkpoint bindings or accepts the still-live original window', () => {
    for (const [digestValue, original, reviewed] of [
      [digest, freshRun(), freshAudit()],
      [freshDigest, run(), freshAudit()],
      [freshDigest, freshRun(), audit()]
    ]) {
      expect(
        knownUnspentNearPreAuthorization(digestValue, original, originalJobs(), reviewed, auditJobs(), freshNow)
      ).toBe(false);
    }
    expect(
      knownUnspentNearPreAuthorization(
        freshDigest,
        freshRun(),
        originalJobs(),
        freshAudit(),
        auditJobs(),
        Date.parse('2026-11-17T02:20:00Z')
      )
    ).toBe(false);
  });
  it('rejects an incomplete new independent audit or evidence of later provider execution', () => {
    const changedAudit = auditJobs();
    changedAudit.jobs[1]!.conclusion = 'failure';
    expect(
      knownUnspentNearPreAuthorization(freshDigest, freshRun(), originalJobs(), freshAudit(), changedAudit, freshNow)
    ).toBe(false);
    const changedOriginal = originalJobs();
    changedOriginal.jobs[0]!.steps[4]!.conclusion = 'success';
    expect(
      knownUnspentNearPreAuthorization(freshDigest, freshRun(), changedOriginal, freshAudit(), auditJobs(), freshNow)
    ).toBe(false);
  });
  it('recognizes the exact expired quote only after both independent audits and failed pre-release native gate', () => {
    expect(knownUnspentNearPreAuthorization(digest, run(), originalJobs(), audit(), auditJobs(), now)).toBe(true);
  });
  it.each([
    { id: 43811169448 },
    { repository: { id: 1 } },
    { workflow_id: 1 },
    { head_sha: 'a'.repeat(40) },
    { head_branch: 'feature' },
    { event: 'workflow_dispatch' },
    { run_attempt: 2 },
    { status: 'in_progress' },
    { conclusion: 'cancelled' }
  ])('rejects changed scheduled provenance %j', changed => {
    expect(
      knownUnspentNearPreAuthorization(digest, { ...run(), ...changed }, originalJobs(), audit(), auditJobs(), now)
    ).toBe(false);
  });
  it.each([
    { id: 1 },
    { repository: { id: 1 } },
    { workflow_id: 1 },
    { head_sha: 'a'.repeat(40) },
    { head_branch: 'main' },
    { event: 'workflow_dispatch' },
    { run_attempt: 2 },
    { status: 'in_progress' },
    { conclusion: 'failure' }
  ])('rejects changed audit provenance %j', changed => {
    expect(
      knownUnspentNearPreAuthorization(digest, run(), originalJobs(), { ...audit(), ...changed }, auditJobs(), now)
    ).toBe(false);
  });
  it('rejects changed raw bytes, live time, missing audit or duplicate audit jobs', () => {
    expect(knownUnspentNearPreAuthorization('a'.repeat(64), run(), originalJobs(), audit(), auditJobs(), now)).toBe(
      false
    );
    expect(
      knownUnspentNearPreAuthorization(
        digest,
        run(),
        originalJobs(),
        audit(),
        auditJobs(),
        Date.parse('2026-11-16T05:54:00.166Z')
      )
    ).toBe(false);
    expect(knownUnspentNearPreAuthorization(digest, run(), originalJobs(), audit(), { jobs: [] }, now)).toBe(false);
    expect(
      knownUnspentNearPreAuthorization(
        digest,
        run(),
        originalJobs(),
        audit(),
        { jobs: [...auditJobs().jobs, ...auditJobs().jobs] },
        now
      )
    ).toBe(false);
    const failed = auditJobs();
    failed.jobs[1]!.conclusion = 'failure';
    expect(knownUnspentNearPreAuthorization(digest, run(), originalJobs(), audit(), failed, now)).toBe(false);
  });
  it.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13])('rejects changed original stage %i', index => {
    const changed = originalJobs();
    changed.jobs[0]!.steps[index]!.conclusion = index < 3 ? 'failure' : 'success';
    expect(knownUnspentNearPreAuthorization(digest, run(), changed, audit(), auditJobs(), now)).toBe(false);
  });
  it('rejects missing or duplicate downstream occurrences', () => {
    const missing = originalJobs();
    missing.jobs[0]!.steps.pop();
    expect(knownUnspentNearPreAuthorization(digest, run(), missing, audit(), auditJobs(), now)).toBe(false);
    const duplicate = originalJobs();
    duplicate.jobs[0]!.steps.push({ ...duplicate.jobs[0]!.steps[7]! });
    expect(knownUnspentNearPreAuthorization(digest, run(), duplicate, audit(), auditJobs(), now)).toBe(false);
  });
});

describe('provider-scoped mainnet recovery discovery', () => {
  it('never substitutes a swap artifact or swap attempt for Epoch evidence', async () => {
    const selected = await chooseSwapCheckpoint(
      runs,
      async id => ({ artifacts: [artifact(`mainnet-${id === baseline + 2 ? 'swap' : 'epoch'}-final-${id}`)] }),
      async () => jobs('Run mainnet swap forward'),
      baseline,
      'epoch'
    );
    expect(selected).toEqual({ runId: baseline + 1, name: `mainnet-epoch-final-${baseline + 1}`, bootstrap: false });
  });
  it('blocks a cancelled Epoch attempt without its own checkpoint even when swap state exists', async () => {
    await expect(
      chooseSwapCheckpoint(
        runs,
        async id => ({ artifacts: [artifact(`mainnet-swap-final-${id}`)] }),
        async () => jobs('Run mainnet epoch forward'),
        baseline,
        'epoch'
      )
    ).rejects.toThrow(/missing/);
  });
  it('does not replace expired Epoch authorization with an older completed round trip', async () => {
    await expect(
      chooseSwapCheckpoint(
        runs,
        async id => ({
          artifacts: [
            artifact(`mainnet-epoch-${id === baseline + 2 ? 'forward-authorized' : 'final'}-${id}`, id === baseline + 2)
          ]
        }),
        async () => jobs('Run mainnet epoch forward'),
        baseline,
        'epoch'
      )
    ).rejects.toThrow(/expired/);
  });
  it.each(['swap', 'epoch', 'near'])(
    'never downgrades an attempted %s return to its earlier forward authority',
    async provider => {
      const prefix = provider === 'near' ? '1click' : provider;
      await expect(
        chooseSwapCheckpoint(
          runs,
          async id => ({ artifacts: [artifact(`mainnet-${prefix}-forward-authorized-${id}`)] }),
          async () => jobs(`Run mainnet ${provider} reverse`),
          baseline,
          provider
        )
      ).rejects.toThrow(/missing|reverse|return/i);
    }
  );
  it('retains final Epoch SDK authority ahead of its earlier queued collateral snapshot', async () => {
    const selected = await chooseSwapCheckpoint(
      runs,
      async id => ({
        artifacts: [
          artifact(`mainnet-epoch-forward-authorized-${id}`),
          artifact(`mainnet-epoch-forward-sdk-authorized-${id}`)
        ]
      }),
      async () => jobs('Upload Epoch SDK forward authority', 'success'),
      baseline,
      'epoch'
    );
    expect(selected.name).toBe(`mainnet-epoch-forward-sdk-authorized-${baseline + 2}`);
  });
  it('never downgrades a signed Epoch attempt to its earlier queued collateral authorization', async () => {
    await expect(
      chooseSwapCheckpoint(
        runs,
        async id => ({ artifacts: [artifact(`mainnet-epoch-forward-authorized-${id}`)] }),
        async () => jobs('Upload Epoch SDK forward authority', 'success'),
        baseline,
        'epoch'
      )
    ).rejects.toThrow(/missing|SDK|signed/i);
  });
  it('selects the latest signed Epoch journal before an older reverse authorization', async () => {
    const selected = await chooseSwapCheckpoint(
      runs,
      async id => ({
        artifacts: [
          artifact(`mainnet-epoch-reverse-authorized-${id}`),
          artifact(`mainnet-epoch-reverse-signed-1-${id}`),
          artifact(`mainnet-epoch-reverse-signed-3-${id}`),
          artifact(`mainnet-epoch-reverse-signed-2-${id}`)
        ]
      }),
      async () => jobs('Run mainnet epoch reverse'),
      baseline,
      'epoch'
    );
    expect(selected.name).toBe(`mainnet-epoch-reverse-signed-3-${baseline + 2}`);
  });
  it('refuses an expired signed Epoch journal instead of restoring an older unsigned authority', async () => {
    await expect(
      chooseSwapCheckpoint(
        runs,
        async id => ({
          artifacts: [
            artifact(`mainnet-epoch-reverse-signed-3-${id}`, true),
            artifact(`mainnet-epoch-reverse-signed-2-${id}`),
            artifact(`mainnet-epoch-reverse-authorized-${id}`)
          ]
        }),
        async () => jobs('Run mainnet epoch reverse'),
        baseline,
        'epoch'
      )
    ).rejects.toThrow(/expired/);
  });
  it('refuses a missing later signed journal even when an earlier authorization survived', async () => {
    await expect(
      chooseSwapCheckpoint(
        runs,
        async id => ({
          artifacts: [
            artifact(`mainnet-epoch-reverse-signed-2-${id}`),
            artifact(`mainnet-epoch-reverse-authorized-${id}`)
          ]
        }),
        async () => jobs('Upload mainnet epoch signed EVM 3', 'success'),
        baseline,
        'epoch'
      )
    ).rejects.toThrow(/missing|journal/i);
  });
  it('retains the existing 1Click authorization artifact names for NEAR recovery', async () => {
    const selected = await chooseSwapCheckpoint(
      runs,
      async id => ({
        artifacts: [artifact(`mainnet-1click-execute-started-${id}`), artifact(`mainnet-1click-preflight-${id}`)]
      }),
      async () => ({ jobs: [] }),
      baseline,
      'near'
    );
    expect(selected).toEqual({
      runId: baseline + 2,
      name: `mainnet-1click-execute-started-${baseline + 2}`,
      bootstrap: false
    });
  });
  it('does not downgrade an attempted native NEAR send to its earlier read-only preflight when exact forward authority is missing', async () => {
    await expect(
      chooseSwapCheckpoint(
        runs,
        async id => ({ artifacts: [artifact(`mainnet-1click-preflight-${id}`)] }),
        async () => jobs('Run mainnet near forward'),
        baseline,
        'near'
      )
    ).rejects.toThrow(/missing|forward/i);
  });
  it('can recover later complete return authority without requiring a deleted older native forward snapshot', async () => {
    const selected = await chooseSwapCheckpoint(
      runs,
      async id => ({ artifacts: [artifact(`mainnet-1click-return-authorized-${id}`)] }),
      async () => jobs('Run mainnet near forward'),
      baseline,
      'near'
    );
    expect(selected.name).toBe(`mainnet-1click-return-authorized-${baseline + 2}`);
  });
  it('does not bootstrap past an uncheckpointed legacy funded 1Click stage', async () => {
    await expect(
      chooseSwapCheckpoint(
        runs,
        async () => ({ artifacts: [] }),
        async () => jobs('Run funded 1Click swap-out and swap-back acceptance'),
        baseline,
        'near'
      )
    ).rejects.toThrow(/missing/);
  });
  describe.each(['epoch', 'near'])('%s exact staged claim/refund authorization', provider => {
    const prefix = provider === 'near' ? '1click' : provider;
    it.each(['return-authorized', 'refund-authorized'])(
      'restores the newest %s snapshot before older stages',
      async stage => {
        const selected = await chooseSwapCheckpoint(
          runs,
          async id => ({
            artifacts: [
              artifact(`mainnet-${prefix}-${id === baseline + 2 ? stage : 'final'}-${id}`),
              artifact(`mainnet-${prefix}-reverse-authorized-${id}`)
            ]
          }),
          async () => ({ jobs: [] }),
          baseline,
          provider
        );
        expect(selected).toEqual({
          runId: baseline + 2,
          name: `mainnet-${prefix}-${stage}-${baseline + 2}`,
          bootstrap: false
        });
      }
    );
    it.each(['return-authorized', 'refund-authorized'])(
      'refuses expired %s rather than falling back to another authorization',
      async stage => {
        await expect(
          chooseSwapCheckpoint(
            runs,
            async id => ({
              artifacts: [
                artifact(`mainnet-${prefix}-${stage}-${id}`, true),
                artifact(`mainnet-${prefix}-reverse-authorized-${id}`)
              ]
            }),
            async () => ({ jobs: [] }),
            baseline,
            provider
          )
        ).rejects.toThrow(/expired/);
      }
    );
    it.each(['fresh-return', 'recovered-return', 'refund'])(
      'never downgrades an attempted actual %s claim to a pre-claim snapshot',
      async kind => {
        const name =
          kind === 'fresh-return'
            ? `Upload mainnet ${provider} native return claim`
            : `Authorize original ${provider} ${kind === 'refund' ? 'refund' : 'return claim'}`;
        await expect(
          chooseSwapCheckpoint(
            runs,
            async id => ({ artifacts: [artifact(`mainnet-${prefix}-reverse-signed-1-${id}`)] }),
            async () => jobs(name, 'success'),
            baseline,
            provider
          )
        ).rejects.toThrow(/missing|claim|refund/i);
      }
    );
    it('does not mistake a no-op recovery launcher for a funded claim or discard the earlier final checkpoint', async () => {
      const selected = await chooseSwapCheckpoint(
        runs,
        async id => ({ artifacts: id === baseline + 1 ? [artifact(`mainnet-${prefix}-final-${id}`)] : [] }),
        async () => jobs(`Recover prior mainnet ${provider === 'epoch' ? 'Epoch' : 'NEAR'}`, 'success'),
        baseline,
        provider
      );
      expect(selected.name).toBe(`mainnet-${prefix}-final-${baseline + 1}`);
    });
    it('rejects contradictory live return and refund authorities without a final snapshot', async () => {
      await expect(
        chooseSwapCheckpoint(
          runs,
          async id => ({
            artifacts: [
              artifact(`mainnet-${prefix}-return-authorized-${id}`),
              artifact(`mainnet-${prefix}-refund-authorized-${id}`)
            ]
          }),
          async () => ({ jobs: [] }),
          baseline,
          provider
        )
      ).rejects.toThrow(/contradictory/i);
    });
  });
  it('classifies only the requested provider and includes its running reverse stage', () => {
    expect(swapStepAttempted(jobs('Run mainnet epoch forward'), 'forward', 'epoch')).toBe(true);
    expect(swapStepAttempted(jobs('Run mainnet swap forward'), 'forward', 'epoch')).toBe(false);
    expect(
      swapStepAttempted(
        { jobs: [{ steps: [{ name: 'Run mainnet near reverse', status: 'in_progress', conclusion: null }] }] },
        'reverse',
        'near'
      )
    ).toBe(true);
  });
  it.each(['__proto__', 'constructor', '../swap', '1click'])(
    'refuses an unrecognized provider %s before bootstrap',
    async provider => {
      await expect(
        chooseSwapCheckpoint(
          [{ id: baseline }],
          async () => ({ artifacts: [] }),
          async () => ({ jobs: [] }),
          baseline,
          provider
        )
      ).rejects.toThrow(/provider/i);
    }
  );
});

describe('known quoteless NEAR preflight stop', () => {
  const digest = '5f3a245b1e0113208f176a007636e329f923e173bdfdfffe8b955ac2a8534366';
  const now = Date.parse('2026-11-25T06:00:00Z');
  const run = () => ({
    id: 45334301017,
    repository: { id: 853430876 },
    workflow_id: 391951744,
    head_sha: '4bc52ddc8c24cda196f627d46aa608004939620f',
    head_branch: 'main',
    event: 'schedule',
    run_attempt: 1,
    status: 'completed',
    conclusion: 'failure'
  });
  const stopJobs = () => ({
    jobs: [
      {
        name: 'Chrome mainnet round trip',
        status: 'completed',
        conclusion: 'failure',
        steps: [
          ['Prepare mainnet NEAR loop', 'success'],
          ['Upload native NEAR read-only preflight', 'success'],
          ['Run mainnet near forward', 'success'],
          ['Upload NEAR native forward authority', 'failure'],
          ['Wait for mainnet NEAR forward', 'skipped'],
          ['Run mainnet near reverse', 'skipped'],
          ['Upload NEAR reverse authority', 'skipped'],
          ['Upload mainnet near signed EVM 1', 'skipped'],
          ['Upload mainnet near native return claim', 'skipped'],
          ['Upload mainnet near signed EVM 1', 'skipped'],
          ['Upload mainnet near native return claim', 'skipped'],
          ['Authorize original near return claim', 'skipped'],
          ['Authorize original near refund', 'skipped'],
          ['Wait for mainnet NEAR return', 'skipped'],
          ['Retain mainnet NEAR checkpoint', 'success']
        ].map(([name, conclusion]) => ({ name, status: 'completed', conclusion }))
      }
    ]
  });
  it('recognizes only the exact checkpoint of the failed 11-24 run after its window expired', () => {
    expect(knownUnspentNearPreflight(digest, run(), stopJobs(), now)).toBe(true);
  });
  it.each([
    { id: 45334301018 },
    { repository: { id: 1 } },
    { head_sha: 'a'.repeat(40) },
    { head_branch: 'wiktor/other' },
    { event: 'workflow_dispatch' },
    { run_attempt: 2 },
    { conclusion: 'success' },
    { workflow_id: 1 },
    { status: 'in_progress' }
  ])('rejects changed provenance %j', changed => {
    expect(knownUnspentNearPreflight(digest, { ...run(), ...changed }, stopJobs(), now)).toBe(false);
  });
  it('rejects another checkpoint, a live window, or later provider execution', () => {
    expect(knownUnspentNearPreflight('b'.repeat(64), run(), stopJobs(), now)).toBe(false);
    expect(knownUnspentNearPreflight(digest, run(), stopJobs(), Date.parse('2026-11-24T05:58:00Z'))).toBe(false);
    const later = stopJobs();
    later.jobs[0]!.steps[4]!.conclusion = 'success';
    expect(knownUnspentNearPreflight(digest, run(), later, now)).toBe(false);
  });
  it.each([NaN, 1.5])('rejects a clock of %s', clock => {
    expect(knownUnspentNearPreflight(digest, run(), stopJobs(), clock)).toBe(false);
  });
  it('rejects a missing or duplicated retained-checkpoint step', () => {
    const missing = stopJobs();
    missing.jobs[0]!.steps.pop();
    expect(knownUnspentNearPreflight(digest, run(), missing, now)).toBe(false);
    const doubled = stopJobs();
    doubled.jobs[0]!.steps.push({ ...doubled.jobs[0]!.steps.at(-1)! });
    expect(knownUnspentNearPreflight(digest, run(), doubled, now)).toBe(false);
  });
  it('source guard: checks the run before the audited-run table in the script entry point', () => {
    const source = readFileSync(resolve(__dirname, 'mainnet-swap-artifacts.mjs'), 'utf8');
    expect(source.indexOf("id === '45334301017'")).toBeGreaterThan(0);
    expect(source.indexOf("id === '45334301017'")).toBeLessThan(source.indexOf('else if (auditRunId)'));
  });
});

describe('known quoteless NEAR preflight stop of the 11-26 dispatch', () => {
  const digest = '5a43f5726982251d4b1af16d3e0798ca5e01308200f89c184f3ce4d44db0d0bc';
  const now = Date.parse('2026-11-26T14:00:00Z');
  const run = () => ({
    id: 45828549283,
    repository: { id: 853430876 },
    workflow_id: 391951744,
    head_sha: '10c538abe3a97b93ee8342c5e0f248e8508db5c1',
    head_branch: 'main',
    event: 'workflow_dispatch',
    run_attempt: 1,
    status: 'completed',
    conclusion: 'failure'
  });
  const stopJobs = () => ({
    jobs: [
      {
        name: 'Chrome mainnet round trip',
        status: 'completed',
        conclusion: 'failure',
        steps: [
          ['Prepare mainnet NEAR loop', 'success'],
          ['Upload native NEAR read-only preflight', 'success'],
          ['Run mainnet near forward', 'success'],
          ['Upload NEAR native forward authority', 'failure'],
          ['Verify no new provider principal remains unresolved', 'failure'],
          ['Wait for mainnet NEAR forward', 'skipped'],
          ['Run mainnet near reverse', 'skipped'],
          ['Upload NEAR reverse authority', 'skipped'],
          ['Upload mainnet near signed EVM 1', 'skipped'],
          ['Upload mainnet near native return claim', 'skipped'],
          ['Upload mainnet near signed EVM 1', 'skipped'],
          ['Upload mainnet near native return claim', 'skipped'],
          ['Authorize original near return claim', 'skipped'],
          ['Authorize original near refund', 'skipped'],
          ['Wait for mainnet NEAR return', 'skipped'],
          ['Retain mainnet NEAR checkpoint', 'success']
        ].map(([name, conclusion]) => ({ name, status: 'completed', conclusion }))
      }
    ]
  });
  it('recognizes only the exact checkpoint of the failed 11-26 dispatch after its live window expired', () => {
    expect(knownUnspentNearPreflight(digest, run(), stopJobs(), now)).toBe(true);
  });
  it.each([
    { id: 45828549284 },
    { repository: { id: 1 } },
    { head_sha: 'a'.repeat(40) },
    { head_branch: 'wiktor/other' },
    { event: 'schedule' },
    { run_attempt: 2 },
    { conclusion: 'success' },
    { workflow_id: 1 },
    { status: 'in_progress' }
  ])('rejects changed provenance %j', changed => {
    expect(knownUnspentNearPreflight(digest, { ...run(), ...changed }, stopJobs(), now)).toBe(false);
  });
  it('rejects another checkpoint, the earlier pin digest, a live window, or later provider execution', () => {
    expect(knownUnspentNearPreflight('b'.repeat(64), run(), stopJobs(), now)).toBe(false);
    const earlierDigest = '5f3a245b1e0113208f176a007636e329f923e173bdfdfffe8b955ac2a8534366';
    expect(knownUnspentNearPreflight(earlierDigest, run(), stopJobs(), now)).toBe(false);
    expect(knownUnspentNearPreflight(digest, run(), stopJobs(), Date.parse('2026-11-26T13:46:00Z'))).toBe(false);
    const later = stopJobs();
    later.jobs[0]!.steps[3]!.conclusion = 'success';
    expect(knownUnspentNearPreflight(digest, run(), later, now)).toBe(false);
  });
  it('never lets the earlier pin excuse this run or this pin excuse the earlier run', () => {
    expect(knownUnspentNearPreflight(digest, { ...run(), id: 45334301017 }, stopJobs(), now)).toBe(false);
  });
  it('source guard: this run is checked before the audited-run table in the script entry point', () => {
    const source = readFileSync(resolve(__dirname, 'mainnet-swap-artifacts.mjs'), 'utf8');
    expect(source.indexOf("id === '45828549283'")).toBeGreaterThan(0);
    expect(source.indexOf("id === '45828549283'")).toBeLessThan(source.indexOf('else if (auditRunId)'));
  });
});

describe('known NEAR preflight stop of the 11-28 nightly, whose fresh quote failed validation before it was saved', () => {
  const digest = '6834e187a9d7d8054ab7145dd393b5f8aa4d0bdd1c2fd2dc45b1ff931820ba72';
  const now = Date.parse('2026-11-29T12:00:00Z');
  const run = () => ({
    id: 46112750047,
    repository: { id: 853430876 },
    workflow_id: 391951744,
    head_sha: 'd1a41615254bd7a891d34fc5cb2c43cf699831e9',
    head_branch: 'main',
    event: 'schedule',
    run_attempt: 1,
    status: 'completed',
    conclusion: 'failure'
  });
  // The run's real NEAR steps, in order.
  const stopJobs = () => ({
    jobs: [
      {
        name: 'Chrome mainnet round trip',
        status: 'completed',
        conclusion: 'failure',
        steps: [
          ['Recover prior mainnet NEAR', 'success'],
          ['Authorize original NEAR reverse', 'success'],
          ['Upload mainnet near signed EVM 1', 'skipped'],
          ['Upload mainnet near native return claim', 'skipped'],
          ['Authorize original near return claim', 'skipped'],
          ['Authorize original near refund', 'skipped'],
          ['Wait for original NEAR recovery', 'success'],
          ['Prepare mainnet NEAR loop', 'success'],
          ['Upload native NEAR read-only preflight', 'success'],
          ['Run mainnet near forward', 'success'],
          ['Upload NEAR native forward authority', 'failure'],
          ['Wait for mainnet NEAR forward', 'skipped'],
          ['Run mainnet near reverse', 'skipped'],
          ['Upload NEAR reverse authority', 'skipped'],
          ['Upload mainnet near signed EVM 1', 'skipped'],
          ['Upload mainnet near native return claim', 'skipped'],
          ['Wait for mainnet NEAR return', 'skipped'],
          ['Verify no new provider principal remains unresolved', 'failure'],
          ['Retain mainnet NEAR checkpoint', 'success']
        ].map(([name, conclusion]) => ({ name, status: 'completed', conclusion }))
      }
    ]
  });
  it('recognizes only the exact checkpoint of the failed 11-28 nightly after its live window expired', () => {
    expect(knownUnspentNearPreflight(digest, run(), stopJobs(), now)).toBe(true);
  });
  it.each([
    { id: 46112750048 },
    { repository: { id: 1 } },
    { head_sha: 'a'.repeat(40) },
    { head_branch: 'wiktor/other' },
    { event: 'workflow_dispatch' },
    { run_attempt: 2 },
    { conclusion: 'success' },
    { workflow_id: 1 },
    { status: 'in_progress' }
  ])('rejects changed provenance %j', changed => {
    expect(knownUnspentNearPreflight(digest, { ...run(), ...changed }, stopJobs(), now)).toBe(false);
  });
  it('rejects another checkpoint, an earlier pin digest, a live window, or later provider execution', () => {
    expect(knownUnspentNearPreflight('b'.repeat(64), run(), stopJobs(), now)).toBe(false);
    const earlierDigest = '5a43f5726982251d4b1af16d3e0798ca5e01308200f89c184f3ce4d44db0d0bc';
    expect(knownUnspentNearPreflight(earlierDigest, run(), stopJobs(), now)).toBe(false);
    expect(knownUnspentNearPreflight(digest, run(), stopJobs(), Date.parse('2026-11-28T05:56:00Z'))).toBe(false);
    const later = stopJobs();
    later.jobs[0]!.steps[10]!.conclusion = 'success';
    expect(knownUnspentNearPreflight(digest, run(), later, now)).toBe(false);
  });
  it('never lets an earlier pin excuse this run or this pin excuse an earlier run', () => {
    expect(knownUnspentNearPreflight(digest, { ...run(), id: 45828549283 }, stopJobs(), now)).toBe(false);
    expect(knownUnspentNearPreflight(digest, { ...run(), id: 45334301017 }, stopJobs(), now)).toBe(false);
  });
  it('source guard: this run is checked before the audited-run table in the script entry point', () => {
    const source = readFileSync(resolve(__dirname, 'mainnet-swap-artifacts.mjs'), 'utf8');
    expect(source.indexOf("id === '46112750047'")).toBeGreaterThan(0);
    expect(source.indexOf("id === '46112750047'")).toBeLessThan(source.indexOf('else if (auditRunId)'));
  });
});

describe('NEAR stop before anything was sent', () => {
  type Listing = { total_count: number; artifacts: { name: string; expired?: boolean }[] };
  type Decide = (
    checkpoint: string,
    run: unknown,
    current: unknown,
    jobs: unknown,
    now: number,
    listArtifacts: () => Promise<Listing>
  ) => Promise<boolean>;
  const decide = provenUnspentNearPreSend as Decide;
  const id = 46200000000;
  const now = Date.parse('2026-12-01T06:30:00Z');
  type State = ReturnType<typeof nativeNearNoFeeFixture> & Record<string, unknown>;
  const checkpoint = () => {
    const state = nativeNearNoFeeFixture();
    state.sourceRunId = state.authorizationRunId = String(id);
    state.createdAt = state.updatedAt = state.pricedAt = '2026-12-01T05:35:00.000Z';
    Object.assign(state.evm, { nonce: 112 });
    return state as State;
  };
  const run = () => ({
    id,
    repository: { id: 853430876 },
    workflow_id: 391951744,
    head_branch: 'main',
    event: 'schedule',
    run_attempt: 1,
    status: 'completed',
    conclusion: 'failure',
    created_at: '2026-12-01T05:30:00Z'
  });
  const current = { repository: { id: 853430876 }, workflow_id: 391951744 };
  type Step = { name: string; status: string; conclusion: string | null };
  const stopJobs = () => ({
    jobs: [
      {
        name: 'Chrome mainnet round trip',
        status: 'completed',
        conclusion: 'failure',
        completed_at: '2026-12-01T05:45:00Z',
        steps: [
          ['Recover prior mainnet NEAR', 'success'],
          ['Authorize original NEAR reverse', 'success'],
          ['Upload mainnet near signed EVM 1', 'skipped'],
          ['Upload mainnet near native return claim', 'skipped'],
          ['Authorize original near return claim', 'skipped'],
          ['Authorize original near refund', 'skipped'],
          ['Wait for original NEAR recovery', 'success'],
          ['Prepare mainnet NEAR loop', 'success'],
          ['Upload native NEAR read-only preflight', 'success'],
          ['Run mainnet near forward', 'success'],
          ['Upload NEAR native forward authority', 'failure'],
          ['Wait for mainnet NEAR forward', 'skipped'],
          ['Run mainnet near reverse', 'skipped'],
          ['Upload NEAR reverse authority', 'skipped'],
          ['Upload mainnet near signed EVM 1', 'skipped'],
          ['Upload mainnet near native return claim', 'skipped'],
          ['Wait for mainnet NEAR return', 'skipped'],
          ['Retain mainnet NEAR checkpoint', 'success']
        ].map(([name, conclusion]): Step => ({ name: name!, status: 'completed', conclusion: conclusion! }))
      }
    ]
  });
  const listing = (...names: string[]): Listing => ({
    total_count: names.length + 2,
    artifacts: [
      { name: `mainnet-1click-preflight-${id}` },
      { name: `mainnet-1click-final-${id}` },
      ...names.map(name => ({ name }))
    ]
  });
  async function verdict({
    state = checkpoint(),
    source = run(),
    jobs = stopJobs(),
    at = now,
    artifacts = listing(`wallet-e2e-report-${id}`)
  }: {
    state?: Record<string, unknown>;
    source?: Record<string, unknown>;
    jobs?: ReturnType<typeof stopJobs>;
    at?: number;
    artifacts?: Listing;
  } = {}) {
    const list = jest.fn(async () => artifacts);
    const result = await decide(JSON.stringify(state), source, current, jobs, at, list);
    return { result, list };
  }
  const step = (jobs: ReturnType<typeof stopJobs>, name: string, index = 0) =>
    jobs.jobs[0]!.steps.filter(entry => entry.name === name)[index]!;

  it('closes a forward that failed before its gate released anything, after reading the artifact list', async () => {
    const { result, list } = await verdict();
    expect(result).toBe(true);
    expect(list).toHaveBeenCalledTimes(1);
  });
  it.each(['cancelled', 'timed_out'])('closes a %s run', async conclusion => {
    expect((await verdict({ source: { ...run(), conclusion } })).result).toBe(true);
  });
  it('closes a dispatch on main', async () => {
    expect((await verdict({ source: { ...run(), event: 'workflow_dispatch' } })).result).toBe(true);
  });
  it('closes a run whose preflight upload failed, so the forward and its gate were skipped', async () => {
    const jobs = stopJobs();
    step(jobs, 'Upload native NEAR read-only preflight').conclusion = 'failure';
    step(jobs, 'Run mainnet near forward').conclusion = 'skipped';
    step(jobs, 'Upload NEAR native forward authority').conclusion = 'skipped';
    expect((await verdict({ jobs })).result).toBe(true);
  });
  it('closes an aborted requote whose saved quote expired', async () => {
    const state = checkpoint();
    state.forwardQuote = { ...nativeNearQuote('mm1apeg8ae87qy4n52a2myu6kpk8c3y4mav', state.principal) };
    state.forwardQuote.deadline = '2026-12-01T05:44:00.000Z';
    expect((await verdict({ state })).result).toBe(true);
  });
  describe('runner loss', () => {
    const lost = () => {
      const jobs = stopJobs();
      for (const name of ['Upload NEAR native forward authority', 'Wait for mainnet NEAR forward']) {
        step(jobs, name).status = 'in_progress';
        step(jobs, name).conclusion = null;
      }
      return jobs;
    };
    it('waits an hour after the job ended before trusting unfinished steps', async () => {
      const early = await verdict({ jobs: lost() });
      expect(early.result).toBe(false);
      expect(early.list).not.toHaveBeenCalled();
      expect((await verdict({ jobs: lost(), at: Date.parse('2026-12-01T06:46:00Z') })).result).toBe(true);
    });
    it('treats a missing gate step as unfinished', async () => {
      const jobs = stopJobs();
      jobs.jobs[0]!.steps = jobs.jobs[0]!.steps.filter(entry => entry.name !== 'Upload NEAR native forward authority');
      expect((await verdict({ jobs })).result).toBe(false);
      expect((await verdict({ jobs, at: Date.parse('2026-12-01T06:46:00Z') })).result).toBe(true);
    });
    it('refuses unfinished steps when the job has no end time', async () => {
      const jobs = lost();
      Reflect.deleteProperty(jobs.jobs[0]!, 'completed_at');
      expect((await verdict({ jobs, at: Date.parse('2026-12-02T06:46:00Z') })).result).toBe(false);
    });
  });

  describe('artifacts', () => {
    it.each([
      'forward-authorized',
      'reverse-authorized',
      'reverse-signed-1',
      'return-authorized',
      'refund-authorized',
      'execute-started',
      'unknown-stage'
    ])('refuses a %s artifact of the run', async stage => {
      expect((await verdict({ artifacts: listing(`mainnet-1click-${stage}-${id}`) })).result).toBe(false);
    });
    it('refuses an expired forward-authorized artifact', async () => {
      const artifacts = listing();
      artifacts.artifacts.push({ name: `mainnet-1click-forward-authorized-${id}`, expired: true });
      artifacts.total_count++;
      expect((await verdict({ artifacts })).result).toBe(false);
    });
    it('refuses an incomplete artifact list', async () => {
      const artifacts = listing();
      artifacts.total_count++;
      expect((await verdict({ artifacts })).result).toBe(false);
    });
    it('refuses an unreadable artifact list', async () => {
      expect((await verdict({ artifacts: {} as Listing })).result).toBe(false);
    });
  });

  describe('run identity', () => {
    it.each([
      { head_branch: 'wiktor/other' },
      { run_attempt: 2 },
      { conclusion: 'success' },
      { status: 'in_progress' },
      { workflow_id: 1 },
      { repository: { id: 1 } },
      { event: 'push' },
      { id: id + 1 },
      { created_at: '2026-09-01T05:30:00Z' },
      { created_at: undefined }
    ])('refuses %j', async changed => {
      const { result, list } = await verdict({ source: { ...run(), ...changed } });
      expect(result).toBe(false);
      expect(list).not.toHaveBeenCalled();
    });
  });

  describe('job steps', () => {
    it.each([
      ['Upload NEAR native forward authority', 0, 'success'],
      ['Wait for mainnet NEAR forward', 0, 'success'],
      ['Run mainnet near reverse', 0, 'failure'],
      ['Upload NEAR reverse authority', 0, 'cancelled'],
      ['Upload mainnet near signed EVM 1', 1, 'success'],
      ['Upload mainnet near native return claim', 0, 'failure'],
      ['Wait for mainnet NEAR return', 0, 'success']
    ])('refuses %s copy %i ending %s', async (name, index, conclusion) => {
      const jobs = stopJobs();
      step(jobs, name, index).conclusion = conclusion;
      expect((await verdict({ jobs })).result).toBe(false);
    });
    it('refuses a third copy of a shared step name', async () => {
      const jobs = stopJobs();
      jobs.jobs[0]!.steps.push({ ...step(jobs, 'Upload mainnet near signed EVM 1') });
      expect((await verdict({ jobs })).result).toBe(false);
    });
    it('refuses zero, two or an unfinished round-trip job', async () => {
      expect((await verdict({ jobs: { jobs: [] } })).result).toBe(false);
      const two = stopJobs();
      two.jobs.push(stopJobs().jobs[0]!);
      expect((await verdict({ jobs: two })).result).toBe(false);
      const running = stopJobs();
      running.jobs[0]!.status = 'in_progress';
      expect((await verdict({ jobs: running })).result).toBe(false);
    });
  });

  describe('checkpoint', () => {
    it.each([
      ['sendAuthority', { noteId: `0x${'1'.repeat(64)}` }],
      ['forwardMidenTxId', `0x${'1'.repeat(64)}`],
      ['forwardEvmTxHash', `0x${'1'.repeat(64)}`],
      ['forwardReceived', '1'],
      ['reverseQuote', {}],
      ['returnAmount', '1'],
      ['evmNonceBefore', 112],
      ['returnValuation', {}],
      ['retiredReturn', {}],
      ['transactions', []],
      ['returnProviderTxId', 'x'],
      ['returnNoteId', 'x'],
      ['consumeAuthority', {}],
      ['returnMidenTxId', 'x'],
      ['reverseReceived', '1'],
      ['refunded', '1'],
      ['realizedCostUsdMicros', '1'],
      ['feePolicy', {}],
      ['somethingNew', true]
    ])('refuses a checkpoint carrying %s', async (key, value) => {
      const state = checkpoint();
      state[key] = value;
      expect((await verdict({ state })).result).toBe(false);
    });
    it.each([
      ['no recorded nonce', (state: State) => Reflect.deleteProperty(state.evm, 'nonce')],
      ['an unknown EVM key', (state: State) => Reflect.set(state.evm, 'pendingNonce', 112)],
      ['a missing field', (state: State) => Reflect.deleteProperty(state, 'principal')],
      ['a paid Miden fee', (state: State) => (state.paidMidenFees = '1')],
      ['a paid EVM fee', (state: State) => (state.paidEvmFees = '1')],
      ['an app fee', (state: State) => state.appFees.push({ recipient: 'x', fee: 1 })],
      ['another phase', (state: State) => (state.phase = 'recovery-required')],
      ['another source run', (state: State) => (state.sourceRunId = String(id + 1))],
      ['another authorization run', (state: State) => (state.authorizationRunId = String(id + 1))]
    ])('refuses %s', async (_name, change) => {
      const state = checkpoint();
      change(state);
      expect((await verdict({ state })).result).toBe(false);
    });
    it('refuses bytes that are not JSON', async () => {
      const list = jest.fn();
      expect(await decide('{', run(), current, stopJobs(), now, list)).toBe(false);
      expect(list).not.toHaveBeenCalled();
    });
  });

  describe('window', () => {
    it('refuses before the 600 s authority and a 10 minute clock margin have both passed, without listing', async () => {
      const { result, list } = await verdict({ at: Date.parse('2026-12-01T05:54:59Z') });
      expect(result).toBe(false);
      expect(list).not.toHaveBeenCalled();
      expect((await verdict({ at: Date.parse('2026-12-01T05:55:01Z') })).result).toBe(true);
    });
    it('measures from the later of createdAt and pricedAt', async () => {
      const state = checkpoint();
      state.createdAt = '2026-12-01T06:15:00.000Z';
      expect((await verdict({ state })).result).toBe(false);
    });
    it('refuses while a saved quote deadline plus the margins has not passed', async () => {
      const state = checkpoint();
      state.forwardQuote = { ...nativeNearQuote('mm1apeg8ae87qy4n52a2myu6kpk8c3y4mav', state.principal) };
      state.forwardQuote.deadline = '2026-12-01T06:15:00.000Z';
      expect((await verdict({ state })).result).toBe(false);
    });
    it.each([NaN, 1.5])('refuses a server time of %s', async at => {
      expect((await verdict({ at })).result).toBe(false);
    });
  });

  it('source guard: pinned NEAR runs keep their own verdict before the general rule', () => {
    const source = readFileSync(resolve(__dirname, 'mainnet-swap-artifacts.mjs'), 'utf8');
    const general = source.indexOf('await provenUnspentNearPreSend(');
    expect(general).toBeGreaterThan(source.indexOf('else if (auditRunId)'));
    expect(general).toBeGreaterThan(source.indexOf("id === '46112750047'"));
  });
});

describe('GitHub server time', () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.GITHUB_REPOSITORY = '0xMiden/wallet';
    process.env.GH_TOKEN = 'test';
  });
  afterEach(() => {
    process.env = { ...env };
  });
  const respond = (date?: string) => ({
    ok: true,
    status: 200,
    headers: new Headers(date ? { date } : {}),
    json: () => Promise.resolve({ id: 1 })
  });
  const read = (fetchImpl: jest.Mock) => github('actions/runs/1', { fetchImpl, withDate: true });
  it('returns the body with the Date header of the response', async () => {
    await expect(read(jest.fn().mockResolvedValue(respond('Tue, 01 Dec 2026 06:30:00 GMT')))).resolves.toEqual({
      body: { id: 1 },
      date: Date.parse('2026-12-01T06:30:00Z')
    });
  });
  it('fails without a readable Date header', async () => {
    await expect(read(jest.fn().mockResolvedValue(respond()))).rejects.toThrow('server date');
  });
});
