/** @jest-environment node */
import { chooseDepositAddressArtifact, depositAddressArtifactKind } from './mainnet-deposit-address-artifacts.mjs';

interface TestArtifact {
  id: number;
  name: string;
  created_at: string;
  expired: boolean;
}

const artifact = (id: number, name: string, createdAt: string, expired = false): TestArtifact => ({
  id,
  name,
  created_at: createdAt,
  expired
});
const listing = (artifacts: TestArtifact[]) => ({ total_count: artifacts.length, artifacts });

describe('depositAddressArtifactKind', () => {
  it('reads the final and the funding records of the run only', () => {
    expect(depositAddressArtifactKind('mainnet-deposit-address-final-12', 12)).toBe('final');
    expect(depositAddressArtifactKind('mainnet-deposit-address-fund-epoch-12', 12)).toBe('funding');
    expect(depositAddressArtifactKind('mainnet-deposit-address-final-13', 12)).toBeUndefined();
    expect(depositAddressArtifactKind('mainnet-deposit-address-fund-near-12', 12)).toBeUndefined();
    expect(depositAddressArtifactKind('mainnet-swap-final-12', 12)).toBeUndefined();
  });
});

describe('chooseDepositAddressArtifact', () => {
  it('takes the final record of the newest run that has one', async () => {
    const artifacts: Record<number, ReturnType<typeof listing>> = {
      30: listing([artifact(1, 'mainnet-swap-final-30', '2026-12-01T00:00:00Z')]),
      20: listing([
        artifact(2, 'mainnet-deposit-address-fund-usdcx-20', '2026-11-30T01:00:00Z'),
        artifact(3, 'mainnet-deposit-address-final-20', '2026-11-30T02:00:00Z')
      ]),
      10: listing([artifact(4, 'mainnet-deposit-address-final-10', '2026-11-29T02:00:00Z')])
    };
    await expect(
      chooseDepositAddressArtifact([{ id: 10 }, { id: 30 }, { id: 20 }], (id: number) => Promise.resolve(artifacts[id]))
    ).resolves.toEqual({ runId: 20, name: 'mainnet-deposit-address-final-20' });
  });

  it('takes the newest funding record of a run that has no final record', async () => {
    const artifacts = listing([
      artifact(5, 'mainnet-deposit-address-fund-usdcx-20', '2026-11-30T01:00:00Z'),
      artifact(6, 'mainnet-deposit-address-fund-epoch-20', '2026-11-30T01:30:00Z')
    ]);
    await expect(chooseDepositAddressArtifact([{ id: 20 }], () => Promise.resolve(artifacts))).resolves.toEqual({
      runId: 20,
      name: 'mainnet-deposit-address-fund-epoch-20'
    });
  });

  it('gives nothing when no run has a record', async () => {
    await expect(
      chooseDepositAddressArtifact([{ id: 20 }], () => Promise.resolve(listing([])))
    ).resolves.toBeUndefined();
  });

  it.each([
    ['an expired newest record', [artifact(7, 'mainnet-deposit-address-final-20', '2026-11-30T01:00:00Z', true)]],
    ['an unknown record', [artifact(8, 'mainnet-deposit-address-other-20', '2026-11-30T01:00:00Z')]],
    [
      'two final records',
      [
        artifact(9, 'mainnet-deposit-address-final-20', '2026-11-30T01:00:00Z'),
        artifact(10, 'mainnet-deposit-address-final-20', '2026-11-30T02:00:00Z')
      ]
    ]
  ])('refuses %s', async (_name, artifacts) => {
    await expect(
      chooseDepositAddressArtifact([{ id: 20 }], () => Promise.resolve(listing(artifacts)))
    ).rejects.toThrow();
  });

  it('refuses an incomplete listing', async () => {
    await expect(
      chooseDepositAddressArtifact([{ id: 20 }], () => Promise.resolve({ total_count: 101, artifacts: [] }))
    ).rejects.toThrow('incomplete');
  });
});
