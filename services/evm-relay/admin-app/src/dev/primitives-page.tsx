// Every primitive and every building block on one page. A feature engineer looks here before a new style is made.
import { useState } from 'react';
import type { ReactNode } from 'react';

import type { ColumnDef } from '@tanstack/react-table';
import { InboxIcon, MoreHorizontalIcon, PauseIcon, PlusIcon, TriangleAlertIcon } from 'lucide-react';

import { AddressText } from '@/components/address-text';
import { AmountText } from '@/components/amount-text';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { CopyButton } from '@/components/copy-button';
import { DataTable } from '@/components/data-table';
import { InlineError } from '@/components/inline-error';
import { PageSection } from '@/components/page-section';
import { ProductMark } from '@/components/product-mark';
import { RelativeTime } from '@/components/relative-time';
import { Stat, StatCard, StatList } from '@/components/stat-card';
import { StatusBadge } from '@/components/status-badge';
import { ThemeToggle } from '@/components/theme-toggle';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle
} from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { Kbd, KbdGroup } from '@/components/ui/kbd';
import { Label } from '@/components/ui/label';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { Progress } from '@/components/ui/progress';
import { Separator } from '@/components/ui/separator';
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { toast } from '@/components/ui/toaster';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

const RELAYER = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const TX_HASH = '0x8a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9';
const EXPLORER_ADDRESS = 'https://sepolia.basescan.org/address/';
const EXPLORER_TX = 'https://sepolia.basescan.org/tx/';

interface SampleRow {
  id: string;
  state: 'confirmed' | 'pending' | 'failed';
  to: string;
  gas: string;
}

const SAMPLE_ROWS: SampleRow[] = [
  { id: 'a', state: 'confirmed', to: RELAYER, gas: '183402' },
  { id: 'b', state: 'pending', to: '0x52908400098527886E0F7030069857D2E4169EE7', gas: '0' },
  { id: 'c', state: 'failed', to: '0xde709f2102306220921060314715629080e2fb77', gas: '21000' }
];

function stateBadge(state: SampleRow['state']): ReactNode {
  switch (state) {
    case 'confirmed':
      return <StatusBadge tone="success">Confirmed</StatusBadge>;
    case 'pending':
      return <StatusBadge tone="info">Pending</StatusBadge>;
    default:
      return <StatusBadge tone="critical">Failed</StatusBadge>;
  }
}

const SAMPLE_COLUMNS: ColumnDef<SampleRow>[] = [
  { id: 'state', header: 'State', cell: ({ row }) => stateBadge(row.original.state) },
  {
    id: 'to',
    header: 'To',
    cell: ({ row }) => <AddressText value={row.original.to} explorerBase={EXPLORER_ADDRESS} />
  },
  {
    id: 'gas',
    header: 'Gas used',
    meta: { numeric: true },
    cell: ({ row }) => Number(row.original.gas).toLocaleString('en-US')
  }
];

function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Card className="gap-4">
      <CardHeader>
        <CardTitle className="text-sm">{title}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-wrap items-center gap-3">{children}</CardContent>
    </Card>
  );
}

