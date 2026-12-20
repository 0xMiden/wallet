const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const packages = {
  'miden-sdk': 'crates/web-client',
  react: 'packages/react-sdk',
  'vite-plugin': 'packages/vite-plugin'
};

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function provenance(env) {
  const { SDK_REPO, SDK_SHA, GITHUB_SHA, GITHUB_RUN_ID } = env;
  if (
    !/^[\w.-]+\/[\w.-]+$/.test(SDK_REPO ?? '') ||
    !/^[0-9a-f]{40}$/.test(SDK_SHA ?? '') ||
    !/^[0-9a-f]{40}$/.test(GITHUB_SHA ?? '') ||
    !/^\d+$/.test(GITHUB_RUN_ID ?? '')
  ) {
    throw new Error('Missing exact linked SDK or workflow source');
  }
  return { sdkRepo: SDK_REPO, sdkSha: SDK_SHA, walletSha: GITHUB_SHA, runId: GITHUB_RUN_ID };
}

function pack(directory, sdk, env) {
  const manifest = {
    ...provenance(env),
    client: env.MIDEN_LINKED_CLIENT_REV ?? '',
    protocol: env.MIDEN_LINKED_PROTOCOL_REV ?? '',
    cargoLock: hash(path.join(sdk, 'Cargo.lock')),
    packages: {}
  };
  for (const [name, source] of Object.entries(packages)) {
    const dest = path.join(directory, name);
    fs.mkdirSync(dest, { recursive: true });
    execFileSync('corepack', ['pnpm', 'pack', '--pack-destination', dest], {
      cwd: path.join(sdk, source),
      stdio: 'inherit',
      timeout: 120_000
    });
    const files = fs.readdirSync(dest);
    if (files.length !== 1 || !files[0].endsWith('.tgz')) throw new Error(`Expected one archive for ${name}`);
    manifest.packages[name] = { file: files[0], sha256: hash(path.join(dest, files[0])) };
  }
  fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
}

function restore(directory, packageFile, env) {
  const manifest = readJson(path.join(directory, 'manifest.json'));
  for (const [key, value] of Object.entries(provenance(env))) {
    if (manifest[key] !== value) throw new Error(`Linked SDK artifact ${key} differs from the producer`);
  }
  const wallet = readJson(packageFile);
  for (const name of Object.keys(packages)) {
    const { file, sha256 } = manifest.packages?.[name] ?? {};
    if (!/^[\w.-]+\.tgz$/.test(file ?? '')) throw new Error(`Invalid archive for ${name}`);
    const archive = path.join(directory, name, file);
    if (hash(archive) !== sha256) throw new Error(`Invalid archive digest for ${name}`);
    const dependency = `@miden-sdk/${name}`;
    for (const field of ['dependencies', 'devDependencies']) {
      if (wallet[field]?.[dependency] !== undefined) wallet[field][dependency] = `file:${archive}`;
    }
  }
  for (const key of Object.keys(wallet.resolutions ?? {})) {
    if (key.includes('@miden-sdk')) delete wallet.resolutions[key];
  }
  fs.writeFileSync(packageFile, JSON.stringify(wallet, null, 2) + '\n');
}

if (require.main === module) {
  const [, , mode, directory, sdk] = process.argv;
  if (mode === 'pack') pack(directory, sdk, process.env);
  else if (mode === 'restore') restore(directory, 'package.json', process.env);
  else throw new Error('Expected pack or restore');
}

module.exports = { restore };
