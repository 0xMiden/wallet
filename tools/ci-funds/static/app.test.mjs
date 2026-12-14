import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  accountTotalUsd,
  main,
  refreshLive,
  renderAccounts,
  renderRuns,
  runNetUsd,
  safeHttpsUrl,
  state
} from './app.js';

function createMockDocument() {
  class MockNode {
    constructor(tag, text = null) {
      this.tag = tag;
      this.attrs = {};
      this.children = [];
      this._text = text;
      this.disabled = false;
      this.selected = false;
      this.checked = false;
      this.value = '';
      this.dataset = {};
      this.listeners = new Map();
    }

    addEventListener(type, handler) {
      const list = this.listeners.get(type) ?? [];
      list.push(handler);
      this.listeners.set(type, list);
    }

    setAttribute(name, value) {
      this.attrs[name] = String(value);
    }

    append(...items) {
      for (const item of items) this.children.push(item);
    }

    replaceChildren(...items) {
      this.children = items;
    }

    set textContent(value) {
      this._text = String(value);
      this.children = [];
    }

    get textContent() {
      if (this._text !== null) return this._text;
      return this.children.map(child => child.textContent).join('');
    }
  }

  const elements = new Map([
    ['meta', new MockNode('div')],
    ['accounts', new MockNode('div')],
    ['show-empty', new MockNode('input')],
    ['workflow-filter', new MockNode('select')],
    ['totals', new MockNode('div')],
    ['refresh', new MockNode('button')]
  ]);
  const mainEl = new MockNode('main');
  const mainnetTab = new MockNode('button');
  mainnetTab.dataset.network = 'mainnet';
  const testnetTab = new MockNode('button');
  testnetTab.dataset.network = 'testnet';
  const tabs = [mainnetTab, testnetTab];
  const runsTbody = new MockNode('tbody');

  return {
    elements,
    mainEl,
    tabs,
    runsTbody,
    doc: {
      createElement: tag => new MockNode(tag),
      createTextNode: text => new MockNode('#text', text),
      getElementById: id => elements.get(id),
      querySelector: selector => {
        if (selector === '#runs tbody') return runsTbody;
        if (selector === 'main') return mainEl;
        return null;
      },
      querySelectorAll: selector => (selector === '.tabs button' ? tabs : [])
    }
  };
}

function findAll(root, predicate, acc = []) {
  if (predicate(root)) acc.push(root);
  for (const child of root.children ?? []) findAll(child, predicate, acc);
  return acc;
}

function withMockEnv(fn) {
  const prevDocument = global.document;
  const prevFetch = global.fetch;
  const mock = createMockDocument();
  global.document = mock.doc;
  return Promise.resolve()
    .then(() => fn(mock))
    .finally(() => {
      global.document = prevDocument;
      global.fetch = prevFetch;
      state.data = undefined;
      state.ethUsd = null;
      state.network = 'mainnet';
      state.showEmpty = false;
      state.workflow = '';
      state.live.clear();
    });
}

