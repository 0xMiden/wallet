import { isAndroid, isDesktop, isExtension, isIOS } from 'lib/platform';

/**
 * The facts of one failure, as the "Copy error details" action of `ErrorDetails` copies them. A user cannot read a
 * console, so this text is how an error gets from the wallet to a support chat. A caller passes what it has.
 */
export interface ErrorReportInput {
  /** What failed, in a few plain words: "Claim", "Swap payout claim", "Deposit claim". */
  context?: string;
  /** The message that the user sees. */
  error?: string;
  /** The error as it was thrown. */
  rawError?: string;
  /** The id of the wallet's own row for the transaction. */
  rowId?: string;
  /** The Miden transaction id, when the transaction has one. */
  transactionId?: string;
  noteIds?: readonly string[];
  /** When it failed, in seconds. */
  failedAt?: number;
  /** The earliest time of the next automatic attempt, in seconds. */
  nextAttemptAt?: number;
}

function platformName(): string {
  switch (true) {
    case isIOS():
      return 'ios';
    case isAndroid():
      return 'android';
    case isDesktop():
      return 'desktop';
    case isExtension():
      return 'extension';
    default:
      return 'unknown';
  }
}

const isoTime = (seconds: number): string => new Date(seconds * 1000).toISOString();

/**
 * The report text: one labelled line for each fact, in English in every locale, because the reader is the support
 * team and not the user. It names no account address and no balance.
 */
export function formatErrorReport(input: ErrorReportInput): string {
  const lines: Array<readonly [string, string | undefined]> = [
    ['What', input.context],
    ['Error', input.error],
    ['Full error', input.rawError],
    ['Wallet row', input.rowId],
    ['Transaction', input.transactionId],
    ['Notes', input.noteIds !== undefined && input.noteIds.length > 0 ? input.noteIds.join(', ') : undefined],
    ['Failed at', input.failedAt === undefined ? undefined : isoTime(input.failedAt)],
    ['Next automatic attempt', input.nextAttemptAt === undefined ? undefined : isoTime(input.nextAttemptAt)],
    ['Version', `${process.env.VERSION ?? 'unknown'} (${platformName()})`]
  ];
  return [
    'Miden Wallet error report',
    ...lines.flatMap(([label, value]) => (value ? [`${label}: ${value}`] : []))
  ].join('\n');
}
