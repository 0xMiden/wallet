import React, { FC, useEffect, useMemo, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { AccountsDrawer, Button, ButtonVariant, Notice, TextAction } from 'components/ui';
import { buildAlertScopeKey, useAlertsStore } from 'lib/alerts/store';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { useWalletStore } from 'lib/store';
import { truncateAddress } from 'utils/string';

export interface AccountMismatchBannerProps {
  className?: string;
}

/**
 * Shown when a notification deep-link was targeting a different wallet account than the
 * currently active account. Offers one-tap account switcher drawer + persistent dismiss.
 */
export const AccountMismatchBanner: FC<AccountMismatchBannerProps> = ({ className }) => {
  const { t } = useTranslation();
  const [accountsOpen, setAccountsOpen] = useState(false);

  const accounts = useWalletStore(s => s.accounts);
  const currentAccountPublicKey = useWalletStore(s => s.currentAccount?.publicKey ?? null);
  const pendingMismatchAccount = useAlertsStore(s => s.pendingMismatchAccount);
  const dismissedMismatchScopes = useAlertsStore(s => s.dismissedMismatchScopes);
  const dismissMismatchBanner = useAlertsStore(s => s.dismissMismatchBanner);
  const setPendingMismatchAccount = useAlertsStore(s => s.setPendingMismatchAccount);

  const scope = buildAlertScopeKey(currentAccountPublicKey, getEffectiveNetworkName());

  useEffect(() => {
    if (pendingMismatchAccount && currentAccountPublicKey === pendingMismatchAccount) {
      setPendingMismatchAccount(null);
    }
  }, [currentAccountPublicKey, pendingMismatchAccount, setPendingMismatchAccount]);

  const targetAccountLabel = useMemo(() => {
    if (!pendingMismatchAccount) return '';
    const matched = accounts.find(acc => acc.publicKey === pendingMismatchAccount);
    const shortId = truncateAddress(pendingMismatchAccount, false, 6);
    return matched?.name ? `${matched.name} (${shortId})` : shortId;
  }, [accounts, pendingMismatchAccount]);

  if (!pendingMismatchAccount || pendingMismatchAccount === currentAccountPublicKey || dismissedMismatchScopes[scope]) {
    return null;
  }

  return (
    <>
      <Notice
        tone="warning"
        data-testid="alerts-account-mismatch-banner"
        title={t('alertsMismatchTitle', { account: targetAccountLabel })}
        className={className}
      >
        <div className="flex flex-col gap-2">
          <span>{t('alertsMismatchBody', { account: targetAccountLabel })}</span>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant={ButtonVariant.Secondary}
              size="sm"
              title={t('alertsSwitchAccount')}
              data-testid="alerts-switch-account-btn"
              onClick={() => setAccountsOpen(true)}
            />
            <TextAction
              data-testid="alerts-dismiss-mismatch-btn"
              onClick={() => {
                dismissMismatchBanner(scope);
                setPendingMismatchAccount(null);
              }}
            >
              {t('alertsDismiss')}
            </TextAction>
          </div>
        </div>
      </Notice>
      <AccountsDrawer open={accountsOpen} onOpenChange={setAccountsOpen} />
    </>
  );
};
