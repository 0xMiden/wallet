import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Page } from '@playwright/test';

import { expect, test, type GuardianAwareWalletPage } from '../fixtures/two-wallets';
import { readProveTelemetry, readRealmMarkers, type ProveTelemetryEntry } from '../harness/prove-telemetry-probe';
import { vaultBalanceByFaucetId, walletDiscoveredNativeFaucetId } from '../helpers/balance-truth';
import { loadMidenSdk } from '../helpers/dapp-confirm';
import { readTransactionRows, type TransactionRowSnapshot } from '../helpers/history';
import { mintFromPublicFaucet, publicFaucetApiUrl } from '../helpers/public-faucet';
import { waitForPublicNoteCommitment } from '../helpers/public-note-commitment';
import { fillRecoveryPhraseFields, type ChromeWalletPageApi } from '../helpers/wallet-page';

type Scheme = 'ecdsa' | 'falcon';
type ProveMode = 'delegate' | 'local';

interface StageDurationsMs {
  clickToStartMs?: number;
  creatingProposalMs?: number;
  signingProposalMs?: number;
  sendingPrePipelineMs?: number;
  tipPrepMs?: number;
  executeMs?: number;
  proveMarkerMs?: number;
  submitNodeMs?: number;
  applyStateMs?: number;
  postApplyToCompleteMs?: number;
  guardianSyncMs?: number;
  commitWaitMs?: number;
  deliverNoteMs?: number;
  settleWaitMs: number;
}

interface SendSample {
  mode: ProveMode;
  scheme: Scheme;
  trial: number;
  warmup: boolean;
  startedAtPageMs: number;
  clickToCompleteMs: number;
  clickToSettledMs: number;
  rowId: string;
  txId: string;
  feeBaseUnits?: string;
  stageTimestamps?: Record<string, number>;
  stages: StageDurationsMs;
  proveTelemetry?: ProveTelemetryEntry;
  markers: Array<{ ts: number; line: string }>;
}

interface DistributionStats {
  n: number;
  min: number;
  p50: number;
  mean: number;
  p95Linear: number;
  p95NearestRank: number;
  max: number;
}

interface MetricComparison {
  ecdsa?: DistributionStats;
  falcon?: DistributionStats;
  deltaMs?: {
    p50?: number;
    mean?: number;
    p95Linear?: number;
    p95NearestRank?: number;
  };
  ratio?: {
    p50?: number;
    mean?: number;
    p95Linear?: number;
    p95NearestRank?: number;
  };
}

const TRIAL_COUNT = 10;
const SEND_AMOUNT = '0.1';
const MIN_FUNDED_BALANCE = 50_000_000n;
const BADGE_TESTID = 'wallet-pq-badge';
const OUTPUT_JSON_PATH = path.resolve(process.cwd(), 'test-results/falcon-send-bench.json');

test.use({ injectFeeFaucet: false, trace: 'off', screenshot: 'off', video: 'off' });

function canonicalAddress(address: string): string {
  return address.split('_')[0] ?? address;
}

async function openPopup(wallet: ChromeWalletPageApi): Promise<Page> {
  const popup = await wallet.page.context().newPage();
  await popup.addInitScript(() => {
    const getViews = chrome.extension.getViews.bind(chrome.extension);
    chrome.extension.getViews = options => (options?.type === 'popup' ? [window] : getViews(options));
  });
  await popup.setViewportSize({ width: 360, height: 600 });
  await popup.goto(`chrome-extension://${wallet.extensionId}/popup.html`, { waitUntil: 'domcontentloaded' });
  return popup;
}

