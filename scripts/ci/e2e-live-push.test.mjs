import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { checkLivePushRelay, hasNewRelayNotification, livePushDeleteAcknowledged } from './e2e-live-push.mjs';

test('the release preflight keeps the pinned main revision when main advances', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'live-push-release-'));
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GITHUB_REPOSITORY: '0xMiden/wallet',
    GITHUB_REF: 'refs/heads/main'
  };
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  try {
    git('init', '-q', '--initial-branch=main');
    git('commit', '-q', '--allow-empty', '-m', 'Pinned release');
    const pinned = git('rev-parse', 'HEAD');
    git('tag', 'v1.20.0', pinned);
    git('commit', '-q', '--allow-empty', '-m', 'Main advances');
    const tip = git('rev-parse', 'HEAD');
    git('update-ref', 'refs/remotes/origin/main', tip);
    git('switch', '-q', '--detach', pinned);
    git('commit', '-q', '--allow-empty', '-m', 'Untrusted branch');
    const untrusted = git('rev-parse', 'HEAD');

    const workflow = readFileSync(new URL('../../.github/workflows/e2e-live-push.yml', import.meta.url), 'utf8');
    const proof = workflow.match(
      /      - name: Verify the release source\n[^]*?        run: \|\n((?: {10}[^\n]*\n)+)/
    )?.[1];
    assert.ok(proof);
    const script = proof.replace(/^ {10}/gm, '');
    const verify = (ref, sha) =>
      spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
        cwd,
        env: { ...env, SOURCE_REF: ref, SOURCE_SHA: sha },
        encoding: 'utf8'
      });
    const main = verify('main', pinned);
    assert.equal(main.status, 0, 'the pinned main revision must survive main moving forward');
    assert.equal(git('rev-parse', 'HEAD'), pinned);
    assert.equal(verify('main', untrusted).status, 1, 'a detached revision outside main must fail');
    assert.equal(verify('v1.20.0', tip).status, 1, 'the tag must still match the exact revision');
    assert.equal(verify('v1.20.0', pinned).status, 0);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('fails when published mainnet or testnet does not enable Android push', async () => {
  for (const network of ['mainnet', 'testnet']) {
    const requested = [];
    await assert.rejects(
      checkLivePushRelay(network, async url => {
        requested.push(url);
        return Response.json({ network, features: {}, alerts: { serviceUrl: 'https://push.example' } });
      }),
      /does not enable an HTTPS Android alerts relay/
    );
    assert.deepEqual(requested, [`https://raw.githubusercontent.com/0xMiden/wallet-config/main/${network}.json`]);
  }
});

test('preflight confirms the published relay identifies itself on its health route', async () => {
  const requested = [];
  const fetchConfig = async url => {
    requested.push(url);
    return url.endsWith('/healthz')
      ? Response.json({ service: 'alerts-push', ok: true })
      : Response.json({
          network: 'mainnet',
          features: { alertsPush: true },
          alerts: { serviceUrl: 'https://push.example/base', platforms: { android: true } }
        });
  };
  assert.equal(await checkLivePushRelay('mainnet', fetchConfig), 'https://push.example/base');
  assert.equal(requested.at(-1), 'https://push.example/base/healthz');
});

test('acceptance needs a new OS notification with the relay banner', () => {
  const relay = { id: 6001, title: 'Bread', body: 'Open Bread to view your test alert.' };
  const local = { id: 6002, title: 'Bread', body: 'Open Bread to verify notification settings.' };
  assert.equal(hasNewRelayNotification([], [local]), false);
  assert.equal(hasNewRelayNotification([relay], [relay]), false);
  assert.equal(hasNewRelayNotification([relay], [relay, { ...relay, id: 6003 }]), true);
});

test('relay cleanup needs an explicit deletion acknowledgement', () => {
  assert.equal(livePushDeleteAcknowledged({ deleted: true }), true);
  for (const body of [{ deleted: false }, { deleted: 'true' }, {}, null, 'not an object']) {
    assert.equal(livePushDeleteAcknowledged(body), false);
  }
});
