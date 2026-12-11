import { buildWalletPredictionsSigner } from 'lib/predictions/signing';
import type { PredictionVenueClient } from 'lib/predictions/venue';

import type { PredictionsFundingAdapter } from './adapter';
import { buildNearIntentsPredictionsFundingAdapter } from './near-intents-adapter';
import { buildUsdcxCctpPredictionsArbitrumAdapter } from './usdcx-cctp-arbitrum-adapter';

export function buildDefaultPredictionsFundingAdapters(opts: {
  venueClient: PredictionVenueClient;
}): PredictionsFundingAdapter[] {
  const signer = buildWalletPredictionsSigner();
  return [
    buildNearIntentsPredictionsFundingAdapter({ venueClient: opts.venueClient }),
    buildUsdcxCctpPredictionsArbitrumAdapter({ venueClient: opts.venueClient, signer })
  ];
}
