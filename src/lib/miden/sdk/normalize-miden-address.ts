const normalizeCaseSegment = (segment: string): string =>
  segment === segment.toUpperCase() && segment !== segment.toLowerCase() ? segment.toLowerCase() : segment;

/**
 * Bech32 Miden addresses (and optional note-routing suffixes after '_') are single-case, so
 * uniform-uppercase segments are lowercased while mixed-case inputs and hex account IDs stay intact.
 */
export function normalizeMidenAddress(address: string): string {
  const trimmed = address.trim();
  if (/^0x/i.test(trimmed)) return trimmed;
  const tagIndex = trimmed.indexOf('_');
  if (tagIndex === -1) return normalizeCaseSegment(trimmed);
  const normalizedBase = normalizeCaseSegment(trimmed.slice(0, tagIndex));
  const normalizedSuffix = normalizeCaseSegment(trimmed.slice(tagIndex + 1));
  return `${normalizedBase}_${normalizedSuffix}`;
}
