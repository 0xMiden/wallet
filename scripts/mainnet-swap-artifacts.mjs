import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { readMainnetJson } from './mainnet-read-json.mjs';

// Verified scheduled nightly whose provider checkpoints are all final and whose legacy steps all succeeded; it
// postdates every read-only legacy pin whose retained report expires. Never bootstrap past an unknown funded run.
const BASELINE_RUN = 47274871363;
const BASELINE_SHA = 'd2b313292358c68d1192e255473cdbd4357eaea5';
const LEGACY_SPENDING_STEPS = [
  'Run native mainnet round trip',
  'Run USDCx bridge loops',
  'Run the mainnet AggLayer loop',
  'Run mainnet round trip, USDCx bridge loops, and read-only 1Click preflight'
];

export function knownUnspentEpochPreAuthorization(checkpointDigest, run, jobs, now = Date.now()) {
  // This exact no-authority checkpoint preceded the pinned source's first native ACK and queue release.
  if (
    checkpointDigest !== '8ec4e65e7f1f912ef290881fe65b69158af56838b0afd3b93bb6fb73f65646ef' ||
    run?.id !== 43619310746 ||
    run.repository?.id !== 853430876 ||
    run.workflow_id !== 391951744 ||
    run.head_sha !== '9fbe3807bcdd68ce728ed15bc3ab98c63815fba4' ||
    run.head_branch !== 'wiktor/nightly-swap-loop' ||
    run.event !== 'workflow_dispatch' ||
    run.run_attempt !== 1 ||
    run.status !== 'completed' ||
    run.conclusion !== 'failure' ||
    !Number.isSafeInteger(now) ||
    now <= Date.parse('2026-11-14T17:24:34.674Z') ||
    !Array.isArray(jobs?.jobs)
  )
    return false;
  const matching = jobs.jobs.filter(job => job.name === 'Chrome mainnet round trip');
  if (matching.length !== 1 || matching[0].status !== 'completed' || matching[0].conclusion !== 'failure') return false;
  const steps = matching[0].steps;
  if (!Array.isArray(steps)) return false;
  return [
    ['Prepare mainnet Epoch loop', 'success'],
    ['Run mainnet epoch forward', 'success'],
    ['Upload Epoch native forward authority', 'failure'],
    ['Upload Epoch SDK forward authority', 'skipped'],
    ['Wait for mainnet Epoch forward', 'skipped'],
    ['Run mainnet epoch reverse', 'skipped'],
    ['Upload Epoch reverse authority', 'skipped'],
    // Recovery and fresh EVM/claim uploads share names in this pinned workflow; both copies must be skipped.
    ['Upload mainnet epoch signed EVM 1', 'skipped', 2],
    ['Upload mainnet epoch signed EVM 2', 'skipped', 2],
    ['Upload mainnet epoch signed EVM 3', 'skipped', 2],
    ['Upload mainnet epoch native return claim', 'skipped', 2],
    ['Wait for mainnet Epoch return', 'skipped']
  ].every(([name, conclusion, count = 1]) => {
    const matches = steps.filter(step => step.name === name);
    return (
      matches.length === count && matches.every(step => step.status === 'completed' && step.conclusion === conclusion)
    );
  });
}

export function knownReclaimedEpochCollateral(checkpointDigest, run, jobs, reclaimRun, reclaimJobs, reclaimArtifacts) {
  if (
    checkpointDigest !== '01c23405ecafd3035e3a3af78d0c9a7aff8b91cc06722dd6f05c907bae188d7a' ||
    run?.id !== 49884307688 ||
    run.repository?.id !== 853430876 ||
    run.workflow_id !== 391951744 ||
    run.head_sha !== '23d3142974eeed84eaeaf693c62594fd5aee8aad' ||
    run.head_branch !== 'main' ||
    run.event !== 'workflow_dispatch' ||
    run.run_attempt !== 1 ||
    run.status !== 'completed' ||
    run.conclusion !== 'failure' ||
    !Array.isArray(jobs?.jobs) ||
    reclaimRun?.id !== 49984721311 ||
    reclaimRun.repository?.id !== 853430876 ||
    reclaimRun.workflow_id !== 391951744 ||
    reclaimRun.head_sha !== '32f9e02b4585c0456805a2a276f8628c0ac9e152' ||
    reclaimRun.head_branch !== 'main' ||
    reclaimRun.event !== 'schedule' ||
    reclaimRun.run_attempt !== 1 ||
    reclaimRun.status !== 'completed' ||
    reclaimRun.conclusion !== 'failure' ||
    !Array.isArray(reclaimJobs?.jobs) ||
    !Array.isArray(reclaimArtifacts?.artifacts)
  )
    return false;
  const matching = jobs.jobs.filter(job => job.name === 'Chrome mainnet round trip');
  if (
    matching.length !== 1 ||
    matching[0].id !== 153727995239 ||
    matching[0].status !== 'completed' ||
    matching[0].conclusion !== 'failure' ||
    !Array.isArray(matching[0].steps)
  )
    return false;
  const stepsOk = [
    ['Prepare mainnet Epoch loop', 'success'],
    ['Run mainnet epoch forward', 'success'],
    ['Upload Epoch native forward authority', 'success'],
    ['Upload Epoch SDK forward authority', 'success'],
    ['Wait for mainnet Epoch forward', 'failure'],
    ['Run mainnet epoch reverse', 'skipped'],
    ['Upload Epoch reverse authority', 'skipped'],
    ['Upload mainnet epoch signed EVM 1', 'skipped', 2],
    ['Upload mainnet epoch signed EVM 2', 'skipped', 2],
    ['Upload mainnet epoch signed EVM 3', 'skipped', 2],
    ['Upload mainnet epoch native return claim', 'skipped', 2],
    ['Wait for mainnet Epoch return', 'skipped'],
    ['Retain mainnet Epoch checkpoint', 'success']
  ].every(([name, conclusion, count = 1]) => {
    const matches = matching[0].steps.filter(step => step.name === name);
    return (
      matches.length === count && matches.every(step => step.status === 'completed' && step.conclusion === conclusion)
    );
  });
  if (!stepsOk) return false;
  const reclaimMatching = reclaimJobs.jobs.filter(job => job.name === 'Chrome mainnet round trip');
  if (
    reclaimMatching.length !== 1 ||
    reclaimMatching[0].id !== 154073941182 ||
    reclaimMatching[0].status !== 'completed' ||
    reclaimMatching[0].conclusion !== 'failure' ||
    !Array.isArray(reclaimMatching[0].steps)
  )
    return false;
  const reclaimStepsOk = [
    ['Recover prior mainnet Epoch', 'skipped'],
    ['Run native mainnet round trip', 'failure']
  ].every(([name, conclusion]) => {
    const matches = reclaimMatching[0].steps.filter(step => step.name === name);
    return matches.length === 1 && matches[0].status === 'completed' && matches[0].conclusion === conclusion;
  });
  if (!reclaimStepsOk) return false;
  const reports = reclaimArtifacts.artifacts.filter(item => item.name === 'wallet-e2e-v1-49984721311-1-mainnet');
  if (reports.length !== 1) return false;
  const [report] = reports;
  return (
    report.id === 17083684495 &&
    report.expired === false &&
    report.digest === 'sha256:3c96558844e9c066b17405ebd260a50ee43633b5ab3e8e4d458fdf8fce7321d4' &&
    report.workflow_run?.id === 49984721311 &&
    report.workflow_run.head_sha === '32f9e02b4585c0456805a2a276f8628c0ac9e152' &&
    report.workflow_run.head_branch === 'main' &&
    report.workflow_run.repository_id === 853430876 &&
    report.workflow_run.head_repository_id === 853430876
  );
}

