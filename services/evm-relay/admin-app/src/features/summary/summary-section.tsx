// The summary row: one KPI card for each total of the overview (chains, relays of the last 24 h, pending relays, gas
// spent and, in `deduct` mode, fees less gas). The numbers come from summary-model.ts. The API has no time series, so
// the cards show no trend and no chart.
import { useMemo } from 'react';

import { InfoIcon } from 'lucide-react';

import { PageSection } from '@/components/page-section';
import { StatCard } from '@/components/stat-card';
import { useOverviewState } from '@/lib/overview-store';

import { hasNumber, summaryView, uncheckedText, type SummaryCard } from './summary-model';

/** The labels of the first-load skeleton: the cards of `sponsor` mode, which every mode has. */
const LOADING_LABELS = ['Chains', 'Relays in the last 24 h', 'Pending relays', 'Gas spent'];

/**
 * The grid of the row, so that no row has one card alone. On a phone, one card in each row: a USD value does not fit
 * in half the width. Four cards (`sponsor` mode): two by two, then four in a row. Five cards (`deduct` mode): the chain
 * count over two by two; at `lg` three then two (a grid of six columns); at `xl` five in a row.
 */
function gridClass(count: number): string {
  return count === 5
    ? 'grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-6 xl:grid-cols-5'
    : 'grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4';
}

function cardClass(count: number, index: number): string | undefined {
  if (count !== 5) return undefined;
  switch (index) {
    case 0:
      return 'sm:col-span-2 xl:col-span-1';
    case 1:
    case 2:
      return 'lg:col-span-2 xl:col-span-1';
    default:
      return 'lg:col-span-3 xl:col-span-1';
  }
}

/** One card. */
function SummaryStat({ card, className }: { card: SummaryCard; className?: string }) {
  // Words in place of a number ("Not checked", "No price"): smaller and quieter than a number, in the text font.
  const value = hasNumber(card) ? (
    card.value
  ) : (
    <span className="text-muted-foreground font-sans text-base font-medium">{card.value}</span>
  );
  return (
    <StatCard
      label={card.label}
      value={value}
      hint={card.hint}
      status={card.status ?? undefined}
      className={className}
    />
  );
}

export function SummarySection() {
  const { overview } = useOverviewState();
  const view = useMemo(() => (overview === null ? null : summaryView(overview)), [overview]);
  const note = view === null ? null : uncheckedText(view.unchecked);

  return (
    <PageSection title="Summary" hideTitle>
      {view === null ? (
        <div className={gridClass(LOADING_LABELS.length)}>
          {LOADING_LABELS.map(label => (
            <StatCard key={label} label={label} loading hint="Loading" />
          ))}
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <div className={gridClass(view.cards.length)}>
            {view.cards.map((card, index) => (
              <SummaryStat key={card.id} card={card} className={cardClass(view.cards.length, index)} />
            ))}
          </div>
          {note === null ? null : (
            <p className="text-muted-foreground flex items-start gap-2 text-xs">
              <InfoIcon aria-hidden="true" className="mt-px size-3.5 shrink-0" />
              {note}
            </p>
          )}
        </div>
      )}
    </PageSection>
  );
}
