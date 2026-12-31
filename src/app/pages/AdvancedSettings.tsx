import React, { FC, useCallback, useEffect, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { CheckboxIndicator } from 'components/ui/Checkbox';
import { CopyButton } from 'components/ui/CopyButton';
import { DetailCard, DetailRow } from 'components/ui/DetailCard';
import { ListGroup } from 'components/ui/ListGroup';
import { ListRow } from 'components/ui/ListRow';
import { SubPageLayout, SubPageSection } from 'components/ui/SubPageLayout';
import { useAccount } from 'lib/miden/front';
import { getMidenClient, withWasmClientLock } from 'lib/miden/sdk/miden-client';
import { resolvePublicKeyCommitments } from 'lib/miden/sdk/resolve-public-key-commitments';
import { isExtension } from 'lib/platform';
import { usePredictionsAvailability } from 'lib/predictions/use-predictions-availability';
import { useDepositModeSetting } from 'lib/settings/deposit-mode';
import { setShowFullscreenButton, useShowFullscreenButton } from 'lib/settings/fullscreen-button';
import { setNominalUnquotedPriceSetting, useNominalUnquotedPrice } from 'lib/settings/nominal-price';
import { navigate } from 'lib/woozie';
import { WalletType } from 'screens/onboarding/types';

import { RECOVER_FUNDS_PATH } from './recover-funds-paths';

const AdvancedSettings: FC = () => {
  const { t } = useTranslation();
  const walletAccount = useAccount();
  const [publicKey, setPublicKey] = useState<string | null>(null);
  const isGuardianAccount = walletAccount.type === WalletType.Guardian;
  // A device display preference (lib/settings/nominal-price): it applies on the tap, with no
  // save, and has no effect on mainnet (lib/prices/unquoted-default).
  const nominalUnquotedPrice = useNominalUnquotedPrice();
  const showFullscreenButton = useShowFullscreenButton();
  // A device display preference (lib/settings/deposit-mode). The remote config decides whether the row shows.
  const depositModeSetting = useDepositModeSetting();
  const depositWithoutWallet = depositModeSetting.mode === 'deposit-address';
  const { recoveryAvailable: predictionsRecoveryAvailable } = usePredictionsAvailability({ load: false });

  const fetchPublicKey = useCallback(async () => {
    // Wrap WASM client operations in a lock to prevent concurrent access
    const key = await withWasmClientLock(async () => {
      const midenClient = await getMidenClient();
      const account = await midenClient.getAccount(walletAccount.publicKey);
      if (!account) {
        return null;
      }
      const publicKeyCommitments = resolvePublicKeyCommitments(account);
      if (publicKeyCommitments.length === 0) {
        return null;
      }
      return publicKeyCommitments[0]!.toHex().slice(2);
    });
    setPublicKey(key);
  }, [walletAccount.publicKey]);

  useEffect(() => {
    fetchPublicKey();
  }, [fetchPublicKey]);

  // No haptic here: ListRow fires one on every tap.
  const handleExportAccountFile = useCallback(() => {
    navigate('/settings/export-account-file');
  }, []);

  // Truncate to a chip-friendly form: 0x + first 6 + ... + last 4.
  // Until the WASM client resolves the key we render a non-breaking space so
  // the row keeps its height and doesn't jump on first paint.
  const truncatedPublicKey = publicKey ? `0x${publicKey.slice(0, 6)}...${publicKey.slice(-4)}` : ' ';

  return (
    <SubPageLayout data-testid="advanced-settings">
      <SubPageSection title={t('account')} titleSize="md">
        <DetailCard>
          <DetailRow label={t('accountPublicKey')} data-testid="advanced-public-key">
            <span className="font-mono text-body-sm select-text">{truncatedPublicKey}</span>
            {/* Offered only once there is a key to copy. */}
            {publicKey && <CopyButton text={publicKey} data-testid="advanced-copy-public-key" />}
          </DetailRow>
        </DetailCard>
      </SubPageSection>

      <SubPageSection title={t('faucet')} icon={<Icon name={IconName.Faucet} fill="currentColor" />}>
        <ListGroup surface="plain">
          <ListRow
            title={t('editMidenFaucetId')}
            onClick={() => navigate('/settings/edit-miden-faucet-id')}
            chevron
            data-testid="advanced-edit-faucet-id"
          />
          {/* A Guardian account can never be exported: its auth entry is a platform-wrapped hot
              ciphertext, and the vault refuses it outright. Do not offer the action rather than let
              the user acknowledge the warning and spend a credential to reach a certain refusal. */}
          {!isGuardianAccount && (
            <ListRow
              title={t('exportAccountFile')}
              onClick={handleExportAccountFile}
              chevron
              data-testid="advanced-export-account-file"
            />
          )}
          <ListRow
            title={t('recoverLockedFunds')}
            onClick={() => navigate(RECOVER_FUNDS_PATH)}
            chevron
            data-testid="advanced-recover-locked-funds"
          />
          <ListRow
            title={t('perpsRecoveryLinkTitle')}
            onClick={() => navigate('/perps/recovery')}
            chevron
            data-testid="advanced-perps-recovery"
          />
          {predictionsRecoveryAvailable && (
            <ListRow
              title={t('predictionsRecoveryLinkTitle')}
              onClick={() => navigate('/predictions/recovery')}
              chevron
              data-testid="advanced-predictions-recovery"
            />
          )}
        </ListGroup>
      </SubPageSection>

      <SubPageSection title={t('options')} icon={<Icon name={IconName.Settings2} fill="currentColor" />}>
        <ListGroup surface="plain">
          <ListRow
            title={t('devNominalUnquotedPrice')}
            subtitle={t('devNominalUnquotedPriceHint')}
            data-testid="advanced-nominal-unquoted-price"
            onClick={() => setNominalUnquotedPriceSetting(!nominalUnquotedPrice)}
            pressed={nominalUnquotedPrice}
            trailing={<CheckboxIndicator checked={nominalUnquotedPrice} />}
          />
          {isExtension() && (
            <ListRow
              title={t('devShowFullscreenButton')}
              data-testid="advanced-show-fullscreen-button"
              onClick={() => setShowFullscreenButton(!showFullscreenButton)}
              pressed={showFullscreenButton}
              trailing={<CheckboxIndicator checked={showFullscreenButton} />}
            />
          )}
          {depositModeSetting.visible && (
            <ListRow
              title={t('depositWithoutConnectingWallet')}
              subtitle={t('depositWithoutConnectingWalletDescription')}
              data-testid="advanced-deposit-without-wallet"
              onClick={() => depositModeSetting.setMode(depositWithoutWallet ? 'connect-wallet' : 'deposit-address')}
              pressed={depositWithoutWallet}
              trailing={<CheckboxIndicator checked={depositWithoutWallet} />}
            />
          )}
        </ListGroup>
      </SubPageSection>
    </SubPageLayout>
  );
};

export default AdvancedSettings;
