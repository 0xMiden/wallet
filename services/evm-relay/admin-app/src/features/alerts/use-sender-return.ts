// The result of a sender connection. The Worker comes back from Google to `/admin/?sender=<code>#configuration`. At
// load, the page reads the code one time, shows a toast, and removes the code from the URL (the hash stays), so a
// reload does not show the toast again.
import { useEffect } from 'react';

import { toast } from '@/components/ui/toaster';
import { announceWrite } from '@/lib/write-log';

import { readSenderReturn, senderReturnView } from './alerts-model';

export function useSenderReturn(): void {
  useEffect(() => {
    const result = readSenderReturn(window.location.href);
    if (result === null) return;
    window.history.replaceState(window.history.state, '', result.cleanUrl);
    const view = senderReturnView(result.code);
    switch (view.tone) {
      case 'success':
        toast.success(view.text, { id: 'sender-return' });
        // The change log records a connect: a card that is on screen reads again.
        announceWrite();
        break;
      default:
        toast.error(view.text, { id: 'sender-return' });
    }
  }, []);
}