export function knownUnspentNearPreAuthorization(checkpointDigest, run, jobs, audit, auditJobs, now = Date.now()) {
  // The pinned native gate persists its SDK request before upload, then releases it only after immutable ACK.
  const attempt01 = checkpointDigest === 'a4546b4126ba6c81bc19272117d60ac904eedcea65add3ed7ff7d990817d2b12';
  const attempt08 = checkpointDigest === 'e0bf79730133f18a5c96629ce54edeb8fbbf322b99199f6e0c58259daf3767c4';
  const attempt11 = checkpointDigest === '82aa24b5e2ca2c999103d2bda5482dfb2ba21645d9089d4043199a66fe701847';
  const attempt12 = checkpointDigest === 'b3c2a1e3068644497325cbb3d39bbdccdeba04876bcff6e781f01ecc794405c4';
  const attempt13 = checkpointDigest === '5c71be7ebac3e379684182de9d120994193d0a7d1ba7cee5dc503bf0e214fa1e';
  const auditedPreAck = attempt08 || attempt11 || attempt12 || attempt13;
  const expiredAfter = attempt13
    ? '2026-11-23T01:20:02.008Z'
    : attempt12
      ? '2026-11-22T21:47:08.669Z'
      : attempt11
        ? '2026-11-22T18:54:40.441Z'
        : attempt08
          ? '2026-11-22T01:33:58.869Z'
          : attempt01
            ? '2026-11-17T02:21:33.561Z'
            : '2026-11-16T05:57:46.601Z';
  if (
    (!attempt01 &&
      !auditedPreAck &&
      checkpointDigest !== 'd2283bdd2372696ebe109c6b31ce5190ac7b29be07901e2ede142ba8c1f18524') ||
    !Number.isSafeInteger(now) ||
    now <= Date.parse(expiredAfter) ||
    !Array.isArray(jobs?.jobs) ||
    !Array.isArray(auditJobs?.jobs)
  )
    return false;
  const scheduled = {
    id: attempt11 ? 45055827591 : attempt08 ? 44970377919 : attempt01 ? 43999834254 : 43811169447,
    workflow_id: 391951744,
    head_sha: attempt11
      ? '4cda551849cdc69c9990d6943696fbbbc34ac468'
      : attempt08
        ? '77014fbfff1e297a144eb959f0e0d59553c11a2a'
        : attempt01
          ? 'c3b9997f069267a02a8e1715f691d0187982e23d'
          : '7fccdbfc371cdefc542b45af51de192032a8d415',
    head_branch: attempt01 ? 'wiktor/nightly-main-green-01' : 'main',
    event: attempt01 || auditedPreAck ? 'workflow_dispatch' : 'schedule',
    run_attempt: 1,
    status: 'completed',
    conclusion: 'failure',
    ...(attempt12 && { id: 45072272341, head_sha: '239ada789a8f2fc06ce2afdec8896d4f2dbcd977' }),
    ...(attempt13 && { id: 45092013711, head_sha: '22a5d73c0d09630b9075d574a4e3f4ad81cc7dbc' })
  };
  const reviewed = {
    id: attempt11 ? 45059426340 : attempt08 ? 44972260190 : attempt01 ? 44005625246 : 43925502671,
    workflow_id: 415130600,
    head_sha: attempt11
      ? '1c512f88dd7010175a4060ae59760a0079e5c1ce'
      : attempt08
        ? '2de8aa885c2208fb24bd208d16a572cf81017cb5'
        : attempt01
          ? 'cca4608ecc222693a9f04124c671f06b48cd850f'
          : '748558a9438ecbbaf73639c4c4b81c303609a068',
    head_branch: attempt11
      ? 'wiktor/green11-near-readonly'
      : attempt08
        ? 'wiktor/green08-near-readonly'
        : attempt01
          ? 'wiktor/nightly-green-01-outcome'
          : 'wiktor/mainnet-438111-audit',
    event: 'push',
    run_attempt: 1,
    status: 'completed',
    conclusion: 'success',
    ...(attempt12 && {
      id: 45075171185,
      head_sha: 'd0d014848aba5f291855fdd605e6e523e81b3f42',
      head_branch: 'wiktor/green12-near-readonly'
    }),
    ...(attempt13 && {
      id: 45095113595,
      head_sha: 'da07676ad625c2b1fb604b7df065377eea54cc8f',
      head_branch: 'wiktor/green13-near-readonly'
    })
  };
  if (
    run?.repository?.id !== 853430876 ||
    audit?.repository?.id !== 853430876 ||
    !Object.entries(scheduled).every(([key, value]) => run[key] === value) ||
    !Object.entries(reviewed).every(([key, value]) => audit[key] === value)
  )
    return false;
  const auditNames = auditedPreAck ? ['audit'] : ['public-sdk', 'private-inventory'];
  if (
    auditJobs.jobs.length !== auditNames.length ||
    !auditNames.every(name => {
      const matches = auditJobs.jobs.filter(job => job.name === name);
      return matches.length === 1 && matches[0].status === 'completed' && matches[0].conclusion === 'success';
    })
  )
    return false;
  if (auditedPreAck) {
    const steps = auditJobs.jobs[0].steps;
    if (
      !Array.isArray(steps) ||
      !['Verify exact settlement archive', 'Observe NEAR custody and Send review without arming'].every(name => {
        const matches = steps.filter(step => step.name === name);
        return matches.length === 1 && matches[0].status === 'completed' && matches[0].conclusion === 'success';
      })
    )
      return false;
  }
  return nearForwardStopped(jobs, auditedPreAck);
}

