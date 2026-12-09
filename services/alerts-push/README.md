# Bread Alerts Push Service (`services/alerts-push`)

Privacy-preserving Cloudflare Worker + D1 alerting & push relay for Bread Wallet across iOS (APNs), Android (FCM), Extension MV3, and Desktop.

## Security & Privacy Guarantees
- **Domain-separated identity**: Clients authenticate with secp256k1 key `m/44'/5063758'/1001'/0'` (`'miden alerts'`), unlinked from Miden addresses, Perps/Predictions EVM keys, and backup sync keys.
- **Zero-egress by default**: Clients never contact this service unless `remotePushOptIn === true`.
- **No sensitive plaintext over APNs/FCM**: Outbound APNs/FCM alert text is validated by `src/push/redact.ts` and refuses dollar amounts, balances, position sizes, PnL, liquidation prices, or Miden addresses.
- **X25519-HKDF-AES-256-GCM E2EE**: Rich payload details are sealed to each registered device's ephemeral X25519 key (`e2ee_public_key`) with AAD `${profileId}:${deviceId}:${eventId}`.
- **Ephemeral 1Click & k-anonymous NoteTag**: 1Click rules enforce `<= 24h` TTL and hard-delete on terminal state; Miden NoteTag wakeups allow at most `14`-bit prefixes.

## Development & Tests
```bash
yarn build
yarn test
```
