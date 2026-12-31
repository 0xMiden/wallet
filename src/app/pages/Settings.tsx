import React, { FC, useCallback, useSyncExternalStore, useEffect, useMemo, useState } from 'react';

import { useTranslation } from 'react-i18next';

import { RetiredShieldsSection } from 'app/components/shield/RetiredShieldsSection';
import { useBackWithFallback } from 'app/hooks/useBackWithFallback';
import { usePlatformUnlock } from 'app/hooks/usePlatformUnlock';
import { useTapUnlock } from 'app/hooks/useTapUnlock';
import { ReactComponent as GroupAboutIcon } from 'app/icons/settings/group-about.svg';
import { ReactComponent as GroupDeveloperIcon } from 'app/icons/settings/group-developer.svg';
import { ReactComponent as GroupPreferencesIcon } from 'app/icons/settings/group-preferences.svg';
import { ReactComponent as GroupSecurityIcon } from 'app/icons/settings/group-security.svg';
import AddressBook from 'app/templates/AddressBook';
import CryptographySettings from 'app/templates/CryptographySettings';
import DAppDrawerSettings from 'app/templates/DAppDrawerSettings';
import DAppSettings from 'app/templates/DAppSettings';
import DeviceSettings from 'app/templates/DeviceSettings';
import EditMidenFaucetId from 'app/templates/EditMidenFaucetId';
import GeneralSettings from 'app/templates/GeneralSettings';
import GuardianSettings from 'app/templates/GuardianSettings';
import KeysSettings from 'app/templates/KeysSettings';
import LanguageSettings from 'app/templates/LanguageSettings';
import { MidenNameClaimSlot, useMidenNameClaimOffer } from 'app/templates/MidenNameClaimSlot';
import MidenNameSettings from 'app/templates/MidenNameSettings';
import PasskeyUnlockSettings from 'app/templates/PasskeyUnlockSettings';
import RecoveryPhraseSettings from 'app/templates/RecoveryPhraseSettings';
import RevealSecret from 'app/templates/RevealSecret';
import RevealSeedPhraseFlow from 'app/templates/RevealSeedPhrase';
import SpendingLimits from 'app/templates/SpendingLimits';
import VerifySeedPhraseFlow from 'app/templates/VerifySeedPhraseFlow';
import { ListGroup } from 'components/ui/ListGroup';
import { ListRow } from 'components/ui/ListRow';
import { Pill } from 'components/ui/Pill';
import { SectionHeader } from 'components/ui/SectionHeader';
import { SubPageHeaderProvider, SubPageLayout } from 'components/ui/SubPageLayout';
// Imported from the module rather than the `components/ui` barrel: the barrel
// pulls in siblings that touch `lib/platform` at module scope, which this
// page's test suite mocks only partially.
import { getCurrentLocale } from 'lib/i18n/core';
import { isExcludedFromWalletFile } from 'lib/miden/backup-file';
import { isMidenNameSupported } from 'lib/miden/name/config';
import { subscribeMidenNameScope } from 'lib/miden/name/scope';
import { isEndpointOverrideActive } from 'lib/miden-chain/effective-endpoints';
import { openExternalUrl } from 'lib/mobile/external-browser';
import { useEdgeSwipePageBack, useEdgeSwipePauseHost } from 'lib/mobile/useEdgeSwipeBack';
import { useHideDappBubblesWhileOpen } from 'lib/mobile/useHideDappBubblesWhileOpen';
import { useSwipeDownToClose } from 'lib/mobile/useSwipeDownToClose';
import { isExtension } from 'lib/platform';
import { useBurnerShieldEnabled } from 'lib/remote-config/use-feature-availability';
import { useWalletStore } from 'lib/store';
import { HistoryAction, navigate } from 'lib/woozie';
import { AlertsSettingsSubPage } from 'screens/alerts/AlertsSettingsTab';
import { EncryptedFileFlow } from 'screens/encrypted-file-flow/EncryptedFileManager';
import { WalletType } from 'screens/onboarding/types';

import AdvancedSettings from './AdvancedSettings';
import ExportAccountFile from './ExportAccountFile';
import NetworksSettings from './Networks';
import RecoverLockedFunds from './RecoverLockedFunds';
import { SettingsSelectors } from './Settings.selectors';
import pkg from '../../../package.json';
import { FEEDBACK_URL, PRIVACY_POLICY_URL, SUPPORT_URL, TERMS_OF_USE_URL } from '../constants';

