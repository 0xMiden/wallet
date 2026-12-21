/** @jest-environment node */
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { canonicalizeProfilePath, prepareWalletPair, settleUnusedWallets } from './prepare-wallet-pair';

describe('prepareWalletPair', () => {
  it('returns both wallets when both succeed', async () => {
    await expect(
      prepareWalletPair(
        async label => ({ label }),
        async () => {}
      )
    ).resolves.toEqual({
      A: { label: 'A' },
      B: { label: 'B' }
    });
  });

  it('closes fulfilled sibling and rethrows the single launch failure unwrapped', async () => {
    const close = jest.fn(async () => {});
    const err = new Error('A launch failed');
    await expect(
      prepareWalletPair(async label => {
        if (label === 'A') throw err;
        return { label };
      }, close)
    ).rejects.toBe(err);
    expect(close).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledWith({ label: 'B' });
  });

  it('aggregates launch and close errors into an AggregateError', async () => {
    const launchErr = new Error('A failed');
    const closeErr = new Error('B close failed');
    const thrown = await prepareWalletPair(
      async label => {
        if (label === 'A') throw launchErr;
        return { label };
      },
      async () => {
        throw closeErr;
      }
    ).catch(error => error);
    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors).toEqual([launchErr, closeErr]);
  });

  it('aggregates both launch failures into an AggregateError', async () => {
    const errA = new Error('A failed');
    const errB = new Error('B failed');
    const thrown = await prepareWalletPair(
      async label => {
        throw label === 'A' ? errA : errB;
      },
      async () => {}
    ).catch(error => error);
    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors).toEqual([errA, errB]);
  });
});

describe('canonicalizeProfilePath', () => {
  it('deduplicates non-existent profile paths beneath a symlinked parent and dangling symlinks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wallet-profile-canon-'));
    try {
      const linkParent = join(root, 'link-parent');
      await symlink(root, linkParent);
      expect(canonicalizeProfilePath(join(linkParent, 'new-profile'))).toBe(
        canonicalizeProfilePath(join(root, 'new-profile'))
      );

      const dangling = join(root, 'dangling-link');
      const target = join(root, 'missing-target');
      await symlink(target, dangling);
      expect(canonicalizeProfilePath(dangling)).toBe(canonicalizeProfilePath(target));

      await mkdir(join(root, 'a', 'b'), { recursive: true });
      const subLink = join(root, 'sub-link');
      await symlink(join(root, 'a', 'b'), subLink);
      expect(canonicalizeProfilePath(`${subLink}/../shared`)).toBe(canonicalizeProfilePath(join(root, 'a', 'shared')));

      await mkdir(join(root, 'deep', 'real-parent'), { recursive: true });
      const deepLink = join(root, 'deep-link');
      await symlink(join(root, 'deep', 'real-parent'), deepLink);
      const relativeDangling = join(root, 'deep', 'real-parent', 'rel-dangling');
      await symlink(join('..', 'missing'), relativeDangling);
      expect(canonicalizeProfilePath(join(deepLink, 'rel-dangling', 'child'))).toBe(
        canonicalizeProfilePath(join(root, 'deep', 'missing', 'child'))
      );

      const originalCwd = process.cwd();
      process.chdir(root);
      try {
        expect(canonicalizeProfilePath('sub-link/../shared')).toBe(canonicalizeProfilePath(join(root, 'a', 'shared')));
        expect(canonicalizeProfilePath('sub-link/../shared')).not.toBe(canonicalizeProfilePath(join(root, 'shared')));
      } finally {
        process.chdir(originalCwd);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('settleUnusedWallets', () => {
  it('waits for every unused wallet to settle and reports every rejection', async () => {
    const settled: string[] = [];
    const errors: unknown[] = [];
    const errA = new Error('A close failed');
    await settleUnusedWallets(
      ['A', 'B'],
      async wallet => {
        if (wallet === 'A') {
          settled.push('A');
          throw errA;
        }
        await new Promise(resolve => setTimeout(resolve, 20));
        settled.push('B');
      },
      error => errors.push(error)
    );
    expect(settled).toEqual(['A', 'B']);
    expect(errors).toEqual([errA]);
  });
});
