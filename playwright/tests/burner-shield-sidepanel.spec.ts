import type { BrowserContext, Page } from '@playwright/test';
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  maxUint256,
  parseAbi,
  parseUnits,
  type Address,
  type Hex
} from 'viem';

import { batchDigest } from '../../src/lib/evm-relay/batch';
import { completeSeedImportOnboarding } from '../e2e/helpers/dapp-confirm';
import { buildEvmShieldDappHtml } from '../fixtures/evm-shield-dapp';
import { expect, test } from '../fixtures/extension';
import { createDualPaneDemoRecorder } from '../fixtures/shield-demo-recorder';

const MULTICALL3_ADDRESS: Address = '0xca11bde05977b3631167028862be2a173976ca11';

const DAPP_ORIGIN = 'https://shield-dapp-fixture.invalid';
const PUBLISHED_BRIDGE_CONFIG_URL = 'https://raw.githubusercontent.com/0xMiden/wallet-config/main';
const REMOTE_CONFIG_URLS = Array.from(
  new Set(
    [PUBLISHED_BRIDGE_CONFIG_URL, process.env.MIDEN_REMOTE_CONFIG_URL?.trim()]
      .filter((value): value is string => Boolean(value))
      .map(value => value.replace(/\/+$/, ''))
  )
);
const RELAY_BASE_URL = 'https://shield-relay-e2e.invalid';
const EXECUTOR: Address = '0x00000000000000000000000000000000000000e1';
const FEE_RECIPIENT: Address = '0x00000000000000000000000000000000000000fe';
const CALIBUR: Address = '0x000000009b1d0af20d8c6d0a44e162d11f9b8f00';
const SALT: Hex = `0x${'5a'.repeat(12)}${CALIBUR.slice(2)}`;
const BASE_USDC: Address = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const BASE_WETH: Address = '0x4200000000000000000000000000000000000006';
const SPENDER: Address = '0x2222222222222222222222222222222222222222';
const SWAP_ROUTER: Address = '0x3333333333333333333333333333333333333333';

const UNLIMITED_APPROVE_CALLDATA = encodeFunctionData({
  abi: erc20Abi,
  functionName: 'approve',
  args: [SPENDER, maxUint256]
});

const BATCH_APPROVE_CALLDATA = encodeFunctionData({
  abi: erc20Abi,
  functionName: 'approve',
  args: [SPENDER, parseUnits('50', 6)]
});

const BATCH_SWAP_CALLDATA = encodeFunctionData({
  abi: parseAbi(['function swapExactTokensForEth(uint256 amountIn)']),
  functionName: 'swapExactTokensForEth',
  args: [parseUnits('50', 6)]
});

const MULTICALL3_AGGREGATE_ABI = parseAbi([
  'function getEthBalance(address addr) view returns (uint256 balance)',
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])'
]);

const FIXTURE_DAPP_HTML = buildEvmShieldDappHtml({
  baseUsdc: BASE_USDC,
  swapRouter: SWAP_ROUTER,
  unlimitedApproveCalldata: UNLIMITED_APPROVE_CALLDATA,
  batchApproveCalldata: BATCH_APPROVE_CALLDATA,
  batchSwapCalldata: BATCH_SWAP_CALLDATA
});

const BRIDGE_DOC = {
  network: 'testnet',
  version: 9999,
  'bridge-providers': { epoch: {}, agglayer: {}, usdcx: {} },
  supportedEvmChains: {
    base: { chainId: 8453, bridges: {} },
    arbitrum: { chainId: 42161, bridges: {} }
  },
  features: { earn: false, nearIntents: false, relayDeposit: true, burnerShield: true },
  mainnetCountdown: { enabled: false },
  swap: {},
  relay: {
    baseUrl: RELAY_BASE_URL,
    executor: EXECUTOR,
    calibur: {
      address: CALIBUR,
      runtimeHash: `0x${'ab'.repeat(32)}` as Hex,
      domainName: 'Calibur',
      domainVersion: '1.0.0'
    },
    maxFee: { l1: '0.5', l2: '0.5' },
    feeRecipient: FEE_RECIPIENT
  }
};

function hasHostSuffix(hostname: string, suffix: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === suffix || lower.endsWith(`.${suffix}`);
}

