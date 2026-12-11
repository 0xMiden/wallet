import { expect, test } from '../fixtures/two-wallets';
import { toBaseUnits, waitForPendingNoteTotal, waitForVaultBalance, waitForVaultDebit } from '../helpers/balance-truth';

const TOKEN = 'TST';
const TOKEN_DECIMALS = 8;
const MINT_BASE_UNITS = 100_000_000_000n;
const PACKET_HUMAN_AMOUNT = '100';
const PACKET_BASE_UNITS = toBaseUnits(PACKET_HUMAN_AMOUNT, TOKEN_DECIMALS);
const SLOT_COUNT = 2;
const PER_SLOT_BASE_UNITS = PACKET_BASE_UNITS / BigInt(SLOT_COUNT);

test.describe('Bread Links / Red Packets Live Network E2E', () => {
  test.describe.configure({ mode: 'serial' });

  test('Wallet A creates a 2-slot Group Red Packet, inspects Share channels, Wallet B claims locally & blocks double-claim', async ({
    walletA,
    walletB,
    midenCli,
    steps
  }) => {
    let addressA = '';
    let shareUrl = '';
    let vaultABeforeCreate = 0n;

    await steps.step('create_wallets', async () => {
      const a = await walletA.createNewWallet();
      await walletB.createNewWallet();
      addressA = a.address;

      for (const p of [...walletA.page.context().pages(), ...walletB.page.context().pages()]) {
        if (p.url() === 'about:blank') {
          await p.close().catch(() => {});
        }
      }
    });

    await steps.step('fund_wallet_a', async () => {
      await midenCli.init();
      const faucetId = await midenCli.createFaucet();
      await midenCli.mint(faucetId, addressA, MINT_BASE_UNITS, 'public');
      await midenCli.sync();
      await waitForPendingNoteTotal(walletA.page, TOKEN, MINT_BASE_UNITS, {
        timeoutMs: 120_000,
        decimals: TOKEN_DECIMALS
      });
      await walletA.claimAllNotes(120_000);
      await waitForVaultBalance(walletA.page, TOKEN, MINT_BASE_UNITS, {
        timeoutMs: 120_000,
        decimals: TOKEN_DECIMALS
      });
      vaultABeforeCreate = MINT_BASE_UNITS;
    });

    await steps.step('create_red_packet_and_verify_share_sheet', async () => {
      await walletA.page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
      await walletA.page.setViewportSize({ width: 1280, height: 720 });

      const homeStrip = walletA.page.getByTestId('red-packets-home-strip');
      await expect(homeStrip).toBeVisible({ timeout: 20_000 });
      await homeStrip.click();

      await expect(walletA.page.getByTestId('red-packets-screen')).toBeVisible({ timeout: 15_000 });
      await walletA.page.getByTestId('create-red-packet-btn').click();
      await expect(walletA.page.getByTestId('create-red-packet-screen')).toBeVisible({ timeout: 15_000 });

      const tokenSelect = walletA.page.getByTestId('red-packet-token-select');
      const tstOption = tokenSelect.locator('option', { hasText: TOKEN }).first();
      const tstValue = await tstOption.getAttribute('value');
      expect(tstValue).toBeTruthy();
      await tokenSelect.selectOption(tstValue!);

      await walletA.page.getByTestId('red-packet-amount-input').fill(PACKET_HUMAN_AMOUNT);
      await walletA.page.getByTestId('red-packet-slots-input').fill(String(SLOT_COUNT));
      await walletA.page.getByTestId('red-packet-mode-group').click();
      await walletA.page.getByTestId('red-packet-split-equal').click();
      await walletA.page.getByTestId('red-packet-memo-input').fill('Bread Link E2E');
      await walletA.page.getByTestId('create-red-packet-submit').click();

      // Verify Share Sheet channels (Telegram, WhatsApp, Signal, Copy, QR) and zero Discord
      await expect(walletA.page.getByTestId('share-channel-copy')).toBeVisible({ timeout: 60_000 });
      await expect(walletA.page.getByTestId('share-channel-telegram')).toBeVisible();
      await expect(walletA.page.getByTestId('share-channel-whatsapp')).toBeVisible();
      await expect(walletA.page.getByTestId('share-channel-signal')).toBeVisible();
      await expect(walletA.page.getByTestId('share-channel-qr')).toBeVisible();
      expect(await walletA.page.getByTestId('share-channel-discord').count()).toBe(0);
      expect(await walletA.page.getByText(/discord/i).count()).toBe(0);

      await walletA.page.getByTestId('share-channel-qr').click();
      await expect(walletA.page.getByTestId('share-qr-panel')).toBeVisible();

      await walletA.page.getByTestId('share-channel-copy').click();
      await expect(walletA.page.getByTestId('share-feedback')).toBeVisible();
      shareUrl = await walletA.page.evaluate(() => navigator.clipboard.readText());
      expect(/^https:\/\/bread\.miden\.xyz\/claim#v=1&p=[A-Za-z0-9_-]+$/.test(shareUrl)).toBe(true);

      await walletA.page.evaluate(() => {
        Object.defineProperty(navigator, 'share', { configurable: true, value: undefined });
      });
      const context = walletA.page.context();
      const initialTabCount = context.pages().length;
      let messengerRequests = 0;
      await context.route(/^https?:\/\/(?:t\.me|(?:[a-z]+\.)?whatsapp\.com|wa\.me)\//, route => {
        messengerRequests++;
        return route.abort();
      });

      for (const channel of ['telegram', 'whatsapp']) {
        await walletA.page.evaluate(() => navigator.clipboard.writeText(''));
        await walletA.page.getByTestId(`share-channel-${channel}`).click();
        await expect(walletA.page.getByTestId('share-feedback')).toBeVisible();
        await expect
          .poll(async () => {
            const copiedMessage = await walletA.page.evaluate(() => navigator.clipboard.readText());
            return copiedMessage.includes(shareUrl) && copiedMessage.includes('Bread Link E2E');
          })
          .toBe(true);
        expect(messengerRequests).toBe(0);
        expect(context.pages().length).toBe(initialTabCount);
      }

      // Wait for Wallet A's local proof & submission to debit sender vault
      await waitForVaultDebit(walletA.page, TOKEN, vaultABeforeCreate, PACKET_BASE_UNITS, {
        timeoutMs: 240_000,
        decimals: TOKEN_DECIMALS
      });
    });

    await steps.step('wallet_b_claims_locally_and_blocks_double_claim', async () => {
      await walletB.page.setViewportSize({ width: 1280, height: 720 });
      const homeStripB = walletB.page.getByTestId('red-packets-home-strip');
      await expect(homeStripB).toBeVisible({ timeout: 20_000 });
      await homeStripB.click();

      await expect(walletB.page.getByTestId('red-packets-screen')).toBeVisible({ timeout: 15_000 });
      await walletB.page.getByTestId('claim-red-packet-btn').click();
      await expect(walletB.page.getByTestId('claim-red-packet-screen')).toBeVisible({ timeout: 15_000 });

      const claimInput = walletB.page.getByTestId('claim-link-input');
      await claimInput.fill(shareUrl);
      const preview = walletB.page.getByTestId('claim-envelope-preview');
      await expect(preview).toBeVisible();
      await expect(preview).toContainText('Bread Link E2E');
      expect(await walletB.page.getByText(/discord/i).count()).toBe(0);

      // The sender's vault debit can appear before the recipient's RPC indexes the notes.
      const retryNotice = walletB.page.getByTestId('claim-status-banner').filter({ hasText: 'Try again' });
      const partialPreview = preview.getByText(`${SLOT_COUNT - 1} of ${SLOT_COUNT} left`, { exact: true });
      await expect(async () => {
        if ((await retryNotice.isVisible()) || (await partialPreview.isVisible())) {
          await claimInput.fill('');
          await preview.waitFor({ state: 'hidden' });
          await claimInput.fill(shareUrl);
        }
        await expect(preview.getByText(`${SLOT_COUNT} of ${SLOT_COUNT} left`, { exact: true })).toBeVisible({
          timeout: 6_000
        });
      }).toPass({ timeout: 60_000, intervals: [1_000, 2_000, 5_000] });

      await walletB.page.getByTestId('claim-red-packet-submit').click();
      await expect(walletB.page.getByTestId('claim-red-packet-success')).toBeVisible({ timeout: 30_000 });

      await waitForVaultBalance(walletB.page, TOKEN, PER_SLOT_BASE_UNITS, {
        timeoutMs: 240_000,
        decimals: TOKEN_DECIMALS
      });

      // Double-claim attempt by the same recipient must fail cleanly with already-claimed protection
      await walletB.page.getByTestId('claim-red-packet-success').getByRole('button').click();
      await expect(walletB.page.getByTestId('red-packets-screen')).toBeVisible({ timeout: 15_000 });
      await walletB.page.getByTestId('claim-red-packet-btn').click();
      await expect(walletB.page.getByTestId('claim-red-packet-screen')).toBeVisible({ timeout: 15_000 });
      await walletB.page.getByTestId('claim-link-input').fill(shareUrl);

      const statusBanner = walletB.page.getByTestId('claim-status-banner');
      const submitBtn = walletB.page.getByTestId('claim-red-packet-submit');
      await expect(statusBanner).toBeVisible({ timeout: 15_000 });
      await expect(statusBanner).toHaveText('You already claimed a gift from this Red Packet.');
      await expect(submitBtn).toBeDisabled();
    });
  });
});
