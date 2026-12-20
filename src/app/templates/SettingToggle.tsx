import React, { FC } from 'react';

import { ListRow } from 'components/ui/ListRow';
import { Toggle } from 'components/ui/Toggle';

interface SettingToggleProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  name: string;
  testID: string;
  title: string;
  /** An `InfoHint` beside the title, for what the setting does. */
  info?: React.ReactNode;
}

/**
 * A setting that is a switch: a `ListRow` titled with the setting, the switch trailing, and the
 * whole row its label, so a tap anywhere on it flips the switch. Goes in a `ListGroup`; what the
 * setting does goes behind the `info` (i) beside the title.
 *
 * The switch is the design system's Radix `Toggle` (`role="switch"`, `aria-checked`), the one every
 * other toggle in the app uses; `data-testid` is the setting's `testID`.
 */
const SettingToggle: FC<SettingToggleProps> = ({ checked, onChange, name, testID, title, info }) => (
  <ListRow
    title={title}
    titleInfo={info}
    htmlFor={name}
    trailing={<Toggle id={name} checked={checked} onCheckedChange={onChange} data-testid={testID} />}
  />
);

export default SettingToggle;
