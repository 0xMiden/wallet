/** The `amount` a link fills in, or '' for none: digits and one point, never a sign or an exponent. */
function safeDecode(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

export function amountFromQuery(search: string | undefined): string {
  const raw = (search ?? '').replace(/^\?/, '');
  for (const part of raw.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const key = safeDecode(eq === -1 ? part : part.slice(0, eq));
    if (key !== 'amount') continue;
    const value = eq === -1 ? '' : part.slice(eq + 1);
    if (value.includes('+')) return '';
    const decoded = safeDecode(value);
    if (decoded === null) return '';
    const amount = decoded.trim();
    return /^\d+(\.\d+)?$/.test(amount) ? amount : '';
  }
  return '';
}
