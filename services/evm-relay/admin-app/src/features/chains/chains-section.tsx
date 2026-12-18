// The chain cards: one card for each served chain, in the order of the overview (chain id order).
//
// The grid has fixed tracks: 1 column on a phone, 2 from 768 px, 3 from 1280 px. The cards of one row have the same
// height and their footers align. The last row can have one card (seven chains): it stays in the first track, so the
// columns keep one rhythm and the card keeps the layout of the others. A card that fills the full width would
// spread its numbers apart and read as a different kind of block.
//
// The actions open the dialogs of other features through useDialogs(). The focus goes back to the button after the
// dialog closes. A feature does not import another feature, so App.tsx gives the running rebalance (`flow`), the
// running gas bridge (`bridgeFlow`) and the chain that a link names (`markedChainId`).
import { ServerOffIcon } from 'lucide-react';

import { PageSection } from '@/components/page-section';
import { Card, CardAction, CardContent, CardFooter, CardHeader } from '@/components/ui/card';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Skeleton } from '@/components/ui/skeleton';
import { useOverview } from '@/lib/overview-store';

import { ChainCard } from './chain-card';
import { FEE_NOTE, showsFeeNote } from './chain-model';

const GRID = 'grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3';
/** The count of skeleton cards before the first read: two rows of three on a wide screen. */
const SKELETON_CARDS = 6;

/** A card with the shape of a chain card: header and badge, gas block and meter, the stat grid, the footer. */
function ChainCardSkeleton() {
  return (
    <Card className="gap-5" aria-hidden="true">
      <CardHeader>
        <Skeleton className="h-4 w-28" />
        <Skeleton className="h-3.5 w-20" />
        <CardAction>
          <Skeleton className="h-5 w-16 rounded-md" />
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col gap-4">
        <div className="flex flex-col gap-3">
          <div className="flex items-end justify-between gap-4">
            <div className="flex flex-col gap-2">
              <Skeleton className="h-3 w-16" />
              <Skeleton className="h-6 w-20" />
            </div>
            <div className="flex flex-col items-end gap-2">
              <Skeleton className="h-3 w-16" />
              <Skeleton className="h-4 w-24" />
              <Skeleton className="h-3 w-14" />
            </div>
          </div>
          <Skeleton className="h-1.5 w-full rounded-full" />
        </div>
        <div className="grid grid-cols-2 gap-4 border-t pt-4">
          {Array.from({ length: 6 }, (_, index) => (
            <div key={index} className="flex flex-col gap-2">
              <Skeleton className="h-3 w-20" />
              <Skeleton className="h-4 w-24" />
            </div>
          ))}
        </div>
      </CardContent>
      <CardFooter className="flex-col items-stretch gap-3 border-t pt-4 [.border-t]:pt-4">
        <div className="flex justify-between gap-3">
          <Skeleton className="h-3 w-40" />
          <Skeleton className="h-3 w-16" />
        </div>
        <div className="flex gap-2">
          <Skeleton className="h-8 flex-1" />
          <Skeleton className="h-8 flex-1" />
        </div>
      </CardFooter>
    </Card>
  );
}

export interface ChainsSectionProps {
  /** The rebalance that runs now (useRebalanceFlowTarget of features/rebalance), or null. */
  flow: { chainId: number; token: string | null } | null;
  /** The gas bridge that runs now (useBridgeFlowTarget of features/bridge), or null. */
  bridgeFlow: { toChainId: number } | null;
  /** The chain that a link names, to mark for a moment, or null. */
  markedChainId: number | null;
}

function ChainsBody({ flow, bridgeFlow, markedChainId }: ChainsSectionProps) {
  const overview = useOverview();
  if (overview === null) {
    return (
      <div className={GRID} aria-busy="true">
        <span className="sr-only">Loading the chains.</span>
        {Array.from({ length: SKELETON_CARDS }, (_, index) => (
          <ChainCardSkeleton key={index} />
        ))}
      </div>
    );
  }
  if (overview.chains.length === 0) {
    return (
      <Empty className="border">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <ServerOffIcon aria-hidden="true" />
          </EmptyMedia>
          <EmptyTitle>No chains</EmptyTitle>
          <EmptyDescription>The Worker serves no chain.</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  return (
    <>
      <div className={GRID}>
        {overview.chains.map(chain => (
          <ChainCard
            key={chain.chainId}
            chain={chain}
            chains={overview.chains}
            limits={overview.limits}
            flow={flow !== null && flow.chainId === chain.chainId ? flow : null}
            bridgeFlow={bridgeFlow}
            marked={markedChainId === chain.chainId}
          />
        ))}
      </div>
      {showsFeeNote(overview) ? <p className="text-muted-foreground text-xs">{FEE_NOTE}</p> : null}
    </>
  );
}

export function ChainsSection(props: ChainsSectionProps) {
  return (
    <PageSection title="Chains" description="The gas balance, the relays and the deposits of each served chain.">
      <ChainsBody {...props} />
    </PageSection>
  );
}
