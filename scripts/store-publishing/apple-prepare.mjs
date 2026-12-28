import { activeReviews, appIdentity, list, resource, stagedClient, stateOf } from './apple.mjs';

const completedStates = new Set([
  'READY_FOR_SALE',
  'READY_FOR_DISTRIBUTION',
  'DEVELOPER_REMOVED_FROM_SALE',
  'REMOVED_FROM_SALE',
  'REPLACED_WITH_NEW_VERSION'
]);

function checkedOptions(options) {
  if (
    !/^\d+$/.test(options?.appId ?? '') ||
    !/^[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)+$/.test(options?.bundleId ?? '') ||
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(options?.version ?? '')
  ) {
    throw new Error('An exact Apple app identity and stable version are required');
  }
}

function newerThan(left, right) {
  if (!/^\d+(?:\.\d+){0,2}$/.test(right)) throw new Error('Existing Apple version cannot be compared safely');
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let index = 0; index < 3; index++) {
    if (a[index] !== (b[index] ?? 0)) return a[index] > (b[index] ?? 0);
  }
  return false;
}

function checkedVersion(value) {
  resource(value, 'appStoreVersions');
  if (
    value.attributes?.platform !== 'IOS' ||
    typeof value.attributes.versionString !== 'string' ||
    typeof stateOf(value) !== 'string'
  ) {
    throw new Error('Apple version information is incomplete');
  }
  return value;
}

function verifyIncludedApp(reply, options) {
  const rel = reply?.data?.relationships?.app?.data;
  if (rel?.type !== 'apps' || rel.id !== options.appId) {
    throw new Error('Apple version has an unexpected app identity');
  }
  const includedApps = Array.isArray(reply?.included) ? reply.included.filter(item => item?.type === 'apps') : [];
  if (includedApps.length !== 1) {
    throw new Error('Apple version app identity is missing or ambiguous');
  }
  const app = resource(includedApps[0], 'apps');
  if (app.id !== options.appId || app.attributes?.bundleId !== options.bundleId) {
    throw new Error('Apple version has an unexpected app identity');
  }
}

export async function prepare(client, options) {
  checkedOptions(options);
  client = stagedClient(
    client,
    (method, path) => {
      if (method === 'PATCH' && path.endsWith('/relationships/build')) return 'apple-build-detach';
      if (method === 'PATCH' && path.startsWith('/v1/appStoreVersions/')) return 'apple-version-rename';
      if (method === 'POST' && path === '/v1/appStoreVersions') return 'apple-version-create';
      return undefined;
    },
    'apple-prepare-preflight'
  );
  await appIdentity(client, options);
  const versions = (
    await list(
      client,
      `/v1/apps/${options.appId}/appStoreVersions?filter%5Bplatform%5D=IOS&limit=200`,
      'appStoreVersions'
    )
  ).map(checkedVersion);
  const matching = versions.filter(value => value.attributes.versionString === options.version);
  if (matching.length > 1) throw new Error('Apple version selection is ambiguous');
  if (matching.length === 1) {
    return {
      platform: 'ios',
      appId: options.appId,
      version: options.version,
      versionId: matching[0].id,
      state: stateOf(matching[0]),
      reused: true,
      metadataPreserved: true,
      published: false
    };
  }
  const unreleased = versions.filter(value => !completedStates.has(stateOf(value)));
  const canRename = unreleased.length === 1 && stateOf(unreleased[0]) === 'DEVELOPER_REJECTED';
  if (unreleased.length > 0 && !canRename) {
    throw new Error('Another unreleased Apple version must be resolved before creating a new skeleton');
  }
  if (!versions.every(value => newerThan(options.version, value.attributes.versionString))) {
    throw new Error('The new Apple version must be newer than every existing version');
  }
  if (canRename) {
    const draft = unreleased[0];
    const reviews = await activeReviews(client, options);
    if (reviews.length > 0) {
      throw new Error('An active Apple review submission must finish before renaming the draft');
    }
    const currentReply = await client.request(
      'GET',
      `/v1/appStoreVersions/${draft.id}?include=app,build&fields%5Bapps%5D=name%2CbundleId`
    );
    const current = checkedVersion(currentReply?.data);
    if (
      current.id !== draft.id ||
      current.attributes.versionString !== draft.attributes.versionString ||
      stateOf(current) !== 'DEVELOPER_REJECTED'
    ) {
      throw new Error('Apple draft changed before renaming it in place');
    }
    verifyIncludedApp(currentReply, options);
    if (
      !current.relationships?.build ||
      !Object.hasOwn(current.relationships.build, 'data') ||
      current.relationships.build.data === undefined
    ) {
      throw new Error('Apple draft build relationship is incomplete before renaming it in place');
    }
    if (current.relationships.build.data !== null) {
      await client.request('PATCH', `/v1/appStoreVersions/${draft.id}/relationships/build`, {
        body: { data: null }
      });
    }
    const response = await client.request('PATCH', `/v1/appStoreVersions/${draft.id}`, {
      body: {
        data: {
          type: 'appStoreVersions',
          id: draft.id,
          attributes: { versionString: options.version, releaseType: 'AFTER_APPROVAL' }
        }
      }
    });
    const updated = checkedVersion(response?.data);
    if (
      updated.id !== draft.id ||
      updated.attributes.versionString !== options.version ||
      updated.attributes.releaseType !== 'AFTER_APPROVAL' ||
      !['DEVELOPER_REJECTED', 'PREPARE_FOR_SUBMISSION'].includes(stateOf(updated))
    ) {
      throw new Error('Apple renamed version does not match the requested automatic-release draft');
    }
    return {
      platform: 'ios',
      appId: options.appId,
      version: options.version,
      previousVersion: draft.attributes.versionString,
      versionId: updated.id,
      state: stateOf(updated),
      reused: true,
      renamed: true,
      metadataPreserved: true,
      published: false
    };
  }
  const response = await client.request('POST', '/v1/appStoreVersions', {
    body: {
      data: {
        type: 'appStoreVersions',
        attributes: { platform: 'IOS', versionString: options.version, releaseType: 'AFTER_APPROVAL' },
        relationships: { app: { data: { type: 'apps', id: options.appId } } }
      }
    }
  });
  const created = checkedVersion(response?.data);
  if (
    created.attributes.versionString !== options.version ||
    created.attributes.releaseType !== 'AFTER_APPROVAL' ||
    stateOf(created) !== 'PREPARE_FOR_SUBMISSION'
  ) {
    throw new Error('Apple created version does not match the requested automatic-release skeleton');
  }
  const related = await client.request(
    'GET',
    `/v1/appStoreVersions/${created.id}?include=app&fields%5Bapps%5D=name%2CbundleId`
  );
  const verified = checkedVersion(related?.data);
  if (
    verified.id !== created.id ||
    verified.attributes.versionString !== options.version ||
    verified.attributes.releaseType !== 'AFTER_APPROVAL' ||
    stateOf(verified) !== 'PREPARE_FOR_SUBMISSION'
  ) {
    throw new Error('Apple created version identity changed');
  }
  verifyIncludedApp(related, options);
  return {
    platform: 'ios',
    appId: options.appId,
    version: options.version,
    versionId: created.id,
    state: stateOf(created),
    reused: false,
    published: false,
    metadataRequiresVerification: true
  };
}