function decodeMulticallAddress(callData: Hex): { fn: 'getEthBalance' | 'balanceOf' | 'other'; addr: string } {
  const selector = callData.slice(0, 10).toLowerCase();
  if (selector === '0x4d2301cc') {
    const decoded = decodeFunctionData({ abi: MULTICALL3_AGGREGATE_ABI, data: callData });
    return { fn: 'getEthBalance', addr: String(decoded.args?.[0] ?? '').toLowerCase() };
  }
  if (selector === '0x70a08231') {
    const decoded = decodeFunctionData({ abi: erc20Abi, data: callData });
    return { fn: 'balanceOf', addr: String(decoded.args?.[0] ?? '').toLowerCase() };
  }
  return { fn: 'other', addr: '' };
}

async function installBridgeConfigRoute(
  extensionContext: BrowserContext,
  docForNetwork: (network: string) => Record<string, unknown>
): Promise<void> {
  // Match only /<network>.json so loopback /v1/eligibility requests are never intercepted.
  for (const baseUrl of REMOTE_CONFIG_URLS) {
    await extensionContext.route(`${baseUrl}/*.json`, async route => {
      const reqUrl = new URL(route.request().url());
      const file = reqUrl.pathname.split('/').pop()?.replace('.json', '') || 'testnet';
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' },
        body: JSON.stringify(docForNetwork(file))
      });
    });
  }
}

async function clearStoredBridgeConfig(extensionContext: BrowserContext): Promise<void> {
  const worker =
    extensionContext.serviceWorkers()[0] ?? (await extensionContext.waitForEvent('serviceworker', { timeout: 30_000 }));
  await worker.evaluate(async () => {
    const all = await chrome.storage.local.get(null);
    const keys = Object.keys(all).filter(key => key.startsWith('bridge_config_'));
    if (keys.length > 0) await chrome.storage.local.remove(keys);
  });
}

async function waitForDerivedBridgeConfigVersion(setupPage: Page, expectedVersion: number): Promise<void> {
  await expect
    .poll(
      () =>
        setupPage.evaluate(async () => {
          const all = await chrome.storage.local.get(null);
          const versions: number[] = [];
          for (const [key, value] of Object.entries(all)) {
            if (
              key.startsWith('bridge_config_derived_v2:') &&
              typeof value === 'object' &&
              value !== null &&
              'version' in value &&
              typeof (value as { version?: unknown }).version === 'number'
            ) {
              versions.push((value as { version: number }).version);
            }
          }
          return versions;
        }),
      { timeout: 15_000 }
    )
    .toContain(expectedVersion);
}

