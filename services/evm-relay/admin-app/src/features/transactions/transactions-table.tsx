// The transaction list on a wide screen: one table row for each transaction. The table spans the full width of the
// card; the first and the last column take the padding of the card, so the columns line up with the card header.
import { useMemo, type MouseEvent } from 'react';

import type { ColumnDef } from '@tanstack/react-table';

import { AddressText } from '@/components/address-text';
import { DataTable } from '@/components/data-table';

import { ChargeButton, CostText, GasText, KindText, StateBadge, TimeText } from './row-parts';
import type { RowView } from './transactions-model';

export type OpenCharge = (rowId: string, event: MouseEvent<HTMLButtonElement>) => void;

function columnsOf(charges: boolean, onOpenCharge: OpenCharge): ColumnDef<RowView>[] {
  const columns: ColumnDef<RowView>[] = [
    {
      id: 'state',
      header: 'State',
      meta: { className: 'w-32', skeletonClassName: 'w-24' },
      cell: ({ row }) => (
        <span className="flex flex-col items-start gap-0.5">
          <StateBadge row={row.original} />
          {row.original.attemptsText === null ? null : (
            <span className="text-muted-foreground text-xs">{row.original.attemptsText}</span>
          )}
        </span>
      )
    },
    {
      id: 'kind',
      header: 'Kind',
      meta: { className: 'max-w-64', skeletonClassName: 'w-14' },
      cell: ({ row }) => <KindText row={row.original} />
    },
    {
      id: 'to',
      header: 'To',
      meta: { skeletonClassName: 'w-28' },
      cell: ({ row }) => (
        <AddressText value={row.original.to} explorerBase={row.original.explorerAddressUrl} head={4} tail={4} />
      )
    },
    {
      id: 'transaction',
      header: 'Transaction',
      meta: { skeletonClassName: 'w-32' },
      cell: ({ row }) => (
        <AddressText value={row.original.hash} explorerBase={row.original.explorerTxUrl} head={6} tail={4} copy />
      )
    },
    {
      id: 'gas',
      header: 'Gas used',
      meta: { numeric: true, skeletonClassName: 'w-16' },
      cell: ({ row }) => <GasText row={row.original} />
    },
    {
      id: 'cost',
      header: 'Gas cost',
      meta: { numeric: true, skeletonClassName: 'w-24' },
      cell: ({ row }) => <CostText row={row.original} />
    }
  ];
  if (charges) {
    columns.push({
      id: 'charge',
      header: 'Charge',
      meta: { numeric: true, skeletonClassName: 'w-20' },
      cell: ({ row }) => {
        const charge = row.original.charge;
        if (charge === null) return null;
        return <ChargeButton charge={charge} onOpen={event => onOpenCharge(row.original.id, event)} />;
      }
    });
  }
  columns.push({
    id: 'time',
    header: 'Time',
    meta: { numeric: true, className: 'w-24', skeletonClassName: 'w-16' },
    cell: ({ row }) => <TimeText row={row.original} className="font-sans" />
  });
  return columns;
}

export interface TransactionsTableProps {
  rows: RowView[];
  charges: boolean;
  loading: boolean;
  caption: string;
  onOpenCharge: OpenCharge;
}

export function TransactionsTable({ rows, charges, loading, caption, onOpenCharge }: TransactionsTableProps) {
  const columns = useMemo(() => columnsOf(charges, onOpenCharge), [charges, onOpenCharge]);
  return (
    <DataTable
      caption={caption}
      columns={columns}
      data={rows}
      getRowId={row => row.id}
      loading={loading}
      skeletonRows={8}
      rowClassName={row =>
        row.pending ? 'bg-info/5 hover:bg-info/10 focus-within:bg-info/10' : 'focus-within:bg-muted/50'
      }
      skeletonRowClassName="[&>td]:h-12"
      className="[&_td]:py-2 [&_th]:h-9 [&_tr>*:first-child]:pl-6 [&_tr>*:last-child]:pr-6"
    />
  );
}
