import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename } from 'node:path';

import { publishMainnetLoopDigest } from './mainnet-loop-digest.mjs';
import { boundedFile } from './mainnet-loop-upload.mjs';

const ACTIVITY_FIELDS = [
  'recoveredRunId',
  'recoveryReturnAuthorizedAt',
  'recoveryReturnMinimum',
  'recoveryReturnReplacement',
  'forwardOrderId',
  'reverseOrderId',
  'forwardRequestAuthority',
  'reverseRequestAuthority',
  'forwardClaimAuthority',
  'reverseClaimAuthority',
  'forwardReceived',
  'forwardRefunded',
  'reverseReceived',
  'recoveryClaimNativeBefore',
  'returnAmount',
  'returnBaseline',
  'heldDust'
];

export function isPristineForwardUnspent(state, runId) {
  return (
    typeof state === 'object' &&
    state !== null &&
    !Array.isArray(state) &&
    /^\d{1,20}$/.test(runId ?? '') &&
    state.version === 1 &&
    state.network === 'mainnet' &&
    state.phase === 'unspent' &&
    state.sourceRunId === runId &&
    state.authorizationRunId === runId &&
    typeof state.account === 'string' &&
    Boolean(state.account) &&
    state.account.length <= 128 &&
    state.account.trim() === state.account &&
    Array.isArray(state.knownOrderIds) &&
    state.knownOrderIds.every(orderId => typeof orderId === 'string' && orderId.length > 0) &&
    state.paidFees === '0' &&
    [undefined, '0'].includes(state.realizedCostUsdMicros) &&
    ACTIVITY_FIELDS.every(field => state[field] === undefined)
  );
}

function unspentDigest(path, gate, runId) {
  if (![gate, `${gate}.ready`, `${gate}.claim`, `${gate}.claim.ready`].every(file => !existsSync(file)))
    throw new Error('Forward swap authority already exists');
  const bytes = boundedFile(path);
  if (!isPristineForwardUnspent(JSON.parse(bytes.toString('utf8')), runId))
    throw new Error('Forward swap checkpoint does not prove this run is unspent');
  return `${createHash('sha256').update(bytes).digest('hex')}\n`;
}

export function publishVerifiedForwardUnspent(path, gate, runId) {
  publishMainnetLoopDigest(`${gate}.unspent.ready`, unspentDigest(path, gate, runId));
}

if (basename(process.argv[1] ?? '') === 'mainnet-swap-forward-unspent.mjs') {
  try {
    const [path, gate, alternative] = process.argv.slice(2);
    if (
      !path ||
      !gate ||
      alternative !== `${gate}.unspent` ||
      process.env.GITHUB_RUN_ATTEMPT !== '1' ||
      process.env.MAINNET_LOOP_RECOVERY_CLEARED !== 'true'
    )
      throw new Error('Invalid forward swap skip context');
    if (boundedFile(`${alternative}.ready`).toString('utf8') !== unspentDigest(path, gate, process.env.GITHUB_RUN_ID))
      throw new Error('Forward swap skip does not match the unspent checkpoint');
  } catch {
    console.error('Forward swap skip could not be verified. Other funded checks remain blocked.');
    process.exitCode = 1;
  }
}