async function waitForConsumeAndFund(
  wallet: GuardianAwareWalletPage,
  label: string,
  address: string,
  rpcUrl: string
): Promise<string> {
  const faucetApi = publicFaucetApiUrl('testnet');
  if (!faucetApi) throw new Error('Testnet public faucet API URL is not configured');

  const { noteId } = await mintFromPublicFaucet(faucetApi, canonicalAddress(address));
  await waitForPublicNoteCommitment(rpcUrl, noteId);
  await wallet.triggerSync();

  const deadline = Date.now() + 240_000;
  const manualClaimAt = Date.now() + 30_000;
  let manualClaimRan = false;
  let nativeFaucetId: string | null = null;
  let balance = 0n;
  let completedConsume: TransactionRowSnapshot | undefined;

  while (Date.now() < deadline) {
    const rows = await readTransactionRows(wallet.page);
    const failed = rows.find(row => row.type === 'consume' && row.status === 3);
    if (failed) {
      throw new Error(`${label} funding consume failed: ${failed.rawError ?? failed.error ?? JSON.stringify(failed)}`);
    }

    completedConsume = rows.find(row => row.type === 'consume' && row.status === 2);
    nativeFaucetId = await walletDiscoveredNativeFaucetId(wallet.page);
    balance = nativeFaucetId ? await vaultBalanceByFaucetId(wallet.page, nativeFaucetId) : 0n;
    if (completedConsume && nativeFaucetId && balance >= MIN_FUNDED_BALANCE) {
      await wallet.waitForGuardianSettled(180_000);
      // eslint-disable-next-line no-console
      console.log(
        `[bench] ${label} funded: address=${address}, noteId=${noteId}, nativeFaucet=${nativeFaucetId}, vault=${balance.toString()}`
      );
      return nativeFaucetId;
    }

    const anyConsume = rows.some(row => row.type === 'consume');
    if (!anyConsume && !manualClaimRan && Date.now() >= manualClaimAt) {
      manualClaimRan = true;
      await wallet.claimAllNotes(180_000);
    }

    await wallet.page.waitForTimeout(1_000);
  }

  throw new Error(
    `${label} did not settle funded vault balance >= ${MIN_FUNDED_BALANCE} within 240s ` +
      `(nativeFaucetId=${nativeFaucetId}, balance=${balance.toString()}, completedConsume=${Boolean(completedConsume)})`
  );
}

async function switchWalletToFalcon(
  wallet: GuardianAwareWalletPage,
  address: string,
  seedPhrase: string[]
): Promise<void> {
  const popup = await openPopup(wallet);
  try {
    const gotIt = popup.getByRole('button', { name: 'Got it', exact: true });
    if (await gotIt.isVisible().catch(() => false)) {
      await gotIt.click();
    }
    await popup.getByRole('button', { name: 'Profile', exact: true }).click({ timeout: 30_000 });
    const security = popup
      .getByTestId('profile-scroll')
      .locator('section')
      .filter({ has: popup.getByRole('heading', { name: 'Security', exact: true }) });
    await security.getByTestId('Settings/CryptographyButton').click({ timeout: 30_000 });
    await expect(popup.getByRole('heading', { name: 'Cryptography', exact: true })).toBeVisible({ timeout: 30_000 });

    const openSwitchButton = popup.getByTestId('signature-scheme-open');
    await expect(openSwitchButton).toBeVisible({ timeout: 30_000 });
    const openDeadline = Date.now() + 90_000;
    while (Date.now() < openDeadline) {
      if (await openSwitchButton.isEnabled().catch(() => false)) break;
      const tryAgain = popup.getByRole('button', { name: 'Try again', exact: true });
      if (await tryAgain.isVisible().catch(() => false)) {
        await tryAgain.click().catch(() => {});
      }
      await popup.waitForTimeout(1_000);
    }
    await expect(openSwitchButton).toBeEnabled({ timeout: 10_000 });
    await openSwitchButton.click();
    await expect(popup.getByRole('heading', { name: 'Switch signature scheme', exact: true })).toBeVisible({
      timeout: 30_000
    });

    const falconRadio = popup.getByRole('radio', { name: 'Falcon', exact: true });
    await expect(falconRadio).toBeEnabled({ timeout: 60_000 });
    await popup.getByText('Falcon', { exact: true }).click();
    await expect(falconRadio).toBeChecked();

    const reviewButton = popup.getByRole('button', { name: 'Review switch', exact: true });
    await expect(reviewButton).toBeEnabled();
    await reviewButton.click();

    const review = popup.getByTestId('signature-scheme-review');
    await expect(review).toContainText(address);
    await popup.getByRole('button', { name: 'Confirm switch', exact: true }).click();
    await popup.waitForURL(/generating-transaction-full/, { timeout: 60_000 });

    const success = popup.getByRole('heading', { name: 'Signature scheme switched', exact: true });
    const firstSeedWord = popup.locator('#seed-phrase-input-0');
    await expect(success.or(firstSeedWord)).toBeVisible({ timeout: 180_000 });
    if (await firstSeedWord.isVisible()) {
      if (seedPhrase.length !== 12) {
        throw new Error(`Expected 12-word recovery phrase for Falcon switch, got ${seedPhrase.length}`);
      }
      await fillRecoveryPhraseFields(popup, seedPhrase);
      await popup.getByTestId('import-seed-submit').click();
    }
    await expect(success).toBeVisible({ timeout: 180_000 });
    await popup.getByRole('button', { name: 'Back to homepage', exact: true }).click();
    await expect(popup.getByTestId(BADGE_TESTID)).toBeVisible({ timeout: 120_000 });
  } finally {
    await popup.close().catch(() => {});
  }

  await wallet.waitForGuardianSettled(180_000);
}

