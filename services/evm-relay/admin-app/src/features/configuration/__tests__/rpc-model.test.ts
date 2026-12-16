// The RPC endpoint rules: the URL and chain id checks, the cell, the reset view, the error texts and the toasts.
import { describe, expect, test } from '@jest/globals';

import { overviewBody } from '../../../lib/__fixtures__/overview';
import { readOverview, type RpcView } from '../../../lib/api';
import { ApiError } from '../../../lib/errors';
import {
  MAX_RPC_URL,
  RPC_OLD_TEXT,
  checkChainId,
  checkRpcUrl,
  redactSecret,
  rpcCellView,
  rpcChangeText,
  rpcDoneText,
  rpcErrorText,
  rpcOutcome,
  rpcRemoveView,
  rpcSheetTitle,
  rpcSupported,
  rpcWhatText
} from '../rpc-model';

const NOW = 1_800_000_000_000;

function rpcView(patch: Partial<RpcView> = {}): RpcView {
  return { host: 'base.example.org', source: 'deploy', hasDeploy: true, change: null, ...patch };
}

function overviewWithRpc(rpc: unknown) {
  const body = overviewBody();
  return readOverview({
    ...body,
    chains: body.chains.map(chain => ({ ...chain, ...(rpc === undefined ? {} : { rpc }) }))
  });
}

describe('checkRpcUrl', () => {
  test('takes a public https URL with a key in the path or the query', () => {
    expect(checkRpcUrl('https://base-mainnet.g.alchemy.com/v2/abcdef123456')).toBeNull();
    expect(checkRpcUrl('  https://rpc.example.org/?key=abc  ')).toBeNull();
  });

  test.each([
    ['', 'Enter the URL of the endpoint.'],
    ['   ', 'Enter the URL of the endpoint.'],
    ['rpc.example.org', 'Enter a full URL that starts with https://.'],
    ['http://rpc.example.org', 'The endpoint must use https.'],
    ['wss://rpc.example.org', 'The endpoint must use https.'],
    [
      'https://user:pass@rpc.example.org',
      'Remove the user name and the password from the URL. Put an API key in the path or the query.'
    ],
    [
      'https://user@rpc.example.org',
      'Remove the user name and the password from the URL. Put an API key in the path or the query.'
    ],
    ['https://127.0.0.1', 'Use a public host name, not an IP address or localhost.'],
    ['https://[::1]/', 'Use a public host name, not an IP address or localhost.'],
    ['https://localhost:8545', 'Use a public host name, not an IP address or localhost.'],
    ['https://node.localhost', 'Use a public host name, not an IP address or localhost.'],
    ['https://rpcnode', 'Use a public host name, not an IP address or localhost.']
  ])('refuses %j', (input, problem) => {
    expect(checkRpcUrl(input)).toBe(problem);
  });

  test('refuses a URL longer than the limit', () => {
    const base = 'https://rpc.example.org/';
    expect(checkRpcUrl(`${base}${'a'.repeat(MAX_RPC_URL - base.length)}`)).toBeNull();
    expect(checkRpcUrl(`${base}${'a'.repeat(MAX_RPC_URL - base.length + 1)}`)).toBe(
      `The URL is longer than ${MAX_RPC_URL} characters.`
    );
  });
});

describe('checkChainId', () => {
  test('takes a positive whole number that the relay does not serve', () => {
    expect(checkChainId(' 59144 ', [1, 8453])).toEqual({ chainId: 59144, error: null });
  });

  test.each([
    ['', 'Enter the chain ID.'],
    ['0', 'The chain ID must be a positive whole number.'],
    ['-1', 'The chain ID must be a positive whole number.'],
    ['1.5', 'The chain ID must be a positive whole number.'],
    ['0x2105', 'The chain ID must be a positive whole number.'],
    ['1e3', 'The chain ID must be a positive whole number.'],
    ['01', 'The chain ID must be a positive whole number.'],
    ['99999999999999999999', 'The chain ID must be a positive whole number.'],
    ['8453', 'The relay serves chain 8453 already. Edit the endpoint on its row.']
  ])('refuses %j', (input, error) => {
    expect(checkChainId(input, [1, 8453])).toEqual({ chainId: null, error });
  });
});

