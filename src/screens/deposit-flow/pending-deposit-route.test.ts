import {
  isDepositScreenPath,
  nearIntentsDepositPath,
  pendingDepositPath,
  retryDepositFieldsOf,
  retryDepositPath
} from './pending-deposit-route';

jest.mock('screens/send-flow/bridge-networks', () => ({ getBridgeNetworkByChainId: () => undefined }));
jest.mock('lib/remote-config/values', () => ({ selectRelayChain: () => null }));

describe('pending deposit route', () => {
  it('opens the deposit screen on a pending deposit, with the id encoded', () => {
    expect(pendingDepositPath('a/b c')).toBe('/bridge/deposit?pending=a%2Fb%20c');
  });

  it('opens the deposit screen on the form of a retry, and reads the form back', () => {
    const path = retryDepositPath({ tokenKind: 'CIRCLE_USDC', tokenId: '', amount: '11.397875' });
    expect(path).toBe('/bridge/deposit?tokenKind=CIRCLE_USDC&tokenId=&amount=11.397875&retry=1');
    expect(retryDepositFieldsOf(path.slice(path.indexOf('?')))).toMatchObject({
      tokenKind: 'CIRCLE_USDC',
      tokenId: '',
      amount: '11.397875'
    });
  });

  it.each(['', '?pending=dep-1', '?amount=5'])('reads no retry from "%s"', search => {
    expect(retryDepositFieldsOf(search)).toBeUndefined();
  });

  it('opens the deposit page of a NEAR Intents row, with the id encoded', () => {
    expect(nearIntentsDepositPath('a/b c')).toBe('/receive/near-intents/a%2Fb%20c');
  });

  it.each([
    ['/bridge/deposit', true],
    ['/bridge/deposit/step', true],
    ['/bridge/depositx', false],
    ['/', false]
  ])('tells whether %s is the deposit screen', (pathname, expected) => {
    expect(isDepositScreenPath(pathname)).toBe(expected);
  });
});
