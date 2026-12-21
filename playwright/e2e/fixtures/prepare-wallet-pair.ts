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
  let current = path.resolve(profile);
  const trailing: string[] = [];
  const maxSymlinkHops = 16;
  let hops = 0;

  while (true) {
    try {
      const lstat = fs.lstatSync(current);
      if (lstat.isSymbolicLink() && !fs.existsSync(current)) {
        if (++hops > maxSymlinkHops) {
          throw new Error(`Too many symlink hops while resolving profile path: ${profile}`);
        }
        const target = fs.readlinkSync(current);
        current = path.resolve(path.dirname(current), target);
        continue;
      }
      if (fs.existsSync(current)) {
        const real = fs.realpathSync(current);
        return trailing.length ? path.join(real, ...trailing.reverse()) : real;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return trailing.length ? path.join(current, ...trailing.reverse()) : current;
    }
    trailing.push(path.basename(current));
    current = parent;
  }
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
