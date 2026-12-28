import assert from 'node:assert/strict';
import test from 'node:test';

import { prepare } from './apple-prepare.mjs';

const options = { appId: '6789341854', bundleId: 'com.miden.bread', version: '1.17.7' };
const app = { type: 'apps', id: options.appId, attributes: { bundleId: options.bundleId } };
const version = (number, state = 'PREPARE_FOR_SUBMISSION') => ({
  type: 'appStoreVersions',
  id: `version-${number.replaceAll('.', '-')}`,
  attributes: { versionString: number, platform: 'IOS', appStoreState: state, releaseType: 'AFTER_APPROVAL' }
});
const review = (id, state, overrides = {}) => ({
  type: 'reviewSubmissions',
  id,
  attributes: { platform: 'IOS', state },
  relationships: { app: { data: { type: 'apps', id: options.appId } } },
  ...overrides
});
const activeReviewStates = 'READY_FOR_REVIEW,WAITING_FOR_REVIEW,IN_REVIEW,UNRESOLVED_ISSUES,CANCELING,COMPLETING';
const origin = 'https://api.appstoreconnect.apple.com';
const appIdentityPath = `/v1/apps/${options.appId}?fields%5Bapps%5D=name%2CbundleId`;
const appLink = { data: { type: 'apps', id: options.appId } };
const withAppLink = item => ({
  ...item,
  relationships: { app: appLink, ...item.relationships }
});
const versionAppSubresource = /\/appStoreVersions\/[^/]+\/app(?:[/?#]|$)/;
const hasNoVersionAppSubresource = calls => !calls.some(c => versionAppSubresource.test(c.path));
function transport(versions, created = version(options.version), createdReply) {
  const calls = [];
  return {
    calls,
    async request(method, path, data) {
      calls.push({ method, path, data });
      if (path === appIdentityPath) return { data: app };
      if (method === 'GET' && path.startsWith(`/v1/apps/${options.appId}/appStoreVersions?`)) return { data: versions };
      if (method === 'POST' && path === '/v1/appStoreVersions') return { data: created };
      if (method === 'GET' && path === `/v1/appStoreVersions/${created.id}?include=app&fields%5Bapps%5D=name%2CbundleId`)
        return createdReply ?? { data: withAppLink(created), included: [app] };
      throw new Error('Unexpected request');
    }
  };
}

test('reuses the existing 1.17.7 draft without changing screenshots or metadata', async () => {
  const client = transport([version('1.17.7')]);
  const result = await prepare(client, options);
  assert.equal(result.reused, true);
  assert.equal(result.versionId, 'version-1-17-7');
  assert.equal(result.metadataPreserved, true);
  assert.equal(client.calls.filter(c => c.method !== 'GET').length, 0);
});

test('creates a missing skeleton with automatic release after approval and no invented declarations', async () => {
  const client = transport([version('1.17.6', 'READY_FOR_SALE')]);
  const result = await prepare(client, options);
  assert.equal(result.reused, false);
  assert.equal(result.published, false);
  assert.equal(hasNoVersionAppSubresource(client.calls), true);
  assert.equal(client.calls[0].path, appIdentityPath);
  const rereadUrl = new URL(
    client.calls.find(c => c.method === 'GET' && c.path.startsWith('/v1/appStoreVersions/version-1-17-7?')).path,
    origin
  );
  assert.deepEqual(Object.fromEntries(rereadUrl.searchParams), {
    include: 'app',
    'fields[apps]': 'name,bundleId'
  });
  assert.deepEqual(client.calls.find(c => c.method === 'POST').data.body, {
    data: {
      type: 'appStoreVersions',
      attributes: { platform: 'IOS', versionString: '1.17.7', releaseType: 'AFTER_APPROVAL' },
      relationships: { app: { data: { type: 'apps', id: options.appId } } }
    }
  });
});

test('refuses a mismatched app before listing or creating a version', async () => {
  const client = transport([]);
  client.request = async () => ({ data: { ...app, attributes: { bundleId: 'another.app' } } });
  await assert.rejects(prepare(client, options), /identity/);
});

test('refuses a different outstanding draft', async () => {
  const client = transport([version('1.17.8')]);
  await assert.rejects(prepare(client, options), /unreleased/);
  assert.equal(
    client.calls.some(c => c.method === 'POST'),
    false
  );
});

test('refuses downgrade and ambiguous matching versions', async () => {
  await assert.rejects(prepare(transport([version('1.17.8', 'READY_FOR_SALE')]), options), /newer/);
  await assert.rejects(
    prepare(transport([version('1.17.7'), { ...version('1.17.7'), id: 'version-1-17-7-copy' }]), options),
    /ambiguous/
  );
});

test('does not recreate an existing in-review or released version', async () => {
  for (const state of ['IN_REVIEW', 'READY_FOR_DISTRIBUTION']) {
    const client = transport([version('1.17.7', state)]);
    assert.equal((await prepare(client, options)).reused, true);
    assert.equal(
      client.calls.some(c => c.method === 'POST'),
      false
    );
  }
});

test('rejects invalid options without making requests', async () => {
  for (const override of [{ version: '1.17.7-rc.1' }, { appId: '../other' }, { bundleId: '' }]) {
    const client = transport([]);
    await assert.rejects(prepare(client, { ...options, ...override }));
    assert.equal(client.calls.length, 0);
  }
});

test('refuses an invalid creation response without retrying', async () => {
  const client = transport([], version('1.17.9'));
  await assert.rejects(prepare(client, options), /created version/);
  assert.equal(client.calls.filter(c => c.method === 'POST').length, 1);
});

test('refuses cross-origin pagination before creating a skeleton', async () => {
  const client = transport([]);
  const request = client.request.bind(client);
  client.request = async (method, path, data) =>
    path.includes('appStoreVersions?')
      ? { data: [], links: { next: 'https://example.com/steal' } }
      : request(method, path, data);
  await assert.rejects(prepare(client, options), /pagination/);
  assert.equal(
    client.calls.some(c => c.method === 'POST'),
    false
  );
});

function renameTransport({
  versions,
  reviews = [],
  current = versions[0],
  currentReply,
  updated,
  relatedApp = app,
  onRequest
}) {
  const calls = [];
  return {
    calls,
    async request(method, path, data) {
      calls.push({ method, path, data });
      if (onRequest) {
        const override = await onRequest(method, path, data);
        if (override !== undefined) return override;
      }
      const url = new URL(path, 'https://api.appstoreconnect.apple.com');
      if (method === 'GET' && path === appIdentityPath) return { data: app };
      if (method === 'GET' && url.pathname === `/v1/apps/${options.appId}/appStoreVersions`) return { data: versions };
      if (method === 'GET' && url.pathname === '/v1/reviewSubmissions') return { data: reviews };
      if (method === 'GET' && url.pathname === `/v1/appStoreVersions/${versions[0]?.id}`) {
        const linked = current.relationships?.build?.data;
        const included = linked ? [relatedApp, { type: 'builds', id: linked.id }] : [relatedApp];
        return currentReply ?? { data: withAppLink(current), included };
      }
      if (method === 'PATCH' && url.pathname === `/v1/appStoreVersions/${versions[0]?.id}/relationships/build`)
        return undefined;
      if (method === 'PATCH' && url.pathname === `/v1/appStoreVersions/${versions[0]?.id}`)
        return {
          data: updated ?? {
            ...current,
            attributes: { ...current.attributes, ...data.body.data.attributes }
          }
        };
      throw new Error(`Unexpected request: ${method} ${path}`);
    }
  };
}

test('renames a single strictly older DEVELOPER_REJECTED draft in place and detaches any linked build', async () => {
  const draft = {
    ...version('1.17.6', 'DEVELOPER_REJECTED'),
    relationships: { build: { data: { type: 'builds', id: 'build-1' } } }
  };
  const client = renameTransport({
    versions: [draft, version('1.17.5', 'READY_FOR_SALE')],
    reviews: [review('review-done', 'COMPLETE')]
  });
  const result = await prepare(client, options);
  assert.deepEqual(result, {
    platform: 'ios',
    appId: options.appId,
    version: '1.17.7',
    previousVersion: '1.17.6',
    versionId: 'version-1-17-6',
    state: 'DEVELOPER_REJECTED',
    reused: true,
    renamed: true,
    metadataPreserved: true,
    published: false
  });
  const reviewsUrl = new URL(
    client.calls.find(c => c.method === 'GET' && c.path.startsWith('/v1/reviewSubmissions?')).path,
    origin
  );
  assert.deepEqual(Object.fromEntries(reviewsUrl.searchParams), {
    'filter[app]': options.appId,
    include: 'app',
    'filter[state]': activeReviewStates,
    limit: '200'
  });
  const rereadUrl = new URL(
    client.calls.find(c => c.method === 'GET' && c.path.startsWith('/v1/appStoreVersions/version-1-17-6?')).path,
    origin
  );
  assert.deepEqual(Object.fromEntries(rereadUrl.searchParams), {
    include: 'app,build',
    'fields[apps]': 'name,bundleId'
  });
  assert.equal(hasNoVersionAppSubresource(client.calls), true);
  assert.deepEqual(
    client.calls.filter(c => c.method !== 'GET').map(c => [c.method, c.path, c.data?.body]),
    [
      ['PATCH', '/v1/appStoreVersions/version-1-17-6/relationships/build', { data: null }],
      [
        'PATCH',
        '/v1/appStoreVersions/version-1-17-6',
        {
          data: {
            type: 'appStoreVersions',
            id: 'version-1-17-6',
            attributes: { versionString: '1.17.7', releaseType: 'AFTER_APPROVAL' }
          }
        }
      ]
    ]
  );
});

test('renames a single strictly older DEVELOPER_REJECTED draft without detaching when build is null', async () => {
  const draft = {
    ...version('1.17.6', 'DEVELOPER_REJECTED'),
    relationships: { build: { data: null } }
  };
  const client = renameTransport({ versions: [draft] });
  const result = await prepare(client, options);
  assert.equal(result.renamed, true);
  assert.equal(result.previousVersion, '1.17.6');
  assert.deepEqual(
    client.calls.filter(c => c.method !== 'GET').map(c => c.path),
    ['/v1/appStoreVersions/version-1-17-6']
  );
});

test('refuses to rename when target is not strictly newer or when multiple unreleased drafts exist', async () => {
  const notNewer = renameTransport({ versions: [version('1.17.8', 'DEVELOPER_REJECTED')] });
  await assert.rejects(prepare(notNewer, options), /newer/);
  assert.equal(notNewer.calls.filter(c => c.method !== 'GET').length, 0);

  const multiNotNewer = renameTransport({
    versions: [version('1.17.6', 'DEVELOPER_REJECTED'), version('1.17.8', 'READY_FOR_SALE')]
  });
  await assert.rejects(prepare(multiNotNewer, options), /newer/);
  assert.equal(multiNotNewer.calls.filter(c => c.method !== 'GET').length, 0);

  const multiple = renameTransport({
    versions: [version('1.17.5', 'DEVELOPER_REJECTED'), version('1.17.6', 'DEVELOPER_REJECTED')]
  });
  await assert.rejects(prepare(multiple, options), /unreleased/);
  assert.equal(multiple.calls.filter(c => c.method !== 'GET').length, 0);
});

test('refuses to rename while an active review submission exists or pagination is unsafe', async () => {
  const active = renameTransport({
    versions: [version('1.17.6', 'DEVELOPER_REJECTED')],
    reviews: [review('review-1', 'CANCELING')]
  });
  await assert.rejects(prepare(active, options), /active Apple review submission/);
  assert.equal(active.calls.filter(c => c.method !== 'GET').length, 0);

  const pagedActive = renameTransport({
    versions: [version('1.17.6', 'DEVELOPER_REJECTED')],
    onRequest(method, path) {
      if (path.startsWith('/v1/reviewSubmissions?') && !path.includes('cursor=2'))
        return { data: [], links: { next: '?cursor=2' } };
      if (path === '/v1/reviewSubmissions?cursor=2') return { data: [review('review-2', 'IN_REVIEW')] };
    }
  });
  await assert.rejects(prepare(pagedActive, options), /active Apple review submission/);
  assert.equal(pagedActive.calls.filter(c => c.method !== 'GET').length, 0);

  const unsafePage = renameTransport({
    versions: [version('1.17.6', 'DEVELOPER_REJECTED')],
    onRequest(method, path) {
      if (path.startsWith('/v1/reviewSubmissions?'))
        return { data: [], links: { next: 'https://example.com/steal' } };
    }
  });
  await assert.rejects(prepare(unsafePage, options), /pagination/);
  assert.equal(unsafePage.calls.filter(c => c.method !== 'GET').length, 0);

  const wrongPathPage = renameTransport({
    versions: [version('1.17.6', 'DEVELOPER_REJECTED')],
    onRequest(method, path) {
      if (path.startsWith('/v1/reviewSubmissions?'))
        return { data: [], links: { next: `${origin}/v1/users?cursor=2` } };
    }
  });
  await assert.rejects(prepare(wrongPathPage, options), /pagination/);
  assert.equal(wrongPathPage.calls.filter(c => c.method !== 'GET').length, 0);

  for (const next of [
    `${origin}/v1/reviewSubmissions?filter%5Bapp%5D=999999&cursor=2`,
    `${origin}/v1/reviewSubmissions?filter%5Bapp%5D=${options.appId}&filter%5Bapp%5D=${options.appId}&cursor=2`,
    `${origin}/v1/reviewSubmissions?filter%5Bstate%5D=COMPLETE&cursor=2`,
    `${origin}/v1/reviewSubmissions?filter%5Bstate%5D=${encodeURIComponent(activeReviewStates)}&filter%5Bstate%5D=COMPLETE&cursor=2`
  ]) {
    const alteredFilter = renameTransport({
      versions: [version('1.17.6', 'DEVELOPER_REJECTED')],
      onRequest(method, path) {
        if (path.startsWith('/v1/reviewSubmissions?')) return { data: [], links: { next } };
      }
    });
    await assert.rejects(prepare(alteredFilter, options), /pagination/);
    assert.equal(alteredFilter.calls.filter(c => c.method !== 'GET').length, 0);
  }
});

test('refuses duplicate paginated IDs, malformed IDs, wrong /app type, and mismatched COMPLETE review app', async () => {
  const duplicateVersion = renameTransport({
    versions: [version('1.17.5', 'READY_FOR_SALE')],
    onRequest(method, path) {
      if (path.includes('/appStoreVersions?') && !path.includes('cursor=2'))
        return { data: [version('1.17.5', 'READY_FOR_SALE')], links: { next: '?cursor=2' } };
      if (path.includes('/appStoreVersions?cursor=2')) return { data: [version('1.17.5', 'READY_FOR_SALE')] };
    }
  });
  await assert.rejects(prepare(duplicateVersion, options), /Duplicate Apple/);
  assert.equal(duplicateVersion.calls.filter(c => c.method !== 'GET').length, 0);

  const badId = transport([{ ...version('1.17.7'), id: '../other' }]);
  await assert.rejects(prepare(badId, options), /Malformed Apple/);
  assert.equal(badId.calls.filter(c => c.method !== 'GET').length, 0);

  const wrongAppType = renameTransport({
    versions: [version('1.17.6', 'DEVELOPER_REJECTED')],
    relatedApp: { ...app, type: 'users' }
  });
  await assert.rejects(prepare(wrongAppType, options), /app identity/);
  assert.equal(wrongAppType.calls.filter(c => c.method !== 'GET').length, 0);

  const malformedIncludedApp = renameTransport({
    versions: [version('1.17.6', 'DEVELOPER_REJECTED')],
    relatedApp: { ...app, id: '../other' }
  });
  await assert.rejects(prepare(malformedIncludedApp, options), /Malformed Apple/);
  assert.equal(malformedIncludedApp.calls.filter(c => c.method !== 'GET').length, 0);

  const wrongCompleteApp = renameTransport({
    versions: [version('1.17.6', 'DEVELOPER_REJECTED')],
    reviews: [review('review-done', 'COMPLETE', { relationships: { app: { data: { type: 'apps', id: '999999' } } } })]
  });
  await assert.rejects(prepare(wrongCompleteApp, options), /app relationship/);
  assert.equal(wrongCompleteApp.calls.filter(c => c.method !== 'GET').length, 0);

  const missingCompleteApp = renameTransport({
    versions: [version('1.17.6', 'DEVELOPER_REJECTED')],
    reviews: [review('review-done', 'COMPLETE', { relationships: {} })]
  });
  await assert.rejects(prepare(missingCompleteApp, options), /app relationship/);
  assert.equal(missingCompleteApp.calls.filter(c => c.method !== 'GET').length, 0);
});

test('reads version state from appVersionState first and falls back to appStoreState', async () => {
  const versionOnly = {
    type: 'appStoreVersions',
    id: 'version-1-17-6',
    attributes: { versionString: '1.17.6', platform: 'IOS', appVersionState: 'DEVELOPER_REJECTED', releaseType: 'AFTER_APPROVAL' },
    relationships: { build: { data: null } }
  };
  const renameClient = renameTransport({ versions: [versionOnly] });
  const renamed = await prepare(renameClient, options);
  assert.equal(renamed.renamed, true);
  assert.equal(renamed.state, 'DEVELOPER_REJECTED');

  const precedenceDraft = {
    type: 'appStoreVersions',
    id: 'version-1-17-6',
    attributes: {
      versionString: '1.17.6',
      platform: 'IOS',
      appVersionState: 'DEVELOPER_REJECTED',
      appStoreState: 'READY_FOR_SALE',
      releaseType: 'AFTER_APPROVAL'
    },
    relationships: { build: { data: null } }
  };
  const precedenceClient = renameTransport({ versions: [precedenceDraft] });
  const precedenceRenamed = await prepare(precedenceClient, options);
  assert.equal(precedenceRenamed.renamed, true);
  assert.equal(precedenceRenamed.state, 'DEVELOPER_REJECTED');

  const precedenceCompleted = {
    type: 'appStoreVersions',
    id: 'version-1-17-6',
    attributes: {
      versionString: '1.17.6',
      platform: 'IOS',
      appVersionState: 'READY_FOR_SALE',
      appStoreState: 'DEVELOPER_REJECTED',
      releaseType: 'AFTER_APPROVAL'
    }
  };
  const createClient = transport([precedenceCompleted]);
  const created = await prepare(createClient, options);
  assert.equal(created.reused, false);
});

test('refuses to rename when draft drifts on re-read, PATCH response is invalid, or app mismatches', async () => {
  const drifted = renameTransport({
    versions: [version('1.17.6', 'DEVELOPER_REJECTED')],
    current: version('1.17.6', 'WAITING_FOR_REVIEW')
  });
  await assert.rejects(prepare(drifted, options), /changed/);
  assert.equal(drifted.calls.filter(c => c.method !== 'GET').length, 0);

  const wrongCurrentId = renameTransport({
    versions: [version('1.17.6', 'DEVELOPER_REJECTED')],
    current: { ...version('1.17.6', 'DEVELOPER_REJECTED'), id: 'version-other' }
  });
  await assert.rejects(prepare(wrongCurrentId, options), /changed/);
  assert.equal(wrongCurrentId.calls.filter(c => c.method !== 'GET').length, 0);

  const wrongCurrentVersion = renameTransport({
    versions: [version('1.17.6', 'DEVELOPER_REJECTED')],
    current: { ...version('1.17.6', 'DEVELOPER_REJECTED'), attributes: { ...version('1.17.5', 'DEVELOPER_REJECTED').attributes } }
  });
  await assert.rejects(prepare(wrongCurrentVersion, options), /changed/);
  assert.equal(wrongCurrentVersion.calls.filter(c => c.method !== 'GET').length, 0);

  const badPatch = renameTransport({
    versions: [{ ...version('1.17.6', 'DEVELOPER_REJECTED'), relationships: { build: { data: null } } }],
    updated: { ...version('1.17.6', 'READY_FOR_REVIEW'), attributes: { ...version('1.17.7', 'READY_FOR_REVIEW').attributes } }
  });
  await assert.rejects(prepare(badPatch, options), /renamed version/);

  const wrongUpdatedId = renameTransport({
    versions: [{ ...version('1.17.6', 'DEVELOPER_REJECTED'), relationships: { build: { data: null } } }],
    updated: { ...version('1.17.7', 'DEVELOPER_REJECTED'), id: 'version-other' }
  });
  await assert.rejects(prepare(wrongUpdatedId, options), /renamed version/);

  const wrongUpdatedRelease = renameTransport({
    versions: [{ ...version('1.17.6', 'DEVELOPER_REJECTED'), relationships: { build: { data: null } } }],
    updated: {
      ...version('1.17.6', 'DEVELOPER_REJECTED'),
      attributes: { ...version('1.17.7', 'DEVELOPER_REJECTED').attributes, releaseType: 'MANUAL' }
    }
  });
  await assert.rejects(prepare(wrongUpdatedRelease, options), /renamed version/);

  const wrongApp = renameTransport({
    versions: [version('1.17.6', 'DEVELOPER_REJECTED')],
    relatedApp: { ...app, id: '999999' }
  });
  await assert.rejects(prepare(wrongApp, options), /app identity/);
  assert.equal(wrongApp.calls.filter(c => c.method !== 'GET').length, 0);
});

test('refuses to rename when build relationship or its data property is missing', async () => {
  for (const current of [
    version('1.17.6', 'DEVELOPER_REJECTED'),
    { ...version('1.17.6', 'DEVELOPER_REJECTED'), relationships: {} },
    { ...version('1.17.6', 'DEVELOPER_REJECTED'), relationships: { build: {} } },
    { ...version('1.17.6', 'DEVELOPER_REJECTED'), relationships: { build: { data: undefined } } }
  ]) {
    const client = renameTransport({
      versions: [version('1.17.6', 'DEVELOPER_REJECTED')],
      current
    });
    await assert.rejects(prepare(client, options), /build relationship/);
    assert.equal(client.calls.filter(c => c.method !== 'GET').length, 0);
  }
});

test('tags Apple prepare failures with closed operation stages', async () => {
  const preflight = renameTransport({
    versions: [version('1.17.6', 'DEVELOPER_REJECTED')],
    onRequest(method, path) {
      if (method === 'GET' && path.startsWith('/v1/reviewSubmissions?'))
        throw Object.assign(new Error('preflight boom'), { status: 403 });
    }
  });
  await assert.rejects(prepare(preflight, options), error => error.stage === 'apple-prepare-preflight');

  const detach = renameTransport({
    versions: [
      {
        ...version('1.17.6', 'DEVELOPER_REJECTED'),
        relationships: { build: { data: { type: 'builds', id: 'build-1' } } }
      }
    ],
    onRequest(method, path) {
      if (method === 'PATCH' && path.endsWith('/relationships/build'))
        throw Object.assign(new Error('detach boom'), { status: 409 });
    }
  });
  await assert.rejects(prepare(detach, options), error => error.stage === 'apple-build-detach');

  const rename = renameTransport({
    versions: [{ ...version('1.17.6', 'DEVELOPER_REJECTED'), relationships: { build: { data: null } } }],
    onRequest(method, path) {
      if (method === 'PATCH' && path === '/v1/appStoreVersions/version-1-17-6')
        throw Object.assign(new Error('rename boom'), { status: 409 });
    }
  });
  await assert.rejects(prepare(rename, options), error => error.stage === 'apple-version-rename');

  const create = transport([version('1.17.6', 'READY_FOR_SALE')]);
  const request = create.request.bind(create);
  create.request = async (method, path, data) => {
    if (method === 'POST' && path === '/v1/appStoreVersions')
      throw Object.assign(new Error('create boom'), { status: 409 });
    return request(method, path, data);
  };
  await assert.rejects(prepare(create, options), error => error.stage === 'apple-version-create');

  const postCreateVerify = transport([version('1.17.6', 'READY_FOR_SALE')]);
  const verifyRequest = postCreateVerify.request.bind(postCreateVerify);
  postCreateVerify.request = async (method, path, data) => {
    if (method === 'GET' && path === '/v1/appStoreVersions/version-1-17-7?include=app&fields%5Bapps%5D=name%2CbundleId')
      throw Object.assign(new Error('verify app boom'), { status: 503 });
    return verifyRequest(method, path, data);
  };
  await assert.rejects(
    prepare(postCreateVerify, options),
    error => error.stage === 'apple-version-create' && error.status === 503 && error.message === 'verify app boom'
  );
});

test('refuses rename and create when included app identity or relationship is invalid', async () => {
  const draft = {
    ...version('1.17.6', 'DEVELOPER_REJECTED'),
    relationships: { build: { data: null } }
  };
  const validDraft = withAppLink(draft);
  const badReplies = [
    { data: draft, included: [app] },
    { data: { ...draft, relationships: { ...draft.relationships, app: { data: null } } }, included: [app] },
    {
      data: { ...draft, relationships: { ...draft.relationships, app: { data: { type: 'users', id: options.appId } } } },
      included: [app]
    },
    {
      data: { ...draft, relationships: { ...draft.relationships, app: { data: { type: 'apps', id: '999999' } } } },
      included: [app]
    },
    { data: validDraft },
    { data: validDraft, included: 'invalid' },
    { data: validDraft, included: [] },
    { data: validDraft, included: [app, { ...app, id: '999999' }] },
    { data: validDraft, included: [{ ...app, attributes: { bundleId: 'another.app' } }] }
  ];
  for (const currentReply of badReplies) {
    const client = renameTransport({ versions: [draft], currentReply });
    await assert.rejects(prepare(client, options), /app identity/);
    assert.equal(hasNoVersionAppSubresource(client.calls), true);
    assert.equal(client.calls.filter(c => c.method !== 'GET').length, 0);
  }

  const created = version(options.version);
  for (const drifted of [
    { ...created, id: 'version-other' },
    { ...created, attributes: { ...created.attributes, versionString: '1.17.8' } },
    { ...created, attributes: { ...created.attributes, releaseType: 'MANUAL' } },
    { ...created, attributes: { ...created.attributes, appStoreState: 'WAITING_FOR_REVIEW' } }
  ]) {
    const driftedCreated = transport([version('1.17.6', 'READY_FOR_SALE')], created, {
      data: withAppLink(drifted),
      included: [app]
    });
    await assert.rejects(prepare(driftedCreated, options), /identity/);
    assert.equal(driftedCreated.calls.filter(c => c.method === 'POST').length, 1);
    assert.equal(hasNoVersionAppSubresource(driftedCreated.calls), true);
  }

  for (const createdReply of [
    { data: created, included: [app] },
    { data: withAppLink(created), included: [] },
    { data: withAppLink(created), included: [app, { ...app, id: '999999' }] },
    { data: withAppLink(created), included: [{ ...app, attributes: { bundleId: 'another.app' } }] }
  ]) {
    const client = transport([version('1.17.6', 'READY_FOR_SALE')], created, createdReply);
    await assert.rejects(prepare(client, options), /app identity/);
    assert.equal(client.calls.filter(c => c.method === 'POST').length, 1);
    assert.equal(hasNoVersionAppSubresource(client.calls), true);
  }

  const linkedDraft = {
    ...version('1.17.6', 'DEVELOPER_REJECTED'),
    relationships: { build: { data: { type: 'builds', id: 'build-1' } } }
  };
  const buildFirstHappy = renameTransport({
    versions: [linkedDraft],
    currentReply: { data: withAppLink(linkedDraft), included: [{ type: 'builds', id: 'build-1' }, app] }
  });
  assert.equal((await prepare(buildFirstHappy, options)).renamed, true);
  assert.equal(buildFirstHappy.calls.filter(c => c.method === 'PATCH').length, 2);

  const buildFirstMismatch = renameTransport({
    versions: [linkedDraft],
    currentReply: {
      data: withAppLink(linkedDraft),
      included: [{ type: 'builds', id: 'build-1' }, { ...app, attributes: { bundleId: 'another.app' } }]
    }
  });
  await assert.rejects(prepare(buildFirstMismatch, options), /app identity/);
  assert.equal(buildFirstMismatch.calls.filter(c => c.method !== 'GET').length, 0);
});
