import { tokenValueUsdMicro } from './mainnet-one-click-plan';
import { isPristineForwardUnspent } from '../../../scripts/mainnet-swap-forward-unspent.mjs';

export type MainnetLoopProvider = 'swap' | 'epoch' | 'near';
export interface PortfolioSample {
  identity: string;
  decimals: number;
  usdMicros: bigint;
  before: bigint;
  after: bigint;
}
export const MAINNET_LOOP_LOSS_CAP = 2_000_000n;
const PRECEDING: Record<MainnetLoopProvider, readonly MainnetLoopProvider[]> = {
  swap: [],
  epoch: ['swap'],
  near: ['swap', 'epoch']
};
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function mainnetLoopAllowance(configured = MAINNET_LOOP_LOSS_CAP.toString()): bigint {
  if (!/^[1-9]\d{0,6}$/.test(configured) || BigInt(configured) > MAINNET_LOOP_LOSS_CAP)
    throw new Error('Invalid remaining mainnet task loss allowance');
  return BigInt(configured);
}

export function cappedMainnetRecoveryBudget(original: string, configured?: string): bigint {
  const current = mainnetLoopAllowance(configured);
  const saved = mainnetLoopAllowance(original);
  return current < saved ? current : saved;
}

export function remainingMainnetLoopBudget(
  runId: string,
  provider: MainnetLoopProvider,
  completed: readonly unknown[]
): bigint {
  const allowance = mainnetLoopAllowance(process.env.MAINNET_LOOP_LOSS_BUDGET_USD_MICROS);
  const expected = PRECEDING[provider];
  if (
    typeof runId !== 'string' ||
    !/^\d{1,20}$/.test(runId) ||
    !Array.isArray(expected) ||
    !Array.isArray(completed) ||
    completed.length !== expected.length
  ) {
    throw new Error('Missing same-run predecessor evidence for the shared mainnet budget');
  }
  const seen = new Set<string>();
  const recoveredCurrentRun =
    process.env.GITHUB_RUN_ID === runId &&
    process.env.GITHUB_RUN_ATTEMPT === '1' &&
    process.env.MAINNET_LOOP_RECOVERY_CLEARED === 'true';
  const provedNoFit = recoveredCurrentRun && process.env.MAINNET_SWAP_NO_FIT_RUN_ID === runId;
  const provedForwardUnspent = recoveredCurrentRun && process.env.MAINNET_SWAP_FORWARD_UNSPENT_RUN_ID === runId;
  const epochDisabled = process.env.MAINNET_EPOCH_ENABLED === 'false';
  let account: string | undefined;
  let spent = 0n;
  for (const entry of completed) {
    if (
      !record(entry) ||
      typeof entry.provider !== 'string' ||
      !expected.some(name => name === entry.provider) ||
      seen.has(entry.provider)
    ) {
      throw new Error('Unexpected or duplicate mainnet loop cost evidence');
    }
    const state = entry.checkpoint;
    if (entry.provider === 'swap' && provedForwardUnspent) {
      if (
        !record(state) ||
        typeof state.account !== 'string' ||
        !isPristineForwardUnspent(state, runId) ||
        (account !== undefined && state.account !== account)
      ) {
        throw new Error('Verified forward swap skip does not match unspent budget evidence');
      }
      account = state.account;
      seen.add(entry.provider);
      continue;
    }
    if (entry.provider === 'swap' && (process.env.MAINNET_LOOP_BRIDGES_ONLY === 'true' || provedNoFit)) {
      if (
        state !== undefined &&
        (!record(state) ||
          typeof state.sourceRunId !== 'string' ||
          state.sourceRunId === runId ||
          (provedNoFit && state.authorizationRunId === runId) ||
          typeof state.phase !== 'string' ||
          !['complete', 'unspent', 'cancelled'].includes(state.phase))
      )
        throw new Error('Unexpected fresh or unresolved evidence for a skipped swap');
      seen.add(entry.provider);
      continue;
    }
    if (entry.provider === 'epoch' && epochDisabled) {
      if (
        state !== undefined &&
        (!record(state) ||
          typeof state.sourceRunId !== 'string' ||
          state.sourceRunId === runId ||
          typeof state.phase !== 'string' ||
          !['complete', 'unspent', 'cancelled'].includes(state.phase))
      )
        throw new Error('Unexpected fresh or unresolved evidence for a skipped Epoch loop');
      seen.add(entry.provider);
      continue;
    }
    if (
      !record(state) ||
      state.version !== 1 ||
      state.phase !== 'complete' ||
      state.sourceRunId !== runId ||
      typeof state.account !== 'string' ||
      !state.account ||
      state.account.length > 128 ||
      state.account.trim() !== state.account ||
      (account !== undefined && state.account !== account) ||
      typeof state.realizedCostUsdMicros !== 'string' ||
      !/^(0|[1-9]\d{0,19})$/.test(state.realizedCostUsdMicros)
    ) {
      throw new Error('Incomplete, stale or foreign-account mainnet loop cost evidence');
    }
    seen.add(entry.provider);
    account = state.account;
    spent += BigInt(state.realizedCostUsdMicros);
    if (spent > allowance) throw new Error('Combined mainnet loop loss exceeds the remaining allowance');
  }
  return allowance - spent;
}

export function realizedMainnetLoopLoss(samples: readonly PortfolioSample[]): bigint {
  if (!samples.length) throw new Error('No mainnet portfolio balance evidence');
  const seen = new Map<string, PortfolioSample>();
  let loss = 0n;
  for (const sample of samples) {
    if (
      !sample.identity ||
      sample.identity.length > 160 ||
      !/^[a-z0-9:_-]+$/.test(sample.identity) ||
      !Number.isSafeInteger(sample.decimals) ||
      sample.decimals < 0 ||
      sample.decimals > 38 ||
      typeof sample.before !== 'bigint' ||
      sample.before < 0n ||
      typeof sample.after !== 'bigint' ||
      sample.after < 0n ||
      typeof sample.usdMicros !== 'bigint' ||
      sample.usdMicros <= 0n
    ) {
      throw new Error('Invalid mainnet portfolio balance or price');
    }
    const prior = seen.get(sample.identity);
    if (prior) {
      if (
        prior.before !== sample.before ||
        prior.after !== sample.after ||
        prior.decimals !== sample.decimals ||
        prior.usdMicros !== sample.usdMicros
      ) {
        throw new Error('Conflicting samples for the same mainnet asset');
      }
      continue;
    }
    seen.set(sample.identity, sample);
    const delta = sample.before - sample.after;
    loss +=
      delta >= 0n
        ? tokenValueUsdMicro(delta, sample.decimals, sample.usdMicros, true)
        : -tokenValueUsdMicro(-delta, sample.decimals, sample.usdMicros, false);
  }
  return loss > 0n ? loss : 0n;
}
