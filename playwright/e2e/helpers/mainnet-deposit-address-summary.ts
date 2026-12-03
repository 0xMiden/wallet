/**
 * The public summary of one night of the mainnet deposit-address job: what ran, what each leg did, the money facts
 * and the fee-limit analysis. It holds addresses, hashes and amounts only, never a key or a log line.
 */
export interface DepositAddressFeeCapReport {
  /** The quote gas that the relay gave for the batch. */
  gas: string;
  /** The expected gas price (base fee + priority fee), wei. */
  gasPriceWei: string;
  /** The gas price above which the wallet refuses the batch, wei. */
  refusalGasPriceWei: string;
  feeUsdMicros: string;
  capMicros: string;
  verdict: string;
}

export interface DepositAddressNightLeg {
  route: string;
  chainId: number;
  symbol: string;
  amountText: string;
  /** `recover` for a leg of an earlier run, `forward` for tonight's. */
  kind: 'recover' | 'forward';
  outcome: string;
  fundingHash?: string;
  relayTxHash?: string;
  /** The fee reserve that the wallet's review kept (`deduct` mode): a higher fee is refused. */
  feeReserveBaseUnits?: string;
  feeBaseUnits?: string;
  bridgedBaseUnits?: string;
  residueBaseUnits?: string;
  problems?: string[];
  lossUsdMicros?: string;
  feeCap?: DepositAddressFeeCapReport;
}

export interface DepositAddressNight {
  outcome?: string;
  relay?: { revision: string; mode: string; chains: number[] };
  allowanceUsdMicros?: string;
  spentUsdMicros?: string;
  skipped?: Array<{ route: string; reason: string }>;
  legs: DepositAddressNightLeg[];
}

function usd(micros: string | undefined): string {
  if (micros === undefined || !/^\d+$/.test(micros)) return 'n/a';
  const value = BigInt(micros);
  return `$${value / 1_000_000n}.${(value % 1_000_000n).toString().padStart(6, '0')}`;
}

function gwei(wei: string): string {
  if (!/^\d+$/.test(wei)) return 'n/a';
  const value = BigInt(wei);
  return `${value / 1_000_000_000n}.${(value % 1_000_000_000n).toString().padStart(9, '0').slice(0, 3)} gwei`;
}

/** One table cell: pipes and line breaks would break the table. */
function cell(value: string | undefined): string {
  return (value ?? '').replace(/[|\r\n]/g, ' ');
}

/** The Markdown summary of `night` for the job summary. */
export function depositAddressNightMarkdown(night: DepositAddressNight): string {
  const lines = ['### Mainnet deposit address', ''];
  lines.push(`Outcome: ${cell(night.outcome ?? 'running')}`);
  if (night.relay) {
    lines.push(
      `Relay: revision ${cell(night.relay.revision)}, ${night.relay.mode} mode, chains ${night.relay.chains.join(', ') || 'none'}`
    );
  }
  lines.push(`Loss allowance: ${usd(night.allowanceUsdMicros)}; charged: ${usd(night.spentUsdMicros)}`);
  lines.push('');
  if (night.legs.length > 0) {
    lines.push('| Route | Chain | Amount | Kind | Outcome | Relay fee | Bridged | Left | Loss | Batch |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const leg of night.legs) {
      lines.push(
        `| ${cell(leg.route)} | ${leg.chainId} | ${cell(leg.amountText)} ${cell(leg.symbol)} | ${leg.kind} | ` +
          `${cell(leg.outcome)} | ${cell(leg.feeBaseUnits)} | ${cell(leg.bridgedBaseUnits)} | ` +
          `${cell(leg.residueBaseUnits)} | ${usd(leg.lossUsdMicros)} | ${cell(leg.relayTxHash)} |`
      );
    }
    lines.push('');
  }
  for (const leg of night.legs) {
    if (leg.feeCap) {
      const cap = leg.feeCap;
      lines.push(
        `Fee limit (${cell(leg.route)} on ${leg.chainId}): quote gas ${cell(cap.gas)} at ${gwei(cap.gasPriceWei)} → ` +
          `${usd(cap.feeUsdMicros)} against ${usd(cap.capMicros)} (${cell(cap.verdict)}); ` +
          `the limit refuses this gas above ${gwei(cap.refusalGasPriceWei)}.`
      );
    }
    for (const problem of leg.problems ?? []) lines.push(`- ${cell(leg.route)}: ${cell(problem)}`);
  }
  for (const skip of night.skipped ?? []) lines.push(`- Skipped ${cell(skip.route)}: ${cell(skip.reason)}`);
  return `${lines.join('\n')}\n`;
}