type SettingsProps = {
  tabSlug?: string | null;
};

/** A tab that only opens something outside the wallet: the shared header, and nothing under it. */
const EmptySubPage: FC = () => <SubPageLayout />;

// A Guardian account has no private-key reveal: its everyday (hot) key is revealed at
// `reveal-hot-key`, and the cold key has no import path, so showing it gives the
// user nothing they can do. The route is gated off Guardian accounts below.
const RevealPrivateKey: FC = () => <RevealSecret reveal="private-key" />;

const RemoveSeedPhrase: FC = () => <VerifySeedPhraseFlow remove />;

const RevealHotKey: FC = () => <RevealSecret reveal="hot-key" />;

const LANGUAGE_LABELS: Record<string, string> = {
  en: 'English',
  es: 'Spanish',
  fr: 'French',
  de: 'German',
  ja: 'Japanese',
  ko: 'Korean',
  zh: 'Chinese',
  pt: 'Portuguese',
  ru: 'Russian'
};

function getCurrentLanguageLabel(): string {
  const locale = getCurrentLocale();
  const base = locale.split(/[-_]/)[0];
  return LANGUAGE_LABELS[base] || base;
}

type Tab = {
  slug: string;
  titleI18nKey: string;
  pageTitleI18nKey?: string;
  // Sub-pages are routed, so they own their own exit — none of them takes a host
  // close handler any more.
  /**
   * Every panel renders `SubPageLayout` — the header, the one scrolling body and the pinned
   * actions — taking its header from the `SubPageHeaderProvider` this host wraps it in. A tab
   * that is only a link out of the wallet uses `EmptySubPage`, which is the header and nothing
   * else, so a deep link to its slug still has a way back. An `actionOnly` row never routes, so its
   * `Component` is never drawn.
   */
  Component: React.FC;
  testID?: SettingsSelectors;
  rightText?: string;
  linksOutsideOfWallet?: boolean;
  onClick?: () => void;
  guardianOnly?: boolean;
  /** The page has no meaning for a Guardian account: blocks the route as well as the row. */
  standardOnly?: boolean;
  /**
   * Offered only while the wallet holds an account a wallet file restores (anything but a
   * key-imported Guardian account), whichever account is current: blocks the route as well as the row. See the encrypted-wallet-file tab.
   */
  requiresFileBackup?: boolean;
  requiresSeedPhrase?: boolean;
  requiresPlatformUnlock?: boolean;
  requiresBurnerShield?: boolean;
  /**
   * This tab's panel renders its OWN notice when the seed phrase is not 'stored'
   * (an interrupted removal, or a finished one), so its route must keep resolving
   * after the menu row is hidden - see allTabs. Only set it where the component
   * actually renders something: RevealSecret returns null in that state, so a
   * route to it would resolve to a header with a blank body.
   */
  reportsSeedState?: boolean;
  /**
   * Set when the sub-page focuses a field on mount in a `useLayoutEffect`, which
   * runs BEFORE the host's title focus and would therefore lose the caret to it.
   *
   * Prefer not to need this. A page whose focus call is a passive `useEffect`
   * lands after the title focus and wins on its own, which is strictly better:
   * the title is announced, and the field is only claimed if it actually rendered.
   * Declaring the flag makes the host guess, and a page whose field is
   * conditional will guess wrong — `RevealSecret` renders no password input at
   * all when a hardware protector is present, so the suppression left that route
   * with nothing focused and no announcement, the exact defect
   * `focusTitleOnMount` exists to fix. A predicate rather than a boolean for the
   * same reason: whatever remains here is platform-dependent.
   */
  ownsInitialFocus?: () => boolean;
  // Hide on Guardian accounts whose hot key is not yet activated (post-recovery,
  // pre-banner-click). The corresponding Settings flow needs a `hotPublicKey`
  // set on the WalletAccount or it'll fail immediately on the vault lookup.
  requiresActivatedHotKey?: boolean;
  /** Hide the row and the route on a network with no Miden Name deployment. */
  requiresMidenName?: boolean;
  /**
   * A row that only ever performs an action from the menu - it has no sub-page, so its
   * `Component` is `() => null`. Such a tab must NOT resolve as a route: the generic
   * `/settings/:tabSlug?` would otherwise match a deep link or restored history and
   * render the title over an empty body, which this file already rejects for
   * reveal-private-key ("worse than invalidTab's bounce, not better"). Excluded from
   * `activeTab` so `invalidTab` bounces it instead.
   *
   * Only single-segment slugs need it. The external rows carry an absolute URL as their
   * slug, which one path segment cannot match, so no route reaches them in the first place.
   */
  actionOnly?: boolean;
};

