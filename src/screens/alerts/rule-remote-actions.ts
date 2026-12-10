import { isRemoteAlertsEligible, sharedAlertsApiClient } from 'lib/alerts/api-client';
import { useAlertsStore } from 'lib/alerts/store';
import type { AlertPreferences, AlertRule } from 'lib/alerts/types';
import { detectPerpsPlatform } from 'lib/remote-config/availability';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';

/** Toggles a rule locally and reactivates triggered rules on the remote worker when eligible. */
export function toggleAlertRuleStatus(
  scope: string,
  rule: AlertRule,
  remoteContext: {
    remoteConfig: BridgeConfigSnapshot | null | undefined;
    preferences: Pick<AlertPreferences, 'enabled' | 'remotePushOptIn'>;
  }
): void {
  const wasTriggered = rule.status === 'triggered';
  useAlertsStore.getState().toggleRuleStatus(scope, rule.id);
  const updatedRule = useAlertsStore.getState().rulesByScope[scope]?.find(r => r.id === rule.id);
  if (
    wasTriggered &&
    isRemoteAlertsEligible({
      remoteConfig: remoteContext.remoteConfig,
      preferences: remoteContext.preferences,
      platform: detectPerpsPlatform()
    })
  ) {
    void sharedAlertsApiClient
      .reactivateRule(
        { ...remoteContext, resolveCurrentPreferences: () => useAlertsStore.getState().preferences },
        rule.remoteRuleId ?? rule.id,
        updatedRule?.reactivatedAt,
        updatedRule,
        rule.clientRevision
      )
      .catch(() => false);
  }
}
