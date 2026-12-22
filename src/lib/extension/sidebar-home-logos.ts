export const VERIFIED_TOKEN_LOGO_URL_RE =
  /^https:\/\/raw\.githubusercontent\.com\/0xMiden\/token-list\/main\/logos\/([A-Za-z0-9_-]+)\/logo\.png$/;

export const NORMALIZED_FAUCET_ID_RE = /^(?!__proto__$|constructor$|prototype$)[A-Za-z0-9_-]{1,128}$/i;

export const PNG_DATA_URL_RE = /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/;

export const MAX_LOGO_PNG_BYTES = 64 * 1024;
export const MAX_LOGO_DATA_URL_LENGTH = 90_000;
export const MAX_CACHED_SIDEBAR_LOGOS = 32;
export const MAX_TOTAL_LOGO_DATA_URL_CHARS = 512_000;

export interface SidebarCachedLogo {
  uri: string;
  dataUrl: string;
}

export type SidebarHomeLogos = Record<string, SidebarCachedLogo>;

export function isVerifiedTokenLogoUrl(value: string): boolean {
  return typeof value === 'string' && value.length <= 256 && VERIFIED_TOKEN_LOGO_URL_RE.test(value);
}

export function canonicalLogoFaucetKey(faucetId: string): string {
  if (typeof faucetId !== 'string') return '';
  const trimmed = faucetId.trim();
  if (!NORMALIZED_FAUCET_ID_RE.test(trimmed)) return '';
  const sep = trimmed.indexOf('_');
  const bare = sep === -1 ? trimmed : trimmed.slice(0, sep);
  if (!NORMALIZED_FAUCET_ID_RE.test(bare)) return '';
  return bare.toLowerCase();
}

export function isVerifiedTokenLogoUrlForFaucet(faucetId: string, uri: string): boolean {
  if (typeof uri !== 'string' || uri.length > 256) return false;
  const key = canonicalLogoFaucetKey(faucetId);
  if (!key) return false;
  const match = VERIFIED_TOKEN_LOGO_URL_RE.exec(uri);
  return Boolean(match && canonicalLogoFaucetKey(match[1] ?? '') === key);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function readSidebarHomeLogos(value: unknown): SidebarHomeLogos | undefined {
  if (!isPlainObject(value)) return undefined;
  const logos: SidebarHomeLogos = {};
  let count = 0;
  let totalChars = 0;
  for (const [faucetId, entry] of Object.entries(value)) {
    if (count >= MAX_CACHED_SIDEBAR_LOGOS) break;
    const key = canonicalLogoFaucetKey(faucetId);
    if (!key || !isPlainObject(entry) || Object.prototype.hasOwnProperty.call(logos, key)) continue;
    const { uri, dataUrl } = entry;
    if (typeof uri !== 'string' || typeof dataUrl !== 'string') continue;
    if (!isVerifiedTokenLogoUrlForFaucet(key, uri) || !isPngDataUrl(dataUrl)) continue;
    if (totalChars + dataUrl.length > MAX_TOTAL_LOGO_DATA_URL_CHARS) continue;
    logos[key] = { uri, dataUrl };
    count += 1;
    totalChars += dataUrl.length;
  }
  return count > 0 ? logos : undefined;
}

export function isPngDataUrl(value: string): boolean {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_LOGO_DATA_URL_LENGTH &&
    PNG_DATA_URL_RE.test(value)
  );
}
