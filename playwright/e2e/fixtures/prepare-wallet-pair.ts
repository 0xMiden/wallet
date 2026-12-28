import * as fs from 'fs';
import * as path from 'path';

export async function prepareWalletPair<T>(
  prepare: (label: 'A' | 'B') => Promise<T>,
  close?: (wallet: T) => Promise<void>
): Promise<{ A: T; B: T }> {
  const [A, B] = await Promise.allSettled([
    Promise.resolve().then(() => prepare('A')),
    Promise.resolve().then(() => prepare('B'))
  ]);
  if (A.status === 'fulfilled' && B.status === 'fulfilled') return { A: A.value, B: B.value };
  const failures: unknown[] = [];
  for (const result of [A, B]) {
    if (result.status === 'rejected') failures.push(result.reason);
    else {
      try {
        await close?.(result.value);
      } catch (error) {
        failures.push(error);
      }
    }
  }
  if (failures.length === 1) throw failures[0];
  throw new AggregateError(failures, 'Wallet pair setup failed');
}

export function canonicalizeProfilePath(profile: string): string {
  const maxSymlinkHops = 16;
  let hops = 0;
  const isAbs = path.isAbsolute(profile);
  const cwd = isAbs ? '' : process.cwd();
  const parsedRoot = path.parse(isAbs ? profile : cwd).root;
  let resolved = parsedRoot;
  const rawParts = isAbs
    ? profile.slice(parsedRoot.length).split(path.sep)
    : [...cwd.slice(parsedRoot.length).split(path.sep), ...profile.split(path.sep)];
  const queue = rawParts.filter(Boolean);

  while (queue.length > 0) {
    const segment = queue.shift();
    if (segment === undefined || segment === '.') continue;
    if (segment === '..') {
      resolved = path.dirname(resolved);
      continue;
    }
    const candidate = path.join(resolved, segment);
    try {
      const lstat = fs.lstatSync(candidate);
      if (lstat.isSymbolicLink()) {
        if (++hops > maxSymlinkHops) {
          throw new Error(`Too many symlink hops while resolving profile path: ${profile}`);
        }
        const target = fs.readlinkSync(candidate);
        const targetParts = target.split(path.sep).filter(Boolean);
        if (path.isAbsolute(target)) {
          resolved = path.parse(target).root;
        }
        queue.unshift(...targetParts);
        continue;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
    resolved = candidate;
  }
  return resolved;
}

export async function settleUnusedWallets<T>(
  wallets: T[],
  close: (wallet: T) => Promise<void>,
  onError: (error: unknown) => void
): Promise<void> {
  const results = await Promise.allSettled(wallets.map(wallet => Promise.resolve().then(() => close(wallet))));
  for (const result of results) {
    if (result.status === 'rejected') onError(result.reason);
  }
}
