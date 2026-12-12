import React, { FC } from 'react';

import ToggleSwitch from 'app/atoms/ToggleSwitch';
import { ListRow } from 'components/ui/ListRow';

interface SettingToggleProps {
  checked: boolean;
  onChange: (evt: React.ChangeEvent<HTMLInputElement>) => void;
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
 * The switch is still `ToggleSwitch` (a real checkbox, so `data-testid` and `checked` are what the
 * E2E helpers read) until the design system's Radix `Toggle` lands.
 */
const SettingToggle: FC<SettingToggleProps> = ({ checked, onChange, name, testID, title, info }) => (
  <ListRow
    title={
      info ? (
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate">{title}</span>
          {info}
        </span>
      ) : (
        title
      )
    }
    htmlFor={name}
    trailing={<ToggleSwitch id={name} checked={checked} onChange={onChange} name={name} testID={testID} />}
  />
);

export default SettingToggle;
