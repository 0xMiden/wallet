import React, { FC, PropsWithChildren, useEffect, useState, useSyncExternalStore } from 'react';

import { useTranslation } from 'react-i18next';

import { Button, ButtonVariant } from 'components/ui/Button';
import { getEffectiveNetworkName, loadEndpointOverrides } from 'lib/miden-chain/effective-endpoints';
import type { GeoLookup, StartupEligibilityDiagnostics } from 'lib/remote-config/geo';
import { getBridgeConfigSnapshot, initFeatureEligibility, subscribeBridgeConfig } from 'lib/remote-config/runtime';
import { markSidebarStartup } from 'lib/telemetry/sidebar-startup';
import { useUserVisibleError } from 'lib/telemetry/use-user-visible-error';
import { preloadTokenList } from 'lib/token-list/runtime';

const OVERRIDE_LOAD_FAILED: StartupEligibilityDiagnostics = {
  startupEligibilityStage: 'endpoint_overrides',
  startupEligibilityReason: 'override_load_failed',
  startupEligibilityRetry: 'not_attempted'
};

const INITIALIZATION_FAILED: GeoLookup = {
  state: 'failed',
  diagnostics: {
    startupEligibilityStage: 'config_initialization',
    startupEligibilityReason: 'config_initialization_failed',
    startupEligibilityRetry: 'not_attempted'
  }
};

const STARTUP_METADATA_BUDGET_MS = 80;

function withStartupBudget(promise: Promise<unknown>, budgetMs: number): Promise<void> {
  return new Promise<void>(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, budgetMs);
    void promise.then(finish, finish);
  });
}

const getPublishedGeo = () => getBridgeConfigSnapshot().geo;

export const WalletAccessGate: FC<PropsWithChildren<{ preloadDisplayMetadata?: boolean }>> = ({
  children,
  preloadDisplayMetadata = false
}) => {
  const { t } = useTranslation();
  const [endpointsReady, setEndpointsReady] = useState(false);
  const [initialGeo, setInitialGeo] = useState<GeoLookup>({ state: 'loading' });
  const publishedGeo = useSyncExternalStore(subscribeBridgeConfig, getPublishedGeo);
  const geo = publishedGeo?.state === 'ready' ? publishedGeo : initialGeo;
  useUserVisibleError(
    geo.state === 'failed' ? 'walletAccessUnavailableBody' : null,
    'startup',
    geo,
    geo.state === 'failed' ? geo.diagnostics : undefined
  );

  useEffect(() => {
    let mounted = true;
    markSidebarStartup('access-overrides-start');
    void loadEndpointOverrides()
      .then(
        () => undefined,
        () => OVERRIDE_LOAD_FAILED
      )
      .then(overrideFailure => {
        markSidebarStartup('access-overrides-end');
        const shouldPreload = mounted && !overrideFailure && preloadDisplayMetadata;
        const preloadReady = shouldPreload
          ? (() => {
              markSidebarStartup('token-list-cache-start');
              const network = getEffectiveNetworkName();
              return withStartupBudget(
                Promise.all([
                  preloadTokenList(network),
                  import('lib/token-list/logo-data-cache')
                    .then(({ hydratePersistedTokenLogos }) => hydratePersistedTokenLogos(network))
                    .catch(() => undefined)
                ]),
                STARTUP_METADATA_BUDGET_MS
              );
            })()
          : Promise.resolve();
        markSidebarStartup('eligibility-start');
        // The executor runs now, so the lookup starts before the wallet mounts; a synchronous throw still settles.
        const decision = new Promise<GeoLookup>(resolve => resolve(initFeatureEligibility())).catch(
          () => INITIALIZATION_FAILED
        );
        void preloadReady.then(() => {
          if (mounted) setEndpointsReady(true);
        });
        return decision.then(
          (result): GeoLookup =>
            result.state === 'failed' && overrideFailure ? { state: 'failed', diagnostics: overrideFailure } : result
        );
      })
      .then(result => {
        markSidebarStartup('eligibility-end');
        if (mounted) setInitialGeo(result);
      });
    return () => {
      mounted = false;
    };
  }, [preloadDisplayMetadata]);

  if (!endpointsReady) return null;
  if (geo.state !== 'ready' || geo.allowed.wallet) return <>{children}</>;

  return (
    <main
      data-testid="wallet-access-gate"
      data-access-state="restricted"
      className="min-h-screen bg-page text-ink flex items-center justify-center px-6 py-12 font-inter antialiased"
    >
      <section className="w-full max-w-92.5 flex flex-col items-center text-center gap-4" aria-live="polite">
        <h1 className="text-xl font-semibold">{t('walletAccessRestrictedTitle')}</h1>
        <p className="text-sm text-muted leading-relaxed">{t('walletAccessRestrictedBody')}</p>
        <Button
          variant={ButtonVariant.Secondary}
          onClick={() => window.location.reload()}
          data-testid="wallet-access-retry"
        >
          {t('retry')}
        </Button>
      </section>
    </main>
  );
};
