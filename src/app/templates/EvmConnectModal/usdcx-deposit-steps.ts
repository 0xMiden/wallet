import { IBridgedReceivePhase, IUsdcxCctpLeg } from 'lib/miden/db/types';
import { isCctpForwardFailed } from 'lib/usdcx/cctp';
import { usdcxSourceChains, UsdcxSourceChain } from 'lib/usdcx/constant';
import type { TransactionStepState } from 'screens/generating-transaction/types';

/** One step of a USDCx deposit, as the status screen and the Activity detail list them. */
export interface UsdcxDepositStep {
  id: 'source' | 'burn-attested' | 'execute' | 'deposit-attested' | 'minted' | 'claim';
  /** The i18n key of the step's label; `network` names the chain where the step happens. */
  labelKey: string;
  network?: string;
  state: TransactionStepState;
}

export interface UsdcxDepositStepsInput {
  sourceChainId?: number;
  sourceConfig?: UsdcxSourceChain;
  phase: IBridgedReceivePhase;
  cctp?: IUsdcxCctpLeg;
  /**
   * The minted note is on Miden and its claim failed (`useDepositClaimFailure`). The mint then reads complete, and one
   * failed step follows it. A row that the reconciler timed out after attestation can hold such a claim too.
   */
  claimFailed?: boolean;
}

/**
 * The steps of a USDCx deposit and where it stands, derived from the row alone so every screen agrees.
 *
 * A direct xReserve deposit has three: the deposit on the source chain, Circle's attestation of it, and
 * the mint on Miden. An executor-route deposit has two more between the first and the second: Circle's
 * attestation of the CCTP burn, and the execute on Arc, which Circle does for a forwarded burn and the
 * user does once Circle gave up on it, or its execute reverted or stalled. A failed row marks the step it
 * was on as failed and leaves the rest pending. A failed claim of the minted note completes every step and adds
 * a failed claim step after the mint.
 */
export function usdcxDepositSteps({
  sourceChainId,
  sourceConfig,
  phase,
  cctp,
  claimFailed = false
}: UsdcxDepositStepsInput): UsdcxDepositStep[] {
  const failed = phase === 'failed' && !claimFailed;
  const source = sourceConfig ?? (sourceChainId === undefined ? undefined : usdcxSourceChains().get(sourceChainId));
  const sourceName = source?.chain.name;
  const executor = source?.route === 'cctp-executor';
  const targetName = source?.route === 'cctp-executor' ? source.target.chain.name : undefined;

  // Each flag is true once the step it names has happened; later phases imply the earlier steps.
  const sourceDone = phase !== 'submitting';
  const minted = phase === 'received' || claimFailed;
  const depositAttested = minted || phase === 'ready';
  const executed = depositAttested || cctp?.executeTxHash !== undefined;
  const burnAttested =
    executed ||
    cctp?.attestation !== undefined ||
    cctp?.receiptBurnAttested === true ||
    cctp?.forwardState !== undefined;

  const stateOf = (done: boolean, previousDone: boolean): TransactionStepState => {
    if (done) return 'complete';
    if (!previousDone) return 'pending';
    return failed ? 'failed' : 'active';
  };

  const steps: UsdcxDepositStep[] = [
    {
      id: 'source',
      labelKey: executor ? 'usdcxStepBurned' : 'usdcxStepDeposited',
      network: sourceName,
      state: stateOf(sourceDone, true)
    }
  ];
  if (executor) {
    // A forwarded burn is Circle's to execute unless Circle gave up on it; a manual burn is the user's.
    const circleExecutes = cctp?.forwarded === true && !isCctpForwardFailed(cctp.forwardState);
    steps.push(
      { id: 'burn-attested', labelKey: 'usdcxStepBurnAttested', state: stateOf(burnAttested, sourceDone) },
      {
        id: 'execute',
        labelKey: circleExecutes ? 'usdcxStepCircleExecutes' : 'usdcxStepUserExecutes',
        network: targetName,
        state: stateOf(executed, burnAttested)
      }
    );
  }
  steps.push(
    {
      id: 'deposit-attested',
      labelKey: 'usdcxStepDepositAttested',
      state: stateOf(depositAttested, executor ? executed : sourceDone)
    },
    { id: 'minted', labelKey: 'usdcxStepMinted', state: stateOf(minted, depositAttested) }
  );
  if (claimFailed) steps.push({ id: 'claim', labelKey: 'depositClaimFailedStatus', state: 'failed' });
  return steps;
}