function markerTs(markers: Array<{ ts: number; line: string }>, fragment: string): number | undefined {
  return markers.find(entry => entry.line.includes(fragment))?.ts;
}

function diffMs(start?: number, end?: number): number | undefined {
  if (typeof start !== 'number' || typeof end !== 'number') return undefined;
  return end - start;
}

async function measureOneSend(
  wallet: GuardianAwareWalletPage,
  scheme: Scheme,
  mode: ProveMode,
  trial: number,
  recipientAddress: string,
  tokenId: string
): Promise<SendSample> {
  const delegate = mode === 'delegate';
  await wallet.setDelegateProofEnabled(delegate);
  await wallet.navigateTo('/');
  await wallet.prepareSendReview({
    recipientAddress,
    amount: SEND_AMOUNT,
    tokenId,
    isPrivate: true
  });

  const beforeRowIds = new Set((await readTransactionRows(wallet.page)).map(row => row.id));
  const beforeTelemetryCount = (await readProveTelemetry(wallet.page)).length;
  const startedAtPageMs = await wallet.page.evaluate(() => Date.now());
  const wallStart = performance.now();

  await wallet.submitSendReview();
  await wallet.waitForSendSubmissionAccepted(120_000);

  const markerMap = new Map<string, { ts: number; line: string }>();
  const collectMarkers = async () => {
    const fresh = (await readRealmMarkers(wallet.page, 'offscreen')).filter(
      entry => entry.ts >= startedAtPageMs - 50
    );
    for (const entry of fresh) {
      const key = `${entry.ts}|${entry.line}`;
      if (!markerMap.has(key)) markerMap.set(key, entry);
    }
  };

  let completedRow: TransactionRowSnapshot | undefined;
  let clickToCompleteMs = 0;
  let pollTick = 0;
  const completeDeadline = Date.now() + 240_000;
  while (Date.now() < completeDeadline) {
    const rows = await readTransactionRows(wallet.page);
    const created = rows.find(row => row.type === 'send' && !beforeRowIds.has(row.id));
    if (pollTick % 5 === 0) await collectMarkers();
    pollTick += 1;
    if (created) {
      if (created.status === 3 || created.status === 4) {
        throw new Error(
          `${scheme} ${mode} trial=${trial} ended status=${created.status} stage=${created.stage ?? '?'}: ` +
            `${created.rawError ?? created.error ?? JSON.stringify(created)}`
        );
      }
      if (created.status === 2) {
        clickToCompleteMs = performance.now() - wallStart;
        completedRow = created;
        break;
      }
    }
    await wallet.page.waitForTimeout(100);
  }
  if (!completedRow) {
    throw new Error(`${scheme} ${mode} trial=${trial} did not reach Completed within 240s`);
  }

  await collectMarkers();
  await wallet.waitForGuardianSettled(180_000);
  const clickToSettledMs = performance.now() - wallStart;

  const drainDeadline = Date.now() + 3_000;
  while (Date.now() < drainDeadline) {
    await collectMarkers();
    if ([...markerMap.values()].some(entry => entry.line.includes('guardianPipeline apply returned'))) break;
    await wallet.page.waitForTimeout(100);
  }

  const markers = [...markerMap.values()].sort((a, b) => a.ts - b.ts);
  const telemetryEntries = (await readProveTelemetry(wallet.page)).slice(beforeTelemetryCount);
  const telemetryEntry = telemetryEntries.at(-1);
  const enteredTs = markerTs(markers, `guardianPipeline entered delegateTransaction=${delegate}`);
  const tipPrepTs = markerTs(markers, 'guardianPipeline preparing current tip');
  const execStartTs = markerTs(markers, 'guardianPipeline calling executeRequest at current tip');
  const execEndTs = markerTs(markers, 'guardianPipeline executeRequest returned; proving');
  const proveDelegatedTs = markerTs(markers, 'guardianPipeline delegated prove, remoteProver=set');
  const proveLocalTs = markerTs(markers, 'guardianPipeline proving in the prove worker');
  const proveFallbackTs = markerTs(markers, 'guardianPipeline delegated prove FAILED');
  const proveEndTs = markerTs(markers, 'guardianPipeline prove returned; submitting');
  const submitEndTs = markerTs(markers, 'guardianPipeline submit returned; applying');
  const applyEndTs = markerTs(markers, 'guardianPipeline apply returned');
  const proveStartTs = delegate ? proveDelegatedTs : proveLocalTs;

  expect(completedRow.transactionId).toBeTruthy();
  expect(enteredTs).toBeDefined();
  expect(execStartTs).toBeDefined();
  expect(execEndTs).toBeDefined();
  expect(proveEndTs).toBeDefined();
  expect(submitEndTs).toBeDefined();
  expect(applyEndTs).toBeDefined();
  expect(proveDelegatedTs !== undefined).toBe(delegate);
  expect(proveLocalTs !== undefined).toBe(!delegate);
  expect(proveFallbackTs).toBeUndefined();
  expect(telemetryEntry?.fellBack ?? false).toBe(false);
  expect(Boolean(telemetryEntry?.failed)).toBe(false);

  const st = completedRow.stageTimestamps ?? {};
  const completePageMs = startedAtPageMs + clickToCompleteMs;
  const firstStageTs = st.syncing ?? st['creating-proposal'];

  const stages: StageDurationsMs = {
    clickToStartMs: diffMs(startedAtPageMs, firstStageTs),
    creatingProposalMs: diffMs(st['creating-proposal'], st['signing-proposal']),
    signingProposalMs: diffMs(st['signing-proposal'], st.sending),
    sendingPrePipelineMs: diffMs(st.sending, enteredTs),
    tipPrepMs: diffMs(tipPrepTs, execStartTs),
    executeMs: diffMs(execStartTs, execEndTs),
    proveMarkerMs: diffMs(proveStartTs ?? execEndTs, proveEndTs),
    submitNodeMs: diffMs(proveEndTs, submitEndTs),
    applyStateMs: diffMs(submitEndTs, applyEndTs),
    postApplyToCompleteMs: diffMs(applyEndTs, completePageMs),
    guardianSyncMs: diffMs(st['guardian-syncing'], st['guardian-synced']),
    commitWaitMs: diffMs(st.confirming, st.delivering),
    deliverNoteMs: diffMs(st.delivering, completePageMs),
    settleWaitMs: clickToSettledMs - clickToCompleteMs
  };

  const tag = trial === 0 ? `${mode}:warmup` : `${mode}:#${trial}/${TRIAL_COUNT}`;
  // eslint-disable-next-line no-console
  console.log(
    `[bench] ${scheme.toUpperCase().padEnd(6)} ${tag.padEnd(16)} ` +
      `e2e=${Math.round(clickToCompleteMs)}ms ` +
      `settled=${Math.round(clickToSettledMs)}ms ` +
      `proposal+sign=${Math.round((stages.creatingProposalMs ?? 0) + (stages.signingProposalMs ?? 0))}ms ` +
      `exec=${Math.round(stages.executeMs ?? 0)}ms ` +
      `prove=${Math.round(stages.proveMarkerMs ?? telemetryEntry?.durationMs ?? 0)}ms ` +
      `submit=${Math.round(stages.submitNodeMs ?? 0)}ms ` +
      `commit=${Math.round(stages.commitWaitMs ?? 0)}ms ` +
      `deliver=${Math.round(stages.deliverNoteMs ?? 0)}ms ` +
      `fee=${completedRow.feeAmount ?? '?'} tx=${completedRow.transactionId}`
  );

  return {
    mode,
    scheme,
    trial,
    warmup: trial === 0,
    startedAtPageMs,
    clickToCompleteMs,
    clickToSettledMs,
    rowId: completedRow.id,
    txId: completedRow.transactionId ?? '',
    feeBaseUnits: completedRow.feeAmount,
    stageTimestamps: completedRow.stageTimestamps,
    stages,
    proveTelemetry: telemetryEntry,
    markers
  };
}

