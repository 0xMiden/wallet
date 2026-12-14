import React from 'react';

import { fireEvent, render, screen } from '@testing-library/react';

import SettingToggle from './SettingToggle';

// `app/atoms/ToggleSwitch` pulls in the analytics barrel (SDK-backed) plus the
// native haptics plugin. SettingToggle is a pure presentational wrapper, so we
// swap the child for a plain checkbox that echoes the props SettingToggle
// forwards — letting us assert `checked`, `name`, `onChange` and `testID`
// without touching native/SDK code. (Sibling tests mock child deps the same
// way, e.g. stubbing `lib/woozie`'s Link.)
jest.mock('app/atoms/ToggleSwitch', () => ({
  __esModule: true,
  default: ({
    checked,
    onChange,
    name,
    id,
    testID
  }: {
    checked: boolean;
    onChange: (evt: React.ChangeEvent<HTMLInputElement>) => void;
    name: string;
    id?: string;
    testID: string;
  }) => <input type="checkbox" id={id} data-testid={testID} data-name={name} checked={checked} onChange={onChange} />
}));

const baseProps = {
  checked: false,
  onChange: jest.fn(),
  name: 'toggle-name',
  testID: 'toggle-test-id',
  title: 'Toggle title'
};

describe('SettingToggle', () => {
  it('renders the title text', () => {
    render(<SettingToggle {...baseProps} />);

    expect(screen.getByText('Toggle title')).toBeInTheDocument();
  });

  it('renders a label whose `htmlFor` matches the `name` prop', () => {
    const { container } = render(<SettingToggle {...baseProps} />);

    const label = container.querySelector('label')!;
    expect(label).toHaveAttribute('for', 'toggle-name');
  });

  it('forwards `checked`, `name` and `testID` to the ToggleSwitch child', () => {
    render(<SettingToggle {...baseProps} checked name="my-name" testID="my-test-id" />);

    const toggle = screen.getByTestId('my-test-id') as HTMLInputElement;
    expect(toggle).toBeChecked();
    expect(toggle).toHaveAttribute('data-name', 'my-name');
  });

  it('reflects `checked={false}` on the ToggleSwitch child', () => {
    render(<SettingToggle {...baseProps} checked={false} />);

    expect(screen.getByTestId('toggle-test-id')).not.toBeChecked();
  });

  it('forwards the `onChange` handler to the ToggleSwitch child', () => {
    const onChange = jest.fn();
    render(<SettingToggle {...baseProps} onChange={onChange} />);

    fireEvent.click(screen.getByTestId('toggle-test-id'));

    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('is a ListRow labelling its switch, so tapping the title flips it', () => {
    const onChange = jest.fn();
    render(<SettingToggle {...baseProps} onChange={onChange} />);

    const row = screen.getByText('Toggle title').closest('label')!;
    // The shared row: 16px bold ink title, 56px without a subtitle.
    expect(screen.getByText('Toggle title')).toHaveAttribute('data-slot', 'title');
    expect(row).toHaveClass('min-h-14');
    expect(screen.getByTestId('toggle-test-id')).toHaveAttribute('id', 'toggle-name');
    fireEvent.click(screen.getByText('Toggle title'));
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('places info beside the truncated title without nesting it inside label or data-slot="title" or flipping the switch', () => {
    const onChange = jest.fn();
    const onInfoClick = jest.fn();
    const { container } = render(
      <SettingToggle
        {...baseProps}
        onChange={onChange}
        info={
          <button
            type="button"
            aria-label="More info about Toggle title"
            onClick={onInfoClick}
            data-testid="toggle-info"
          >
            Info
          </button>
        }
      />
    );

    const label = container.querySelector('label');
    const title = screen.getByText('Toggle title');
    const info = screen.getByTestId('toggle-info');
    expect(label).not.toBeNull();
    expect(label).not.toContainElement(info);
    expect(screen.getByRole('checkbox', { name: 'Toggle title' })).toBeInTheDocument();
    expect(title).toHaveAttribute('data-slot', 'title');
    expect(title).toHaveClass('truncate');
    expect(title).not.toContainElement(info);

    fireEvent.click(info);
    expect(onInfoClick).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
  });
});