// Each nightly below stopped in preflight before any send (the 11-28 one's fresh quote failed validation before it was
// saved), so no independent audit run exists; the checkpoint digest (no saved quote or authority, zero fees, createdAt
// equal to updatedAt) and the failed pre-release gate stand in for it.
// `after` is the end of the checkpoint's ten-minute live window.
const NEAR_PREFLIGHT_STOPS = [
  {
    id: 45334301017,
    digest: '5f3a245b1e0113208f176a007636e329f923e173bdfdfffe8b955ac2a8534366',
    headSha: '4bc52ddc8c24cda196f627d46aa608004939620f',
    event: 'schedule',
    after: '2026-11-24T05:58:23.073Z'
  },
  {
    id: 45828549283,
    digest: '5a43f5726982251d4b1af16d3e0798ca5e01308200f89c184f3ce4d44db0d0bc',
    headSha: '10c538abe3a97b93ee8342c5e0f248e8508db5c1',
    event: 'workflow_dispatch',
    after: '2026-11-26T13:46:28.657Z'
  },
  {
    id: 46112750047,
    digest: '6834e187a9d7d8054ab7145dd393b5f8aa4d0bdd1c2fd2dc45b1ff931820ba72',
    headSha: 'd1a41615254bd7a891d34fc5cb2c43cf699831e9',
    event: 'schedule',
    after: '2026-11-28T05:56:35.334Z'
  }
];

export function knownUnspentNearPreflight(checkpointDigest, run, jobs, now = Date.now()) {
  const stop = NEAR_PREFLIGHT_STOPS.find(entry => entry.id === run?.id);
  return (
    Boolean(stop) &&
    checkpointDigest === stop.digest &&
    run.repository?.id === 853430876 &&
    run.workflow_id === 391951744 &&
    run.head_sha === stop.headSha &&
    run.head_branch === 'main' &&
    run.event === stop.event &&
    run.run_attempt === 1 &&
    run.status === 'completed' &&
    run.conclusion === 'failure' &&
    Number.isSafeInteger(now) &&
    now > Date.parse(stop.after) &&
    Array.isArray(jobs?.jobs) &&
    nearForwardStopped(jobs, true)
  );
}

function nearForwardStopped(jobs, auditedPreAck) {
  const matching = jobs.jobs.filter(job => job.name === 'Chrome mainnet round trip');
  if (
    matching.length !== 1 ||
    matching[0].status !== 'completed' ||
    matching[0].conclusion !== 'failure' ||
    !Array.isArray(matching[0].steps)
  )
    return false;
  return [
    ['Prepare mainnet NEAR loop', 'success'],
    ['Upload native NEAR read-only preflight', 'success'],
    ['Run mainnet near forward', 'success'],
    ['Upload NEAR native forward authority', 'failure'],
    ['Wait for mainnet NEAR forward', 'skipped'],
    ['Run mainnet near reverse', 'skipped'],
    ['Upload NEAR reverse authority', 'skipped'],
    ['Upload mainnet near signed EVM 1', 'skipped', 2],
    ['Upload mainnet near native return claim', 'skipped', 2],
    ['Authorize original near return claim', 'skipped'],
    ['Authorize original near refund', 'skipped'],
    ['Wait for mainnet NEAR return', 'skipped'],
    ...(auditedPreAck ? [['Retain mainnet NEAR checkpoint', 'success']] : [])
  ].every(([name, conclusion, count = 1]) => {
    const matches = matching[0].steps.filter(step => step.name === name);
    return (
      matches.length === count && matches.every(step => step.status === 'completed' && step.conclusion === conclusion)
    );
  });
}

