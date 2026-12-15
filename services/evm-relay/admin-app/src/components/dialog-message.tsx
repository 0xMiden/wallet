// The message of a confirm dialog under its content: the result of a write, a failure, or a reason that the dialog
// cannot act. The pause dialog and the gas mode dialog use it, so the same state looks the same in both.
import { CircleAlertIcon, CircleCheckIcon, TriangleAlertIcon } from 'lucide-react';

import { Alert, AlertDescription } from '@/components/ui/alert';

/** `ok`: the state shows the change. `critical`: a failure. `low`: the dialog cannot act. `muted`: a fact. */
export type DialogMessageTone = 'ok' | 'critical' | 'low' | 'muted';

export function DialogMessage({ tone, text }: { tone: DialogMessageTone; text: string }) {
  switch (tone) {
    case 'ok':
      return (
        <Alert variant="success" role="presentation">
          <CircleCheckIcon aria-hidden="true" />
          <AlertDescription className="text-foreground">{text}</AlertDescription>
        </Alert>
      );
    case 'critical':
      return (
        <Alert variant="destructive" role="presentation">
          <CircleAlertIcon aria-hidden="true" />
          <AlertDescription>{text}</AlertDescription>
        </Alert>
      );
    case 'low':
      return (
        <Alert variant="warning" role="presentation">
          <TriangleAlertIcon aria-hidden="true" />
          <AlertDescription className="text-foreground">{text}</AlertDescription>
        </Alert>
      );
    default:
      return <p className="text-muted-foreground text-sm">{text}</p>;
  }
}
