import {
  SHIELD_EIP6963_INFO,
  SHIELD_EVENT_MESSAGE_TYPE,
  SHIELD_PAGE_MARKER,
  type ShieldPushEventEnvelope,
  isShieldPagePayload,
  isShieldPageRpcPayload,
  isShieldPushEventEnvelope,
  isShieldTabActivePayload
} from './bridge-types';

describe('shield bridge-types runtime guards', () => {
  it('freezes EIP-6963 provider metadata and constants', () => {
    expect(SHIELD_PAGE_MARKER).toBe(true);
    expect(SHIELD_EVENT_MESSAGE_TYPE).toBe('MIDEN_SHIELD_EVENT');
    expect(Object.isFrozen(SHIELD_EIP6963_INFO)).toBe(true);
    expect(SHIELD_EIP6963_INFO).toEqual({
      uuid: '4c4f6b29-5f8d-490b-98c6-16f61f84d692',
      name: 'Bread (Burner Shield)',
      rdns: 'io.miden.bread.shield'
    });
  });

  it('validates Shield page RPC and tab-active payloads cleanly', () => {
    const rpcPayload = { __shield: true, kind: 'rpc', method: 'eth_chainId', params: [] };
    const tabPayload = { __shield: true, kind: 'tab-active', title: 'Uniswap', visibilityState: 'visible' };

    expect(isShieldPagePayload(rpcPayload)).toBe(true);
    expect(isShieldPagePayload(tabPayload)).toBe(true);
    expect(isShieldPageRpcPayload(rpcPayload)).toBe(true);
    expect(isShieldPageRpcPayload(tabPayload)).toBe(false);
    expect(isShieldTabActivePayload(tabPayload)).toBe(true);
    expect(isShieldTabActivePayload(rpcPayload)).toBe(false);

    for (const invalid of [
      null,
      undefined,
      'rpc',
      42,
      [],
      {},
      { __shield: false, kind: 'rpc', method: 'eth_chainId' },
      { __shield: true, kind: 'other' }
    ]) {
      expect(isShieldPagePayload(invalid)).toBe(false);
      expect(isShieldPageRpcPayload(invalid)).toBe(false);
      expect(isShieldTabActivePayload(invalid)).toBe(false);
    }

    expect(isShieldPageRpcPayload({ __shield: true, kind: 'rpc' })).toBe(false);
    expect(isShieldPageRpcPayload({ __shield: true, kind: 'rpc', method: 123 })).toBe(false);
  });

  it('validates Shield push event envelopes and rejects unknown event names', () => {
    const validEvents: ShieldPushEventEnvelope['event'][] = [
      'accountsChanged',
      'chainChanged',
      'connect',
      'disconnect'
    ];
    for (const event of validEvents) {
      expect(isShieldPushEventEnvelope({ __shieldEvent: true, event, args: [] })).toBe(true);
    }

    for (const invalid of [
      null,
      'event',
      [],
      { __shieldEvent: false, event: 'accountsChanged', args: [] },
      { __shieldEvent: true, event: 'arbitraryEvent', args: [] },
      { __shieldEvent: true, event: 123, args: [] },
      { __shieldEvent: true, event: 'accountsChanged', args: 'not-array' }
    ]) {
      expect(isShieldPushEventEnvelope(invalid)).toBe(false);
    }
  });
});
