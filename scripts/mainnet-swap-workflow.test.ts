/** @jest-environment node */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import YAML from 'yaml';

const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
function object(value: unknown): Record<string, unknown> {
  if (!record(value)) throw new Error('Expected workflow mapping');
  return value;
}
const document = object(
  YAML.parse(readFileSync(resolve(__dirname, '../.github/workflows/e2e-mainnet-nightly.yml'), 'utf8'))
);
const jobs = object(document.jobs);

function runAgglayerPreflight(env: NodeJS.ProcessEnv) {
  const agglayer = object(jobs['mainnet-agglayer']);
  const preflight = Array.isArray(agglayer.steps)
    ? agglayer.steps.filter(record).find(entry => entry.id === 'agglayer-indexer-preflight')
    : undefined;
  if (typeof preflight?.run !== 'string') throw new Error('Missing AggLayer indexer preflight command');
  return spawnSync('bash', ['-e', '-c', preflight.run], {
    cwd: resolve(__dirname, '..'),
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ...env },
    timeout: 15_000
  });
}

describe('mainnet nightly AggLayer preflight and runner hygiene', () => {
  it('starts the actual AggLayer preflight bundle without opening a wallet', () => {
    const result = runAgglayerPreflight({ E2E_NETWORK: 'testnet' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('AggLayer indexer preflight failed before opening the wallet.');
  }, 20_000);

  it.each([
    { fixture: 'empty history', probeStatus: 200, total: 0, malformed: false, exit: 0 },
    { fixture: '21-page history', probeStatus: 200, total: 201, malformed: false, exit: 0 },
    { fixture: 'malformed deposit', probeStatus: 200, total: 1, malformed: true, exit: 1 },
    { fixture: 'incomplete page', probeStatus: 200, total: 1, malformed: false, empty: true, exit: 1 },
    { fixture: 'HTTP 404', probeStatus: 404, total: 0, malformed: false, exit: 1 }
  ])(
    'marks the AggLayer indexer ready only after a successful single-page probe ($fixture)',
    ({ probeStatus, total, malformed, empty = false, exit }) => {
      const directory = mkdtempSync(resolve(tmpdir(), 'nightly-agglayer-preflight-'));
      try {
        const output = resolve(directory, 'outputs');
        const calls = resolve(directory, 'calls');
        const preload = resolve(directory, 'fetch.cjs');
        const configUrl = 'https://raw.githubusercontent.com/0xMiden/wallet-config/main/mainnet.json';
        const address = '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf';
        const indexerUrls = Array.from(
          { length: Math.max(1, Math.ceil(total / 10)) },
          (_, page) =>
            `https://bridge-cedar-miden.eu-north-3.gateway.fm/api/bridges/${address}?limit=10&offset=${page * 10}`
        );
        const config = {
          supportedEvmChains: {
            ethereum: { chainId: 1, bridges: { agglayer: { contractAddress: `0x${'1'.repeat(40)}` } } }
          }
        };
        writeFileSync(output, '');
        writeFileSync(calls, '');
        writeFileSync(
          preload,
          `const { appendFileSync } = require('node:fs');
globalThis.fetch = async url => {
  appendFileSync(${JSON.stringify(calls)}, url + '\\n');
  if (url === ${JSON.stringify(configUrl)}) return Response.json(${JSON.stringify(config)});
  const page = ${JSON.stringify(indexerUrls)}.indexOf(url);
  if (page === -1) throw new Error('Unexpected preflight request');
  const offset = page * 10;
  const deposits = Array.from({ length: ${empty} ? 0 : Math.min(10, ${total} - offset) }, (_, index) => ({
    network_id: 1,
    dest_net: 0,
    dest_addr: ${JSON.stringify(address)},
    deposit_cnt: ${malformed} ? 'unreadable' : offset + index,
    amount: '1',
    global_index: String(offset + index),
    ready_for_claim: false
  }));
  return Response.json({ deposits, total_cnt: ${total} }, { status: ${probeStatus} });
};`
        );
        const result = runAgglayerPreflight({
          E2E_NETWORK: 'mainnet',
          E2E_MAINNET_EVM_KEY: '0x' + '1'.padStart(64, '0'),
          GITHUB_OUTPUT: output,
          NODE_OPTIONS: `--require ${JSON.stringify(preload)}`
        });
        expect(result.status).toBe(exit);
        expect(readFileSync(output, 'utf8')).toBe(exit === 0 ? 'indexed=true\n' : '');
        expect(readFileSync(calls, 'utf8').trim().split('\n')).toEqual([configUrl, indexerUrls[0]]);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
    20_000
  );

  it('requires the complete AggLayer history before opening the wallet or depositing ETH', () => {
    const source = readFileSync(
      resolve(__dirname, '../playwright/e2e/tests/mainnet/mainnet-agglayer-loop.spec.ts'),
      'utf8'
    );
    const loop = source.indexOf("test('loops ETH from Ethereum to Miden and back over AggLayer'");
    const openWallet = source.indexOf('await openPlainAccount(walletA)');
    const deposit = source.indexOf('bridgeEthToMiden({');
    expect(loop).toBeGreaterThanOrEqual(0);
    expect(openWallet).toBeGreaterThan(loop);
    expect(deposit).toBeGreaterThan(openWallet);
    expect(source.slice(loop, openWallet)).toMatch(
      /^ {2}await fetchIndexedDeposits\(\s*AGGLAYER_INDEXER,\s*evm\.address(?:,|\))/m
    );
  });

  it('reserves landing, bridge-out, exit and verification time before an AggLayer deposit', () => {
    const source = readFileSync(
      resolve(__dirname, '../playwright/e2e/tests/mainnet/mainnet-agglayer-loop.spec.ts'),
      'utf8'
    );
    const deposit = source.match(/bridgeEthToMiden\(\{[\s\S]*?\n {2}\);/)?.[0];
    expect(deposit?.replace(/\s+/g, ' ')).toContain(
      'latestDepositAtMs: started + TEST_MS - LANDING_MS - BRIDGE_OUT_MS - EXIT_WAIT_MS - VERIFY_MS'
    );
  });

  it.each([true, false])('installs xvfb only when missing (installed: %s)', installed => {
    const bin = mkdtempSync(resolve(tmpdir(), 'nightly-xvfb-'));
    try {
      writeFileSync(resolve(bin, 'sudo'), '#!/bin/sh\nprintf \'%s\\n\' "$*"\n', { mode: 0o700 });
      if (installed) {
        writeFileSync(resolve(bin, 'xvfb-run'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
      }
      for (const name of ['mainnet-nightly', 'mainnet-agglayer']) {
        const jobSteps = object(jobs[name]).steps;
        if (!Array.isArray(jobSteps)) throw new Error(`Missing steps in ${name}`);
        const install = jobSteps.filter(record).find(entry => entry.name === 'Install xvfb');
        if (typeof install?.run !== 'string') throw new Error(`Missing xvfb script in ${name}`);
        const output = execFileSync('/bin/bash', ['-e', '-c', install.run], {
          encoding: 'utf8',
          env: { ...process.env, PATH: bin }
        });
        expect(output === '').toBe(installed);
        expect(output.includes('apt-get install -y xvfb')).toBe(!installed);
      }
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it('uploads only safe summary and report artifact paths across all nightly jobs', () => {
    const forbidden = /profile|trace|note[-.]file|process[-.]log|results\.json/i;
    const uploads: { job: string; path: string }[] = [];
    for (const [jobName, rawJob] of Object.entries(jobs)) {
      const steps = object(rawJob).steps;
      if (!Array.isArray(steps)) continue;
      for (const step of steps.filter(record)) {
        if (typeof step.uses === 'string' && step.uses.startsWith('actions/upload-artifact@')) {
          const uploadPath = object(step.with).path;
          if (typeof uploadPath !== 'string') throw new Error(`Upload artifact path missing in ${jobName}`);
          for (const line of uploadPath
            .split('\n')
            .map(entry => entry.trim())
            .filter(Boolean)) {
            uploads.push({ job: jobName, path: line });
          }
        }
      }
    }
    expect(uploads.length).toBeGreaterThanOrEqual(4);
    for (const { path } of uploads) {
      expect(path).not.toMatch(forbidden);
      const isEncryptedVideo = path.endsWith('.mp4.cms');
      const isSafeReport = /\.(json|md)$/.test(path);
      expect(isEncryptedVideo || isSafeReport).toBe(true);
    }
  });
});