// Every key a NEAR checkpoint can hold before its send authority is saved; any other key means the leg went further.
export const NEAR_PRESEND_KEYS = [
  'version',
  'network',
  'account',
  'accountHex',
  'sourceRunId',
  'authorizationRunId',
  'phase',
  'createdAt',
  'pricedAt',
  'updatedAt',
  'native',
  'evm',
  'nativeAssetId',
  'evmAssetId',
  'serviceUrl',
  'appFees',
  'baseFee',
  'principal',
  'forwardMinimum',
  'reverseMinimum',
  'lossBudgetUsdMicros',
  'feeBudget',
  'evmFeeBudget',
  'paidMidenFees',
  'paidEvmFees'
];
const NEAR_PRESEND_EVM_KEYS = [
  'chainId',
  'account',
  'token',
  'tokenBalance',
  'nativeBalance',
  'tokenUsdMicros',
  'nativeUsdMicros',
  'nonce'
];
// Fresh-loop steps from the forward gate on. Recovery and fresh uploads share the two names counted twice, and every
// recovery upload also leaves an artifact of this run, which the listing check refuses.
const NEAR_GATE_ONWARD_STEPS = [
  ['Upload NEAR native forward authority', ['failure', 'cancelled', 'skipped'], 1],
  ['Wait for mainnet NEAR forward', ['skipped'], 1],
  ['Run mainnet near reverse', ['skipped'], 1],
  ['Upload NEAR reverse authority', ['skipped'], 1],
  ['Upload mainnet near signed EVM 1', ['skipped'], 2],
  ['Upload mainnet near native return claim', ['skipped'], 2],
  ['Wait for mainnet NEAR return', ['skipped'], 1]
];
const MINUTE = 60_000;

const exactKeys = (value, required, optional = []) =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  required.every(key => Object.hasOwn(value, key)) &&
  Object.keys(value).every(key => required.includes(key) || optional.includes(key));

// A send needs the wallet's held request released, which happens only after the gate step uploaded
// mainnet-1click-forward-authorized-<run> and after the test saved sendAuthority, and never after
// min(quote deadline, pricedAt + 600 s) on the stopped runner's clock. `now` is GitHub's own Date header, read before
// the artifact list, so a stopped runner that kept going past that window could not upload anything the list misses.
// The recovery runtime still checks the live nonce, balances and provider status before closing anything.
export async function provenUnspentNearPreSend(checkpoint, run, current, jobs, now, listArtifacts) {
  let state;
  try {
    state = JSON.parse(checkpoint);
  } catch {
    return false;
  }
  const quote = state?.forwardQuote;
  const created = Date.parse(run?.created_at);
  const windowStart = Math.max(
    Date.parse(state?.createdAt),
    Date.parse(state?.pricedAt),
    quote === undefined ? -Infinity : Date.parse(quote?.deadline)
  );
  if (
    !exactKeys(state, NEAR_PRESEND_KEYS, ['forwardQuote']) ||
    !exactKeys(state.evm, NEAR_PRESEND_EVM_KEYS) ||
    (quote !== undefined && (quote === null || typeof quote !== 'object')) ||
    state.phase !== 'forward-authorized' ||
    !Number.isSafeInteger(state.evm.nonce) ||
    state.evm.nonce < 0 ||
    state.paidMidenFees !== '0' ||
    state.paidEvmFees !== '0' ||
    !Array.isArray(state.appFees) ||
    state.appFees.length ||
    !Number.isSafeInteger(run?.id) ||
    state.sourceRunId !== String(run.id) ||
    state.authorizationRunId !== state.sourceRunId ||
    !Number.isSafeInteger(current?.repository?.id) ||
    run.repository?.id !== current.repository.id ||
    !Number.isSafeInteger(current.workflow_id) ||
    run.workflow_id !== current.workflow_id ||
    run.head_branch !== 'main' ||
    !['schedule', 'workflow_dispatch'].includes(run.event) ||
    run.run_attempt !== 1 ||
    run.status !== 'completed' ||
    !['failure', 'cancelled', 'timed_out'].includes(run.conclusion) ||
    !Number.isSafeInteger(now) ||
    !Number.isFinite(created) ||
    // Artifacts are kept 90 days; past that a missing gate artifact proves nothing.
    now - created > 85 * 24 * 60 * MINUTE ||
    !Number.isFinite(windowStart) ||
    // The 600 s authority, then ten minutes for the stopped runner's clock.
    now <= windowStart + 600_000 + 10 * MINUTE ||
    !Array.isArray(jobs?.jobs)
  )
    return false;
  const matching = jobs.jobs.filter(job => job.name === 'Chrome mainnet round trip');
  if (matching.length !== 1 || matching[0].status !== 'completed' || !Array.isArray(matching[0].steps)) return false;
  let unfinished = false;
  for (const [name, allowed, count] of NEAR_GATE_ONWARD_STEPS) {
    const steps = matching[0].steps.filter(step => step.name === name);
    if (steps.length > count) return false;
    if (steps.length < count) unfinished = true;
    for (const step of steps) {
      if (step.status !== 'completed') unfinished = true;
      else if (!allowed.includes(step.conclusion)) return false;
    }
  }
  // A lost runner can leave steps unreported while it keeps running, so they are trusted only well after the job ended.
  if (unfinished) {
    const ended = Date.parse(matching[0].completed_at);
    if (!Number.isFinite(ended) || now <= ended + 60 * MINUTE) return false;
  }
  const listing = await listArtifacts();
  if (
    !Array.isArray(listing?.artifacts) ||
    listing.artifacts.length > 100 ||
    listing.total_count !== listing.artifacts.length
  )
    return false;
  const allowed = [`mainnet-1click-preflight-${run.id}`, `mainnet-1click-final-${run.id}`];
  return listing.artifacts.every(
    artifact =>
      typeof artifact?.name === 'string' &&
      (!artifact.name.startsWith('mainnet-1click-') || allowed.includes(artifact.name))
  );
}

function validateProvider(provider) {
  if (!['swap', 'epoch', 'near'].includes(provider)) throw new Error('Invalid mainnet loop provider');
}

function stepAttempted(jobs, names) {
  if (!Array.isArray(jobs?.jobs)) throw new Error('Invalid workflow jobs response');
  return jobs.jobs.some(job =>
    (job.steps ?? []).some(
      step =>
        names.includes(step.name) && ['in_progress', 'completed'].includes(step.status) && step.conclusion !== 'skipped'
    )
  );
}

