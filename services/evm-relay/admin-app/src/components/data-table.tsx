// A table on @tanstack/react-table with the Table primitives: column definitions, a loading state (skeleton rows) and
// an empty state. Paging stays with the feature (the transaction list pages with a cursor: "Load more").
import type { ReactNode } from 'react';

import { flexRender, getCoreRowModel, useReactTable, type ColumnDef, type RowData } from '@tanstack/react-table';

import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { cn } from '@/lib/utils';

declare module '@tanstack/react-table' {
  // Column options that DataTable reads. `TData` and `TValue` are part of the declaration TanStack merges with.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  interface ColumnMeta<TData extends RowData, TValue> {
    /** Right-align the column and use tabular figures: amounts, counts, gas. */
    numeric?: boolean;
    /** Classes of the header cell and of every body cell of the column. */
    className?: string;
    /** The width of the skeleton bar while loading, as a Tailwind width class. Default `w-20`. */
    skeletonClassName?: string;
  }
}

export interface DataTableProps<TData> {
  columns: ColumnDef<TData>[];
  data: TData[];
  /** A stable id of a row (the job id), so a refresh keeps the rows in place. */
  getRowId: (row: TData) => string;
  /** Show skeleton rows in place of `data`. */
  loading?: boolean;
  /** Skeleton rows while loading. Default 8. */
  skeletonRows?: number;
  /** The content of the empty state (use <Empty>), shown when `data` is empty and not loading. */
  empty?: ReactNode;
  /** For a screen reader: what the table holds. Not shown. */
  caption: string;
  /** Classes of a row, from the row data (for example a pending row). */
  rowClassName?: (row: TData) => string | undefined;
  /** Classes of each skeleton row (it has no data): for example the height of a real row. */
  skeletonRowClassName?: string;
  className?: string;
}

export function DataTable<TData>({
  columns,
  data,
  getRowId,
  loading = false,
  skeletonRows = 8,
  empty,
  caption,
  rowClassName,
  skeletonRowClassName,
  className
}: DataTableProps<TData>) {
  const table = useReactTable({ data, columns, getRowId, getCoreRowModel: getCoreRowModel() });
  const headers = table.getHeaderGroups();
  const leafColumns = table.getVisibleLeafColumns();

  return (
    <Table className={className} aria-busy={loading || undefined}>
      <TableCaption className="sr-only">{caption}</TableCaption>
      <TableHeader>
        {headers.map(group => (
          <TableRow key={group.id} className="hover:bg-transparent">
            {group.headers.map(header => {
              const meta = header.column.columnDef.meta;
              return (
                <TableHead
                  key={header.id}
                  scope="col"
                  className={cn(
                    'text-muted-foreground text-xs font-medium',
                    meta?.numeric && 'text-right',
                    meta?.className
                  )}
                >
                  {header.isPlaceholder ? null : flexRender(header.column.columnDef.header, header.getContext())}
                </TableHead>
              );
            })}
          </TableRow>
        ))}
      </TableHeader>
      <TableBody>
        {loading
          ? Array.from({ length: skeletonRows }, (_, index) => (
              <TableRow
                key={`skeleton-${index}`}
                aria-hidden="true"
                className={cn('hover:bg-transparent', skeletonRowClassName)}
              >
                {leafColumns.map(column => (
                  <TableCell key={column.id} className={cn(column.columnDef.meta?.numeric && 'text-right')}>
                    <Skeleton
                      className={cn(
                        'h-4',
                        column.columnDef.meta?.skeletonClassName ?? 'w-20',
                        column.columnDef.meta?.numeric && 'ml-auto'
                      )}
                    />
                  </TableCell>
                ))}
              </TableRow>
            ))
          : null}
        {!loading && data.length === 0 ? (
          <TableRow className="hover:bg-transparent">
            <TableCell colSpan={leafColumns.length} className="p-0 whitespace-normal">
              {empty}
            </TableCell>
          </TableRow>
        ) : null}
        {loading
          ? null
          : table.getRowModel().rows.map(row => (
              <TableRow key={row.id} className={rowClassName?.(row.original)}>
                {row.getVisibleCells().map(cell => {
                  const meta = cell.column.columnDef.meta;
                  return (
                    <TableCell key={cell.id} className={cn(meta?.numeric && 'numeric text-right', meta?.className)}>
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </TableCell>
                  );
                })}
              </TableRow>
            ))}
      </TableBody>
    </Table>
  );
}
