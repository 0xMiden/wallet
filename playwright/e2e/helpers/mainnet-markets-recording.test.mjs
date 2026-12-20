import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createPrivateMarketsRecording } from './mainnet-markets-recording.ts';
const extension = 'abcdefghijklmnopabcdefghijklmnop';
const clips = ['01-funded', '02-market', '03-order', '04-position', '05-closed', '06-withdrawal'];

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'markets-recording-unit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const browser = {
    address: `chrome-extension://${extension}/sidepanel.html#/markets`,
    state: 'safe',
    frames: [],
    screenshotStyles: [],
    requireSettledCalls: [],
    url() {
      return this.address;
    },
    isClosed: () => false,
    async evaluate(_guard, args) {
      this.sensitive = args.sensitive;
      this.submissionSpinner = args.submissionSpinner;
      this.requireSettledCalls.push(Boolean(args.requireSettled));
      return this.state;
    },
    async screenshot(options) {
      this.screenshotStyles.push(options.style);
      this.frames.push(this.frames.length);
      return Buffer.from(`synthetic frame ${this.frames.length} ${this.state}`);
    },
    async setViewportSize() {}
  };
  const env = { E2E_NETWORK: 'mainnet', MARKETS_PRIVATE_RECORDING_DIR: directory };
  return { directory, browser, env };
}

test('private scoped frames stay off by default and reject a public folder or other page', async t => {
  const { directory, browser, env } = await fixture(t);
  for (const options of [{}, { ...env, E2E_NETWORK: 'testnet' }, env]) {
    if (options === env) await chmod(directory, 0o755);
    const recorder = await createPrivateMarketsRecording(browser, extension, 'perps', options);
    await recorder.shot('01-funded', 'perps-root');
    await recorder.finish();
  }
  await chmod(directory, 0o700);
  browser.address = `chrome-extension://${extension}/fullpage.html#/import`;
  const recorder = await createPrivateMarketsRecording(browser, extension, 'perps', env);
  await recorder.shot('01-funded', 'perps-root');
  await recorder.finish();
  assert.deepEqual(browser.frames, []);
  assert.deepEqual(await readdir(directory), []);
});

test('a route transition is skipped until the order spinner appears in privacy-styled live frames', async t => {
  const { directory, browser, env } = await fixture(t);
  const recorder = await createPrivateMarketsRecording(browser, extension, 'predictions', env);
  await recorder.shot('01-funded', 'predictions-root');
  let actions = 0;
  await recorder.motion('02-market', ['predictions-root', 'predictions-event-detail'], async () => {
    actions++;
    await new Promise(done => setImmediate(done));
  });
  await recorder.motion('04-position', ['predictions-order-entry', 'predictions-root'], async () => {
    browser.state = 'transition';
    await new Promise(done => setTimeout(done, 55));
    browser.state = 'submitting';
    await new Promise(done => setTimeout(done, 80));
    browser.state = 'safe';
  });
  for (const clip of clips.slice(2)) await recorder.shot(clip, 'predictions-root');
  assert.equal(actions, 1);
  assert.deepEqual(await readdir(directory), []);
  await recorder.finish();
  assert.ok(browser.frames.length >= 7, 'must capture before and after the real action');
  const path = join(directory, 'predictions');
  const manifest = JSON.parse(await readFile(join(path, 'complete.json'), 'utf8'));
  assert.deepEqual(
    { ...manifest, clips: manifest.clips.map(clip => clip.name) },
    {
      version: 1,
      venue: 'predictions',
      fps: 24,
      width: 400,
      height: 900,
      clips
    }
  );
  assert.ok(manifest.clips[1].frames >= 3);
  assert.equal((await readdir(join(path, '02-market')))[0], '00000.jpg');
  const positionFrames = await Promise.all(
    (await readdir(join(path, '04-position'))).sort().map(file => readFile(join(path, '04-position', file), 'utf8'))
  );
  assert.ok(positionFrames.slice(1, -1).some(frame => frame.endsWith('submitting')));
  assert.ok(positionFrames.every(frame => !frame.endsWith('transition')));
  assert.deepEqual(
    positionFrames.map(frame => Number(frame.split(' ')[2])),
    positionFrames.map(frame => Number(frame.split(' ')[2])).sort((a, b) => a - b)
  );
  assert.ok(browser.screenshotStyles.every(style => style === `${browser.sensitive} { display: none !important; }`));
  assert.match(browser.sensitive, /perps-withdraw/);
  assert.match(browser.sensitive, /predictions-withdraw/);
  assert.match(browser.sensitive, /unlock-password/);
  assert.match(browser.sensitive, /unlock-passcode/);
  assert.match(browser.sensitive, /role="alertdialog"/);
  assert.equal(
    browser.submissionSpinner,
    '[data-testid="predictions-order-submit"][aria-busy="true"], [data-testid="predictions-order-submit"] [data-testid="flow-spinner"]'
  );
});

