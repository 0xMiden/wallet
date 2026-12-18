// The user menu of the header: the operator email, and Sign out only for the Google sign-in (Cloudflare Access keeps
// its own session). Sign out keeps the menu open while the request runs; a failure shows the present sentence
// "Could not sign out. Try again." in the menu, and next to the menu button when the menu is closed.
import { useState } from 'react';

import { ChevronDownIcon, CircleUserIcon, LogOutIcon } from 'lucide-react';

import { InlineError } from '@/components/inline-error';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { useOverviewActions, useOverviewState } from '@/lib/overview-store';

export function UserMenu() {
  const { overview, phase, signingOut, signOutError } = useOverviewState();
  const { signOut } = useOverviewActions();
  const [open, setOpen] = useState(false);

  if (overview === null) return phase === 'loading' ? <Skeleton className="h-8 w-9 rounded-md md:w-40" /> : null;
  const google = overview.auth.provider === 'google';

  return (
    <div className="flex items-center gap-2">
      {!open && signOutError !== null ? (
        <InlineError className="hidden max-w-56 text-xs lg:flex">{signOutError}</InlineError>
      ) : null}
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="sm" className="gap-2 px-2" aria-label={`Signed in as ${overview.operator}`}>
            <CircleUserIcon aria-hidden="true" className="size-5" />
            <span className="hidden max-w-48 truncate text-sm font-normal md:inline">{overview.operator}</span>
            <ChevronDownIcon aria-hidden="true" className="text-muted-foreground hidden size-3.5 md:block" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-64">
          <DropdownMenuLabel className="flex flex-col gap-0.5 font-normal">
            <span className="text-muted-foreground text-xs">Signed in as</span>
            <span className="truncate text-sm font-medium">{overview.operator}</span>
          </DropdownMenuLabel>
          {google ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={signingOut}
                onSelect={event => {
                  // Keep the menu open: it shows the progress and a failure.
                  event.preventDefault();
                  signOut().catch(() => {});
                }}
              >
                {signingOut ? <Spinner aria-hidden="true" role="presentation" /> : <LogOutIcon aria-hidden="true" />}
                {signingOut ? 'Signing out' : 'Sign out'}
              </DropdownMenuItem>
              {signOutError !== null ? <InlineError className="px-2 py-1.5 text-xs">{signOutError}</InlineError> : null}
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
