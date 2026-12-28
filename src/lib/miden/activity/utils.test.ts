import { compareAccountIds } from './utils';
import { sameWalletAccountId } from '../sdk/helpers';

jest.mock('../sdk/helpers', () => ({
  sameWalletAccountId: jest.fn()
}));

describe('compareAccountIds', () => {
  const sameWalletAccountIdMock = jest.mocked(sameWalletAccountId);

  beforeEach(() => {
    sameWalletAccountIdMock.mockReset();
  });

  it('returns false without delegating when either id is empty or nullish', () => {
    expect(compareAccountIds('', 'acc1')).toBe(false);
    expect(compareAccountIds('acc1', '')).toBe(false);
    expect(compareAccountIds('', '')).toBe(false);
    expect(compareAccountIds(null as unknown as string, 'acc1')).toBe(false);
    expect(compareAccountIds(undefined as unknown as string, 'acc1')).toBe(false);
    expect(compareAccountIds('acc1', null as unknown as string)).toBe(false);
    expect(compareAccountIds('acc1', undefined as unknown as string)).toBe(false);
    expect(sameWalletAccountIdMock).not.toHaveBeenCalled();
  });

  it('delegates non-empty arguments in order and returns the helper result', () => {
    sameWalletAccountIdMock.mockReturnValueOnce(true).mockReturnValueOnce(false);

    expect(compareAccountIds('0x817edea77acc5d71616e493afecea3', 'mtst1azqhah480tx96utpdeyn4lkw5v5fsdmw_qr7')).toBe(
      true
    );
    expect(compareAccountIds('acc1_tag', 'acc2_tag')).toBe(false);

    expect(sameWalletAccountIdMock).toHaveBeenNthCalledWith(
      1,
      '0x817edea77acc5d71616e493afecea3',
      'mtst1azqhah480tx96utpdeyn4lkw5v5fsdmw_qr7'
    );
    expect(sameWalletAccountIdMock).toHaveBeenNthCalledWith(2, 'acc1_tag', 'acc2_tag');
  });
});