describe('the cell and the source', () => {
  test('a chain of an old Worker has no endpoint view', () => {
    const overview = overviewWithRpc(undefined);
    const base = overview.chains[1];
    if (base === undefined) throw new Error('no chain');
    expect(rpcCellView(base, NOW)).toEqual({ kind: 'old', text: RPC_OLD_TEXT });
    expect(rpcSupported(overview.chains)).toBe(false);
    expect(rpcSupported([])).toBe(true);
  });

  test('a deploy endpoint shows its host and the deploy badge', () => {
    const overview = overviewWithRpc(rpcView());
    const base = overview.chains[1];
    if (base === undefined) throw new Error('no chain');
    expect(rpcSupported(overview.chains)).toBe(true);
    expect(rpcCellView(base, NOW)).toEqual({
      kind: 'ok',
      host: 'base.example.org',
      source: 'Deploy config',
      setHere: false,
      detail: null,
      editLabel: 'Edit the RPC endpoint of Base'
    });
  });

  test('an endpoint set here names who set it and when', () => {
    const rpc = rpcView({ source: 'dashboard', change: { by: 'ops@miden.team', at: NOW - 4 * 60_000 } });
    const overview = overviewWithRpc(rpc);
    const base = overview.chains[1];
    if (base === undefined) throw new Error('no chain');
    const view = rpcCellView(base, NOW);
    expect(view).toMatchObject({ kind: 'ok', source: 'Set here', setHere: true });
    expect(view.kind === 'ok' ? view.detail : null).toMatch(/^ops@miden\.team, /);
    expect(rpcChangeText(rpc, NOW)).toMatch(/^Set by ops@miden\.team, /);
    expect(rpcChangeText(rpcView(), NOW)).toBeNull();
    expect(rpcChangeText(rpcView({ source: 'dashboard' }), NOW)).toBe('Set here');
  });
});

describe('rpcRemoveView', () => {
  test('a deploy endpoint has nothing to reset', () => {
    expect(rpcRemoveView(null, 'Base')).toBeNull();
    expect(rpcRemoveView(rpcView(), 'Base')).toBeNull();
  });

  test('an endpoint set here over a deploy endpoint resets', () => {
    expect(rpcRemoveView(rpcView({ source: 'dashboard' }), 'Base')).toMatchObject({
      kind: 'reset',
      label: 'Reset to deploy endpoint',
      confirmLabel: 'Reset'
    });
  });

  test('an endpoint set here with no deploy endpoint removes the chain', () => {
    const view = rpcRemoveView(rpcView({ source: 'dashboard', hasDeploy: false }), 'Linea');
    expect(view).toMatchObject({ kind: 'remove', label: 'Remove chain', confirmLabel: 'Remove Linea' });
    expect(view?.points).toContain(
      'The Worker stops serving Linea. Deposits on it are not possible until an endpoint is set again.'
    );
  });
});

describe('the sentences', () => {
  test('the title and the effect', () => {
    expect(rpcSheetTitle(null)).toBe('Add a chain');
    expect(rpcSheetTitle('Base')).toBe('RPC endpoint of Base');
    expect(rpcWhatText(8453)).toBe(
      'The Worker checks that the endpoint answers for chain 8453. Relays, quotes and balances of this chain then use it.'
    );
    expect(rpcWhatText(null)).toContain('for the chain.');
  });

  test('the outcome and its toast', () => {
    const rpc = rpcView({ host: 'rpc.example.org', source: 'dashboard' });
    expect(rpcOutcome(false, 'https://rpc.example.org/k', rpc)).toBe('set');
    expect(rpcOutcome(true, 'https://rpc.example.org/k', rpc)).toBe('added');
    expect(rpcOutcome(false, null, rpcView())).toBe('reset');
    expect(rpcOutcome(false, null, null)).toBe('removed');
    expect(rpcDoneText('set', 'Base', 8453, rpc)).toBe('The endpoint of Base is rpc.example.org.');
    expect(rpcDoneText('reset', 'Base', 8453, rpcView())).toBe('Base uses its deploy endpoint again.');
    expect(rpcDoneText('added', 'chain 59144', 59144, rpc)).toBe('The relay serves chain 59144 now.');
    expect(rpcDoneText('removed', 'Linea', 59144, null)).toBe('The relay no longer serves Linea.');
  });
});

describe('rpcErrorText', () => {
  const api = (status: number, code: string, message = '') => new ApiError({ kind: 'api', status, code, message });

  test('a refusal of the Worker shows as it is', () => {
    expect(rpcErrorText(api(400, 'invalid_request', 'The endpoint answers for chain 1, not 8453.'))).toBe(
      'The endpoint answers for chain 1, not 8453.'
    );
  });

  test('the codes of the endpoint write', () => {
    expect(rpcErrorText(api(502, 'rpc_unavailable'))).toBe('The endpoint did not answer. Check the URL and try again.');
    expect(rpcErrorText(api(409, 'busy'))).toBe('The chain has pending relays. Wait until they end, then try again.');
    expect(rpcErrorText(api(404, 'not_found'))).toBe(RPC_OLD_TEXT);
  });

  test('a lost answer says that the endpoint can have changed', () => {
    const lost = new ApiError({ kind: 'network' });
    expect(rpcErrorText(lost)).toMatch(/cannot tell if the change was saved/);
  });
});

describe('redactSecret', () => {
  test('removes every copy of the URL', () => {
    const url = 'https://rpc.example.org/v2/secret-key';
    expect(redactSecret(`Could not reach ${url} (${url})`, url)).toBe('Could not reach the endpoint (the endpoint)');
  });

  test('a short value is not a secret to remove', () => {
    expect(redactSecret('Bad URL abc', 'abc')).toBe('Bad URL abc');
  });
});
