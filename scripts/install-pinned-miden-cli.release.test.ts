/**
 * @jest-environment node
 */
const { attestedRelease } = require('./install-pinned-miden-cli.cjs');
const pinnedRelease = {
  midenClientCliGit: {
    url: 'https://github.com/0xMiden/rust-sdk',
    rev: '502b7b79fa87a486121b86e2101aafe5e05cd02d'
  },
  midenClientCliVersion: '0.18.2',
  midenClientCliProtocolVersion: '0.18.0'
};

it('selects the attested Apple Silicon CLI only for its exact client, kernel and source pins', () => {
  expect(attestedRelease?.(pinnedRelease, 'darwin', 'arm64')).toEqual('miden-client-aarch64-apple-darwin');
  expect(attestedRelease(pinnedRelease, 'darwin', 'x64')).toBeUndefined();
  expect(attestedRelease(pinnedRelease, 'linux', 'arm64')).toBeUndefined();
  expect(
    attestedRelease(
      {
        ...pinnedRelease,
        midenClientCliGit: { ...pinnedRelease.midenClientCliGit, url: 'https://example.invalid/sdk' }
      },
      'darwin',
      'arm64'
    )
  ).toBeUndefined();
  expect(
    attestedRelease({ ...pinnedRelease, midenClientCliProtocolVersion: '0.18.1' }, 'darwin', 'arm64')
  ).toBeUndefined();
  expect(attestedRelease({ ...pinnedRelease, midenClientCliVersion: '0.18.3' }, 'darwin', 'arm64')).toBeUndefined();
  expect(
    attestedRelease(
      { ...pinnedRelease, midenClientCliGit: { ...pinnedRelease.midenClientCliGit, rev: 'a'.repeat(40) } },
      'darwin',
      'arm64'
    )
  ).toBeUndefined();
});

it('selects the published 0.19.0 package pin', () => {
  const release = require('../package.json');
  const git = release.midenClientCliGit;
  expect(attestedRelease(release, 'darwin', 'arm64')).toBe('miden-client-aarch64-apple-darwin');
  expect(attestedRelease(release, 'darwin', 'x64')).toBeUndefined();
  expect(attestedRelease(release, 'linux', 'arm64')).toBeUndefined();

  const mismatches = [
    { ...release, midenClientCliGit: { ...git, url: 'https://example.invalid/sdk' } },
    { ...release, midenClientCliGit: { ...git, rev: 'a'.repeat(40) } },
    { ...release, midenClientCliVersion: '0.19.1' },
    { ...release, midenClientCliProtocolVersion: '0.19.1' }
  ];
  for (const mismatch of mismatches) {
    expect(attestedRelease(mismatch, 'darwin', 'arm64')).toBeUndefined();
  }
});
