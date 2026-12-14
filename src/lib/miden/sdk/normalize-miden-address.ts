/**
 * Bech32 Miden addresses (and optional note-routing suffixes after '_') are single-case, so
 * uniform-uppercase segments are lowercased while mixed-case inputs and hex account IDs stay intact.
 */
export function normalizeMidenAddress(address: string): string {
  const trimmed = address.trim();
  if (/^0x/i.test(trimmed)) return trimmed;
  const tagIndex = trimmed.indexOf('_');
  const base = tagIndex === -1 ? trimmed : trimmed.slice(0, tagIndex);
  if (base !== base.toUpperCase() || base === base.toLowerCase()) return trimmed;
  const normalizedBase = base.toLowerCase();
  if (tagIndex === -1) return normalizedBase;
  const suffix = trimmed.slice(tagIndex + 1);
  const normalizedSuffix = suffix === suffix.toUpperCase() ? suffix.toLowerCase() : suffix;
  return `${normalizedBase}_${normalizedSuffix}`;
}
