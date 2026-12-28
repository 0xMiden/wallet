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
  if (
    value?.type !== 'appStoreVersions' ||
    !value.id ||
    value.attributes?.platform !== 'IOS' ||
    typeof value.attributes.versionString !== 'string' ||
    typeof value.attributes.appStoreState !== 'string'
  ) {
    throw new Error('Apple version information is incomplete');
  }
  return value;
}

const origin = 'https://api.appstoreconnect.apple.com';
const activeReviewStates = 'READY_FOR_REVIEW,WAITING_FOR_REVIEW,IN_REVIEW,UNRESOLVED_ISSUES,CANCELING,COMPLETING';

async function fetchPages(client, initialPath, expectedPathname, mapItem, listError) {
  const items = [];
  let path = initialPath;
  const visited = new Set();
  while (path) {
    if (visited.has(path) || visited.size >= 20) throw new Error('Apple pagination is incomplete');
    visited.add(path);
    const page = await client.request('GET', path);
    if (!Array.isArray(page?.data)) throw new Error(listError);
    items.push(...page.data.map(mapItem));
    if (page.links?.next) {
      const next = new URL(page.links.next, new URL(path, origin));
      if (next.origin !== origin || next.pathname !== expectedPathname) {
        throw new Error('Apple pagination points outside the selected app');
      }
      path = next.pathname + next.search;
    } else path = undefined;
  }
  return items;
}

async function verifyVersionApp(client, versionId, options) {
  const related = await client.request('GET', `/v1/appStoreVersions/${versionId}/app`);
  if (related?.data?.id !== options.appId || related.data.attributes?.bundleId !== options.bundleId) {
    throw new Error('Apple created version has an unexpected app identity');
  }
}

export async function prepare(client, options) {
  checkedOptions(options);
  const appPath = `/v1/apps/${options.appId}`;
  const { data: app } = await client.request('GET', appPath);
  if (app?.type !== 'apps' || app.id !== options.appId || app.attributes?.bundleId !== options.bundleId) {
    throw new Error('Apple app identity does not match the configured Bread app');
  }
  const versions = await fetchPages(
    client,
    `${appPath}/appStoreVersions?filter%5Bplatform%5D=IOS&limit=200`,
    `${appPath}/appStoreVersions`,
    checkedVersion,
    'Apple version list is unavailable'
  );
  const matching = versions.filter(value => value.attributes.versionString === options.version);
  if (matching.length > 1) throw new Error('Apple version selection is ambiguous');
  if (matching.length === 1) {
    return {
      platform: 'ios',
      appId: options.appId,
      version: options.version,
      versionId: matching[0].id,
      state: matching[0].attributes.appStoreState,
      reused: true,
      metadataPreserved: true,
      published: false
    };
  }
  const unreleased = versions.filter(value => !completedStates.has(value.attributes.appStoreState));
  if (unreleased.length === 1 && unreleased[0].attributes.appStoreState === 'DEVELOPER_REJECTED') {
    const draft = unreleased[0];
    if (!versions.every(value => newerThan(options.version, value.attributes.versionString))) {
      throw new Error('The new Apple version must be newer than every existing version');
    }
    const reviewsQuery = new URLSearchParams({
      'filter[app]': options.appId,
      'filter[state]': activeReviewStates,
      limit: '200'
    });
    const reviews = await fetchPages(
      client,
      `/v1/reviewSubmissions?${reviewsQuery}`,
      '/v1/reviewSubmissions',
      item => {
        if (item?.type !== 'reviewSubmissions' || !item.id || typeof item.attributes?.state !== 'string') {
          throw new Error('Apple review submission information is incomplete');
        }
        return item;
      },
      'Apple review submission list is unavailable'
    );
    if (reviews.some(review => review.attributes?.state !== 'COMPLETE')) {
      throw new Error('An active Apple review submission must finish before renaming the draft');
    }
    const currentReply = await client.request('GET', `/v1/appStoreVersions/${draft.id}?include=build`);
    const current = checkedVersion(currentReply?.data);
    if (
      current.id !== draft.id ||
      current.attributes.versionString !== draft.attributes.versionString ||
      current.attributes.appStoreState !== 'DEVELOPER_REJECTED'
    ) {
      throw new Error('Apple draft changed before renaming it in place');
    }
    if (current.relationships?.build?.data != null) {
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
      !['DEVELOPER_REJECTED', 'PREPARE_FOR_SUBMISSION'].includes(updated.attributes.appStoreState)
    ) {
      throw new Error('Apple renamed version does not match the requested automatic-release draft');
    }
    await verifyVersionApp(client, updated.id, options);
    return {
      platform: 'ios',
      appId: options.appId,
      version: options.version,
      previousVersion: draft.attributes.versionString,
      versionId: updated.id,
      state: updated.attributes.appStoreState,
      reused: true,
      renamed: true,
      metadataPreserved: true,
      published: false
    };
  }
  if (unreleased.length > 0) {
    throw new Error('Another unreleased Apple version must be resolved before creating a new skeleton');
  }
  if (versions.some(value => !newerThan(options.version, value.attributes.versionString))) {
    throw new Error('The new Apple version must be newer than every existing version');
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
    created.attributes.appStoreState !== 'PREPARE_FOR_SUBMISSION'
  ) {
    throw new Error('Apple created version does not match the requested automatic-release skeleton');
  }
  await verifyVersionApp(client, created.id, options);
  return {
    platform: 'ios',
    appId: options.appId,
    version: options.version,
    versionId: created.id,
    state: created.attributes.appStoreState,
    reused: false,
    published: false,
    metadataRequiresVerification: true
  };
}
