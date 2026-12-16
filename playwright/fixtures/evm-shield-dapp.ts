import type { Address, Hex } from 'viem';

export interface EvmShieldDappParams {
  baseUsdc: Address;
  baseWeth: Address;
  spender: Address;
  swapRouter: Address;
  unlimitedApproveCalldata: Hex;
  batchApproveCalldata: Hex;
  batchSwapCalldata: Hex;
}

/**
 * Interactive Ethereum EIP-6963 / EIP-1193 / EIP-5792 dApp HTML served inside
 * the Burner Shield Side Panel E2E suite. Preserves all semantic IDs probed by
 * Playwright assertions while presenting a realistic DeFi swap & wallet telemetry UI.
 */
export function buildEvmShieldDappHtml(params: EvmShieldDappParams): string {
  const inlineFavicon =
    'data:image/svg+xml;utf8,' +
    encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#4F46E5"/><stop offset="100%" stop-color="#06B6D4"/></linearGradient></defs><rect width="64" height="64" rx="16" fill="#0F172A"/><path d="M32 10L50 18V33C50 44.5 42.3 52.8 32 56C21.7 52.8 14 44.5 14 33V18L32 10Z" fill="url(#g)"/><path d="M25 33L30 38L40 27" stroke="#F8FAFC" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>'
    );

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Aegis Swap | Ethereum DeFi dApp</title>
  <link rel="icon" type="image/svg+xml" href="${inlineFavicon}" />
  <style>
    :root {
      color-scheme: dark;
      --bg: #080b16;
      --surface: #11172a;
      --surface-2: #17203a;
      --border: rgba(148, 163, 184, 0.18);
      --text: #f1f5f9;
      --muted: #94a3b8;
      --accent: #6366f1;
      --accent-soft: rgba(99, 102, 241, 0.16);
      --good: #10b981;
      --good-soft: rgba(16, 185, 129, 0.14);
      --warn: #f59e0b;
      --warn-soft: rgba(245, 158, 11, 0.15);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      background:
        radial-gradient(900px 420px at 15% -10%, rgba(99, 102, 241, 0.22), transparent 60%),
        radial-gradient(700px 380px at 90% 10%, rgba(6, 182, 212, 0.14), transparent 55%),
        var(--bg);
      color: var(--text);
      font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      padding: 18px 22px;
    }
    .shell {
      max-width: 860px;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 12px 16px;
      border-radius: 16px;
      background: rgba(17, 23, 42, 0.9);
      border: 1px solid var(--border);
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .brand-logo {
      width: 30px;
      height: 30px;
      border-radius: 9px;
    }
    .brand h1 {
      margin: 0;
      font-size: 16px;
      font-weight: 700;
      letter-spacing: -0.01em;
    }
    .brand .origin {
      font-size: 11px;
      color: var(--muted);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    .pills {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 10px;
      border-radius: 999px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      font-size: 11px;
      font-weight: 600;
    }
    .pill.good {
      background: var(--good-soft);
      border-color: rgba(16, 185, 129, 0.35);
      color: #6ee7b7;
    }
    .pill.accent {
      background: var(--accent-soft);
      border-color: rgba(99, 102, 241, 0.42);
      color: #c7d2fe;
    }
    .mono {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    .grid {
      display: grid;
      grid-template-columns: 1.05fr 0.95fr;
      gap: 14px;
    }
    .card {
      background: rgba(17, 23, 42, 0.92);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .card-title {
      font-size: 13px;
      font-weight: 700;
      letter-spacing: 0.01em;
      color: #e2e8f0;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .provider-box {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 10px 12px;
      border-radius: 12px;
      background: var(--surface-2);
      border: 1px solid rgba(99, 102, 241, 0.35);
    }
    .provider-meta {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
    }
    .provider-meta img {
      width: 28px;
      height: 28px;
      border-radius: 8px;
      background: #0b1020;
    }
    .provider-name {
      font-size: 13px;
      font-weight: 700;
      color: #eef2ff;
    }
    .provider-rdns {
      font-size: 11px;
      color: var(--muted);
    }
    .swap-pair {
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 12px;
      border-radius: 12px;
      background: rgba(8, 11, 22, 0.65);
      border: 1px solid var(--border);
    }
    .swap-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 13px;
    }
    .swap-row strong {
      font-size: 16px;
      font-variant-numeric: tabular-nums;
    }
    .actions {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
    }
    button {
      cursor: pointer;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--text);
      padding: 9px 11px;
      border-radius: 11px;
      font-size: 12px;
      font-weight: 600;
      text-align: left;
      transition: background 120ms ease, border-color 120ms ease;
    }
    button:hover {
      background: #1f2a4a;
      border-color: rgba(129, 140, 248, 0.55);
    }
    button.primary {
      background: linear-gradient(135deg, #4f46e5, #4338ca);
      border-color: rgba(129, 140, 248, 0.6);
      color: #ffffff;
    }
    button.warn {
      background: rgba(245, 158, 11, 0.14);
      border-color: rgba(245, 158, 11, 0.45);
      color: #fde68a;
    }
    button .sub {
      display: block;
      margin-top: 2px;
      font-size: 10px;
      font-weight: 500;
      opacity: 0.78;
    }
    .telemetry-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .kv {
      padding: 9px 11px;
      border-radius: 11px;
      background: rgba(8, 11, 22, 0.62);
      border: 1px solid var(--border);
    }
    .kv-label {
      font-size: 10px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
      margin-bottom: 3px;
    }
    .kv-val {
      font-size: 11.5px;
      color: #e2e8f0;
      word-break: break-all;
      line-height: 1.35;
    }
    .event-log {
      margin: 0;
      padding: 10px 11px;
      border-radius: 11px;
      background: #060913;
      border: 1px solid var(--border);
      height: 156px;
      overflow-y: auto;
      font-size: 11px;
      line-height: 1.45;
      color: #93c5fd;
    }
    .status-banner {
      padding: 8px 11px;
      border-radius: 10px;
      background: var(--accent-soft);
      border: 1px solid rgba(99, 102, 241, 0.35);
      font-size: 11.5px;
      color: #c7d2fe;
    }
  </style>
</head>
<body>
  <div class="shell">
    <header class="topbar">
      <div class="brand">
        <img class="brand-logo" src="${inlineFavicon}" alt="" />
        <div>
          <h1 id="title">Aegis Swap</h1>
          <div class="origin">https://shield-dapp-fixture.invalid</div>
        </div>
      </div>
      <div class="pills">
        <span class="pill good">
          <span>window.ethereum:</span>
          <span id="eth-clobber-check" class="mono">checking</span>
        </span>
        <span class="pill accent">
          <span id="shield-chain-name">Base</span>
          <span id="shield-chain" class="mono">0x2105</span>
        </span>
      </div>
    </header>

    <div class="grid">
      <section class="card">
        <div class="card-title">
          <span>EIP-6963 Wallet Discovery</span>
          <span class="pill" style="padding: 3px 8px; font-size: 10px;">Multi-Provider Standard</span>
        </div>

        <div class="provider-box">
          <div class="provider-meta">
            <img id="provider-icon" alt="" src="${inlineFavicon}" />
            <div>
              <div id="provider-name" class="provider-name">Discovering provider...</div>
              <div id="provider-rdns" class="provider-rdns mono">waiting</div>
            </div>
          </div>
          <button id="btn-connect-eip6963" type="button" class="primary" style="text-align: center; padding: 7px 12px;">
            Connect
          </button>
        </div>

        <div class="swap-pair">
          <div class="swap-row">
            <span style="color: var(--muted);">Pay (Base USDC)</span>
            <strong class="mono">125.00 USDC</strong>
          </div>
          <div class="swap-row">
            <span style="color: var(--muted);">Receive (Est. ETH)</span>
            <strong class="mono" style="color: #6ee7b7;">+0.038 ETH</strong>
          </div>
          <div class="swap-row" style="font-size: 11px; color: var(--muted);">
            <span>Gas &amp; Execution</span>
            <span>EIP-7702 Calibur Sponsor Relay ($0.50 cap)</span>
          </div>
        </div>

        <div class="actions">
          <button id="btn-query-accounts" type="button">
            Sync Account
            <span class="sub mono">eth_accounts + eth_chainId</span>
          </button>
          <button id="btn-personal-sign" type="button">
            Sign In (SIWE)
            <span class="sub mono">personal_sign</span>
          </button>
          <button id="btn-send-batch" type="button" class="primary">
            Batch Swap (2 Calls)
            <span class="sub mono">wallet_sendCalls (EIP-5792)</span>
          </button>
          <button id="btn-send-approve" type="button" class="warn">
            Unlimited Approve
            <span class="sub mono">eth_sendTransaction (maxUint256)</span>
          </button>
        </div>

        <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px;">
          <div id="dapp-status-banner" class="status-banner" style="flex: 1;">
            Ready. Public burner actions isolate your Miden vault.
          </div>
          <button id="btn-revoke-permissions" type="button" style="text-align: center;">
            Revoke
          </button>
        </div>
      </section>

      <section class="card">
        <div class="card-title">
          <span>Live EIP-1193 &amp; EIP-5792 Telemetry</span>
          <span class="mono" style="font-size: 10px; color: var(--muted);">io.miden.bread.shield</span>
        </div>

        <div class="telemetry-list">
          <div class="kv">
            <div class="kv-label">Connected Burner Account (eth_accounts)</div>
            <div id="shield-account" class="kv-val mono">[]</div>
          </div>
          <div class="kv">
            <div class="kv-label">SIWE Signature (personal_sign)</div>
            <div id="shield-sign-result" class="kv-val mono">none</div>
          </div>
          <div class="kv">
            <div class="kv-label">Atomic Batch (wallet_sendCalls / wallet_getCallsStatus)</div>
            <div class="kv-val mono">
              <div id="shield-batch-id">none</div>
              <div id="shield-batch-status" style="color: #6ee7b7;">idle</div>
            </div>
          </div>
          <div class="kv">
            <div class="kv-label">Swap / Approve Tx (eth_sendTransaction)</div>
            <div id="shield-tx-result" class="kv-val mono">none</div>
          </div>
        </div>

        <div>
          <div class="kv-label" style="margin-bottom: 4px;">Live Provider Event Log</div>
          <pre id="shield-event-log" class="event-log mono"></pre>
        </div>
      </section>
    </div>
  </div>

  <script>
    window.__ethBefore = typeof window.ethereum;
    document.getElementById('eth-clobber-check').textContent = String(window.__ethBefore);

    const CHAIN_NAMES = {
      '0x1': 'Ethereum',
      '0xa': 'Optimism',
      '0x89': 'Polygon',
      '0x2105': 'Base',
      '0xa4b1': 'Arbitrum'
    };

    const logEl = document.getElementById('shield-event-log');
    const statusEl = document.getElementById('dapp-status-banner');
    let currentChainHex = '0x2105';
    let shieldProvider = null;

    function appendLog(line) {
      const stamp = new Date().toISOString().slice(11, 19);
      logEl.textContent = (logEl.textContent ? logEl.textContent + '\\n' : '') + '[' + stamp + '] ' + line;
      logEl.scrollTop = logEl.scrollHeight;
    }

    function updateChainUi(cid) {
      const hex = String(cid || '0x2105').toLowerCase();
      currentChainHex = hex;
      document.getElementById('shield-chain').textContent = hex;
      document.getElementById('shield-chain-name').textContent = CHAIN_NAMES[hex] || ('Chain ' + hex);
    }

    function setAccountsUi(accs) {
      document.getElementById('shield-account').textContent = JSON.stringify(accs || []);
    }

    function captureAnnouncement(evt) {
      const detail = evt && evt.detail;
      if (!detail || !detail.info || detail.info.rdns !== 'io.miden.bread.shield') return;
      if (shieldProvider) return;
      shieldProvider = detail.provider;
      window.__shieldProvider = detail.provider;
      document.getElementById('provider-rdns').textContent = detail.info.rdns;
      document.getElementById('provider-name').textContent = detail.info.name;
      if (detail.info.icon) {
        document.getElementById('provider-icon').src = detail.info.icon;
      }
      appendLog('eip6963:announceProvider -> ' + detail.info.rdns);

      shieldProvider.on('accountsChanged', (accs) => {
        setAccountsUi(accs);
        appendLog('accountsChanged -> ' + JSON.stringify(accs || []));
        statusEl.textContent = accs && accs.length > 0
          ? 'Public Shield active: ' + accs[0].slice(0, 10) + '...' + accs[0].slice(-6)
          : 'Disconnected. Returned to Private Miden zone.';
      });
      shieldProvider.on('chainChanged', (cid) => {
        updateChainUi(cid);
        appendLog('chainChanged -> ' + String(cid) + ' (' + (CHAIN_NAMES[String(cid).toLowerCase()] || 'Unknown') + ')');
      });
    }

    window.addEventListener('eip6963:announceProvider', captureAnnouncement);
    window.dispatchEvent(new Event('eip6963:requestProvider'));

    document.getElementById('btn-connect-eip6963').addEventListener('click', async () => {
      if (!shieldProvider) return;
      statusEl.textContent = 'Requesting Burner Shield connection...';
      const accs = await shieldProvider.request({ method: 'eth_requestAccounts' });
      const cid = await shieldProvider.request({ method: 'eth_chainId' });
      setAccountsUi(accs);
      updateChainUi(cid);
      appendLog('eth_requestAccounts -> ' + JSON.stringify(accs || []));
    });

    document.getElementById('btn-query-accounts').addEventListener('click', async () => {
      if (!shieldProvider) return;
      const accs = await shieldProvider.request({ method: 'eth_accounts' });
      const cid = await shieldProvider.request({ method: 'eth_chainId' });
      setAccountsUi(accs);
      updateChainUi(cid);
      appendLog('eth_accounts -> ' + JSON.stringify(accs || []));
    });

    document.getElementById('btn-personal-sign').addEventListener('click', async () => {
      if (!shieldProvider) return;
      statusEl.textContent = 'Awaiting inline SIWE confirmation in Side Panel...';
      const accs = await shieldProvider.request({ method: 'eth_accounts' });
      const msg = 'Sign in to Aegis Swap\\nURI: https://shield-dapp-fixture.invalid\\nChain: ' + currentChainHex + '\\nNonce: 948271';
      const sig = await shieldProvider.request({
        method: 'personal_sign',
        params: [msg, accs[0]]
      });
      document.getElementById('shield-sign-result').textContent = String(sig);
      statusEl.textContent = 'SIWE signature received cleanly (no popup needed).';
      appendLog('personal_sign -> ' + String(sig).slice(0, 18) + '...');
    });

    document.getElementById('btn-send-batch').addEventListener('click', async () => {
      if (!shieldProvider) return;
      statusEl.textContent = 'Awaiting EIP-5792 atomic batch confirmation in Side Panel...';
      const accs = await shieldProvider.request({ method: 'eth_accounts' });
      const res = await shieldProvider.request({
        method: 'wallet_sendCalls',
        params: [{
          version: '2.0.0',
          from: accs[0],
          chainId: currentChainHex,
          calls: [
            { to: '${params.baseUsdc}', value: '0x0', data: '${params.batchApproveCalldata}' },
            { to: '${params.swapRouter}', value: '0x0', data: '${params.batchSwapCalldata}' }
          ]
        }]
      });
      const batchId = res && typeof res === 'object' ? res.id : String(res);
      document.getElementById('shield-batch-id').textContent = String(batchId);
      appendLog('wallet_sendCalls -> batch ' + String(batchId).slice(0, 14) + '...');

      for (let i = 0; i < 15; i += 1) {
        const st = await shieldProvider.request({
          method: 'wallet_getCallsStatus',
          params: [batchId]
        });
        if (st && st.status === 200 && Array.isArray(st.receipts) && st.receipts[0]) {
          const summary = st.status + ':' + st.receipts[0].transactionHash;
          document.getElementById('shield-batch-status').textContent = summary;
          statusEl.textContent = 'EIP-5792 atomic batch confirmed on Base!';
          appendLog('wallet_getCallsStatus -> ' + summary.slice(0, 22) + '...');
          break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    });

    document.getElementById('btn-send-approve').addEventListener('click', async () => {
      if (!shieldProvider) return;
      statusEl.textContent = 'Submitting unlimited approve (check 1-Tap Clamp in Side Panel)...';
      const txHash = await shieldProvider.request({
        method: 'eth_sendTransaction',
        params: [{ to: '${params.baseUsdc}', value: '0x0', data: '${params.unlimitedApproveCalldata}' }]
      });
      document.getElementById('shield-tx-result').textContent = String(txHash);
      statusEl.textContent = 'Transaction relayed with clamped exact allowance.';
      appendLog('eth_sendTransaction -> ' + String(txHash).slice(0, 18) + '...');
    });

    document.getElementById('btn-revoke-permissions').addEventListener('click', async () => {
      if (!shieldProvider) return;
      await shieldProvider.request({
        method: 'wallet_revokePermissions',
        params: [{ eth_accounts: {} }]
      });
      setAccountsUi([]);
      statusEl.textContent = 'Permissions revoked cleanly.';
      appendLog('wallet_revokePermissions -> []');
    });
  </script>
</body>
</html>`;
}
