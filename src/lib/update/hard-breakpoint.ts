import semver from 'semver';

import { getE2EUpdateInjection, isStrictVersion } from './guards';

export interface HardUpdateRequirement {
  currentVersion: string;
  requiredVersion: string;
}

export function getCurrentWalletVersion(): string | undefined {
  const injected = getE2EUpdateInjection();
  if (injected && isStrictVersion(injected.currentVersion)) {
    return injected.currentVersion;
  }
  const version = process.env.VERSION;
  return isStrictVersion(version) ? version : undefined;
}

/**
 * Returns the highest configured breakpoint strictly newer than `currentVersion`,
 * or null when the build meets every hard breakpoint.
 */
export function evaluateHardUpdateBreakpoint(
  currentVersion: string | undefined,
  hardBreakpoints: readonly string[] | undefined
): HardUpdateRequirement | null {
  if (!currentVersion || !isStrictVersion(currentVersion)) return null;
  if (!hardBreakpoints || hardBreakpoints.length === 0) return null;

  const matching = hardBreakpoints
    .filter(breakpoint => isStrictVersion(breakpoint) && semver.lt(currentVersion, breakpoint))
    .sort((left, right) => semver.rcompare(left, right));

  const requiredVersion = matching[0];
  return requiredVersion ? { currentVersion, requiredVersion } : null;
}
