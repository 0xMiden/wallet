/**
 * Strict outbound APNs / FCM lockscreen & transport redaction guard.
 * Refuses to transmit ANY outbound push banner text containing dollar/currency amounts,
 * numeric financial quantities, balances, PnL, liquidation prices, or Miden/EVM addresses.
 */
const FORBIDDEN_PUSH_TEXT_PATTERN =
  /(?:\$\s*\d|\b\d+(?:[.,]\d+)?\s*(?:usd|usdc|usdt|eur|btc|eth|sol)\b|\bbalance\b|\bposition\s+size\b|\bpnl\b|\bliq(?:uidation)?\s*price\b|0x[a-f0-9]{12,}|\b(?:mm|mtst|mdev|mlcl)1[a-z0-9]{10,}\b)/i;

export interface OutboundPushBanner {
  title: string;
  body: string;
}

export function assertRedactedPushBanner(banner: OutboundPushBanner): OutboundPushBanner {
  const combined = `${banner.title}\n${banner.body}`;
  if (FORBIDDEN_PUSH_TEXT_PATTERN.test(combined)) {
    throw new Error('Rejected unredacted sensitive outbound push content');
  }
  return banner;
}

export function isSensitivePushText(text: string): boolean {
  return FORBIDDEN_PUSH_TEXT_PATTERN.test(text);
}
