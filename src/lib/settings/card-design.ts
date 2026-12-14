import { CARD_DESIGN_STORAGE_KEY, CARD_DESIGNS, CardDesign, DEFAULT_CARD_DESIGN } from './constants';
import { createPersistedSetting } from './persisted-setting';

/**
 * Balance-card finish preference, persisted as plain text under `balance_card_design`, beside the
 * card colour. Components read it via `useCardDesign()`, which re-renders when `setCardDesign` runs.
 */
const cardDesign = createPersistedSetting<CardDesign>(CARD_DESIGN_STORAGE_KEY, CARD_DESIGNS, DEFAULT_CARD_DESIGN);

export const getCardDesign = cardDesign.get;

/** Persist a card design and notify subscribers. */
export const setCardDesign = cardDesign.set;

/** Reactive card design: re-renders when the picker changes it. */
export const useCardDesign = cardDesign.useValue;
