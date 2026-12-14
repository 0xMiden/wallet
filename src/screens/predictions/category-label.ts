import type { TFunction } from 'i18next';

import type { PredictionCategory } from 'lib/predictions/types';

/** Maps raw prediction market categories to localized display labels. */
export function getPredictionCategoryLabel(category: PredictionCategory | string, t: TFunction): string {
  switch (category) {
    case 'crypto':
      return t('predictionsCategoryCrypto');
    case 'macro':
      return t('predictionsCategoryMacro');
    case 'sports':
      return t('predictionsCategorySports');
    default:
      return t('predictionsCategoryOther');
  }
}
