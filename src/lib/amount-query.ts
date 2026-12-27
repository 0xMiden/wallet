/** The `amount` a link fills in, or '' for none: digits and one point, never a sign or an exponent. */
export function amountFromQuery(search: string | undefined): string {
  const amount = new URLSearchParams(search ?? '').get('amount')?.trim() ?? '';
  return /^\d+(\.\d+)?$/.test(amount) ? amount : '';
}