function percentileLinear(sorted: number[], p: number): number {
  const pos = p * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const loVal = sorted[lo]!;
  const hiVal = sorted[hi]!;
  return loVal + (pos - lo) * (hiVal - loVal);
}

function summarize(values: number[]): DistributionStats | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  const mean = sorted.reduce((acc, v) => acc + v, 0) / n;
  return {
    n,
    min: sorted[0]!,
    p50: percentileLinear(sorted, 0.5),
    mean,
    p95Linear: percentileLinear(sorted, 0.95),
    p95NearestRank: sorted[Math.ceil(0.95 * n) - 1]!,
    max: sorted[n - 1]!
  };
}

function compareMetric(
  samples: SendSample[],
  mode: ProveMode,
  extract: (sample: SendSample) => number | undefined
): MetricComparison {
  const ecdsaVals = samples
    .filter(s => s.mode === mode && s.scheme === 'ecdsa' && !s.warmup)
    .map(extract)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const falconVals = samples
    .filter(s => s.mode === mode && s.scheme === 'falcon' && !s.warmup)
    .map(extract)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));

  const ecdsa = summarize(ecdsaVals);
  const falcon = summarize(falconVals);
  if (!ecdsa || !falcon) return { ecdsa, falcon };

  return {
    ecdsa,
    falcon,
    deltaMs: {
      p50: falcon.p50 - ecdsa.p50,
      mean: falcon.mean - ecdsa.mean,
      p95Linear: falcon.p95Linear - ecdsa.p95Linear,
      p95NearestRank: falcon.p95NearestRank - ecdsa.p95NearestRank
    },
    ratio: {
      p50: ecdsa.p50 > 0 ? falcon.p50 / ecdsa.p50 : undefined,
      mean: ecdsa.mean > 0 ? falcon.mean / ecdsa.mean : undefined,
      p95Linear: ecdsa.p95Linear > 0 ? falcon.p95Linear / ecdsa.p95Linear : undefined,
      p95NearestRank: ecdsa.p95NearestRank > 0 ? falcon.p95NearestRank / ecdsa.p95NearestRank : undefined
    }
  };
}