type TabGroup = {
  titleI18nKey: string;
  /** The group's white 16px glyph, shown on its tinted 32px circle in a `SectionHeader`. */
  Icon: ImportedSVGComponent;
  /** The circle's solid tint: the Activity icon family's colour for a white glyph. */
  iconTint: string;
  tabs: Tab[];
};

const TAB_GROUPS: TabGroup[] = [
  {
    titleI18nKey: 'preferences',
    Icon: GroupPreferencesIcon,
    iconTint: 'bg-tx-sent',
    tabs: [
      {
        slug: 'general-settings',
        titleI18nKey: 'generalSettings',
        Component: GeneralSettings,
        testID: SettingsSelectors.GeneralButton
      },
      {
        slug: 'notifications',
        titleI18nKey: 'alertsSettingsTitle',
        Component: AlertsSettingsSubPage,
        testID: SettingsSelectors.NotificationsButton
      },
      {
        slug: 'address-book',
        titleI18nKey: 'addressBook',
        Component: AddressBook,
        testID: SettingsSelectors.AddressBookButton
      },
      {
        slug: 'language',
        titleI18nKey: 'language',
        Component: LanguageSettings,
        testID: SettingsSelectors.LanguageButton
      },
      {
        slug: 'miden-name',
        titleI18nKey: 'midenName',
        Component: MidenNameSettings,
        testID: SettingsSelectors.MidenNameButton,
        requiresMidenName: true
      }
    ]
  },
  {
    titleI18nKey: 'security',
    Icon: GroupSecurityIcon,
    iconTint: 'bg-tx-received',
    tabs: [
      {
        // One section for the phrase, like Keys: the reveal and the removal are
        // its rows (HIDDEN_TABS below), so the root menu carries one row, not two.
        slug: 'recovery-phrase',
        titleI18nKey: 'recoveryPhrase',
        Component: RecoveryPhraseSettings,
        requiresSeedPhrase: true,
        testID: SettingsSelectors.RecoveryPhraseButton
      },
      {
        slug: 'keys',
        titleI18nKey: 'keys',
        Component: KeysSettings,
        testID: SettingsSelectors.KeysButton
      },
      {
        slug: 'cryptography',
        titleI18nKey: 'cryptography',
        Component: CryptographySettings,
        testID: SettingsSelectors.CryptographyButton
      },
      {
        slug: 'passkey-unlock',
        titleI18nKey: 'passkeyUnlock',
        Component: PasskeyUnlockSettings,
        testID: SettingsSelectors.PasskeyUnlockButton,
        requiresPlatformUnlock: true
      },
      {
        // The file is the only backup of an OffChain account's private state and of an
        // imported key; the recovery phrase restores neither. It is also the only copy of a
        // Guardian account's state outside the device that does not depend on the Guardian
        // operator, so a seed-derived Guardian account gets the row too. A wallet whose
        // accounts are all key-imported Guardian accounts has nothing the file restores, so it gets none.
        slug: 'encrypted-wallet-file',
        titleI18nKey: 'encryptedWalletFile',
        Component: EncryptedFileFlow,
        testID: SettingsSelectors.EncryptedWalletFile,
        requiresFileBackup: true
      },
      {
        slug: 'spending-limits',
        titleI18nKey: 'spendingLimits',
        Component: SpendingLimits,
        testID: SettingsSelectors.SpendingLimitsButton
      },
      {
        slug: 'devices',
        titleI18nKey: 'walletDevices',
        Component: DeviceSettings,
        testID: SettingsSelectors.DevicesButton,
        guardianOnly: true
      },
      {
        slug: 'guardian-settings',
        titleI18nKey: 'guardianSettings',
        // No `pageTitleI18nKey` override: 'rotateGuardian' came over from the old
        // `drawerTitleI18nKey`, where it named a task sheet. A routed page's <h1>
        // is the page's identity, and this one is the Guardian overview —
        // provider, endpoint, region, last sync — with Rotate as its CTA. Since
        // `focusTitleOnMount` is on here, tapping the row labelled "Guardian
        // Settings" announced "Rotate Guardian, heading level 1".
        Component: GuardianSettings,
        // Needed now the row is a routed Link: ListRow forwards its testid to both
        // the anchor and Link's analytics call, and an absent one became an
        // empty data-testid plus a ButtonPress event with an empty name.
        testID: SettingsSelectors.GuardianSettingsButton,
        guardianOnly: true
      }
    ]
  },
  {
    titleI18nKey: 'developer',
    Icon: GroupDeveloperIcon,
    iconTint: 'bg-tx-earn',
    tabs: [
      {
        slug: 'advanced-settings',
        titleI18nKey: 'advancedSettings',
        Component: AdvancedSettings,
        testID: SettingsSelectors.AdvancedSettingsButton
      },
      {
        // Distinct slug: the connected-dApps list page owns '/settings/dapps'
        // (HIDDEN_TABS below); this entry is the toggle screen linking to it.
        slug: 'dapp-settings',
        titleI18nKey: 'authorizedDApps',
        Component: DAppDrawerSettings,
        testID: SettingsSelectors.DAppsButton
      }
    ]
  },
  {
    titleI18nKey: 'about',
    Icon: GroupAboutIcon,
    iconTint: 'bg-tx-swap',
    tabs: [
      {
        slug: PRIVACY_POLICY_URL,
        titleI18nKey: 'privacyPolicy',
        Component: EmptySubPage,
        linksOutsideOfWallet: true
      },
      {
        slug: TERMS_OF_USE_URL,
        titleI18nKey: 'termsOfService',
        Component: EmptySubPage,
        linksOutsideOfWallet: true
      },
      {
        // Opens the Miden support site. Not an external <a> because that would
        // hit the system browser on mobile; the row's onClick is wired up in the
        // render below (not here) so the in-app webview's title can be
        // localized via `t('support')` — unlike FEEDBACK_URL's hard-coded
        // English title, this one is user-facing chrome shown on every locale.
        slug: 'support',
        titleI18nKey: 'support',
        Component: () => null,
        actionOnly: true,
        testID: SettingsSelectors.SupportButton
      },
      {
        // Opens the hosted feedback form. Not an external <a> because that would
        // hit the system browser on mobile; the onClick routes through
        // openExternalUrl (native in-app webview on mobile, new tab on desktop).
        slug: 'send-feedback',
        titleI18nKey: 'sendFeedback',
        Component: () => null,
        actionOnly: true,
        testID: SettingsSelectors.SendFeedbackButton,
        onClick: () => {
          openExternalUrl({ url: FEEDBACK_URL, title: 'Send feedback' });
        }
      }
    ]
  }
];