test('before and after frames alone cannot qualify as motion', async t => {
  const { directory, browser, env } = await fixture(t);
  const recorder = await createPrivateMarketsRecording(browser, extension, 'perps', env);
  for (const clip of clips) await recorder.shot(clip, 'perps-root');
  await recorder.motion('02-market', ['perps-root'], async () => new Promise(done => setImmediate(done)));
  await recorder.motion('04-position', ['perps-root'], async () => new Promise(done => setImmediate(done)));
  await recorder.finish();
  assert.equal(
    browser.submissionSpinner,
    '[data-testid="perps-order-swipe"][aria-busy="true"], [data-testid="perps-order-swipe"] [data-testid="flow-spinner"]'
  );
  assert.deepEqual(await readdir(directory), []);
});

test('an auth overlay during motion invalidates earlier safe frames', async t => {
  const { directory, browser, env } = await fixture(t);
  const recorder = await createPrivateMarketsRecording(browser, extension, 'perps', env);
  for (const clip of clips) await recorder.shot(clip, 'perps-root');
  await recorder.motion('04-position', ['perps-root'], async () => {
    browser.state = 'blocked';
    await new Promise(done => setImmediate(done));
    browser.state = 'safe';
  });
  await recorder.motion('04-position', ['perps-root'], async () => {
    browser.state = 'submitting';
    await new Promise(done => setImmediate(done));
    browser.state = 'safe';
  });
  await recorder.finish();
  assert.deepEqual(await readdir(directory), []);
});

test('an unsafe or failed live action has no complete recording and leaves action errors intact', async t => {
  const { directory, browser, env } = await fixture(t);
  const recorder = await createPrivateMarketsRecording(browser, extension, 'perps', env);
  browser.state = 'blocked';
  await recorder.shot('01-funded', 'perps-root');
  assert.deepEqual(browser.frames, []);
  browser.state = 'safe';
  await assert.rejects(
    recorder.motion('02-market', ['perps-root'], async () => {
      throw new Error('original action error');
    }),
    /original action error/
  );
  for (const clip of clips) await recorder.shot(clip, 'perps-root');
  await recorder.finish();
  assert.deepEqual(await readdir(directory), []);
});

test('shot and motion wait for view settle before freezing final frames', async t => {
  const { directory, browser, env } = await fixture(t);
  const originalEvaluate = browser.evaluate.bind(browser);
  let shotPolls = 0;
  let endPolls = 0;
  let checkEndView = false;
  browser.evaluate = async (guard, args) => {
    if (args.requireSettled && browser.state === 'transition') {
      if (!checkEndView) {
        shotPolls += 1;
        if (shotPolls >= 3) browser.state = 'safe';
      } else if (args.approvedViews.length === 1 && args.approvedViews[0] === 'predictions-root') {
        endPolls += 1;
        if (endPolls >= 3) browser.state = 'safe';
      }
    }
    return originalEvaluate(guard, args);
  };

  const recorder = await createPrivateMarketsRecording(browser, extension, 'predictions', env);
  browser.state = 'transition';
  await recorder.shot('01-funded', 'predictions-root');
  assert.equal(shotPolls, 3);
  assert.equal(browser.frames.length, 1);

  await recorder.shot('02-market', 'predictions-order-book');
  await recorder.shot('03-order', 'predictions-order-submit');

  await recorder.motion('04-position', ['predictions-order-entry', 'predictions-root'], async () => {
    browser.state = 'submitting';
    await new Promise(done => setTimeout(done, 80));
    checkEndView = true;
    browser.state = 'transition';
  });
  assert.equal(endPolls, 3);

  await recorder.shot('05-closed', 'predictions-root');
  await recorder.shot('06-withdrawal', 'predictions-history');
  await recorder.finish();

  assert.ok(browser.requireSettledCalls.some(Boolean));
  const positionFrames = await Promise.all(
    (await readdir(join(directory, 'predictions', '04-position')))
      .sort()
      .map(file => readFile(join(directory, 'predictions', '04-position', file), 'utf8'))
  );
  assert.ok(positionFrames.slice(1, -1).some(frame => frame.endsWith('submitting')));
  assert.ok(positionFrames.at(-1)?.endsWith('safe'));
});