const INTERRUPTED_SWAP_AUDITS = {
  48937151251: {
    digest: '67982ddfbe34a08e5ffaf46e33530efb9b3fc8d06d52148b74152d3ca0bc0775',
    event: 'schedule',
    head: '36787b498c9ab83dc7b585ad502ea4cb46ea1cf8',
    job: 150513123937,
    audit: 49041024143,
    auditWorkflow: 451620432,
    auditBranch: 'audit/swap-custody-stable-48937151251',
    auditHead: '89d57347ae33184a001fbb88f9baf1dcf7f6711b'
  },
  49134684242: {
    digest: '6b83ed8cdefa6175150aac9332eeec528fa0a9f34307190c0b19b23bca708cbd',
    event: 'workflow_dispatch',
    head: '36555f5db41ca2594b8c89e4942a1e5fb5718ee9',
    job: 151145598672,
    audit: 49136942572,
    auditWorkflow: 452484227,
    auditBranch: 'audit/swap-custody-extended2-49134684242',
    auditHead: 'c71b06c5ca1d71079504034be7a36174541ff1d4'
  },
  49221248529: {
    digest: '5087dc38eb67895b10c8787f8d60c50b69cc05a414484dacd752f8cfaef2bfa7',
    event: 'schedule',
    head: 'be8834beb6cc838ba79c14427718640cc9cf64b5',
    job: 151423150442,
    audit: 49859655112,
    auditWorkflow: 456849119,
    auditBranch: 'audit/swap-custody-v2-49221248529',
    auditHead: 'a7929da403151de6d24224cd7725c5ee14d14f65'
  }
};

export function knownUnspentScheduledSwap(digest, run, jobs, audit) {
  const interrupted = INTERRUPTED_SWAP_AUDITS[run?.id];
  const step = (name, conclusion) => jobs?.jobs?.some(job =>
    (!interrupted || (job.id === interrupted.job && job.name === 'Chrome mainnet round trip' && job.conclusion === 'failure')) &&
    job.steps?.some(item => item.name === name && item.status === 'completed' && item.conclusion === conclusion)
  );
  if (interrupted) {
    return Boolean(
      digest === interrupted.digest &&
      run.workflow_id === 391951744 && run.repository?.id === 853430876 &&
      run.event === interrupted.event && run.head_branch === 'main' &&
      run.head_sha === interrupted.head &&
      run.run_attempt === 1 && run.status === 'completed' && run.conclusion === 'failure' &&
      step('Upload mainnet swap forward authorization', 'success') &&
      step('Run mainnet swap forward', 'success') &&
      step('Upload swap SDK forward authority', 'failure') &&
      step('Upload swap SDK forward claim authority', 'skipped') &&
      step('Wait for mainnet swap forward', 'skipped') &&
      step('Retain mainnet swap checkpoint', 'success') &&
      audit?.id === interrupted.audit && audit.workflow_id === interrupted.auditWorkflow && audit.repository?.id === 853430876 &&
      audit.event === 'push' && audit.head_branch === interrupted.auditBranch &&
      audit.head_sha === interrupted.auditHead &&
      audit.run_attempt === 1 && audit.status === 'completed' && audit.conclusion === 'success'
    );
  }
  return Boolean(
    digest === '0c865198fefc4e4146bb026195f60f1758ceaf63752eda34513bacf31d47d8c3' &&
    run?.id === 45118679621 && run.workflow_id === 391951744 && run.repository?.id === 853430876 &&
    run.event === 'schedule' && run.head_branch === 'main' &&
    run.head_sha === '78290ae5ed11aa3a87dd32e47f7cb27c5e93c4bc' &&
    run.run_attempt === 1 && run.status === 'completed' && run.conclusion === 'cancelled' &&
    step('Upload swap SDK forward authority', 'cancelled') &&
    step('Upload swap SDK forward claim authority', 'skipped') &&
    step('Retain mainnet swap checkpoint', 'success') &&
    audit?.id === 45119437266 && audit.workflow_id === 415130600 && audit.repository?.id === 853430876 &&
    audit.event === 'push' && audit.head_branch === 'wiktor/scheduled-45118679621-readonly' &&
    audit.head_sha === '2bdde361fcc6f341640d2574e80ba90ae6c058fe' &&
    audit.run_attempt === 1 && audit.status === 'completed' && audit.conclusion === 'success'
  );
}

export function swapStepAttempted(jobs, leg, provider = 'swap') {
  validateProvider(provider);
  return stepAttempted(jobs, [
    `Run mainnet ${provider} ${leg}`,
    ...(provider === 'near' ? ['Run funded 1Click swap-out and swap-back acceptance'] : [])
  ]);
}

