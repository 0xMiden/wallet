import { expect, test } from '../fixtures/two-wallets';
import { waitForPendingNoteTotal, waitForVaultBalance } from '../helpers/balance-truth';

const TOKEN = 'TST';
const TOKEN_DECIMALS = 8;
const MINT_BASE_UNITS = 100_000_000_000n;

test.describe('Token Detail and Activity Navigation', () => {
  test.describe.configure({ mode: 'serial' });

  test('opens token detail from home, verifies balance and token history, and navigates to actions', async ({
    walletA,
    midenCli,
    steps,
    timeline
  }) => {
    test.setTimeout(600_000);
    let addressA: string;
    let tokenId: string;

    await steps.step('create_wallet', async () => {
      const a = await walletA.createNewWallet();
      addressA = a.address;
    });

    await steps.step('deploy_and_mint', async () => {
      await midenCli.init();
      const faucetId = await midenCli.createFaucet();
      await midenCli.mint(faucetId, addressA!, Number(MINT_BASE_UNITS), 'public');
      await midenCli.sync();
    });

    await steps.step('claim_and_wait_for_vault', async () => {
      await waitForPendingNoteTotal(walletA.page, TOKEN, MINT_BASE_UNITS, {
        timeoutMs: 120_000,
        decimals: TOKEN_DECIMALS
      });
      await walletA.claimAllNotes(120_000);
      await waitForVaultBalance(walletA.page, TOKEN, MINT_BASE_UNITS, {
        timeoutMs: 120_000,
        decimals: TOKEN_DECIMALS
      });
    });

    await steps.step(
      'open_token_detail_from_home',
      async () => {
        await walletA.navigateHome();
        await expect(walletA.page.getByTestId('command-shell')).toBeVisible();
        const assetsList = walletA.page.getByRole('list', { name: 'Assets' });
        await expect(assetsList).toBeVisible();
        await expect(assetsList).toContainText('TST');

        tokenId = await walletA.page.evaluate(address => {
          const st = (
            window as unknown as {
              __TEST_STORE__?: {
                getState: () => {
                  balances?: Record<string, Array<{ tokenId?: string; metadata?: { symbol?: string } }>>;
                  assetsMetadata?: Record<string, { symbol?: string }>;
                };
              };
            }
          ).__TEST_STORE__?.getState();
          const list = st?.balances?.[address] ?? [];
          const meta = st?.assetsMetadata ?? {};
          const row = list.find(t => {
            const sym = t.metadata?.symbol || (t.tokenId ? meta[t.tokenId]?.symbol : '');
            return (sym || '').toUpperCase() === 'TST';
          });
          return row?.tokenId ?? '';
        }, addressA!);
        expect(tokenId).toMatch(/^m[a-z]{1,4}1/);
        await walletA.navigateTo(`/token-detail/${tokenId}`);

        await expect(walletA.page).toHaveURL(/#\/token-detail\/m[a-z]{1,4}1[^/?#]+/);

        const hero = walletA.page.getByTestId('token-detail-hero');
        await expect(hero).toBeVisible();
        await expect(hero).toContainText('Available');
        const exactBalance = hero.locator('span[title="1000"]');
        await expect(exactBalance).toBeVisible();
        await expect(exactBalance).toHaveText(/1,?000(?:\.00)?/);

        await walletA.page.getByTestId('token-detail-contract-toggle').click();
        await expect(walletA.page.getByTestId('token-detail-full-faucet-id')).toHaveText(tokenId);
      },
      {
        screenshotWallets: [{ target: walletA.page, label: 'A' }]
      }
    );

    await steps.step(
      'open_token_scoped_history_details',
      async () => {
        const activitySection = walletA.page.getByTestId('token-detail-activity');
        await expect(activitySection).toBeVisible();
        const firstActivityRow = activitySection.getByTestId('activity-row').first();
        await expect(firstActivityRow).toBeVisible();
        await firstActivityRow.click();

        await expect(walletA.page).toHaveURL(/#\/history-details\//);
        await expect(walletA.page.getByTestId('history-status-pill')).toHaveText('Confirmed');

        const faucetRows = walletA.page.getByTestId('history-detail-faucet-id');
        await expect(faucetRows.first()).toBeVisible();
        const faucetInputs = await faucetRows.locator('input').all();
        const faucetValues = (await Promise.all(faucetInputs.map(input => input.inputValue()))).map(v => v.trim());
        expect(faucetValues).toContain(tokenId!);

        timeline.emit({
          category: 'blockchain_state',
          severity: 'info',
          message: `Token detail and scoped history detail verified for ${tokenId!}`,
          data: { tokenId: tokenId!, faucetValues }
        });
      },
      {
        screenshotWallets: [{ target: walletA.page, label: 'A' }]
      }
    );

    await steps.step('verify_token_detail_action_routes', async () => {
      await walletA.navigateTo(`/token-detail/${tokenId!}`);
      await expect(walletA.page.getByTestId('token-detail-send')).toBeEnabled();
      await walletA.page.getByTestId('token-detail-send').click();
      await expect(walletA.page).toHaveURL(/#\/send\?.*tokenId=/);
      expect(walletA.page.url()).toContain(`tokenId=${tokenId!}`);
      await expect(walletA.page.getByTestId('send-flow')).toBeVisible();

      await walletA.navigateTo(`/token-detail/${tokenId!}`);
      await walletA.page.getByTestId('token-detail-receive').click();
      await expect(walletA.page).toHaveURL(/#\/receive/);
      await expect(walletA.page.getByTestId('receive-page')).toBeVisible();

      await walletA.navigateTo(`/token-detail/${tokenId!}`);
      await walletA.page.getByTestId('token-detail-see-all').click();
      await expect(walletA.page).toHaveURL(/#\/history/);
      await expect(walletA.page.getByTestId('activity-groups')).toBeVisible();
    });
  });
});