export function PrimitivesPage() {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [checked, setChecked] = useState(true);
  const [showLog, setShowLog] = useState(true);
  const [tableLoading, setTableLoading] = useState(false);

  return (
    <div className="min-h-svh">
      <header className="bg-background sticky top-0 z-40 border-b">
        <div className="mx-auto flex h-14 max-w-7xl items-center gap-3 px-4 sm:px-6 lg:px-8">
          <ProductMark />
          <h1 className="text-sm font-semibold">UI primitives</h1>
          <span className="text-muted-foreground text-xs">Development only</span>
          <div className="ml-auto">
            <ThemeToggle />
          </div>
        </div>
      </header>
      <main
        id="main"
        tabIndex={-1}
        className="mx-auto flex max-w-7xl flex-col gap-8 px-4 py-6 outline-none sm:px-6 lg:px-8"
      >
        <PageSection title="Primitives" description="shadcn/ui new-york, adapted for the page CSP and React 18.">
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <Block title="Button">
              <Button>Default</Button>
              <Button variant="secondary">Secondary</Button>
              <Button variant="outline">Outline</Button>
              <Button variant="ghost">Ghost</Button>
              <Button variant="destructive">Destructive</Button>
              <Button variant="link">Link</Button>
              <Button size="sm">
                <PlusIcon aria-hidden="true" />
                Small
              </Button>
              <Button size="icon" variant="outline" aria-label="More">
                <MoreHorizontalIcon />
              </Button>
              <Button disabled>Disabled</Button>
              <Button aria-disabled="true">
                <Spinner aria-hidden="true" role="presentation" />
                Saving
              </Button>
            </Block>

            <Block title="Badge and status badge">
              <Badge>Default</Badge>
              <Badge variant="secondary">Secondary</Badge>
              <Badge variant="outline">Outline</Badge>
              <Badge variant="destructive">Destructive</Badge>
              <StatusBadge tone="neutral">Not checked</StatusBadge>
              <StatusBadge tone="success">Healthy</StatusBadge>
              <StatusBadge tone="info">Pending</StatusBadge>
              <StatusBadge tone="warning">Low</StatusBadge>
              <StatusBadge tone="critical">Critical</StatusBadge>
              <StatusBadge tone="neutral" icon={PauseIcon}>
                Paused
              </StatusBadge>
            </Block>

            <Card className="lg:col-span-2">
              <CardHeader>
                <CardTitle className="text-sm">Alert</CardTitle>
              </CardHeader>
              <CardContent className="grid gap-3 md:grid-cols-2">
                <Alert>
                  <InboxIcon aria-hidden="true" />
                  <AlertTitle>Default</AlertTitle>
                  <AlertDescription>A fact without a tone.</AlertDescription>
                </Alert>
                <Alert variant="destructive">
                  <TriangleAlertIcon aria-hidden="true" />
                  <AlertTitle>Destructive</AlertTitle>
                  <AlertDescription>The swap failed. The relayer kept its tokens.</AlertDescription>
                </Alert>
                <Alert variant="warning">
                  <TriangleAlertIcon aria-hidden="true" />
                  <AlertTitle>Warning</AlertTitle>
                  <AlertDescription>Could not refresh. Last update: 2 min ago.</AlertDescription>
                </Alert>
                <Alert variant="info">
                  <InboxIcon aria-hidden="true" />
                  <AlertTitle>Info</AlertTitle>
                  <AlertDescription>The swap is pending.</AlertDescription>
                </Alert>
                <Alert variant="success">
                  <InboxIcon aria-hidden="true" />
                  <AlertTitle>Success</AlertTitle>
                  <AlertDescription>The swap is confirmed.</AlertDescription>
                </Alert>
              </CardContent>
            </Card>

            <Block title="Dialog, alert dialog, sheet">
              <Dialog>
                <DialogTrigger asChild>
                  <Button variant="outline">Open dialog</Button>
                </DialogTrigger>
                <DialogContent>
                  <DialogHeader>
                    <DialogTitle>Dialog title</DialogTitle>
                    <DialogDescription>One short sentence about the dialog.</DialogDescription>
                  </DialogHeader>
                  <div className="grid gap-2">
                    <Label htmlFor="dialog-input">Label</Label>
                    <Input id="dialog-input" placeholder="0.00" />
                  </div>
                  <DialogFooter>
                    <DialogClose asChild>
                      <Button variant="outline">Cancel</Button>
                    </DialogClose>
                    <Button>Save</Button>
                  </DialogFooter>
                </DialogContent>
              </Dialog>
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button variant="outline">Open alert dialog</Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Discard the changes?</AlertDialogTitle>
                    <AlertDialogDescription>The draft of this chain goes away.</AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction>Discard</AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
              <Sheet>
                <SheetTrigger asChild>
                  <Button variant="outline">Open sheet</Button>
                </SheetTrigger>
                <SheetContent>
                  <SheetHeader>
                    <SheetTitle>Sheet title</SheetTitle>
                    <SheetDescription>A sheet for a longer task.</SheetDescription>
                  </SheetHeader>
                  <div className="flex flex-col gap-3 px-4">
                    <Skeleton className="h-9 w-full" />
                    <Skeleton className="h-9 w-full" />
                  </div>
                  <SheetFooter>
                    <SheetClose asChild>
                      <Button variant="outline">Close</Button>
                    </SheetClose>
                  </SheetFooter>
                </SheetContent>
              </Sheet>
              <Button variant="outline" onClick={() => setConfirmOpen(true)}>
                Open confirm dialog
              </Button>
              <ConfirmDialog
                open={confirmOpen}
                onOpenChange={setConfirmOpen}
                title="Pause deposits on Base Sepolia"
                description="New relays on this chain stop. Pending relays continue."
                confirmLabel="Pause"
                busyLabel="Pausing"
                tone="destructive"
                busy={confirmBusy}
                onConfirm={() => {
                  setConfirmBusy(true);
                  window.setTimeout(() => {
                    setConfirmBusy(false);
                    setConfirmOpen(false);
                    toast.success('Deposits paused on Base Sepolia');
                  }, 1200);
                }}
              />
            </Block>

            <Block title="Dropdown menu and tooltip">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline">Open menu</Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent className="w-52">
                  <DropdownMenuLabel>Chain</DropdownMenuLabel>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem>
                    Rebalance
                    <DropdownMenuShortcut>R</DropdownMenuShortcut>
                  </DropdownMenuItem>
                  <DropdownMenuItem>Targets</DropdownMenuItem>
                  <DropdownMenuCheckboxItem checked={showLog} onCheckedChange={setShowLog}>
                    Show the log
                  </DropdownMenuCheckboxItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive">Pause</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="outline">Hover for a tooltip</Button>
                </TooltipTrigger>
                <TooltipContent>The tooltip text</TooltipContent>
              </Tooltip>
              <ThemeToggle />
            </Block>

            <Block title="Form controls">
              <div className="grid w-full gap-4 sm:grid-cols-2">
                <div className="grid gap-2">
                  <Label htmlFor="amount">Amount</Label>
                  <Input id="amount" inputMode="decimal" placeholder="0.00" className="numeric" />
                </div>
                <div className="grid gap-2">
                  <Label htmlFor="token">Token</Label>
                  <NativeSelect id="token" defaultValue="usdc">
                    <NativeSelectOption value="usdc">USDC</NativeSelectOption>
                    <NativeSelectOption value="usdt">USDT</NativeSelectOption>
                  </NativeSelect>
                </div>
                <div className="grid gap-2">
                  <Label htmlFor="bad">Invalid field</Label>
                  <Input id="bad" aria-invalid="true" aria-describedby="bad-error" defaultValue="1.2.3" />
                  <InlineError id="bad-error">Type a number.</InlineError>
                </div>
                <div className="flex flex-col justify-center gap-3">
                  <div className="flex items-center gap-2">
                    <Switch id="switch" checked={checked} onCheckedChange={setChecked} />
                    <Label htmlFor="switch">Allow this contract</Label>
                  </div>
                  <div className="flex items-center gap-2">
                    <Checkbox id="check" checked={checked} onCheckedChange={value => setChecked(value === true)} />
                    <Label htmlFor="check">Same value as a checkbox</Label>
                  </div>
                </div>
              </div>
            </Block>

            <Block title="Tabs">
              <Tabs defaultValue="base" className="w-full">
                <TabsList>
                  <TabsTrigger value="base">Base Sepolia</TabsTrigger>
                  <TabsTrigger value="arb">Arbitrum Sepolia</TabsTrigger>
                  <TabsTrigger value="eth">Sepolia</TabsTrigger>
                </TabsList>
                <TabsContent value="base" className="text-muted-foreground text-sm">
                  The content of the first tab.
                </TabsContent>
                <TabsContent value="arb" className="text-muted-foreground text-sm">
                  The content of the second tab.
                </TabsContent>
                <TabsContent value="eth" className="text-muted-foreground text-sm">
                  The content of the third tab.
                </TabsContent>
              </Tabs>
            </Block>

            <Block title="Progress, skeleton, spinner, separator, kbd">
              <div className="flex w-full flex-col gap-3">
                <Progress value={62} aria-label="Gas runway" />
                <div className="flex items-center gap-3">
                  <Skeleton className="size-9 rounded-full" />
                  <div className="flex flex-col gap-2">
                    <Skeleton className="h-4 w-40" />
                    <Skeleton className="h-4 w-24" />
                  </div>
                  <Separator orientation="vertical" className="data-[orientation=vertical]:h-8" />
                  <Spinner aria-label="Loading" />
                  <KbdGroup>
                    <Kbd>Ctrl</Kbd>
                    <Kbd>K</Kbd>
                  </KbdGroup>
                </div>
              </div>
            </Block>

            <Card className="gap-0 py-0 lg:col-span-2">
              <Empty>
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <InboxIcon aria-hidden="true" />
                  </EmptyMedia>
                  <EmptyTitle>No transactions</EmptyTitle>
                  <EmptyDescription>The relayer did not send a transaction on this chain.</EmptyDescription>
                </EmptyHeader>
                <EmptyContent>
                  <Button variant="outline" size="sm">
                    Refresh
                  </Button>
                </EmptyContent>
              </Empty>
            </Card>

            <Card className="lg:col-span-2">
              <CardHeader>
                <CardTitle className="text-sm">Table</CardTitle>
              </CardHeader>
              <CardContent>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Token</TableHead>
                      <TableHead className="text-right">Balance</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    <TableRow>
                      <TableCell>USDC</TableCell>
                      <TableCell className="numeric text-right">1,204.55</TableCell>
                    </TableRow>
                    <TableRow>
                      <TableCell>USDT</TableCell>
                      <TableCell className="numeric text-right">88.10</TableCell>
                    </TableRow>
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </div>
        </PageSection>

        <PageSection
          title="Building blocks"
          description="The shared components in src/components."
          actions={
            <>
              <Button variant="outline" size="sm" onClick={() => toast('Targets saved')}>
                Toast
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => toast.success('Swap confirmed', { description: '0.42 ETH received.' })}
              >
                Success toast
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  toast.error('Could not save the targets', {
                    description: 'The Worker refused the request.',
                    action: { label: 'Try again', onClick: () => toast.info('Trying again') }
                  })
                }
              >
                Error toast
              </Button>
            </>
          }
        >
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <StatCard label="Chains served" value="3" hint="Base Sepolia, Arbitrum Sepolia, Sepolia" />
            <StatCard label="Relays in the last 24 h" value="1,284" status={{ tone: 'success', text: 'Healthy' }} />
            <StatCard label="Gas spent" value="0.0421" unit="ETH" hint="About $142.08" />
            <StatCard label="Loading" loading hint="Placeholder" />
          </div>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <Card className="gap-4">
              <CardHeader>
                <CardTitle>Base Sepolia</CardTitle>
                <CardDescription className="numeric text-xs">Chain ID 84532</CardDescription>
                <CardAction>
                  <StatusBadge tone="warning">Low</StatusBadge>
                </CardAction>
              </CardHeader>
              <CardContent>
                <StatList>
                  <Stat
                    label="Gas balance"
                    value={<AmountText value="12000000000000000" decimals={18} symbol="ETH" />}
                  />
                  <Stat label="Relays left" value="38" tone="warning" hint="About 6 h" />
                  <Stat label="Cost per relay" value="$0.03" />
                  <Stat label="Pending" value="2" />
                  <Stat label="Failed" value="0" />
                  <Stat label="Loading" value="" loading />
                </StatList>
              </CardContent>
              <CardFooter className="flex-wrap gap-x-6 gap-y-2 border-t text-sm [.border-t]:pt-4">
                <span className="text-muted-foreground">Relayer</span>
                <AddressText value={RELAYER} explorerBase={EXPLORER_ADDRESS} copy />
              </CardFooter>
            </Card>
            <Card className="gap-4">
              <CardHeader>
                <CardTitle>Addresses, amounts, times</CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-3 text-sm">
                <div className="flex items-center justify-between gap-4">
                  <span className="text-muted-foreground">Address, no link</span>
                  <AddressText value={RELAYER} copy />
                </div>
                <div className="flex items-center justify-between gap-4">
                  <span className="text-muted-foreground">Hash with link</span>
                  <AddressText value={TX_HASH} explorerBase={EXPLORER_TX} />
                </div>
                <div className="flex items-center justify-between gap-4">
                  <span className="text-muted-foreground">Amount</span>
                  <AmountText value="1204550000" decimals={6} symbol="USDC" />
                </div>
                <div className="flex items-center justify-between gap-4">
                  <span className="text-muted-foreground">Invalid amount</span>
                  <AmountText value="abc" decimals={6} symbol="USDC" />
                </div>
                <div className="flex items-center justify-between gap-4">
                  <span className="text-muted-foreground">Relative time</span>
                  <RelativeTime at={Date.now() - 4 * 60_000} />
                </div>
                <div className="flex items-center justify-between gap-4">
                  <span className="text-muted-foreground">Copy button</span>
                  <CopyButton value="copied text" label="Copy the sample text" />
                </div>
                <InlineError>Could not save. The Worker refused the request.</InlineError>
              </CardContent>
            </Card>
          </div>

          <Card className="gap-2 py-2">
            <CardHeader className="flex items-center justify-between px-4 pt-2 sm:px-6">
              <CardTitle className="text-sm">Data table</CardTitle>
              <div className="flex items-center gap-2">
                <Switch id="table-loading" checked={tableLoading} onCheckedChange={setTableLoading} />
                <Label htmlFor="table-loading">Loading</Label>
              </div>
            </CardHeader>
            <CardContent className="px-2 sm:px-4">
              <DataTable
                caption="Sample transactions"
                columns={SAMPLE_COLUMNS}
                data={SAMPLE_ROWS}
                getRowId={row => row.id}
                loading={tableLoading}
                skeletonRows={3}
              />
              <DataTable
                caption="An empty table"
                columns={SAMPLE_COLUMNS}
                data={[]}
                getRowId={row => row.id}
                empty={
                  <Empty className="py-8">
                    <EmptyHeader>
                      <EmptyTitle>No transactions</EmptyTitle>
                      <EmptyDescription>The empty state of a data table.</EmptyDescription>
                    </EmptyHeader>
                  </Empty>
                }
              />
            </CardContent>
          </Card>
        </PageSection>
      </main>
    </div>
  );
}
