import { useCallback, useEffect, useRef, useState } from 'react';

import type { SpendingLimitChallengeProps } from 'components/SpendingLimitChallenge';
import { confirmSensitiveAction } from 'lib/biometric';
import { BorrowAddressTakenError, BorrowBusyError, BorrowUnavailableError, type LoanDeps } from 'lib/borrow/engine';
import { probeHardwareProtector } from 'lib/miden/back/protector-probe';
import { useAccount } from 'lib/miden/front';
import { useMidenContext } from 'lib/miden/front/client';
import { zustandProvider } from 'lib/miden/front/guardian-sync';
import {
  isSpendingLimitPriceUnavailable,
  type SpendingLimitAuthorization,
  spendingLimitAssessmentFromError
} from 'lib/miden/spending-limits/types';
import { useMobileBackHandler } from 'lib/mobile/useMobileBackHandler';
import { useSwipeDownToClose } from 'lib/mobile/useSwipeDownToClose';
import { useWalletStore } from 'lib/store';
import type { UserErrorId } from 'lib/telemetry/user-visible-error-contract';

type Spend = { faucetId: string; amount: bigint };

export interface BorrowSubmission<Quote> {
  quote: Quote;
  /** What leaves Miden. Empty for an operation that runs only at the loan address. */
  spends: Spend[];
  reason: string;
  run: (quote: Quote, deps: LoanDeps) => Promise<{ loanId: string }>;
}

type Challenge<Quote> = Pick<SpendingLimitChallengeProps, 'assessment' | 'spends' | 'unpriced'> & {
  submission: BorrowSubmission<Quote>;
};

/** The id is also the text key of the message. */
const failureId = (cause: unknown): UserErrorId => {
  switch (true) {
    case cause instanceof BorrowUnavailableError:
      return 'borrowNotAvailable';
    // Another tab took the address. The page has a new one and quotes again, and the user swipes again.
    case cause instanceof BorrowAddressTakenError:
      return 'borrowSignAgain';
    case cause instanceof BorrowBusyError:
      return 'borrowActWait';
    default:
      return 'borrowSignFailed';
  }
};

/**
 * The signature of a Borrow review: the spending limit, the unlock, and the engine. The page moves on as soon as the
 * loan is stored (`onStarted`), and the network work continues behind it. A failure before that leaves the user on the
 * review with the amount, and only a new swipe signs again.
 */
export function useBorrowSubmit<Quote>({ onDone, onBack }: { onDone: (loanId: string) => void; onBack: () => void }) {
  const { publicKey: accountId } = useAccount();
  const { signTransaction } = useMidenContext();
  const assessSpendingLimit = useWalletStore(store => store.assessSpendingLimit);
  const readSpendingLimit = useWalletStore(store => store.readSpendingLimit);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<UserErrorId>();
  const [challenge, setChallenge] = useState<Challenge<Quote>>();
  // The one attempt that can still change this page. A back or an account switch takes it away.
  const attempt = useRef<object | null>(null);
  // The engine has the signature. The user cannot take it back, so the page stays until the loan is stored.
  const signed = useRef(false);
  const doneRef = useRef(onDone);
  useEffect(() => {
    doneRef.current = onDone;
  });

  const stop = useCallback(() => {
    attempt.current = null;
    setBusy(false);
    setChallenge(undefined);
  }, []);
  useEffect(() => {
    setError(undefined);
    return stop;
  }, [accountId, stop]);

  const begin = (): object => {
    const mine = {};
    attempt.current = mine;
    setBusy(true);
    setError(undefined);
    return mine;
  };

  const fail = async (cause: unknown, submission: BorrowSubmission<Quote>, mine: object) => {
    if (attempt.current !== mine) return;
    const { spends } = submission;
    const assessment = spendingLimitAssessmentFromError(cause);
    if (assessment?.accountId === accountId) {
      setChallenge({ assessment, spends, submission });
      return;
    }
    if (isSpendingLimitPriceUnavailable(cause)) {
      const configuration = await readSpendingLimit(accountId).catch(() => undefined);
      if (attempt.current !== mine) return;
      if (configuration) {
        setChallenge({ unpriced: { accountId, spends, revision: configuration.revision }, submission });
        return;
      }
    }
    setError(failureId(cause));
  };

  const finish = (mine: object) => {
    if (attempt.current !== mine) return;
    attempt.current = null;
    setBusy(false);
  };

  const run = async (submission: BorrowSubmission<Quote>, authorization: SpendingLimitAuthorization | undefined) => {
    const mine = begin();
    signed.current = true;
    const started = ({ loanId }: { loanId: string }) => {
      signed.current = false;
      if (attempt.current !== mine) return;
      attempt.current = null;
      doneRef.current(loanId);
    };
    try {
      const ids = await submission.run(submission.quote, {
        signTransaction,
        guardianProvider: zustandProvider,
        spendingLimitAuthorization: authorization,
        onStarted: started
      });
      started(ids);
    } catch (cause) {
      signed.current = false;
      await fail(cause, submission, mine);
    } finally {
      finish(mine);
    }
  };

  const submit = async (submission: BorrowSubmission<Quote>) => {
    if (attempt.current) return;
    const mine = begin();
    const { spends, reason } = submission;
    try {
      const assessment = spends.length > 0 ? await assessSpendingLimit(accountId, spends) : undefined;
      if (attempt.current !== mine) return;
      if (assessment?.breach !== undefined) {
        setChallenge({ assessment, spends, submission });
        return;
      }
      const confirmed = await confirmSensitiveAction(reason, probeHardwareProtector);
      if (!confirmed || attempt.current !== mine) return;
      await run(submission, undefined);
    } catch (cause) {
      await fail(cause, submission, mine);
    } finally {
      finish(mine);
    }
  };

  const leave = useCallback(() => {
    if (signed.current) return;
    stop();
    onBack();
  }, [stop, onBack]);
  useMobileBackHandler(() => {
    // The sheet closes itself.
    if (challenge) return false;
    leave();
    return true;
  }, [challenge, leave]);
  useSwipeDownToClose({ onClose: leave, enabled: !busy && !challenge });

  const challengeProps: SpendingLimitChallengeProps | undefined = challenge && {
    assessment: challenge.assessment,
    spends: challenge.spends,
    unpriced: challenge.unpriced,
    onResult: authorization => {
      const { submission } = challenge;
      setChallenge(undefined);
      if (authorization !== undefined && authorization.accountId === accountId && !attempt.current) {
        run(submission, authorization).catch(console.error);
      }
    }
  };
  return { submit, busy, error, challengeProps, leave };
}
