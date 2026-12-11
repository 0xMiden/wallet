import { DEPOSIT_MODES, type DepositMode, type DepositModeConfig } from 'lib/remote-config/schema';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectDepositModeConfig } from 'lib/remote-config/values';

import { createPersistedSetting } from './persisted-setting';

export type { DepositMode, DepositModeConfig } from 'lib/remote-config/schema';

/** The `localStorage` key of the user's Deposit UI choice. It holds a `DepositMode`, or nothing. */
export const DEPOSIT_MODE_STORAGE_KEY = 'deposit_mode_setting';

type StoredDepositMode = DepositMode | 'unset';

// The key holds nothing until the user changes the setting, so a new document default applies to a user who did not
// select a mode. A stored value that is not a mode reads as 'unset'.
const choice = createPersistedSetting<StoredDepositMode>(DEPOSIT_MODE_STORAGE_KEY, DEPOSIT_MODES, 'unset');

function userChoiceOf(stored: StoredDepositMode): DepositMode | undefined {
  switch (stored) {
    case 'connect-wallet':
    case 'deposit-address':
      return stored;
    case 'unset':
      return undefined;
  }
}

/**
 * The Deposit UI to show. The user's choice applies only while the document makes the setting selectable; else the
 * document's default applies. The deposit-address UI needs the relay, so without the relay the result is
 * `connect-wallet`.
 */
export function resolveDepositMode(args: {
  config: DepositModeConfig;
  userChoice: DepositMode | undefined;
  relayAvailable: boolean;
}): DepositMode {
  const { config, userChoice, relayAvailable } = args;
  // While the setting is not selectable, the stored choice stays in storage and has no effect.
  const selectableChoice = config.userSelectable ? userChoice : undefined;
  const mode = selectableChoice ?? config.defaultMode;
  if (mode === 'deposit-address' && !relayAvailable) return 'connect-wallet';
  return mode;
}

// Every page realm loads the bridge config at boot, so this reader only follows the snapshot.
function useDepositModeConfig(): DepositModeConfig {
  return selectDepositModeConfig(useBridgeConfigSnapshot({ load: false }));
}

/** The Deposit UI that the Deposit page shows. It re-renders when the config snapshot or the stored choice changes. */
export function useDepositMode(relayAvailable: boolean): DepositMode {
  const config = useDepositModeConfig();
  const userChoice = userChoiceOf(choice.useValue());
  return resolveDepositMode({ config, userChoice, relayAvailable });
}

/**
 * The Advanced Settings row. `visible` is the document's `userSelectable`. `mode` is the user's choice, else the
 * document's default, with no relay fallback.
 */
export function useDepositModeSetting(): { visible: boolean; mode: DepositMode; setMode: (mode: DepositMode) => void } {
  const config = useDepositModeConfig();
  const userChoice = userChoiceOf(choice.useValue());
  return { visible: config.userSelectable, mode: userChoice ?? config.defaultMode, setMode: choice.set };
}
