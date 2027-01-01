import React, { FC } from 'react';

import { useTranslation } from 'react-i18next';

import { Icon, IconName } from 'app/icons/v2';
import { HomeGroupPane } from 'app/layouts/HomeGroupPane';
import { FeatureUnavailableNotice, isFeatureBlocked } from 'components/FeatureUnavailable';
import { useFlowPresentation } from 'components/flow/FlowPresentation';
import { CardButton } from 'components/ui/Card';
import { EmptyState } from 'components/ui/EmptyState';
import { SectionHeader } from 'components/ui/SectionHeader';
import { TextAction } from 'components/ui/TextAction';
import { useFeatureAvailability } from 'lib/remote-config/use-feature-availability';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import { navigate } from 'lib/woozie';
import { useEarnSides } from 'screens/borrow-flow/earn-side';
import { EarnSwitch } from 'screens/borrow-flow/EarnSwitch';
import { CommandEarn } from 'screens/earn-flow/CommandEarn';
import {
  EarnAssetMark,
  EarnSubjectSubtitle,
  earnSubjectTitle,
  EarnSummaryPanel,
  useEarnAssetFaucetId
} from 'screens/earn-flow/components';
import { EarnLoadError } from 'screens/earn-flow/EarnLoadError';
import { EarnLoading } from 'screens/earn-flow/EarnLoading';
import { ProviderLogo } from 'screens/earn-flow/ProviderLogo';
import { EarnPosition, EarnVault } from 'screens/earn-flow/types';
import { useEarnPositions } from 'screens/earn-flow/useEarnPositions';

const Earn: FC = () => {
  const { t } = useTranslation();
  const command = useFlowPresentation() === 'command';
  const {
    summary,
    positions,
    vaults,
    vaultsPending,
    isLoading,
    isRefreshing,
    error,
    loadError,
    errorDiagnostics,
    notOnNetwork,
    refetch
  } = useEarnPositions();
  // The hook keeps a failed load's error through a retry and reports it as not loading, so the failure
  // stays said until a load succeeds and the empty state never flashes back.
  const loadFailed = Boolean(error);
  useUserVisibleError(notOnNetwork ? 'earnUnavailableOnNetwork' : null, 'inline');
  // The vault view's notice, said here too so the tab does not read as open before a vault is opened.
  const earnDeposit = useFeatureAvailability('earnDeposit', { hold: !notOnNetwork });

  // The Borrow side. It is there only with an open market or a loan; without one the tab is Earn alone.
  const sides = useEarnSides({
    empty: positions.length === 0 && !isLoading && !loadFailed,
    paused: notOnNetwork || isFeatureBlocked(earnDeposit)
  });

  if (command)
    return (
      <EarnSwitch sides={sides}>
        <CommandEarn
          summary={summary}
          positions={positions}
          vaults={vaults}
          vaultsPending={vaultsPending}
          isLoading={isLoading}
          isRefreshing={isRefreshing}
          error={error}
          loadError={loadError}
          notOnNetwork={notOnNetwork}
          onRetry={refetch}
          onDeposit={vaultId => navigate(`/earn/vaults/${encodeURIComponent(vaultId)}`)}
          onWithdraw={positionId => navigate(`/earn/positions/${encodeURIComponent(positionId)}`)}
        />
      </EarnSwitch>
    );
  // The switch is the first line of the pane, at the height where a pane with no title starts.
  const top = sides.shown ? 'visual' : 'root';

  // A network with no Earn has nothing to load or retry, so it gets neither the summary nor the load error.
  if (notOnNetwork) {
    return (
      <HomeGroupPane paneTestId="earn-page" top={top}>
        <h1 data-testid="earn-title" className="sr-only">
          {t('earnTitle')}
        </h1>
        <EarnSwitch sides={sides}>
          <EmptyState icon={IconName.Earn} title={t('earnUnavailableOnNetwork')} data-testid="earn-unavailable" />
        </EarnSwitch>
      </HomeGroupPane>
    );
  }

  return (
    // The shared home-group pane (HomeGroupPane): the page margin, the offset to the title, the
    // scroll and gesture contract and the clearance over the tab bar, the same as Send, Receive
    // and Swap. 20px between sections is this page's own.
    <HomeGroupPane paneTestId="earn-page" top={top}>
      {/* No visible title: the summary's "Total earned" is the pane's first line, at the height Send's
          and Swap's first lines sit, so nothing moves as you switch between them. The page is still
          named for assistive tech, as Receive's is. */}
      <h1 data-testid="earn-title" className="sr-only">
        {t('earnTitle')}
      </h1>
      <EarnSwitch sides={sides}>
        <div className="flex flex-col gap-5">
          <FeatureUnavailableNotice
            feature="earnDeposit"
            availability={earnDeposit}
            data-testid="earn-unavailable-notice"
          />
          {/* No summary until positions have loaded: an empty fallback, in flight or failed, would read as "$0". */}
          {!(positions.length === 0 && (isLoading || loadFailed)) && (
            <EarnSummaryPanel summary={summary} titleId="earn-summary-title" />
          )}

          <section aria-label={t('earnCurrentPositionsTitle')}>
            {/* The tab root's section title, with its text action, through the shared header. */}
            <SectionHeader
              size="xl"
              action={
                <TextAction onClick={() => navigate('/earn/positions')} data-testid="earn-see-all">
                  {t('earnSeeAll')}
                </TextAction>
              }
            >
              {t('earnCurrentPositionsTitle')}
            </SectionHeader>

            {/* Only a load that settled with nothing says "no positions": while the first load is in
              flight the slot shows a spinner, and a failed load says so and retries - in place of the
              list when there is nothing to show, above the last-good cards when there is. */}
            {positions.length === 0 && loadFailed ? (
              <EarnLoadError errorDiagnostics={errorDiagnostics} isRetrying={isRefreshing} onRetry={refetch} />
            ) : positions.length === 0 && isLoading ? (
              <EarnLoading />
            ) : positions.length === 0 ? (
              <EmptyState
                surface="dashed"
                size="compact"
                icon={IconName.Earn}
                title={t('earnNoActivePositionsTitle')}
                description={t('earnNoActivePositionsBody')}
                data-testid="earn-positions-empty"
              />
            ) : (
              <>
                {loadFailed && (
                  <EarnLoadError errorDiagnostics={errorDiagnostics} isRetrying={isRefreshing} onRetry={refetch} />
                )}
                <div className="-mx-4 overflow-x-auto overscroll-x-contain no-scrollbar touch-pan-x">
                  <div className="flex gap-3 px-4 pb-1">
                    {positions.map(position => (
                      <PositionCard key={position.id} position={position} fullWidth={positions.length === 1} />
                    ))}
                  </div>
                </div>
              </>
            )}
          </section>

          {/* Show progress until the vault catalogue is ready. */}
          {vaultsPending && vaults.length === 0 && <EarnLoading />}
          {vaults.length > 0 && (
            <section aria-label={t('earnVaultsTitle')}>
              <SectionHeader size="xl">{t('earnVaultsTitle')}</SectionHeader>

              {/* Cards in a list are separated by space, 12px, not hairlines. */}
              <div className="flex flex-col gap-3">
                {vaults.map(vault => (
                  <VaultRow key={vault.id} vault={vault} />
                ))}
              </div>
            </section>
          )}
        </div>
      </EarnSwitch>
    </HomeGroupPane>
  );
};