// Hidden tabs that are routable but not shown in the menu
const HIDDEN_TABS: Tab[] = [
  // The two rows of the Recovery Phrase section. They keep `reportsSeedState`:
  // their panels are the only surface for an interrupted or finished removal,
  // so the routes resolve after the section row itself is hidden.
  {
    slug: 'reveal-seed-phrase',
    titleI18nKey: 'recoveryPhrase',
    Component: RevealSeedPhraseFlow,
    requiresSeedPhrase: true,
    reportsSeedState: true
  },
  {
    slug: 'remove-seed-phrase',
    titleI18nKey: 'removeSeedPhrase',
    Component: RemoveSeedPhrase,
    requiresSeedPhrase: true,
    reportsSeedState: true
  },
  {
    slug: 'reveal-private-key',
    titleI18nKey: 'revealPrivateKey',
    Component: RevealPrivateKey,
    requiresSeedPhrase: true,
    standardOnly: true,
    testID: SettingsSelectors.RevealPrivateKeyButton
  },
  {
    slug: 'reveal-hot-key',
    titleI18nKey: 'revealPrivateKey',
    Component: RevealHotKey,
    testID: SettingsSelectors.RevealHotKeyButton,
    guardianOnly: true,
    requiresActivatedHotKey: true
  },
  {
    slug: 'verify-seed-phrase',
    titleI18nKey: 'verifySeedPhrase',
    Component: VerifySeedPhraseFlow
  },
  {
    slug: 'edit-miden-faucet-id',
    // Unconditional: EditMidenFaucetId focuses its field on every platform.
    ownsInitialFocus: () => true,
    titleI18nKey: 'editMidenFaucetId',
    Component: EditMidenFaucetId,
    testID: SettingsSelectors.EditMidenFaucetButton
  },
  {
    slug: 'export-account-file',
    titleI18nKey: 'exportAccountFile',
    Component: ExportAccountFile
  },
  // Opened from Advanced settings and from a Deposit locked row in Activity. One lock of it is the explicit route
  // `/settings/recover-funds/:chainId/:lockId` in PageRouter.
  {
    slug: 'recover-funds',
    titleI18nKey: 'recoverLockedFunds',
    Component: RecoverLockedFunds
  },
  {
    slug: 'networks',
    titleI18nKey: 'networks',
    Component: NetworksSettings,
    testID: SettingsSelectors.NetworksButton
  },
  {
    slug: 'dapps',
    titleI18nKey: 'authorizedDApps',
    Component: DAppSettings
  },
  {
    slug: 'burner-shields',
    titleI18nKey: 'burnerShieldSettings',
    Component: RetiredShieldsSection,
    requiresBurnerShield: true
  }
];

