/**
 * Client-side ceiling on a DELEGATED prove, after which the wallet stops waiting for the
 * remote prover and proves locally instead.
 *
 * Set to 30 s: well above healthy remote proves (~10-12 s even on loaded CI runners), while
 * staying inside the 48 s `MAINNET_PROOF_WINDOW_MS` so a silent or stalled remote prover
 * falls back to local/native proving before the proof window expires and without exhausting
 * `OFFSCREEN_PROOF_BUDGET_MS` (160 s).
 *
 * Its own module so that `guardian/proof-freshness.ts`, which the transaction constants
 * and the page bundles load, can read it without the SDK client.
 */
export const DELEGATED_PROVE_TIMEOUT_MS = 30_000;
