// The fee terms of relays in `deduct` mode: what the route estimated, what the user paid (taken), and what the
// relayer paid in gas (used). Pure functions: no DOM access, so `node --test` can load this file.
//
// USD values use the CURRENT price of the native coin, not the price at the time of each relay. A stablecoin counts
// as 1 USD. With no price for one side, the page shows no USD figure at all, never a partial sum.
import { formatAmount, shortHex, toBigInt, usdCents } from './format.js';

export const NATIVE_TOKEN = '0x0000000000000000000000000000000000000000';

/**
 * @typedef {object} NativeInfo
 * @property {string} symbol
 * @property {number} decimals
 * @property {string | null} priceUsd
 */

/**
 * @typedef {object} TokenInfo
 * @property {string} token
 * @property {string} symbol
 * @property {number} decimals
 * @property {boolean} stable
 */

/**
 * @typedef {object} Valued
 * @property {string} value the amount, for display
 * @property {string} unit the symbol, or the short address of an unknown token
 * @property {bigint | null} cents the USD value in cents, or null when the page knows no price
 */

/**
 * The display and the USD value of an amount of a fee token.
 * @param {string} token the fee token; the zero address is the native coin
 * @param {bigint} amount base units
 * @param {NativeInfo} native
 * @param {TokenInfo[]} tokens the fee tokens of the chain, from the overview
 * @returns {Valued}
 */
export function valueOf(token, amount, native, tokens) {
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
 * @param {(bigint | null)[]} taken the USD value of each taken amount
 * @param {bigint | null} used
 * @returns {bigint | null}
 */
export function netCents(taken, used) {
  if (used === null || taken.some(cents => cents === null)) return null;
  let total = 0n;
  for (const cents of taken) total += cents ?? 0n;
  return total - used;
}

/**
 * @typedef {object} RowChargeView
 * @property {string} estimatedGas gas units
 * @property {bigint} estimatedCostWei
 * @property {Valued} taken
 * @property {boolean} wasTaken false for a relay that did not run: the fee call did not run with it
 * @property {bigint | null} net taken less used in cents, for a final relay only
 */

/**
 * The fee view of one relay row. Null for a row without a charge.
 * @param {{ state: string, feeWei: string | null, charge: { token: string, amount: string, estimatedGas: string,
 *   estimatedCostWei: string } | null }} row
 * @param {NativeInfo} native
 * @param {TokenInfo[]} tokens
 * @returns {RowChargeView | null}
 */
export function rowCharge(row, native, tokens) {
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
  let net = null;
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

/**
 * @typedef {object} ChargeTotalsView
 * @property {number} relays
 * @property {bigint} estimatedCostWei
 * @property {bigint} usedCostWei
 * @property {Valued[]} taken one entry per fee token
 * @property {bigint | null} net taken less used, in cents
 */

/**
 * The fee totals of a chain. Null when no relay had a charge.
 * @param {{ relays: number, estimatedCostWei: string, usedCostWei: string,
 *   taken: { token: string, amount: string }[] } | null} totals
 * @param {NativeInfo} native
 * @param {TokenInfo[]} tokens
 * @returns {ChargeTotalsView | null}
 */
export function chargeTotals(totals, native, tokens) {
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
