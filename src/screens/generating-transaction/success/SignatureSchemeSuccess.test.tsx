import React from 'react';

import { render } from '@testing-library/react';

import type { ITransaction } from 'lib/miden/db/types';

import { SignatureSchemeSuccess } from './SignatureSchemeSuccess';

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('./TransactionSuccessLayout', () => ({
  TransactionSuccessLayout: ({ hero }: { hero?: React.ReactNode }) => <div>{hero}</div>
}));

describe('SignatureSchemeSuccess', () => {
  it('sets intrinsic pixel dimensions on ecdsa and falcon illustrations', () => {
    const ecdsaTx = { extraInputs: { targetScheme: 'ecdsa' } } as unknown as ITransaction;
    const falconTx = { extraInputs: { targetScheme: 'falcon' } } as unknown as ITransaction;

    const { container, rerender } = render(
      <SignatureSchemeSuccess transaction={ecdsaTx} onDoneClick={jest.fn()} onViewExplorer={jest.fn()} />
    );
    expect(container.querySelector('img')).toHaveAttribute('width', '900');
    expect(container.querySelector('img')).toHaveAttribute('height', '892');

    rerender(<SignatureSchemeSuccess transaction={falconTx} onDoneClick={jest.fn()} onViewExplorer={jest.fn()} />);
    expect(container.querySelector('img')).toHaveAttribute('width', '609');
    expect(container.querySelector('img')).toHaveAttribute('height', '640');
  });
});
