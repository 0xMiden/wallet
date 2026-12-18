// The result of a write that the change log records: the success toast, the warning when the change log did not
// record the change (write-log.ts has the rule), and the signal that makes the change log read again.
import { toast } from '@/components/ui/toaster';

import { NOT_LOGGED_TEXT, announceWrite, notLogged } from './write-log';

/**
 * Call this once after a write succeeded. `text`: the success sentence, or null when the dialog shows the result
 * itself (the targets sheet). `logged`: `logged` of the answer.
 */
export function writeDone(text: string | null, logged: boolean | null): void {
  if (text !== null) toast.success(text);
  if (notLogged(logged)) toast.warning(NOT_LOGGED_TEXT, { duration: 10_000 });
  announceWrite();
}