// Each entry pins a failed legacy step with a verified terminal outcome and its retained report.
// shortcut: requires retained artifact metadata; archive the verified receipt before its retention expires.
const RECONCILED_LEGACY_FAILURES = [
  {
    // Stops at the reviewed source's first indexer read, before its AggLayer deposit call.
    runId: 43562192705,
    event: 'schedule',
    source: '46d7fcf8ac612ca48997753574b53b308e365070',
    step: 'Run the mainnet AggLayer loop',
    artifact: 'mainnet-agglayer-43562192705',
    artifactId: 14100963457,
    digest: 'sha256:dbf7bc5943653fc30cb53f633fc9db1e059f6ab06b17f850e9cfe5135cbcaedb'
  },
  {
    // Failed while setting up the second wallet fixture, before the test body: no wallet recorded a settled prove.
    runId: 45762536645,
    event: 'schedule',
    source: '1838f5af5b61314c7d54389f27eb11755a49f594',
    step: 'Run native mainnet round trip',
    artifact: 'wallet-e2e-v1-45762536645-1-mainnet',
    artifactId: 15090921188,
    digest: 'sha256:35eedd0ea6211a2032d96d4c567bd9bab4d3ed2733a91563562fbeaf1ee608aa'
  },
  {
    // The finalized deposit reverted without moving principal or starting a withdrawal. The gas fee was spent.
    runId: 46847058321,
    event: 'workflow_dispatch',
    source: '33437f36ff2f0ea9009d61cb8279920e7c211788',
    step: 'Run the mainnet AggLayer loop',
    artifact: 'mainnet-agglayer-46847058321',
    artifactId: 15591820224,
    digest: 'sha256:c4d5cea75fb3555f48cf90c2e6947ed903cb1648988a8362c2c7873fac966d80'
  },
  {
    // First leg settled Plain's 1 base unit plus a concurrent 110 USDCX external top-up into Guardian's vault
    // (pendingNoteTotal == 0) before the gain assertion stopped the reverse leg.
    runId: 49896058787,
    event: 'workflow_dispatch',
    source: '6a02857c3a9d46758fb2c1e6130940563ade0cfa',
    step: 'Run native mainnet round trip',
    artifact: 'wallet-e2e-v1-49896058787-1-mainnet',
    artifactId: 17044583018,
    digest: 'sha256:5834c4764b2c4551f93c71041d1cbc8f8112fd37eb4a9434e614b7e20cc4703a'
  },
  {
    // First leg settled Plain's 1 base unit plus reclaimed Epoch 49884307688 collateral (1,000,421 USDCX,
    // nullified at block 1825549) across two Guardian consume txs (1 + 1,000,421 - 266 = 1,000,156;
    // pendingNoteTotal == 0) before the gain assertion stopped the reverse leg.
    runId: 49984721311,
    event: 'schedule',
    source: '32f9e02b4585c0456805a2a276f8628c0ac9e152',
    step: 'Run native mainnet round trip',
    artifact: 'wallet-e2e-v1-49984721311-1-mainnet',
    artifactId: 17083684495,
    digest: 'sha256:3c96558844e9c066b17405ebd260a50ee43633b5ab3e8e4d458fdf8fce7321d4'
  }
];

async function reconciledLegacyFailure(run, step, getArtifacts) {
  const pin = RECONCILED_LEGACY_FAILURES.find(entry => entry.runId === run.id);
  if (
    !pin ||
    run.head_sha !== pin.source ||
    run.head_branch !== 'main' ||
    run.event !== pin.event ||
    run.run_attempt !== 1 ||
    step.name !== pin.step ||
    step.status !== 'completed' ||
    step.conclusion !== 'failure'
  )
    return false;
  const result = await getArtifacts(run.id);
  if (!Array.isArray(result?.artifacts)) throw new Error('Invalid legacy reconciliation artifact response');
  const reports = result.artifacts.filter(item => item.name === pin.artifact);
  if (reports.length !== 1) return false;
  const [report] = reports;
  return (
    report.id === pin.artifactId &&
    report.expired === false &&
    report.digest === pin.digest &&
    report.workflow_run?.id === run.id &&
    report.workflow_run.head_sha === pin.source &&
    report.workflow_run.head_branch === 'main' &&
    report.workflow_run.repository_id === 853430876 &&
    report.workflow_run.head_repository_id === 853430876
  );
}

function verifiedAgglayerFailure(run, step, listing) {
  if (
    step.name !== 'Run the mainnet AggLayer loop' ||
    step.status !== 'completed' ||
    step.conclusion !== 'failure' ||
    !Number.isSafeInteger(step.number) ||
    step.number < 1 ||
    run.repository?.id !== 853430876 ||
    run.head_repository?.id !== 853430876 ||
    run.workflow_id !== 391951744 ||
    run.path !== '.github/workflows/e2e-mainnet-nightly.yml' ||
    run.head_branch !== 'main' ||
    !/^[a-f0-9]{40}$/.test(run.head_sha) ||
    !['schedule', 'workflow_dispatch'].includes(run.event) ||
    run.run_attempt !== 1 ||
    run.status !== 'completed' ||
    run.conclusion !== 'failure' ||
    listing.jobs.length !== listing.total_count
  ) return false;

  const jobs = listing.jobs.filter(job => job.name === 'Chrome mainnet AggLayer loop');
  const [job] = jobs;
  if (
    jobs.length !== 1 ||
    job.run_id !== run.id ||
    job.run_attempt !== 1 ||
    job.head_sha !== run.head_sha ||
    job.status !== 'completed' ||
    job.conclusion !== 'failure' ||
    !Array.isArray(job.steps) ||
    !job.steps.includes(step) ||
    job.steps.filter(candidate => candidate.name === step.name).length !== 1
  ) return false;

  const matches = job.steps.filter(candidate => candidate.name === 'Verify original AggLayer failure is settled');
  const [proof] = matches;
  return matches.length === 1 && proof.status === 'completed' && proof.conclusion === 'success' &&
    Number.isSafeInteger(proof.number) && proof.number > step.number;
}