test.describe('Browser Burner Shield Side Panel E2E', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'MV3 Side Panel requires Chromium');
  test.use({ extensionHeadless: true });

  test('switches Private -> Public Zone, keeps window.ethereum unclobbered, executes EIP-5792 batch + 1-Tap Clamp + One-Shot rotation + Recovery scan', async ({
    extensionContext,
    extensionId
  }) => {
    test.setTimeout(180_000);

    await installBridgeConfigRoute(extensionContext, network => ({ ...BRIDGE_DOC, network }));
    await clearStoredBridgeConfig(extensionContext);

    const fullpageUrl = `chrome-extension://${extensionId}/fullpage.html`;
    const setupPage = await extensionContext.newPage();
    await completeSeedImportOnboarding(setupPage, fullpageUrl);
    await waitForDerivedBridgeConfigVersion(setupPage, BRIDGE_DOC.version);

    const batchPendingTxHash: Hex = `0x${'1a'.repeat(32)}`;
    const batchSettledTxHash: Hex = `0x${'cc'.repeat(32)}`;
    const swapPendingTxHash: Hex = `0x${'aa'.repeat(32)}`;
    const swapSettledTxHash: Hex = `0x${'bb'.repeat(32)}`;

    let epoch0BurnerAddr: string | null = null;
    let submittedClampedApproveAmount: bigint | null = null;
    let submittedBatchCallCount = 0;
    const jobStates = new Map<string, { polls: number; pending: Hex; settled: Hex }>();

    await extensionContext.route(`${RELAY_BASE_URL}/**`, async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/v1/account') {
        const addr = (url.searchParams.get('address') ?? '0x1111111111111111111111111111111111111111').toLowerCase();
        return route.fulfill({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            chainId: Number(url.searchParams.get('chainId') ?? 8453),
            address: addr,
            mode: 'sponsor',
            executor: EXECUTOR,
            feeRecipient: null,
            needsAuthorization: false,
            authorizationNonce: 0,
            salt: SALT,
            sequence: '2',
            feeTokens: [],
            allowedTargets: null,
            balances: [],
            relayerFunded: true
          })
        });
      }
      if (url.pathname === '/v1/simulate') {
        const body = route.request().postDataJSON?.() ?? {};
        const calls = Array.isArray(body.calls) ? body.calls : [];
        if (calls.length >= 2) {
          return route.fulfill({
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              ok: true,
              gasEstimate: '215000',
              limitedSimulation: false,
              assetChanges: [
                { token: BASE_USDC, amount: '50000000', direction: 'out', tokenType: 'erc20' },
                { token: BASE_WETH, amount: '15000000000000000', direction: 'in', tokenType: 'erc20' }
              ],
              approvalChanges: [
                { token: BASE_USDC, spender: SPENDER, amount: '50000000', unlimited: false, standard: 'erc20' }
              ]
            })
          });
        }
        return route.fulfill({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ok: true,
            gasEstimate: '170000',
            limitedSimulation: false,
            assetChanges: [
              { token: BASE_USDC, amount: '125000000', direction: 'out', tokenType: 'erc20' },
              { token: BASE_WETH, amount: '38000000000000000', direction: 'in', tokenType: 'erc20' }
            ],
            approvalChanges: [
              { token: BASE_USDC, spender: SPENDER, amount: maxUint256.toString(), unlimited: true, standard: 'erc20' }
            ]
          })
        });
      }
      if (url.pathname === '/v1/relay' && route.request().method() === 'POST') {
        const body = route.request().postDataJSON();
        const isBatch = Array.isArray(body.calls) && body.calls.length === 2;
        if (isBatch) {
          submittedBatchCallCount = body.calls.length;
        } else {
          const firstCall = body.calls?.[0];
          if (firstCall?.data) {
            const decoded = decodeFunctionData({ abi: erc20Abi, data: firstCall.data });
            if (decoded.functionName === 'approve') {
              submittedClampedApproveAmount = decoded.args[1];
            }
          }
        }
        const id = batchDigest(
          BRIDGE_DOC.relay.calibur,
          {
            chainId: body.chainId,
            evmAddress: body.evmAddress,
            executor: EXECUTOR,
            batchNonce: BigInt(body.batchNonce),
            salt: body.salt,
            deadline: BigInt(body.deadline)
          },
          body.calls.map((c: { to: Address; value: string; data: Hex }) => ({
            to: c.to,
            value: BigInt(c.value),
            data: c.data
          }))
        );
        const hashes = isBatch
          ? { pending: batchPendingTxHash, settled: batchSettledTxHash }
          : { pending: swapPendingTxHash, settled: swapSettledTxHash };
        jobStates.set(id.toLowerCase(), { polls: 0, ...hashes });
        return route.fulfill({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id, state: 'pending', txHash: hashes.pending })
        });
      }
      if (url.pathname.startsWith('/v1/relay/')) {
        const jobId = url.pathname.split('/').pop() ?? '';
        const entry = jobStates.get(jobId.toLowerCase());
        const polls = entry ? entry.polls + 1 : 1;
        if (entry) entry.polls = polls;
        return route.fulfill({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            id: jobId,
            state: polls >= 1 ? 'succeeded' : 'pending',
            txHash: entry?.settled ?? swapSettledTxHash
          })
        });
      }
      return route.fulfill({ status: 404, body: '{}' });
    });

    await extensionContext.route(
      url =>
        hasHostSuffix(url.hostname, 'walletconnect.org') ||
        hasHostSuffix(url.hostname, 'base.org') ||
        hasHostSuffix(url.hostname, 'arbitrum.io') ||
        hasHostSuffix(url.hostname, 'llamarpc.com') ||
        hasHostSuffix(url.hostname, 'merkle.io'),
      async route => {
        const post = route.request().postDataJSON?.() || {};
        const parsedReqUrl = new URL(route.request().url());
        const isBaseChain =
          parsedReqUrl.searchParams.get('chainId') === 'eip155:8453' ||
          hasHostSuffix(parsedReqUrl.hostname, 'base.org');
        let result = '0x0';
        const callTarget = String(post.params?.[0]?.to ?? '').toLowerCase();
        const callData = post.params?.[0]?.data;

        if (post.method === 'eth_call' && callTarget === MULTICALL3_ADDRESS) {
          let encodedRows: Array<{ success: boolean; returnData: Hex }> = [];
          try {
            const decoded = decodeFunctionData({ abi: MULTICALL3_AGGREGATE_ABI, data: callData });
            const subCalls = Array.isArray(decoded.args?.[0]) ? decoded.args[0] : [];
            const isSmallSingleRead = subCalls.length <= 6;
            encodedRows = subCalls.map(sub => {
              const info = decodeMulticallAddress(sub.callData);
              if (info.fn === 'getEthBalance' && isSmallSingleRead && epoch0BurnerAddr === null && info.addr) {
                epoch0BurnerAddr = info.addr;
              }
              const matchesEpoch0 = epoch0BurnerAddr !== null && info.addr === epoch0BurnerAddr;
              if (info.fn === 'getEthBalance' && matchesEpoch0 && isBaseChain) {
                return {
                  success: true,
                  returnData: encodeAbiParameters([{ type: 'uint256' }], [8_200_000_000_000_000n])
                };
              }
              if (
                info.fn === 'balanceOf' &&
                matchesEpoch0 &&
                isBaseChain &&
                String(sub.target).toLowerCase() === BASE_USDC
              ) {
                return {
                  success: true,
                  returnData: encodeAbiParameters([{ type: 'uint256' }], [142_500_000n])
                };
              }
              return {
                success: true,
                returnData: encodeAbiParameters([{ type: 'uint256' }], [0n])
              };
            });
          } catch {
            encodedRows = [];
          }
          result = encodeAbiParameters(
            [
              {
                type: 'tuple[]',
                components: [
                  { type: 'bool', name: 'success' },
                  { type: 'bytes', name: 'returnData' }
                ]
              }
            ],
            [encodedRows]
          );
        } else if (post.method === 'eth_call' && typeof callData === 'string') {
          const sig = callData.slice(0, 10).toLowerCase();
          if (sig === '0x313ce567') {
            const decimals = callTarget === BASE_WETH ? 18 : 6;
            result = encodeAbiParameters([{ type: 'uint8' }], [decimals]);
          } else if (sig === '0x95d89b41') {
            const sym = callTarget === BASE_WETH ? 'WETH' : 'USDC';
            result = encodeAbiParameters([{ type: 'string' }], [sym]);
          }
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ jsonrpc: '2.0', id: post.id ?? 1, result })
        });
      }
    );

    // Open sidepanel.html inside a dedicated popup window so Side Panel clicks
    // never fire tabs.onActivated to replace the active Ethereum dApp tab.
    const sidePanelUrl = `chrome-extension://${extensionId}/sidepanel.html`;
    const sidePanelPopupPromise = extensionContext.waitForEvent('page', {
      predicate: p => p.url().includes('sidepanel.html'),
      timeout: 30_000
    });
    await setupPage.evaluate(async url => {
      await (chrome.windows.create as (opts: Record<string, unknown>) => Promise<unknown>)({
        url,
        type: 'popup',
        width: 390,
        height: 760,
        focused: false
      });
    }, sidePanelUrl);
    const sidePanelPage: Page = await sidePanelPopupPromise;
    await sidePanelPage.waitForLoadState('domcontentloaded');
    await setupPage.close();

    // Serve interactive HTTPS Ethereum EIP-6963 dApp fixture.
    await extensionContext.route(`${DAPP_ORIGIN}/**`, async route => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: FIXTURE_DAPP_HTML
      });
    });

    const dappPage = await extensionContext.newPage();
    await dappPage.goto(`${DAPP_ORIGIN}/`, { waitUntil: 'domcontentloaded' });
    await dappPage.bringToFront();

    const recorder = createDualPaneDemoRecorder(dappPage, sidePanelPage);

    try {
      await recorder.prepare();
      // Beat 1: Private Zone default, unclobbered window.ethereum, and EIP-6963 discovery.
      await expect(dappPage.locator('#eth-clobber-check')).toHaveText('undefined');
      await expect(dappPage.locator('#provider-rdns')).toHaveText('io.miden.bread.shield', { timeout: 15_000 });
      await expect(dappPage.locator('#provider-name')).toHaveText('Bread (Burner Shield)');

      const bar = sidePanelPage.getByTestId('sidepanel-shield-bar');
      await bar.waitFor({ state: 'visible', timeout: 30_000 });
      await expect(bar).toHaveAttribute('data-zone', 'private', { timeout: 15_000 });
      await expect(sidePanelPage.getByTestId('shield-active-host')).toHaveText('shield-dapp-fixture.invalid');
      await recorder.capture('Private Zone & EIP-6963 discovery', 2.4);

      // Beat 2: $0 Instant Connect -> Public Zone with live $142.50 · 0.0082 ETH balance.
      await sidePanelPage.getByTestId('shield-bar-connect-btn').click();
      await expect(bar).toHaveAttribute('data-zone', 'public', { timeout: 15_000 });
      await expect(sidePanelPage.getByTestId('shield-burner-address')).toContainText('0x');
      await expect(sidePanelPage.getByTestId('shield-burner-balance')).toContainText('$142.50', { timeout: 15_000 });
      await expect(sidePanelPage.getByTestId('shield-burner-balance')).toContainText('0.0082 ETH');

      await dappPage.locator('#btn-query-accounts').click();
      await expect(dappPage.locator('#shield-account')).toContainText('0x', { timeout: 10_000 });
      await expect(dappPage.locator('#shield-chain')).toHaveText('0x2105', { timeout: 10_000 });
      const connectedRaw = (await dappPage.locator('#shield-account').textContent()) ?? '[]';
      const connectedAccounts = JSON.parse(connectedRaw) as string[];
      expect(connectedAccounts).toHaveLength(1);
      epoch0BurnerAddr = connectedAccounts[0]!.toLowerCase();
      await recorder.capture('Public Zone connected with live burner balance', 2.6);

      // Beat 3: Live Chain Switch (Base -> Arbitrum -> Base) broadcasts chainChanged into dApp.
      await sidePanelPage.getByTestId('shield-chain-select').selectOption('42161');
      await expect(dappPage.locator('#shield-chain')).toHaveText('0xa4b1', { timeout: 15_000 });
      await recorder.capture('Live chain switch to Arbitrum One', 1.8);

      await sidePanelPage.getByTestId('shield-chain-select').selectOption('8453');
      await expect(dappPage.locator('#shield-chain')).toHaveText('0x2105', { timeout: 15_000 });
      await expect(sidePanelPage.getByTestId('shield-burner-balance')).toContainText('$142.50', { timeout: 15_000 });

      // Beat 4: Inline personal_sign SIWE confirmation inside Side Panel (never spawns confirm.html popup).
      const confirmSheet = sidePanelPage.getByTestId('shield-confirm-sheet');
      let unexpectedConfirmPopup = false;
      const seenFramePages: Array<{ page: Page; listener: (frame: { url(): string }) => void }> = [];
      const checkConfirmUrl = (url: string) => {
        if (url.includes('confirm.html')) unexpectedConfirmPopup = true;
      };
      const onNewPage = (p: Page) => {
        checkConfirmUrl(p.url());
        const onFrameNav = (frame: { url(): string }) => checkConfirmUrl(frame.url());
        p.on('framenavigated', onFrameNav);
        seenFramePages.push({ page: p, listener: onFrameNav });
      };
      extensionContext.pages().forEach(p => checkConfirmUrl(p.url()));
      extensionContext.on('page', onNewPage);

      try {
        await dappPage.locator('#btn-personal-sign').click();
        await confirmSheet.waitFor({ state: 'visible', timeout: 15_000 });
        await recorder.capture('Inline SIWE personal_sign request in Side Panel', 2.0);

        await sidePanelPage.getByTestId('shield-confirm-approve').click();
        await expect(dappPage.locator('#shield-sign-result')).toHaveText(/^0x[0-9a-fA-F]{130}$/, { timeout: 15_000 });
        extensionContext.pages().forEach(p => checkConfirmUrl(p.url()));
        expect(unexpectedConfirmPopup).toBe(false);
        await recorder.capture('SIWE signature returned to dApp with zero popups', 1.6);
      } finally {
        extensionContext.off('page', onNewPage);
        for (const { page, listener } of seenFramePages) {
          page.off('framenavigated', listener);
        }
      }

      // Beat 5: Uncapped Fund Drawer inside Side Panel.
      await sidePanelPage.getByTestId('shield-bar-fund-btn').click();
      await sidePanelPage.getByTestId('shield-fund-drawer').waitFor({ state: 'visible', timeout: 10_000 });
      await recorder.capture('Uncapped Miden-to-Burner Fund Drawer', 2.2);
      await sidePanelPage.getByTestId('shield-fund-close').click();

      // Beat 6: EIP-5792 atomic batch (wallet_sendCalls + wallet_getCallsStatus).
      await dappPage.locator('#btn-send-batch').click();
      await confirmSheet.waitFor({ state: 'visible', timeout: 15_000 });
      await expect(sidePanelPage.getByTestId('shield-simulation-diff')).toContainText('-50.00');
      await expect(confirmSheet).toContainText('$0.50');
      await recorder.capture('EIP-5792 atomic 2-call batch simulation preview', 2.2);

      await sidePanelPage.getByTestId('shield-confirm-approve').click();
      await expect(dappPage.locator('#shield-batch-id')).toHaveText(/^0x[0-9a-fA-F]{64}$/, { timeout: 15_000 });
      await expect(dappPage.locator('#shield-batch-status')).toHaveText(`200:${batchSettledTxHash}`, {
        timeout: 20_000
      });
      expect(submittedBatchCallCount).toBe(2);
      await recorder.capture('EIP-5792 batch settled on Base', 1.8);

      // Beat 7: Switch to One-Shot mode, send unlimited approval, apply 1-Tap Clamp (125 USDC),
      // verify exact clamped calldata relayed, and assert automatic epoch-1 rotation.
      const initialBurnerText = await sidePanelPage.getByTestId('shield-burner-address').textContent();
      await sidePanelPage.getByTestId('shield-mode-oneshot').click();

      await dappPage.locator('#btn-send-approve').click();
      await confirmSheet.waitFor({ state: 'visible', timeout: 15_000 });
      await expect(sidePanelPage.getByTestId('shield-simulation-diff')).toContainText('-125.00');
      await expect(sidePanelPage.getByTestId('shield-simulation-diff')).toContainText('+0.038');
      await expect(confirmSheet).toContainText('$0.50');
      await sidePanelPage.getByTestId('shield-clamp-toggle-0').waitFor({ state: 'visible', timeout: 10_000 });
      await recorder.capture('Unlimited ERC-20 approval warning & 1-Tap Clamp guard', 2.2);

      await sidePanelPage.getByTestId('shield-clamp-toggle-0').click();
      await sidePanelPage.getByTestId('shield-clamp-input-0').fill('125');
      await recorder.capture('1-Tap Clamp scoped to exact 125 USDC spend', 1.6);

      await sidePanelPage.getByTestId('shield-confirm-approve').click();
      await expect(dappPage.locator('#shield-tx-result')).toHaveText(swapPendingTxHash, { timeout: 15_000 });
      expect(submittedClampedApproveAmount).toBe(parseUnits('125', 6));

      await expect(sidePanelPage.getByTestId('shield-burner-address')).not.toHaveText(initialBurnerText ?? '', {
        timeout: 20_000
      });
      await expect(dappPage.locator('#shield-account')).not.toHaveText(connectedRaw, { timeout: 15_000 });
      await recorder.capture('One-Shot burner auto-rotated cleanly to epoch 1', 2.4);

      // Beat 8: Burn & Sweep modal retires the rotated burner and returns active tab to Private Zone.
      await sidePanelPage.getByTestId('shield-bar-sweep-btn').click();
      await sidePanelPage.getByTestId('shield-burn-sweep-modal').waitFor({ state: 'visible', timeout: 10_000 });
      await recorder.capture('Burn & Sweep inventory & retire gate', 1.8);

      await sidePanelPage.getByTestId('shield-sweep-retire-btn').click();
      await expect(bar).toHaveAttribute('data-zone', 'private', { timeout: 15_000 });
      await expect(dappPage.locator('#shield-account')).toHaveText('[]', { timeout: 10_000 });
      await recorder.capture('Retired cleanly back to Private Zone', 2.0);

      // Beat 9: Settings -> Burner Shields deterministic seed-phrase recovery scan.
      await sidePanelPage.goto(`${sidePanelUrl}#/settings/burner-shields`, { waitUntil: 'domcontentloaded' });
      await sidePanelPage.getByTestId('retired-shields-page').waitFor({ state: 'visible', timeout: 20_000 });
      await expect(sidePanelPage.getByTestId('shield-burner-card').first()).toBeVisible({ timeout: 15_000 });

      await sidePanelPage.getByTestId('shield-recovery-scan-btn').click();
      await expect(sidePanelPage.getByTestId('shield-recovery-results')).toContainText('30', { timeout: 15_000 });
      await expect(sidePanelPage.getByTestId('shield-recovery-hit-0-0')).toContainText('$142.50 USDC', {
        timeout: 15_000
      });
      await recorder.capture('Deterministic seed recovery discovers funded epoch 0 slot', 2.6);

      await sidePanelPage.getByTestId('shield-recovery-scan-more-btn').click();
      await expect(sidePanelPage.getByTestId('shield-recovery-results')).toContainText('60', { timeout: 15_000 });
      await recorder.capture('Deterministic recovery extended across 60 derived slots', 2.2);

      await recorder.finish();
    } finally {
      recorder.cleanup();
    }
  });

  for (const flagCase of [
    { label: 'false', features: { earn: false, nearIntents: false, relayDeposit: true, burnerShield: false } },
    { label: 'omitted', features: { earn: false, nearIntents: false, relayDeposit: true } }
  ]) {
    test(`leaves zero Shield UI or provider trace when features.burnerShield is ${flagCase.label}`, async ({
      extensionContext,
      extensionId
    }) => {
      test.setTimeout(90_000);

      await installBridgeConfigRoute(extensionContext, network => ({
        ...BRIDGE_DOC,
        network,
        features: flagCase.features
      }));
      await clearStoredBridgeConfig(extensionContext);

      await extensionContext.route(`${DAPP_ORIGIN}/**`, async route => {
        await route.fulfill({
          status: 200,
          contentType: 'text/html',
          body: FIXTURE_DAPP_HTML
        });
      });

      const fullpageUrl = `chrome-extension://${extensionId}/fullpage.html`;
      const setupPage = await extensionContext.newPage();
      await completeSeedImportOnboarding(setupPage, fullpageUrl);
      await waitForDerivedBridgeConfigVersion(setupPage, BRIDGE_DOC.version);

      const sidePanelUrl = `chrome-extension://${extensionId}/sidepanel.html`;
      const sidePanelPopupPromise = extensionContext.waitForEvent('page', {
        predicate: p => p.url().includes('sidepanel.html'),
        timeout: 30_000
      });
      await setupPage.evaluate(async url => {
        await (chrome.windows.create as (opts: Record<string, unknown>) => Promise<unknown>)({
          url,
          type: 'popup',
          width: 390,
          height: 760,
          focused: false
        });
      }, sidePanelUrl);
      const sidePanelPage: Page = await sidePanelPopupPromise;
      await sidePanelPage.waitForLoadState('domcontentloaded');
      await setupPage.close();

      const dappPage = await extensionContext.newPage();
      await dappPage.goto(`${DAPP_ORIGIN}/`, { waitUntil: 'domcontentloaded' });
      await dappPage.waitForTimeout(1000);

      await expect(sidePanelPage.getByTestId('sidepanel-shield-bar')).toHaveCount(0);
      await expect(sidePanelPage.getByText(/Burner Shield|Public EVM/i)).toHaveCount(0);

      await sidePanelPage.goto(`${sidePanelUrl}#/settings/burner-shields`, { waitUntil: 'domcontentloaded' });
      await sidePanelPage.waitForTimeout(500);
      await expect(sidePanelPage.getByTestId('retired-shields-page')).toHaveCount(0);

      await expect(dappPage.locator('#eth-clobber-check')).toHaveText('undefined');
      await expect(dappPage.locator('#provider-rdns')).not.toHaveText('io.miden.bread.shield');
      const shieldDiscovery = await dappPage.evaluate(async () => {
        let announcedShield = false;
        const onAnnounce = (evt: Event) => {
          const detail = (evt as CustomEvent<{ info?: { rdns?: string } }>).detail;
          if (detail?.info?.rdns === 'io.miden.bread.shield') announcedShield = true;
        };
        window.addEventListener('eip6963:announceProvider', onAnnounce);
        window.dispatchEvent(new Event('eip6963:requestProvider'));
        await new Promise(resolve => setTimeout(resolve, 250));
        window.removeEventListener('eip6963:announceProvider', onAnnounce);
        return {
          announcedShield,
          hasShieldProvider: Boolean((window as unknown as { __shieldProvider?: unknown }).__shieldProvider)
        };
      });
      expect(shieldDiscovery).toEqual({ announcedShield: false, hasShieldProvider: false });
    });
  }
});
