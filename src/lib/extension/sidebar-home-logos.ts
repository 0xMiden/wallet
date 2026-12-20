export const VERIFIED_TOKEN_LOGO_URL_RE =
  /^https:\/\/raw\.githubusercontent\.com\/0xMiden\/token-list\/main\/logos\/[A-Za-z0-9_-]+\/logo\.png$/;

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

export function isPngDataUrl(value: string): boolean {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_LOGO_DATA_URL_LENGTH &&
    PNG_DATA_URL_RE.test(value)
  );
}