export async function chooseSwapCheckpoint(runs, getArtifacts, getJobs, baseline = BASELINE_RUN, provider = 'swap') {
  validateProvider(provider);
  const orderedRuns = [...runs].sort((a, b) => b.id - a.id);
  if (provider === 'swap') {
    // A newer swap checkpoint cannot resolve an older interrupted legacy transfer.
    for (const run of orderedRuns) {
      if (!Number.isSafeInteger(run.id)) throw new Error('Invalid workflow run identity');
      if (run.id <= baseline) break;
      const jobs = await getJobs(run.id);
      if (!Array.isArray(jobs?.jobs)) throw new Error('Invalid workflow jobs response');
      for (const step of jobs.jobs.flatMap(job => job.steps ?? [])) {
        if (
          LEGACY_SPENDING_STEPS.includes(step.name) &&
          step.conclusion !== 'skipped' &&
          !(step.status === 'completed' && step.conclusion === 'success')
        ) {
          if (verifiedAgglayerFailure(run, step, jobs) || await reconciledLegacyFailure(run, step, getArtifacts))
            continue;
          throw new Error(`Unresolved legacy activity in run ${run.id}; reconcile original outcomes before spending`);
        }
      }
    }
  }
  const prefix = provider === 'near' ? '1click' : provider;
  const signed =
    provider === 'swap'
      ? []
      : Array.from({ length: provider === 'epoch' ? 3 : 1 }, (_, index) => `reverse-signed-${index + 1}`).reverse();
  const reverseStages = [
    ...(provider === 'swap'
      ? ['reverse-claim-sdk-authorized', 'reverse-sdk-authorized']
      : ['return-authorized', ...signed]),
    'reverse-authorized'
  ];
  const stages = [
    'final',
    ...(provider === 'swap' ? [] : ['refund-authorized']),
    ...reverseStages,
    ...(provider === 'swap' ? ['forward-claim-sdk-authorized'] : []),
    ...(provider === 'near' ? [] : ['forward-sdk-authorized']),
    'forward-authorized'
  ];
  if (provider === 'near') stages.push('execute-started', 'preflight');
  for (const run of orderedRuns) {
    if (!Number.isSafeInteger(run.id)) throw new Error('Invalid workflow run identity');
    if (run.id <= baseline) return { bootstrap: true };
    const artifacts = await getArtifacts(run.id);
    if (!Array.isArray(artifacts?.artifacts)) throw new Error('Invalid workflow artifact response');
    const has = stage => artifacts.artifacts.some(artifact => artifact.name === `mainnet-${prefix}-${stage}-${run.id}`);
    if (provider !== 'swap' && !has('final') && has('return-authorized') && has('refund-authorized'))
      throw new Error(`Contradictory mainnet ${provider} return and refund authorization`);
    const jobs = has('final') ? { jobs: [] } : await getJobs(run.id);
    if (!has('final')) {
      if (provider === 'swap') {
        if (
          stepAttempted(jobs, ['Upload original swap recovery claim authority']) &&
          !['forward-claim-sdk-authorized', 'reverse-claim-sdk-authorized'].some(has)
        )
          throw new Error('Original swap recovery claim checkpoint missing; refusing an older authority');
        if (
          stepAttempted(jobs, ['Upload swap SDK forward authority']) &&
          ![
            'forward-sdk-authorized',
            'forward-claim-sdk-authorized',
            'reverse-sdk-authorized',
            'reverse-claim-sdk-authorized'
          ].some(has)
        )
          throw new Error('Actual mainnet swap forward SDK checkpoint missing; refusing a pre-SDK downgrade');
        if (
          stepAttempted(jobs, ['Upload swap SDK reverse authority', 'Upload recovered swap SDK return authority']) &&
          !['reverse-sdk-authorized', 'reverse-claim-sdk-authorized'].some(has)
        )
          throw new Error('Actual mainnet swap reverse SDK checkpoint missing; refusing a pre-SDK downgrade');
        if (
          stepAttempted(jobs, ['Upload swap SDK forward claim authority']) &&
          !['forward-claim-sdk-authorized', ...reverseStages].some(has)
        )
          throw new Error('Actual forward claim checkpoint missing; refusing a create-only downgrade');
        if (
          stepAttempted(jobs, [
            'Upload swap SDK reverse claim authority',
            'Upload recovered swap SDK return claim authority'
          ]) &&
          !has('reverse-claim-sdk-authorized')
        )
          throw new Error('Actual return claim checkpoint missing; refusing a create-only downgrade');
      }
      if (
        provider === 'epoch' &&
        stepAttempted(jobs, ['Upload Epoch SDK forward authority']) &&
        !['forward-sdk-authorized', 'refund-authorized', ...reverseStages].some(has)
      )
        throw new Error('Actual Epoch forward SDK checkpoint missing; refusing a pre-SDK downgrade');
      if (provider !== 'swap') {
        if (
          stepAttempted(jobs, [
            `Upload mainnet ${provider} native return claim`,
            `Authorize original ${provider} return claim`
          ]) &&
          !has('return-authorized')
        )
          throw new Error(`Original mainnet ${provider} claim checkpoint missing; refusing a pre-claim downgrade`);
        if (stepAttempted(jobs, [`Authorize original ${provider} refund`]) && !has('refund-authorized'))
          throw new Error(`Original mainnet ${provider} refund checkpoint missing; refusing an older authority`);
      }
      if (
        provider === 'near' &&
        stepAttempted(jobs, ['Run mainnet near forward']) &&
        !['forward-authorized', 'refund-authorized', ...reverseStages].some(has)
      )
        throw new Error(
          'Recovery checkpoint missing for attempted native NEAR forward; refusing a read-only preflight downgrade'
        );
      if (stepAttempted(jobs, [`Run mainnet ${provider} reverse`]) && !reverseStages.some(has))
        throw new Error(
          `Recovery checkpoint missing for attempted mainnet ${provider} reverse; refusing a forward downgrade`
        );
      for (const [index, stage] of signed.entries()) {
        const number = stage.slice('reverse-signed-'.length);
        if (
          stepAttempted(jobs, [`Upload mainnet ${provider} signed EVM ${number}`]) &&
          !['return-authorized', ...signed.slice(0, index + 1)].some(has)
        )
          throw new Error(
            `Signed mainnet ${provider} journal missing after upload stage ${number}; refusing an older authority`
          );
      }
    }
    for (const stage of stages) {
      const name = `mainnet-${prefix}-${stage}-${run.id}`;
      const matching = artifacts.artifacts.filter(artifact => artifact.name === name);
      if (matching.length > 1) throw new Error(`Duplicate mainnet ${provider} checkpoint artifact`);
      const [artifact] = matching;
      if (artifact) {
        if (artifact.expired)
          throw new Error(`Newest ${provider} checkpoint expired in run ${run.id}; recover before restarting`);
        return { runId: run.id, name, bootstrap: false };
      }
    }
    if (swapStepAttempted(jobs, 'forward', provider) || swapStepAttempted(jobs, 'reverse', provider)) {
      throw new Error(
        `Recovery checkpoint missing for potentially funded run ${run.id}; refusing an older complete checkpoint`
      );
    }
  }
  throw new Error('Swap checkpoint history did not reach the verified baseline; refusing to bootstrap');
}

