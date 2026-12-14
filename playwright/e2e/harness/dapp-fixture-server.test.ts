/** @jest-environment node */

import { startDappFixtureServer, type DappFixtureServer, type DappViewportReport } from './dapp-fixture-server';

let fixture: DappFixtureServer;

beforeEach(async () => {
  fixture = await startDappFixtureServer({ deviceHost: '127.0.0.1' });
});

afterEach(async () => {
  await fixture.stop();
});

async function load(id: string): Promise<string> {
  const response = await fetch(fixture.urlFor(id));
  expect(response.status).toBe(200);
  return response.text();
}

async function postReport(
  id: string,
  documentGeneration: number,
  seq: number,
  reason: DappViewportReport['reason'],
  width = 0,
  height = 0
): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${fixture.port}/report`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id, documentGeneration, seq, reason, width, height, devicePixelRatio: 3 })
  });
  expect(response.status).toBe(204);
}

it('selects the greatest sequence while retaining arrival order for diagnostics', async () => {
  const html = await load('alpha');
  await postReport('alpha', 1, 1, 'load');
  await postReport('alpha', 1, 3, 'resize', 402, 753);
  await postReport('alpha', 1, 2, 'visible');

  expect(fixture.lastReport('alpha')).toMatchObject({ seq: 3, reason: 'resize', width: 402, height: 753 });
  expect(fixture.reports('alpha').map(report => report.seq)).toEqual([1, 3, 2]);
  expect(html).toContain('var documentGeneration = 1;');
});

it('starts at sequence one after a reload and ignores delayed reports from the old document', async () => {
  await load('gamma');
  await postReport('gamma', 1, 9, 'resize');
  const reloaded = await load('gamma');
  await postReport('gamma', 2, 1, 'load', 402, 753);
  await postReport('gamma', 1, 10, 'visible');

  expect(fixture.lastReport('gamma')).toMatchObject({ seq: 1, reason: 'load', width: 402, height: 753 });
  expect(fixture.loadCount('gamma')).toBe(2);
  expect(reloaded).toContain('var documentGeneration = 2;');
});

it('ignores a previous test’s reports after resetting load counts and reopening the same page', async () => {
  await load('alpha');
  fixture.reset();
  await load('alpha');
  await postReport('alpha', 1, 9, 'visible');

  expect(fixture.lastReport('alpha')).toBeUndefined();
  expect(fixture.loadCount('alpha')).toBe(1);
});