function buildModeSummary(samples: SendSample[], mode: ProveMode) {
  const metrics = {
    clickToCompleteMs: compareMetric(samples, mode, s => s.clickToCompleteMs),
    clickToSettledMs: compareMetric(samples, mode, s => s.clickToSettledMs),
    creatingProposalMs: compareMetric(samples, mode, s => s.stages.creatingProposalMs),
    signingProposalMs: compareMetric(samples, mode, s => s.stages.signingProposalMs),
    sendingPrePipelineMs: compareMetric(samples, mode, s => s.stages.sendingPrePipelineMs),
    tipPrepMs: compareMetric(samples, mode, s => s.stages.tipPrepMs),
    executeMs: compareMetric(samples, mode, s => s.stages.executeMs),
    proveTelemetryMs: compareMetric(samples, mode, s => s.proveTelemetry?.durationMs),
    proveMarkerMs: compareMetric(samples, mode, s => s.stages.proveMarkerMs),
    submitNodeMs: compareMetric(samples, mode, s => s.stages.submitNodeMs),
    applyStateMs: compareMetric(samples, mode, s => s.stages.applyStateMs),
    postApplyToCompleteMs: compareMetric(samples, mode, s => s.stages.postApplyToCompleteMs),
    guardianSyncMs: compareMetric(samples, mode, s => s.stages.guardianSyncMs),
    commitWaitMs: compareMetric(samples, mode, s => s.stages.commitWaitMs),
    deliverNoteMs: compareMetric(samples, mode, s => s.stages.deliverNoteMs),
    feeBaseUnits: compareMetric(samples, mode, s => (s.feeBaseUnits !== undefined ? Number(s.feeBaseUnits) : undefined))
  };

  const pairedDeltasMs: number[] = [];
  for (let trial = 1; trial <= TRIAL_COUNT; trial++) {
    const e = samples.find(s => s.mode === mode && s.scheme === 'ecdsa' && s.trial === trial);
    const f = samples.find(s => s.mode === mode && s.scheme === 'falcon' && s.trial === trial);
    if (e && f) pairedDeltasMs.push(f.clickToCompleteMs - e.clickToCompleteMs);
  }

  return {
    metrics,
    pairedClickToCompleteDeltaMs: summarize(pairedDeltasMs),
    pairedClickToCompleteDeltasRawMs: pairedDeltasMs
  };
}