// Visibility predicate for the read-only "Network endpoints" row: only shown
// while a developer endpoint override is active (see lib/miden-chain/effective-endpoints).
export async function shouldShowDevEndpointsRow(): Promise<boolean> {
  return isEndpointOverrideActive();
}

const Settings: FC<SettingsProps> = ({ tabSlug }) => {
  const { t } = useTranslation();
  const { state: platformState, loading: platformLoading } = usePlatformUnlock();
  const showPasskeySettings =
    (process.env.TARGET_BROWSER === 'chrome' && isExtension()) ||
    (platformState.available && platformState.hasPassword);
  const currentAccountType = useWalletStore(s => s.currentAccount?.type);
  const currentAccountHotPublicKey = useWalletStore(s => s.currentAccount?.hotPublicKey);
  const seedPhraseStatus = useWalletStore(s => s.seedPhraseStatus);
  const isGuardianAccount = currentAccountType === WalletType.Guardian;
  const hasActivatedHotKey = Boolean(currentAccountHotPublicKey);
  const walletNeedsFileBackup = useWalletStore(s => s.accounts.some(a => !isExcludedFromWalletFile(a)));
  const midenNameSupported = useSyncExternalStore(subscribeMidenNameScope, isMidenNameSupported);
  const midenNameOffer = useMidenNameClaimOffer();
  const burnerShieldEnabled = useBurnerShieldEnabled();

  // Whether the account HAS this page at all. A non-Guardian account has no
  // Guardian page in any sense, so these gates block the route as well as the row.
  const tabIsRoutable = useCallback(
    (tab: Tab) => {
      if (tab.guardianOnly && !isGuardianAccount) return false;
      if (tab.standardOnly && isGuardianAccount) return false;
      if (tab.requiresFileBackup && !walletNeedsFileBackup) return false;
      if (tab.requiresActivatedHotKey && !hasActivatedHotKey) return false;
      if (tab.requiresMidenName && !midenNameSupported) return false;
      if (tab.requiresPlatformUnlock && !showPasskeySettings) return false;
      if (tab.requiresBurnerShield && !burnerShieldEnabled) return false;
      return true;
    },
    [
      isGuardianAccount,
      walletNeedsFileBackup,
      hasActivatedHotKey,
      showPasskeySettings,
      midenNameSupported,
      burnerShieldEnabled
    ]
  );

  // Whether the MENU offers it. The seed gate is only about the row: see allTabs.
  const tabIsVisible = useCallback(
    (tab: Tab) => {
      if (tab.requiresSeedPhrase && seedPhraseStatus !== 'stored') return false;
      return tabIsRoutable(tab);
    },
    [tabIsRoutable, seedPhraseStatus]
  );

  // Read-only "Network endpoints" row: only shown while a developer endpoint
  // override is active. Resolved async on mount; cancellation-safe so a fast
  // unmount can't set state on a gone component.
  const [showDevEndpoints, setShowDevEndpoints] = useState(false);
  useEffect(() => {
    let cancelled = false;
    shouldShowDevEndpointsRow().then(v => {
      if (!cancelled) setShowDevEndpoints(v);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Filter tabs that are gated to Guardian accounts. Non-Guardian users don't see
  // the Guardian Settings entry at all (menu row or routable page).
  const tabGroups = useMemo(() => {
    const groups = TAB_GROUPS.map(group => ({
      ...group,
      tabs: group.tabs.filter(tabIsVisible)
    })).filter(group => group.tabs.length > 0);

    if (!showDevEndpoints) return groups;

    const devEndpointsTab: Tab = {
      slug: 'network-endpoints',
      titleI18nKey: 'devEndpointsRow',
      // `/settings/network-endpoints` is its own route (PageRouter), served by the read-only
      // Developer Settings page ahead of this one; this entry only draws the menu row.
      Component: EmptySubPage
    };

    return groups.map(group =>
      group.titleI18nKey === 'developer' ? { ...group, tabs: [...group.tabs, devEndpointsTab] } : group
    );
  }, [tabIsVisible, showDevEndpoints]);

  // Menu visibility and route resolvability are different questions, and this is
  // the list that resolves a sub-page route. A seed-gated tab is hidden from the
  // menu once the phrase is gone, but its panel is the ONLY place that reports an
  // interrupted removal ('removing', which unlock retries) or a completed one, so
  // the route has to keep resolving or that state has no surface at all.
  //
  // Restricted to `reportsSeedState`, NOT every seed-gated tab. Guarding itself
  // and reporting itself are different things: RevealSeedPhrase (:139) and
  // VerifySeedPhraseFlow (:172) render a notice, but RevealSecret returns null
  // (:398, and its own test asserts childElementCount 0), so restoring
  // reveal-private-key's route would resolve to a header over a blank body -
  // worse than invalidTab's bounce, not better.
  const allTabs = useMemo(
    () => [
      ...tabGroups.flatMap(g => g.tabs),
      ...HIDDEN_TABS.filter(tabIsVisible),
      ...[...TAB_GROUPS.flatMap(g => g.tabs), ...HIDDEN_TABS].filter(
        tab => tab.reportsSeedState && !tabIsVisible(tab) && tabIsRoutable(tab)
      )
    ],
    [tabGroups, tabIsVisible, tabIsRoutable]
  );

  const activeTab = useMemo(
    () => allTabs.find(tab => tab.slug === tabSlug && !tab.actionOnly) || null,
    [allTabs, tabSlug]
  );
  const handleSubPageBack = useBackWithFallback('/me');
  const { paused: childEdgeSwipePaused, EdgeSwipePauseProvider } = useEdgeSwipePauseHost();
  // iOS edge swipe goes back the same way the header chevron does, as on the other pushed pages.
  // Registered in `pageFallback` so nested child sub-page handlers in `page` always run first.
  useEdgeSwipePageBack(handleSubPageBack, {
    enabled: Boolean(activeTab) && !childEdgeSwipePaused,
    tier: 'pageFallback'
  });
  // A swipe down leaves by the same rule: never from a step inside the sub-page.
  useSwipeDownToClose({ onClose: handleSubPageBack, enabled: Boolean(activeTab) && !childEdgeSwipePaused });
  const languageLabel = getCurrentLanguageLabel();
  const waitingForPlatform = tabSlug === 'passkey-unlock' && platformLoading;
  const invalidTab = Boolean(tabSlug) && !activeTab && !waitingForPlatform;

  useEffect(() => {
    // Return to the menu when a slug is unknown or unavailable to this account.
    if (invalidTab) navigate('/me', HistoryAction.Replace);
  }, [invalidTab]);

  // On mobile, move parked dApp trays out while Settings owns the
  // screen. The sub-pages need it for the same
  // reason the drawers they replaced did: the tray floats above the bottom of
  // the viewport, which is where these screens pin their primary action.
  //
  // Through the shared hook rather than the body attribute directly: the flag is
  // reference-counted, and RevealSecret and the confirm/alert sheet are also holders.
  // Setting it here by hand meant a confirmation closing over a settings sub-page (the
  // one in Address Book, say) dropped the count to zero and cleared the flag
  // while this page still wanted it.
  useHideDappBubblesWhileOpen(Boolean(tabSlug));

  // The existing-wallet way into Developer Settings, the Welcome logo's hidden gesture on the version line.
  const openDeveloperSettings = useTapUnlock(() => navigate('/developer-settings'));

  if (invalidTab || waitingForPlatform) return null;

  const subPageTitle = activeTab ? t(activeTab.pageTitleI18nKey ?? activeTab.titleI18nKey) : undefined;
  // As drawers these screens were dialogs, so they took focus and were announced by name. Routes
  // are not announced and the row that opened them unmounts with the list, dropping focus to
  // <body>. Skipped for the pages that focus a field themselves — see `ownsInitialFocus`.
  const focusSubPageTitle = activeTab ? !activeTab.ownsInitialFocus?.() : false;

  const renderRow = (tab: Tab) => {
    const isExternal = tab.linksOutsideOfWallet;
    const isSupport = tab.slug === 'support';
    const handleClick = isSupport ? () => openExternalUrl({ url: SUPPORT_URL, title: t('support') }) : tab.onClick;
    return (
      <ListRow
        key={tab.slug + tab.titleI18nKey}
        title={t(tab.titleI18nKey)}
        to={isExternal || handleClick ? undefined : `/settings/${tab.slug}`}
        href={isExternal ? tab.slug : undefined}
        onClick={isExternal ? undefined : handleClick}
        value={
          tab.slug === 'language' ? (
            languageLabel
          ) : tab.slug === 'miden-name' && midenNameOffer.canClaim && midenNameOffer.dismissed ? (
            // Once the slot at the top is closed, the offer lives on here.
            <Pill size="sm" tone="neutral" data-testid="miden-name-claim-pill">
              {t('midenNameClaimAnyTime')}
            </Pill>
          ) : undefined
        }
        chevron
        data-testid={tab.testID}
      />
    );
  };

  if (activeTab) {
    return (
      // Every sub-page draws its own `SubPageLayout`: the header, the one scrolling body and the
      // pinned actions all come from there, so the host adds no frame of its own - no second
      // scroller around the page, no padded wrapper, no header the page then has to work around.
      // No key: every sub-page tab has its own Component, so a sibling-to-sibling move already
      // remounts the page and re-runs its header's focus effect. A key here claimed to cause that
      // and changed nothing - removing it left the test written to pin it green.
      <SubPageHeaderProvider
        value={{ title: subPageTitle, onBack: handleSubPageBack, focusTitleOnMount: focusSubPageTitle }}
      >
        {/* Every Settings sub-page is set wholly in Nunito: `contents` adds no box, so the page's
            layout is untouched, and the roles that read `--font-sans` resolve to the heading face. */}
        <EdgeSwipePauseProvider>
          <div className="contents face-heading">
            <activeTab.Component />
          </div>
        </EdgeSwipePauseProvider>
      </SubPageHeaderProvider>
    );
  }

  const menu = (
    <>
      {midenNameOffer.canClaim && !midenNameOffer.dismissed && (
        <MidenNameClaimSlot onDismiss={midenNameOffer.dismiss} />
      )}
      {tabGroups.map(group => (
        <section key={group.titleI18nKey}>
          {/* h2: the only heading above these is the page title the header
                    renders as h1. `lg` + the group's own coloured glyph: these are
                    page-level section titles, not the plain 13px list-group label. */}
          <SectionHeader size="lg" icon={<group.Icon />} iconClassName={group.iconTint} className="px-0">
            {t(group.titleI18nKey)}
          </SectionHeader>
          <ListGroup surface="plain">{group.tabs.map(renderRow)}</ListGroup>
        </section>
      ))}

      <p className="px-1 text-caption text-muted" onClick={openDeveloperSettings}>
        {t('settingsVersion', { version: pkg.version })}
      </p>
    </>
  );

  return (
    <div className="flex flex-col gap-5" data-testid="profile-settings-menu">
      {menu}
    </div>
  );
};

export default Settings;
