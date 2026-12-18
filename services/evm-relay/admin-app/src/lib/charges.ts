// The fee terms of relays in `deduct` mode: what the route estimated, what the user paid (taken), and what the
// relayer paid in gas (used). Pure functions: no DOM access.
//
// USD values use the CURRENT price of the native coin, not the price at the time of each relay. A stablecoin counts
// as 1 USD. With no price for one side, the page shows no USD figure at all, never a partial sum.
import type { Charge, ChargeTotals, HistoryRow, NativeBalance, TokenBalance } from './api';
import { formatAmount, shortHex, toBigInt, usdCents } from './format';

/** The fee token address of the native coin. */
export const NATIVE_TOKEN = '0x0000000000000000000000000000000000000000';

/** The native coin of a chain. The `native` of an available overview chain is one. */
export type NativeInfo = Pick<NativeBalance, 'symbol' | 'decimals' | 'priceUsd'>;

/** A fee token of a chain. Each item of `tokens` of an available overview chain is one. */
export type TokenInfo = Pick<TokenBalance, 'token' | 'symbol' | 'decimals' | 'stable'>;

/** An amount of a fee token, for display, with its USD value. */
export interface Valued {
  /** The amount, for display. */
  value: string;
  /** The symbol, or the short address of an unknown token. */
  unit: string;
  /** The USD value in cents, or null when the page knows no price. */
  cents: bigint | null;
}

/** The fields of a relay row that rowCharge reads. A HistoryRow of api.ts is one. */
export interface ChargeRow {
  state: HistoryRow['state'];
  feeWei: string | null;
  charge: Pick<Charge, 'token' | 'amount' | 'estimatedGas' | 'estimatedCostWei'> | null;
}

/** The fee view of one relay row. */
export interface RowChargeView {
  /** Gas units. */
  estimatedGas: string;
  estimatedCostWei: bigint;
  taken: Valued;
  /** False for a relay that did not run: the fee call did not run with it. */
  wasTaken: boolean;
  /** Taken less used in cents, for a final relay only. */
  net: bigint | null;
}

/** The fee totals of a chain. */
export interface ChargeTotalsView {
  relays: number;
  estimatedCostWei: bigint;
  usedCostWei: bigint;
  /** One entry for each fee token. */
  taken: Valued[];
  /** Taken less used, in cents. */
  net: bigint | null;
}

/**
 * The display and the USD value of an amount of a fee token.
 * @param token the fee token; the zero address is the native coin
 * @param amount base units
 * @param tokens the fee tokens of the chain, from the overview
 */
export function valueOf(token: string, amount: bigint, native: NativeInfo, tokens: readonly TokenInfo[]): Valued {
  const key = token.toLowerCase();
  if (key === NATIVE_TOKEN) {
    return {
      value: formatAmount(amount, native.decimals, { significant: 3, maxFraction: 8 }),
      unit: native.symbol,
      cents: usdCents(amount, native.decimals, native.priceUsd)
    };
  }
  const known = tokens.find(item => item.token.toLowerCase() === key);
  if (!known) return { value: amount.toString(), unit: `units of ${shortHex(token)}`, cents: null };
  return {
    value: formatAmount(amount, known.decimals, { significant: 3, maxFraction: 6 }),
    unit: known.symbol,
    cents: known.stable ? (amount * 100n) / 10n ** BigInt(known.decimals) : null
  };
}

/**
 * Taken less used, in cents. Null when one side has no USD value.
 * @param taken the USD value of each taken amount
 */
export function netCents(taken: readonly (bigint | null)[], used: bigint | null): bigint | null {
  if (used === null || taken.some(cents => cents === null)) return null;
  let total = 0n;
  for (const cents of taken) total += cents ?? 0n;
  return total - used;
}

/** The fee view of one relay row. Null for a row without a charge. */
export function rowCharge(row: ChargeRow, native: NativeInfo, tokens: readonly TokenInfo[]): RowChargeView | null {
  const charge = row.charge;
  if (charge === null) return null;
  const amount = toBigInt(charge.amount);
  const estimatedGas = toBigInt(charge.estimatedGas);
  const estimatedCostWei = toBigInt(charge.estimatedCostWei);
  if (amount === null || estimatedGas === null || estimatedCostWei === null) return null;
  const taken = valueOf(charge.token, amount, native, tokens);
  const usedWei = toBigInt(row.feeWei);
  const usedCents = usedWei === null ? null : usdCents(usedWei, native.decimals, native.priceUsd);
  // A reverted or expired relay paid gas, but its fee call did not run: the relayer took nothing.
  const wasTaken = row.state === 'succeeded' || row.state === 'pending';
  let net: bigint | null;
  switch (row.state) {
    case 'succeeded':
      net = netCents([taken.cents], usedCents);
      break;
    case 'reverted':
    case 'expired':
      net = netCents([], usedCents);
      break;
    default:
      net = null;
  }
  return { estimatedGas: estimatedGas.toString(), estimatedCostWei, taken, wasTaken, net };
}

/** The fee totals of a chain. Null when no relay had a charge. */
export function chargeTotals(
  totals: ChargeTotals | null,
  native: NativeInfo,
  tokens: readonly TokenInfo[]
): ChargeTotalsView | null {
  if (totals === null || totals.relays <= 0) return null;
  const estimatedCostWei = toBigInt(totals.estimatedCostWei);
  const usedCostWei = toBigInt(totals.usedCostWei);
  if (estimatedCostWei === null || usedCostWei === null) return null;
  const taken = totals.taken.flatMap(item => {
    const amount = toBigInt(item.amount);
    return amount === null ? [] : [valueOf(item.token, amount, native, tokens)];
  });
  const used = usdCents(usedCostWei, native.decimals, native.priceUsd);
  return {
    relays: totals.relays,
    estimatedCostWei,
    usedCostWei,
    taken,
    net: netCents(
      taken.map(item => item.cents),
      used
    )
  };
}
