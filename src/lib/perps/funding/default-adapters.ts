import type { PerpsExchangeClient } from 'lib/perps/exchange-client';
import type { PerpsInfoClient } from 'lib/perps/info-client';
import { buildWalletPerpsSigner } from 'lib/perps/signing';

import type { PerpsFundingAdapter } from './adapter';
import { buildNearIntentsPerpsFundingAdapter } from './near-intents-adapter';
import { buildUsdcxCctpArbitrumAdapter } from './usdcx-cctp-arbitrum-adapter';

export function buildDefaultPerpsFundingAdapters(opts: {
  exchangeClient: PerpsExchangeClient;
  infoClient: PerpsInfoClient;
}): PerpsFundingAdapter[] {
  const signer = buildWalletPerpsSigner();
  return [
    buildNearIntentsPerpsFundingAdapter({ exchangeClient: opts.exchangeClient, infoClient: opts.infoClient }),
    buildUsdcxCctpArbitrumAdapter({ exchangeClient: opts.exchangeClient, infoClient: opts.infoClient, signer })
  ];
}