function fmtMs(value?: number): string {
  return value === undefined ? 'n/a' : `${(value / 1000).toFixed(2)}s (${Math.round(value)}ms)`;
}

function printSummary(summary: Record<ProveMode, ReturnType<typeof buildModeSummary>>): void {
  for (const mode of ['delegate', 'local'] as const) {
    const m = summary[mode].metrics;
    // eslint-disable-next-line no-console
    console.log(`\n=== TESTNET SEND BENCHMARK SUMMARY (${mode.toUpperCase()}, N=${TRIAL_COUNT}) ===`);
    for (const [name, cmp] of Object.entries(m)) {
      if (!cmp.ecdsa || !cmp.falcon) continue;
      const dP95 = cmp.deltaMs?.p95Linear;
      const rP95 = cmp.ratio?.p95Linear;
      // eslint-disable-next-line no-console
      console.log(
        `  ${name.padEnd(23)} ` +
          `ECDSA[p50=${Math.round(cmp.ecdsa.p50)} p95=${Math.round(cmp.ecdsa.p95Linear)} max=${Math.round(cmp.ecdsa.max)}]  ` +
          `FALCON[p50=${Math.round(cmp.falcon.p50)} p95=${Math.round(cmp.falcon.p95Linear)} max=${Math.round(cmp.falcon.max)}]  ` +
          `deltaP95=${dP95 !== undefined ? `${dP95 >= 0 ? '+' : ''}${Math.round(dP95)}ms` : 'n/a'} ` +
          `ratioP95=${rP95 !== undefined ? `${rP95.toFixed(2)}x` : 'n/a'}`
      );
    }
    const e2e = m.clickToCompleteMs;
    if (e2e.ecdsa && e2e.falcon) {
      // eslint-disable-next-line no-console
      console.log(
        `HEADLINE (${mode}): E2E p95(linear) ECDSA=${fmtMs(e2e.ecdsa.p95Linear)} vs Falcon=${fmtMs(e2e.falcon.p95Linear)} ` +
          `| delta=${fmtMs(e2e.deltaMs?.p95Linear)} | ratio=${e2e.ratio?.p95Linear?.toFixed(2)}x | ` +
          `p95(nearest-rank/max) ECDSA=${fmtMs(e2e.ecdsa.p95NearestRank)} vs Falcon=${fmtMs(e2e.falcon.p95NearestRank)}`
      );
    }
  }
}

