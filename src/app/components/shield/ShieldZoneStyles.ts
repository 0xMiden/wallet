export const SHIELD_ZONE_THEME = {
  private: {
    barClass: 'border-b border-hairline bg-app-bg text-ink',
    badgeClass:
      'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-[#10B981]/35 bg-[#ECFDF5] px-2.5 py-0.5 text-[11px] font-semibold text-[#047857] dark:border-[#34D399]/35 dark:bg-[#064E3B]/55 dark:text-[#6EE7B7]',
    accentDotClass: 'h-1.5 w-1.5 shrink-0 rounded-full bg-[#10B981] dark:bg-[#34D399]'
  },
  public: {
    barClass:
      'border-b border-[#C7D2FE] bg-gradient-to-r from-[#EEF2FF] via-[#E0E7FF] to-[#EEF2FF] text-[#17153B] dark:border-[#4F46E5]/45 dark:from-[#17153B] dark:via-[#262362] dark:to-[#17153B] dark:text-[#EEF2FF]',
    badgeClass:
      'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-[#4F46E5]/35 bg-[#4F46E5]/15 px-2.5 py-0.5 text-[11px] font-semibold text-[#312E81] dark:border-[#818CF8]/45 dark:bg-[#4F46E5]/30 dark:text-[#E0E7FF]',
    overlayBadgeClass:
      'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-pure-white/25 bg-[#4F46E5]/90 px-2.5 py-0.5 text-[11px] font-semibold text-pure-white shadow-raised',
    accentDotClass: 'h-1.5 w-1.5 shrink-0 rounded-full bg-[#4F46E5] dark:bg-[#818CF8]',
    primaryBtnClass:
      'inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-xl bg-[#4F46E5] px-3 py-1.5 text-xs font-semibold text-pure-white shadow-sm transition hover:bg-[#4338CA] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 dark:bg-[#6366F1] dark:hover:bg-[#818CF8]',
    subtleBtnClass:
      'inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-lg border border-[#C7D2FE] bg-pure-white/95 px-2.5 py-1 text-xs font-medium text-[#1E1B4B] transition hover:bg-pure-white active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 dark:border-[#6366F1]/40 dark:bg-[#1E1B4B]/90 dark:text-[#E0E7FF] dark:hover:bg-[#262362]',
    chipClass:
      'inline-flex shrink-0 items-center whitespace-nowrap rounded-lg border border-[#C7D2FE] bg-pure-white/90 px-2 py-0.5 text-[11px] font-medium text-[#1E1B4B] dark:border-[#6366F1]/35 dark:bg-[#1E1B4B]/80 dark:text-[#E0E7FF]',
    pillActiveClass: 'bg-[#4F46E5] text-pure-white shadow-xs dark:bg-[#6366F1] dark:text-pure-white',
    pillIdleClass: 'text-[#4338CA]/80 hover:text-[#1E1B4B] dark:text-[#C7D2FE]/80 dark:hover:text-pure-white',
    warningBoxClass:
      'rounded-xl border border-[#F59E0B]/60 bg-[#FFFBEB] p-3 text-[#78350F] dark:border-[#F59E0B]/45 dark:bg-[#331B04]/85 dark:text-[#FEF3C7]',
    warningBadgeClass:
      'inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-[#D97706]/15 px-2 py-0.5 text-[11px] font-semibold text-[#B45309] dark:bg-[#F59E0B]/20 dark:text-[#FCD34D]',
    sheetSurfaceClass:
      'border border-[#C7D2FE] bg-[#F8FAFF] text-[#17153B] dark:border-[#4F46E5]/45 dark:bg-[#14132E] dark:text-[#EEF2FF]',
    cardSurfaceClass:
      'rounded-xl border border-[#C7D2FE]/90 bg-pure-white dark:border-[#6366F1]/30 dark:bg-[#1E1B4B]/85'
  }
} as const;

export const SHIELD_PRESET_FUND_AMOUNTS = ['10', '50', '100'] as const;

export function shieldHostnameOf(originOrUrl: string | null | undefined): string {
  if (!originOrUrl) return '';
  try {
    return new URL(originOrUrl).hostname.replace(/^www\./, '');
  } catch {
    return originOrUrl;
  }
}

export function truncateEvmAddress(address: string | null | undefined): string {
  if (!address) return '';
  if (address.length <= 12) return address;
  return `${address.slice(0, 6)}...${address.slice(-4)}`;
}

export function isWebOrigin(origin: string | null | undefined): origin is string {
  if (!origin) return false;
  return origin.startsWith('https://') || origin.startsWith('http://');
}