/** A lone position spans the row; with more than one they keep their own width and scroll. */
const PositionCard: FC<{ position: EarnPosition; fullWidth?: boolean }> = ({ position, fullWidth = false }) => {
  const { t } = useTranslation();
  const assetFaucetId = useEarnAssetFaucetId();

  return (
    <CardButton
      surface="outline"
      padding="tile"
      data-testid={`earn-position-card-${position.id}`}
      onClick={() => navigate(`/earn/positions/${position.id}`)}
      className={fullWidth ? 'w-full shrink-0' : 'shrink-0'}
    >
      {/* One row, like a Settings row: the asset's mark, the vault over its asset and network, and
          the position's value over its rate, all in Nunito. */}
      <div className="face-heading flex items-center gap-3">
        <EarnAssetMark asset={position.asset} network={position.network} faucetId={assetFaucetId} decorative />
        <div className="min-w-0 flex-1">
          <div className="truncate text-row-title text-ink">{earnSubjectTitle(position)}</div>
          {/* The position named as the page it opens names it: the protocol, over its asset and network. */}
          <div className="truncate text-caption text-muted">
            <EarnSubjectSubtitle subject={position} />
          </div>
        </div>
        <div className="shrink-0 text-right">
          <div className="text-row-title text-ink">{position.amount}</div>
          <div className="text-value text-positive-tint-ink">{t('earnPositionsApy', { apy: position.apy })}</div>
        </div>
        <Icon name={IconName.ChevronRightLucide} size="sm" fill="none" className="shrink-0 text-muted" />
      </div>
    </CardButton>
  );
};

const VaultRow: FC<{ vault: EarnVault }> = ({ vault }) => {
  const { t } = useTranslation();
  const asset = vault.fundingAsset ?? vault.asset;
  const network = vault.fundingAsset ? 'Miden' : vault.network;

  return (
    <CardButton
      surface="outline"
      padding="row"
      data-testid={`earn-vault-row-${vault.id}`}
      onClick={() => navigate(`/earn/vaults/${vault.id}`)}
    >
      <div className="flex w-full items-center gap-3">
        <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-fill">
          <ProviderLogo protocol={vault.protocol} logoUrl={vault.logoUrl} className="h-8 w-8" />
        </span>

        <div className="min-w-0 flex-1">
          {/* The document's name of the vault, as written in every language. */}
          <div className="truncate text-row-title text-ink">{earnSubjectTitle(vault)}</div>
          {/* A market with its own name (a Morpho market) says it first, so two markets of one protocol
              read differently. */}
          <div className="truncate text-caption text-muted">
            {vault.marketName
              ? t('earnMarketAssetOnNetwork', { market: vault.marketName, asset, network })
              : t('earnVaultAssetOnNetwork', { asset, network })}
          </div>
          {vault.listedAbout && (
            <div className="line-clamp-2 text-caption text-muted" data-testid={`earn-vault-row-about-${vault.id}`}>
              {vault.listedAbout}
            </div>
          )}
        </div>

        <span className="shrink-0 text-value text-positive-tint-ink">{vault.apy}</span>
      </div>
    </CardButton>
  );
};

export default Earn;
