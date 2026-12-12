# Alerts & Remote Push Release Configuration

Bread Wallet ships with privacy-first local and E2EE alerts enabled across Chrome/Firefox/Safari extensions, Desktop Tauri, iOS, and Android without baking APNs entitlements or Firebase config into unconfigured CI / simulator builds.

## Privacy Guarantees

- User settings expose only two modes: **Private** (default, redacted lockscreen copy) and **Rich Preview** (opt-in local notification detail after device unlock / E2EE decryption).
- Neither APNs nor FCM ever receives plaintext USD balances, margin ratios, leverage, order sizes, PnL, liquidation prices, or Miden addresses.
- Device X25519 decryption keys are sealed inside the encrypted `Vault` (`StorageEntity.AlertsE2eeSecretKey`) rather than stored in plain app storage.

## iOS Release Push Setup (APNs)

1. Do **not** commit `aps-environment` into `ios/App/App/App.entitlements` — CI's `apple-profile.py verify-ipa` checks that checked-in entitlements match the signing profile cleanly.
2. In Apple Developer Portal, enable the **Push Notifications** capability on the release App ID (`com.miden.bread`) and regenerate your App Store / Ad-Hoc provisioning profiles.
3. For Time Sensitive margin/liquidation alerts on iOS 15+, also request/enable the **Time Sensitive Notifications** entitlement (`com.apple.developer.usernotifications.time-sensitive`) on the release profile; otherwise iOS silently delivers `.timeSensitive` as standard active interruptions.
4. Configure Xcode Cloud / Fastlane release signing with `CODE_SIGN_ENTITLEMENTS` or profile-injected `aps-environment = production`.
5. Provision an APNs `.p8` Auth Key (`APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_PRIVATE_KEY_PEM`, `APNS_BUNDLE_ID=com.miden.bread`) as Wrangler secrets for `services/alerts-push`.

## Android Release Push Setup (FCM)

1. The Android Gradle build (`android/app/build.gradle`) automatically detects `android/app/google-services.json`:
   - **Present & non-empty**: Compiles `src/fcm/java` with `com.google.firebase:firebase-messaging:24.1.1` and applies `com.google.gms.google-services`.
   - **Absent (pure AOSP / E2E CI)**: Compiles `src/nofcm/java`, allowing all local notifications, private lockscreen redaction (`VISIBILITY_PRIVATE`), and unit/instrumentation tests to pass without Google Play Services.
2. Set `ANDROID_FIREBASE_CONFIG_BASE64` in the main-only `wallet-store-signing` and `wallet-live-push` GitHub environments. Both workflows decode the Android client config for `com.miden.wallet` when building the APK or bundle.
3. For the Miden relays, bind each network's mTLS client certificate as `FCM_STS`. Use `FCM_PROJECT_ID=miden-wallet-push` and set the full workload identity provider `FCM_WIF_AUDIENCE`, `FCM_WIF_SERVICE_ACCOUNT` and `FCM_WIF_TRUST_CHAIN`. The trust chain is a JSON array of base64 DER certificates with the leaf first. Use an identity provider condition and grant the exact certificate subjects access to the FCM sender account. The sender needs `cloudmessaging.messages.create`. The relay refreshes its Firebase-scoped access token automatically.
4. Check expiry with `wrangler mtls-certificate list`. At least 30 days before expiry, add the replacement trust anchor to the provider, upload the new client certificates, and deploy each relay with its matching binding and trust chain. Verify both through Live Android push before removing the old certificates and trust anchor. Keep the service-account key policy enforced.

Existing deployments that use a service-account key can continue setting `FCM_PROJECT_ID` and the `FCM_SERVICE_ACCOUNT_JSON` Wrangler secret without federation settings.

## Cloudflare Worker (`services/alerts-push`)

Apply all numbered D1 migrations with `yarn migrate:remote` before deploying with `wrangler deploy`. Wallet configuration requires the following keys.
- `features.alertsPush: true`
- `alerts.serviceUrl: "https://<your-alerts-worker>"`
- `alerts.platforms`: per-platform enable flags (`extension`, `desktop`, `ios`, `android`).

## Live Android delivery in Release E2E

Release E2E dispatches the live Android push workflow for both mainnet and testnet. The workflow uses the published relay configuration and a fresh Google APIs emulator for each network. The test requires a scoped relay response and a new Android notification with the relay's distinct banner. It then disables push and checks that the relay removes the registration.

Keep the `wallet-live-push` environment restricted to `main`. Tag runs dispatch the trusted `main` workflow, which verifies and checks out the exact tagged source. The job uses the release eligibility URL and reuses `E2E_MAINNET_PLAIN_SEED` from the existing mainnet E2E suite. This test submits no transactions and qualifies Android FCM only.