export async function github(path, { fetchImpl = fetch, delays = [2_000, 5_000, 15_000], withDate = false } = {}) {
  const repo = process.env.GITHUB_REPOSITORY;
  const token = process.env.GH_TOKEN;
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !token) throw new Error('Missing GitHub workflow identity/token');
  return readMainnetJson(`https://api.github.com/repos/${repo}/${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
    label: 'Checkpoint GitHub API',
    timeoutMs: 30_000,
    fetchImpl,
    delays,
    withDate
  });
}

function output(name, value) {
  if (!process.env.GITHUB_OUTPUT) throw new Error('This command must run in GitHub Actions');
  appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

async function main() {
  const mode = process.argv[2];
  const provider = process.argv[3] ?? 'swap';
  validateProvider(provider);
  const prefix = provider === 'near' ? '1click' : provider;
  if (mode === 'attempts') {
    const checkpoint = readFileSync(`test-results/mainnet-${prefix}-state/roundtrip.json`, 'utf8');
    const state = JSON.parse(checkpoint);
    for (const [leg, id] of [
      ['forward', state.sourceRunId],
      ['reverse', state.authorizationRunId ?? state.sourceRunId]
    ]) {
      if (typeof id !== 'string' || !/^\d+$/.test(id)) throw new Error('Invalid checkpoint source workflow identity');
      const { body: run, date: serverNow } = await github(`actions/runs/${id}`, { withDate: true });
      const current = await github(`actions/runs/${process.env.GITHUB_RUN_ID}`);
      if (run.workflow_id !== current.workflow_id) throw new Error('Checkpoint source belongs to a different workflow');
      const jobs = await github(`actions/runs/${id}/attempts/1/jobs?per_page=100`);
      output(`${leg}_attempted`, swapStepAttempted(jobs, leg, provider));
      if (provider === 'swap' && leg === 'forward') {
        const auditRunId = INTERRUPTED_SWAP_AUDITS[id]?.audit ?? (id === '45118679621' ? 45119437266 : undefined);
        const verified = Boolean(auditRunId) && knownUnspentScheduledSwap(
          createHash('sha256').update(checkpoint).digest('hex'), run, jobs, await github(`actions/runs/${auditRunId}`)
        );
        output('forward_pre_authority_unspent', verified);
      }
      if (provider === 'near' && leg === 'forward') {
        let verified = false;
        const auditRunId = {
          43811169447: '43925502671',
          43999834254: '44005625246',
          44970377919: '44972260190',
          45055827591: '45059426340',
          45072272341: '45075171185',
          45092013711: '45095113595'
        }[id];
        if (id === '45334301017' || id === '45828549283' || id === '46112750047')
          verified = knownUnspentNearPreflight(createHash('sha256').update(checkpoint).digest('hex'), run, jobs);
        else if (auditRunId) {
          const audit = await github(`actions/runs/${auditRunId}`);
          const auditJobs = await github(`actions/runs/${auditRunId}/jobs?per_page=100`);
          verified = knownUnspentNearPreAuthorization(
            createHash('sha256').update(checkpoint).digest('hex'),
            run,
            jobs,
            audit,
            auditJobs
          );
        } else
          verified = await provenUnspentNearPreSend(checkpoint, run, current, jobs, serverNow, () =>
            github(`actions/runs/${id}/artifacts?per_page=100`)
          );
        output('forward_pre_authority_unspent', verified);
      }
      if (provider === 'epoch' && leg === 'forward') {
        const checkpointDigest = createHash('sha256').update(checkpoint).digest('hex');
        output('forward_pre_authority_unspent', knownUnspentEpochPreAuthorization(checkpointDigest, run, jobs));
        const reclaimed =
          id === '49884307688'
            ? knownReclaimedEpochCollateral(
                checkpointDigest,
                run,
                jobs,
                await github('actions/runs/49984721311'),
                await github('actions/runs/49984721311/attempts/1/jobs?per_page=100'),
                await github('actions/runs/49984721311/artifacts?per_page=100')
              )
            : false;
        output('forward_reclaimed_in_legacy', reclaimed);
      }
    }
    return;
  }
  if (mode !== 'find') throw new Error('Use find or attempts');
  const anchor = await github(`actions/runs/${BASELINE_RUN}`);
  const current = await github(`actions/runs/${process.env.GITHUB_RUN_ID}`);
  if (
    anchor.head_sha !== BASELINE_SHA ||
    anchor.workflow_id !== current.workflow_id ||
    anchor.conclusion !== 'success'
  ) {
    throw new Error('The pre-swap baseline is not the verified successful mainnet nightly');
  }
  const runs = [];
  for (let page = 1; page <= 10; page++) {
    const result = await github(`actions/workflows/${current.workflow_id}/runs?per_page=100&page=${page}`);
    if (!Array.isArray(result.workflow_runs)) throw new Error('Invalid workflow history response');
    runs.push(...result.workflow_runs.filter(run => run.id < Number(process.env.GITHUB_RUN_ID)));
    if (result.workflow_runs.some(run => run.id <= BASELINE_RUN) || result.workflow_runs.length < 100) break;
  }
  const selected = await chooseSwapCheckpoint(
    runs,
    id => github(`actions/runs/${id}/artifacts?per_page=100`),
    id => github(`actions/runs/${id}/attempts/1/jobs?per_page=100`),
    BASELINE_RUN,
    provider
  );
  output('bootstrap', selected.bootstrap);
  if (!selected.bootstrap) {
    output('run_id', selected.runId);
    output('name', selected.name);
  }
}

if (process.argv[1] && basename(process.argv[1]) === 'mainnet-swap-artifacts.mjs') {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
