// Match the disabled-feature argument of the locked Playwright 1.61.0 Chromium.
const disabledFeatures = [
  'AvoidUnnecessaryBeforeUnloadCheckSync',
  'BoundaryEventDispatchTracksNodeRemoval',
  'DestroyProfileOnBrowserClose',
  'DialMediaRouteProvider',
  'GlobalMediaControls',
  'HttpsUpgrades',
  'LensOverlay',
  'MediaRouter',
  'PaintHolding',
  'ThirdPartyStoragePartitioning',
  'Translate',
  'AutoDeElevate',
  'RenderDocument',
  'OptimizationHints',
  'msForceBrowserSignIn',
  'msEdgeUpdateLaunchServicesPreferredVersion'
];

export const playwrightDisabledFeatures = `--disable-features=${disabledFeatures.join(',')}`;
export const chromePaintHoldingFeatures = `--disable-features=${disabledFeatures
  .filter(feature => feature !== 'PaintHolding')
  .join(',')}`;