test('benchmark end-to-end Falcon vs ECDSA Guardian send latency on Testnet', async ({ walletA, walletB, envConfig }) => {
  test.setTimeout(45 * 60 * 1000);
  expect(envConfig.name).toBe('testnet');

  const { address: addressA } = await walletA.createGuardianWallet(envConfig.guardianUrl);
  walletA.trackGuardianCommitments();

  const { address: addressB, seedPhrase: seedPhraseB } = await walletB.createGuardianWallet(envConfig.guardianUrl);
  walletB.trackGuardianCommitments();

  const nativeFaucetIdA = await waitForConsumeAndFund(walletA, 'ECDSA(A)', addressA, envConfig.rpcUrl);
  const nativeFaucetIdB = await waitForConsumeAndFund(walletB, 'Falcon(B)', addressB, envConfig.rpcUrl);
  expect(nativeFaucetIdA).toBe(nativeFaucetIdB);

  await switchWalletToFalcon(walletB, addressB, seedPhraseB);

  const authA = await walletA.getGuardianAuthInfo(addressA);
  const authB = await walletB.getGuardianAuthInfo(addressB);
  expect(authA.error).toBeUndefined();
  expect(authA.signerSchemes).toEqual(['ecdsa', 'ecdsa']);
  expect(authA.guardianScheme).toBe('ecdsa');
  expect(authB.error).toBeUndefined();
  expect(authB.signerSchemes).toEqual(['falcon', 'falcon']);
  expect(authB.guardianScheme).toBe('ecdsa');

  const sdk = await loadMidenSdk();
  const { account } = new sdk.AccountBuilder(crypto.getRandomValues(new Uint8Array(32)))
    .withNoAuthComponent()
    .withBasicWalletComponent()
    .build();
  const recipientAddress = sdk.Address.fromAccountId(account.id(), 'BasicWallet').toBech32(sdk.NetworkId.testnet());

  const samples: SendSample[] = [];

  for (const mode of ['delegate', 'local'] as const) {
    samples.push(await measureOneSend(walletA, 'ecdsa', mode, 0, recipientAddress, nativeFaucetIdA));
    samples.push(await measureOneSend(walletB, 'falcon', mode, 0, recipientAddress, nativeFaucetIdB));

    for (let trial = 1; trial <= TRIAL_COUNT; trial++) {
      samples.push(await measureOneSend(walletA, 'ecdsa', mode, trial, recipientAddress, nativeFaucetIdA));
      samples.push(await measureOneSend(walletB, 'falcon', mode, trial, recipientAddress, nativeFaucetIdB));
    }
  }

  const afterAuthA = await walletA.getGuardianAuthInfo(addressA);
  const afterAuthB = await walletB.getGuardianAuthInfo(addressB);
  expect(afterAuthA.signerSchemes).toEqual(['ecdsa', 'ecdsa']);
  expect(afterAuthB.signerSchemes).toEqual(['falcon', 'falcon']);

  const summary = {
    delegate: buildModeSummary(samples, 'delegate'),
    local: buildModeSummary(samples, 'local')
  };

  fs.mkdirSync(path.dirname(OUTPUT_JSON_PATH), { recursive: true });
  fs.writeFileSync(
    OUTPUT_JSON_PATH,
    `${JSON.stringify(
      {
        recordedAt: new Date().toISOString(),
        environment: envConfig,
        guardianUrl: envConfig.guardianUrl,
        walletAAddress: addressA,
        walletBAddress: addressB,
        recipientAddress,
        sendAmountMiden: SEND_AMOUNT,
        isPrivate: true,
        trialCountPerMode: TRIAL_COUNT,
        authBefore: { ecdsa: authA, falcon: authB },
        authAfter: { ecdsa: afterAuthA, falcon: afterAuthB },
        summary,
        samples
      },
      null,
      2
    )}\n`
  );

  printSummary(summary);
});