describe('ci-funds app.js', () => {
  it('shows dash instead of $0 for errored or unpriced accounts and omits Holds nothing on errors', async () => {
    await withMockEnv(mock => {
      state.network = 'mainnet';
      state.ethUsd = null;
      state.data = {
        schema: 'ci-funds-site/v1',
        generatedAt: '2026-12-11T10:00:00Z',
        chains: {
          mainnet: [{ chainId: 1, name: 'Ethereum', explorer: 'https://etherscan.io', rpc: 'https://rpc.example' }]
        },
        runs: [],
        inventory: {
          takenAt: '2026-12-11T10:00:00Z',
          accounts: [
            {
              source: 'errored-miden',
              env: 'E2E_ENV',
              network: 'mainnet',
              label: 'Errored account',
              kind: 'miden',
              address: null,
              explorer: null,
              workflows: [],
              balances: [],
              errors: ['RPC timeout']
            },
            {
              source: 'eth-unpriced',
              env: 'E2E_EVM',
              network: 'mainnet',
              label: 'ETH only while unpriced',
              kind: 'evm',
              address: '0x0000000000000000000000000000000000000001',
              explorer: null,
              workflows: [],
              balances: [
                {
                  chainId: 1,
                  chain: 'Ethereum',
                  symbol: 'ETH',
                  asset: 'native',
                  decimals: 18,
                  amount: '1000000000000000000',
                  usd: 'ETH'
                },
                {
                  chainId: 1,
                  chain: 'Ethereum',
                  symbol: 'USDC',
                  asset: '0xusdc',
                  decimals: 6,
                  amount: '0',
                  usd: 'stable'
                }
              ],
              errors: []
            },
            {
              source: 'clean-empty',
              env: 'E2E_CLEAN',
              network: 'mainnet',
              label: 'Clean empty vault',
              kind: 'miden',
              address: 'mm1qtest',
              explorer: null,
              workflows: [],
              balances: [],
              errors: []
            }
          ]
        }
      };

      renderAccounts();
      const cards = mock.elements.get('accounts').children;
      assert.equal(cards.length, 3);

      const totalText = card => findAll(card, n => n.attrs.class === 'total')[0]?.textContent;
      assert.equal(totalText(cards[0]), '–');
      assert.equal(cards[0].textContent.includes('Holds nothing.'), false);
      assert.equal(cards[0].textContent.includes('RPC timeout'), true);

      assert.equal(totalText(cards[1]), '–');

      assert.equal(totalText(cards[2]), '$0.00');
      assert.equal(cards[2].textContent.includes('Holds nothing.'), true);

      assert.equal(accountTotalUsd({ errors: [] }, [{ amount: '25000000', decimals: 6, usd: 'stable' }]), 25);
    });
  });

  it('keeps state.data.inventory immutable on refreshLive and reverts cleanly when refresh fails', async () => {
    await withMockEnv(async mock => {
      state.network = 'testnet';
      state.data = {
        schema: 'ci-funds-site/v1',
        generatedAt: '2026-12-11T10:00:00Z',
        chains: {
          testnet: [
            {
              chainId: 5042002,
              name: 'Arc Testnet',
              explorer: 'https://testnet.arcscan.app',
              rpc: 'https://arc.example'
            }
          ]
        },
        runs: [],
        inventory: {
          takenAt: '2026-12-11T10:00:00Z',
          accounts: [
            {
              source: 'arc-harness',
              env: 'USDCX_HARNESS_ARC_KEY',
              network: 'testnet',
              label: 'Harness key',
              kind: 'evm',
              address: '0x0000000000000000000000000000000000000001',
              explorer: null,
              workflows: [],
              balances: [
                {
                  chainId: 5042002,
                  chain: 'Arc Testnet',
                  symbol: 'USDC',
                  asset: '0xusdc',
                  decimals: 6,
                  amount: '10000000',
                  usd: 'stable'
                }
              ],
              errors: []
            }
          ]
        }
      };

      // Live refresh returns 50 USDC (0x2faf080 = 50000000 base units).
      global.fetch = async () =>
        new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x2faf080' }), { status: 200 });
      await refreshLive();

      assert.equal(state.data.inventory.accounts[0].balances[0].amount, '10000000');
      let cards = mock.elements.get('accounts').children;
      assert.equal(cards[0].textContent.includes('live'), true);
      assert.equal(cards[0].textContent.includes('$50.00'), true);

      // Next refresh fails: must drop live overlay and revert to snapshot 10 USDC, not stale live 50 USDC.
      global.fetch = async () => new Response('down', { status: 503 });
      await refreshLive();

      assert.equal(state.data.inventory.accounts[0].balances[0].amount, '10000000');
      cards = mock.elements.get('accounts').children;
      assert.equal(cards[0].textContent.includes('from snapshot'), true);
      assert.equal(cards[0].textContent.includes('$10.00'), true);
    });
  });

  it('rejects non-https URLs and enforces rel=noopener noreferrer on external links', async () => {
    const scriptUrl = `${'javascript'}:alert(1)`;
    await withMockEnv(mock => {
      assert.equal(safeHttpsUrl(scriptUrl), null);
      assert.equal(safeHttpsUrl('http://github.com/0xMiden/wallet'), null);
      assert.equal(safeHttpsUrl('https://github.com/0xMiden/wallet'), 'https://github.com/0xMiden/wallet');

      state.network = 'mainnet';
      state.data = {
        schema: 'ci-funds-site/v1',
        generatedAt: '2026-12-11T10:00:00Z',
        chains: {
          mainnet: [{ chainId: 1, name: 'Ethereum', explorer: 'https://etherscan.io', rpc: 'https://rpc.example' }]
        },
        inventory: {
          takenAt: '2026-12-11T10:00:00Z',
          accounts: [
            {
              source: 'bad-explorer',
              env: 'ENV_BAD',
              network: 'mainnet',
              label: 'Bad Explorer Miden',
              kind: 'miden',
              address: 'mm1bad',
              explorer: scriptUrl,
              workflows: [],
              balances: [
                {
                  chainId: null,
                  chain: 'Miden',
                  symbol: 'ETH',
                  asset: '0xeth',
                  decimals: 8,
                  amount: '100000000',
                  usd: null
                }
              ],
              errors: []
            },
            {
              source: 'good-evm',
              env: 'ENV_GOOD',
              network: 'mainnet',
              label: 'Good EVM',
              kind: 'evm',
              address: '0x0000000000000000000000000000000000000001',
              explorer: null,
              workflows: [],
              balances: [
                {
                  chainId: 1,
                  chain: 'Ethereum',
                  symbol: 'USDC',
                  asset: '0xusdc',
                  decimals: 6,
                  amount: '1000000',
                  usd: 'stable'
                }
              ],
              errors: []
            }
          ]
        },
        runs: [
          {
            key: '1/1/unsafe',
            workflow: 'E2E USDCx',
            job: 'job-a',
            jobLabel: null,
            runId: '1',
            runNumber: '1',
            url: scriptUrl,
            status: 'success',
            startedAt: '2026-12-11T09:00:00Z',
            endedAt: '2026-12-11T09:10:00Z',
            networks: ['mainnet'],
            changes: [],
            read: ['good-evm|1|0xusdc'],
            unread: []
          },
          {
            key: '2/1/safe',
            workflow: 'E2E USDCx',
            job: 'job-b',
            jobLabel: null,
            runId: '2',
            runNumber: '2',
            url: 'https://github.com/0xMiden/wallet/actions/runs/2',
            status: 'success',
            startedAt: '2026-12-11T09:20:00Z',
            endedAt: '2026-12-11T09:30:00Z',
            networks: ['mainnet'],
            changes: [],
            read: ['good-evm|1|0xusdc'],
            unread: []
          }
        ]
      };

      renderAccounts();
      const cards = mock.elements.get('accounts').children;
      assert.equal(findAll(cards[0], n => n.tag === 'a').length, 0);
      assert.equal(cards[0].textContent.includes('Miden'), true);
      const evmLinks = findAll(cards[1], n => n.tag === 'a');
      assert.equal(evmLinks.length, 1);
      assert.equal(evmLinks[0].attrs.href, 'https://etherscan.io/address/0x0000000000000000000000000000000000000001');
      assert.equal(evmLinks[0].attrs.rel, 'noopener noreferrer');

      renderRuns();
      const rows = mock.runsTbody.children;
      assert.equal(rows.length, 2);
      assert.equal(findAll(rows[0], n => n.tag === 'a').length, 0);
      assert.equal(rows[0].textContent.includes('E2E USDCx #1'), true);
      const safeRunLinks = findAll(rows[1], n => n.tag === 'a');
      assert.equal(safeRunLinks.length, 1);
      assert.equal(safeRunLinks[0].attrs.href, 'https://github.com/0xMiden/wallet/actions/runs/2');
      assert.equal(safeRunLinks[0].attrs.rel, 'noopener noreferrer');
    });
  });

  it('renders and binds controls as soon as data.json resolves without waiting for Coinbase ETH price', async () => {
    await withMockEnv(async mock => {
      let resolveEth;
      const ethPending = new Promise(resolve => {
        resolveEth = resolve;
      });
      const siteData = {
        schema: 'ci-funds-site/v1',
        generatedAt: '2026-12-11T10:00:00Z',
        chains: { mainnet: [] },
        runs: [],
        inventory: {
          takenAt: '2026-12-11T10:00:00Z',
          accounts: [
            {
              source: 'eth-only',
              env: 'ENV_ETH',
              network: 'mainnet',
              label: 'ETH treasury',
              kind: 'evm',
              address: null,
              explorer: null,
              workflows: [],
              balances: [
                {
                  chainId: 1,
                  chain: 'Ethereum',
                  symbol: 'ETH',
                  asset: 'native',
                  decimals: 18,
                  amount: '1000000000000000000',
                  usd: 'ETH'
                }
              ],
              errors: []
            }
          ]
        }
      };
      global.fetch = url => {
        if (url === 'data.json') {
          return Promise.resolve({ ok: true, json: async () => siteData });
        }
        return ethPending;
      };

      const outcome = await Promise.race([
        main().then(() => 'rendered'),
        new Promise(resolve => setTimeout(() => resolve('blocked'), 50))
      ]);
      assert.equal(outcome, 'rendered');
      assert.equal(mock.elements.get('meta').textContent.includes('ETH price unavailable'), true);
      assert.equal(mock.elements.get('accounts').textContent.includes('ETH treasury'), true);
      assert.equal(mock.elements.get('show-empty').listeners.has('change'), true);
      assert.equal(mock.elements.get('workflow-filter').listeners.has('change'), true);
      assert.equal(mock.elements.get('refresh').listeners.has('click'), true);
      assert.equal(
        mock.tabs.every(tab => tab.listeners.has('click')),
        true
      );

      resolveEth({
        ok: true,
        json: async () => ({ data: { amount: '3000.00' } })
      });
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(mock.elements.get('meta').textContent.includes('ETH $3,000.00 (Coinbase spot)'), true);
      assert.equal(mock.elements.get('accounts').textContent.includes('$3,000.00'), true);
    });
  });

  it('keeps the missing-data banner intact when data.json returns 404 before Coinbase resolves', async () => {
    await withMockEnv(async mock => {
      let resolveEth;
      const ethPending = new Promise(resolve => {
        resolveEth = resolve;
      });
      global.fetch = url => {
        if (url === 'data.json') return Promise.resolve({ ok: false, status: 404 });
        return ethPending;
      };

      const outcome = await Promise.race([
        main().then(() => 'done'),
        new Promise(resolve => setTimeout(() => resolve('blocked'), 50))
      ]);
      assert.equal(outcome, 'done');
      assert.equal(mock.mainEl.textContent, 'The CI funds data is not published yet.');

      resolveEth({
        ok: true,
        json: async () => ({ data: { amount: '3000.00' } })
      });
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(mock.mainEl.textContent, 'The CI funds data is not published yet.');
    });
  });

  it('returns null instead of a USDC-only subtotal when ethUsd is null and non-zero ETH is present', async () => {
    await withMockEnv(mock => {
      state.network = 'mainnet';
      state.ethUsd = null;
      const mixedBalances = [
        {
          chainId: 1,
          chain: 'Ethereum',
          symbol: 'USDC',
          asset: '0xusdc',
          decimals: 6,
          amount: '25000000',
          usd: 'stable'
        },
        {
          chainId: 1,
          chain: 'Ethereum',
          symbol: 'ETH',
          asset: 'native',
          decimals: 18,
          amount: '1000000000000000000',
          usd: 'ETH'
        }
      ];
      assert.equal(accountTotalUsd({ errors: [] }, mixedBalances), null);
      assert.equal(accountTotalUsd({ errors: [] }, [mixedBalances[0], { ...mixedBalances[1], amount: '0' }]), 25);

      const mixedRun = {
        key: '10/1/job',
        workflow: 'E2E Mainnet Nightly',
        job: 'mainnet-nightly',
        jobLabel: null,
        runId: '10',
        runNumber: '10',
        url: 'https://github.com/0xMiden/wallet/actions/runs/10',
        status: 'success',
        startedAt: '2026-12-11T09:00:00Z',
        endedAt: '2026-12-11T09:30:00Z',
        networks: ['mainnet'],
        changes: [
          {
            network: 'mainnet',
            chain: 'Ethereum',
            label: 'Mainnet EVM',
            symbol: 'USDC',
            decimals: 6,
            delta: '-5000000',
            usd: 'stable'
          },
          {
            network: 'mainnet',
            chain: 'Ethereum',
            label: 'Mainnet EVM',
            symbol: 'ETH',
            decimals: 18,
            delta: '-1000000000000000',
            usd: 'ETH'
          }
        ],
        read: [],
        unread: []
      };
      assert.equal(runNetUsd(mixedRun), null);

      state.data = {
        schema: 'ci-funds-site/v1',
        generatedAt: '2026-12-11T10:00:00Z',
        chains: {
          mainnet: [{ chainId: 1, name: 'Ethereum', explorer: 'https://etherscan.io', rpc: 'https://rpc.example' }]
        },
        inventory: {
          takenAt: '2026-12-11T10:00:00Z',
          accounts: [
            {
              source: 'mixed-eth-usdc',
              env: 'E2E_MAINNET_EVM_KEY',
              network: 'mainnet',
              label: 'Mixed ETH + USDC',
              kind: 'evm',
              address: '0x0000000000000000000000000000000000000001',
              explorer: null,
              workflows: [],
              balances: mixedBalances,
              errors: []
            }
          ]
        },
        runs: [mixedRun]
      };
      renderAccounts();
      renderRuns();
      const cardTotal = findAll(mock.elements.get('accounts').children[0], n => n.attrs.class === 'total')[0]
        ?.textContent;
      assert.equal(cardTotal, '\u2013');
      assert.equal(mock.runsTbody.children[0].children.at(-1).textContent, '\u2013');
      assert.equal(mock.elements.get('totals').children.length, 2);

      state.ethUsd = 3000;
      assert.equal(accountTotalUsd({ errors: [] }, mixedBalances), 3025);
      assert.equal(runNetUsd(mixedRun), -8);
    });
  });

  it('returns null instead of an understated subtotal when a non-zero stable asset has null decimals', async () => {
    await withMockEnv(mock => {
      state.network = 'mainnet';
      state.ethUsd = 3000;
      const mixedBalances = [
        {
          chainId: 1,
          chain: 'Ethereum',
          symbol: 'USDC',
          asset: '0xusdc',
          decimals: null,
          amount: '5000000',
          usd: 'stable'
        },
        {
          chainId: 1,
          chain: 'Ethereum',
          symbol: 'ETH',
          asset: 'native',
          decimals: 18,
          amount: '1000000000000000000',
          usd: 'ETH'
        }
      ];
      assert.equal(accountTotalUsd({ errors: [] }, mixedBalances), null);
      assert.equal(accountTotalUsd({ errors: [] }, [{ ...mixedBalances[0], amount: '0' }, mixedBalances[1]]), 3000);

      const mixedRun = {
        key: '11/1/job',
        workflow: 'E2E Mainnet Nightly',
        job: 'mainnet-nightly',
        jobLabel: null,
        runId: '11',
        runNumber: '11',
        url: 'https://github.com/0xMiden/wallet/actions/runs/11',
        status: 'success',
        startedAt: '2026-12-11T09:00:00Z',
        endedAt: '2026-12-11T09:30:00Z',
        networks: ['mainnet'],
        changes: [
          {
            network: 'mainnet',
            chain: 'Ethereum',
            label: 'Mainnet EVM',
            symbol: 'USDC',
            decimals: null,
            delta: '-5000000',
            usd: 'stable'
          },
          {
            network: 'mainnet',
            chain: 'Ethereum',
            label: 'Mainnet EVM',
            symbol: 'ETH',
            decimals: 18,
            delta: '-1000000000000000',
            usd: 'ETH'
          }
        ],
        read: [],
        unread: []
      };
      assert.equal(runNetUsd(mixedRun), null);

      state.data = {
        schema: 'ci-funds-site/v1',
        generatedAt: '2026-12-11T10:00:00Z',
        chains: {
          mainnet: [{ chainId: 1, name: 'Ethereum', explorer: 'https://etherscan.io', rpc: 'https://rpc.example' }]
        },
        inventory: {
          takenAt: '2026-12-11T10:00:00Z',
          accounts: [
            {
              source: 'mixed-eth-unscaled-stable',
              env: 'E2E_MAINNET_EVM_KEY',
              network: 'mainnet',
              label: 'Mixed ETH + Unscaled USDC',
              kind: 'evm',
              address: '0x0000000000000000000000000000000000000001',
              explorer: null,
              workflows: [],
              balances: mixedBalances,
              errors: []
            }
          ]
        },
        runs: [mixedRun]
      };
      renderAccounts();
      renderRuns();
      const cardTotal = findAll(mock.elements.get('accounts').children[0], n => n.attrs.class === 'total')[0]
        ?.textContent;
      assert.equal(cardTotal, '\u2013');
      assert.equal(mock.runsTbody.children[0].children.at(-1).textContent, '\u2013');
    });
  });
});
