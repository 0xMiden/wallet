import { getEpochSdk } from './sdk';
import { previewRelaySendQuote } from './send-preview';

const mockSendQuote = jest.fn();
jest.mock('./bridge', () => ({ getEVMToMidenSendQuote: (...args: unknown[]) => mockSendQuote(...args) }));
jest.mock('./sdk', () => ({ getEpochSdk: jest.fn() }));

const SOURCE = '0x00000000000000000000000000000000000000e5';
const PARAMS = {
  sourceChainId: 1,
  destinationChainId: 2,
  evmSourceAddress: SOURCE,
  evmTokenAddress: '0x00000000000000000000000000000000000000c1',
  midenRecipientId: 'mm1',
  midenFaucetId: '0xf',
  tokenInAmount: '5'
};

afterEach(() => jest.clearAllMocks());

describe('previewRelaySendQuote', () => {
  it('quotes with the relay SDK of the source and gives what arrives', async () => {
    const sdk = {};
    jest.mocked<() => Promise<unknown>>(getEpochSdk).mockResolvedValue(sdk);
    mockSendQuote.mockResolvedValue({ params: { minTokenOut: '42' } });

    await expect(previewRelaySendQuote(PARAMS)).resolves.toBe(42n);
    expect(getEpochSdk).toHaveBeenCalledWith({ chainId: 1, account: SOURCE });
    expect(mockSendQuote).toHaveBeenCalledWith(sdk, PARAMS, SOURCE);
  });

  it('refuses a source that is no address, and a chain with no relay SDK', async () => {
    await expect(previewRelaySendQuote({ ...PARAMS, evmSourceAddress: 'nope' })).rejects.toThrow('no source address');
    jest.mocked(getEpochSdk).mockResolvedValue(null);
    await expect(previewRelaySendQuote(PARAMS)).rejects.toThrow('does not serve');
    expect(mockSendQuote).not.toHaveBeenCalled();
  });
});
