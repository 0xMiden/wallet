/** The `amount` a link fills in, or '' for none: digits and one point, never a sign or an exponent. */
export function amountFromQuery(search: string | undefined): string {
  const raw = (search ?? '').replace(/^\?/, '');
  for (const part of raw.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const key = decodeURIComponent(eq === -1 ? part : part.slice(0, eq));
    if (key !== 'amount') continue;
    const value = eq === -1 ? '' : part.slice(eq + 1);
    if (value.includes('+')) return '';
    const amount = decodeURIComponent(value).trim();
    return /^\d+(\.\d+)?$/.test(amount) ? amount : '';
  }
  return '';
}
