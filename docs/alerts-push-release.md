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
2. For Play Store releases, supply `android/app/google-services.json` (application ID `com.miden.wallet`) via CI secret injection right before `./gradlew :app:bundleRelease`.
3. Provision FCM service-account credentials (`FCM_PROJECT_ID`, `FCM_SERVICE_ACCOUNT_JSON`) as Wrangler secrets for `services/alerts-push`.

## Cloudflare Worker (`services/alerts-push`)

Apply all numbered D1 migrations with `yarn migrate:remote` before deploying with `wrangler deploy`. Wallet configuration requires the following keys.
- `features.alertsPush: true`
- `alerts.serviceUrl: "https://<your-alerts-worker>"`
- `alerts.platforms`: per-platform enable flags (`extension`, `desktop`, `ios`, `android`).

## Live Android delivery in Release E2E

Release E2E dispatches the live Android push workflow for both mainnet and testnet. The workflow uses the published relay configuration and a fresh Google APIs emulator for each network. The test requires a scoped relay response and a new Android notification with the relay's distinct banner. It then disables push and checks that the relay removes the registration.

Keep the `wallet-live-push` environment restricted to `main`. Tag runs dispatch the trusted `main` workflow, which verifies and checks out the exact tagged source. The environment needs the release eligibility URL, the Android Firebase client file as `ANDROID_FIREBASE_CONFIG_BASE64`, and `WALLET_PUSH_MAINNET_MNEMONIC` for a dedicated, admitted, unfunded mainnet single-key test wallet. Keep the FCM service account on the relay. This test submits no transactions and qualifies Android FCM only.
