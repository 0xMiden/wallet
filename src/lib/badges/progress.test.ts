import { hasUnreadBadges, markBadgesViewed, mergeBadgeAwards } from './progress';
import { BADGE_SEEN_STORAGE_KEY, BADGE_STORAGE_KEY } from './types';

let mockBurnerShieldEnabled = true;
jest.mock('lib/remote-config/values', () => ({
  ...jest.requireActual<typeof import('lib/remote-config/values')>('lib/remote-config/values'),
  isBurnerShieldEnabled: () => mockBurnerShieldEnabled
}));

const mockValues = new Map<string, unknown>();
const mockWrites = jest.fn();
const mockIsStored = jest.fn();
const mockSignalBadgesChanged = jest.fn();
const mockTurnOrder: string[] = [];
let mockTurn = Promise.resolve();
jest.mock('lib/backup/adopt-signal', () => ({
  signalBadgesChanged: (...args: unknown[]) => mockSignalBadgesChanged(...args)
}));
jest.mock('lib/miden/back/safe-storage', () => ({
  isStored: (key: string) => mockIsStored(key)
}));
jest.mock('lib/miden/front/storage', () => ({
  fetchFromStorage: async (key: string) => mockValues.get(key),
  putToStorage: async (key: string, value: unknown) => {
    mockWrites(key, value);
    mockValues.set(key, value);
  },
  inStorageTurn: (_key: string, operation: () => Promise<void>) => {
    mockTurnOrder.push('turn');
    const next = mockTurn.then(operation);
    mockTurn = next.catch(() => {});
    return next;
  }
}));
beforeEach(() => {
  mockValues.clear();
  mockWrites.mockReset();
  mockIsStored.mockReset();
  mockSignalBadgesChanged.mockReset();
  mockSignalBadgesChanged.mockResolvedValue('unchanged');
  mockTurnOrder.length = 0;
  mockIsStored.mockResolvedValue(true);
  mockTurn = Promise.resolve();
});

it('does not flag legacy awards until there is an initialized seen baseline, and ignores unavailable badges', () => {
  expect(hasUnreadBadges(['first-send'], undefined)).toBe(false);
  expect(hasUnreadBadges(['first-send'], [])).toBe(true);
  expect(hasUnreadBadges(['first-send'], ['first-send'])).toBe(false);
  expect(hasUnreadBadges(['first-receive', 'recovery-checked'], [])).toBe(false);
  mockBurnerShieldEnabled = false;
  try {
    expect(hasUnreadBadges(['miniapp-explorer'], [])).toBe(false);
  } finally {
    mockBurnerShieldEnabled = true;
  }
});

it('migrates existing awards as seen before writing a newly issued award', async () => {
  mockValues.set(BADGE_STORAGE_KEY, ['first-send']);
  await mergeBadgeAwards(['first-deposit'], () => true);
  expect(mockValues.get(BADGE_SEEN_STORAGE_KEY)).toEqual(['first-send']);
  expect(mockValues.get(BADGE_STORAGE_KEY)).toEqual(['first-deposit', 'first-send']);
  expect(hasUnreadBadges(mockValues.get(BADGE_STORAGE_KEY), mockValues.get(BADGE_SEEN_STORAGE_KEY))).toBe(true);
  expect(mockWrites.mock.calls.map(call => call[0])).toEqual([BADGE_SEEN_STORAGE_KEY, BADGE_STORAGE_KEY]);
});

it('retains seen state through duplicate issuance and subsequent reads', async () => {
  mockValues.set(BADGE_STORAGE_KEY, []);
  await mergeBadgeAwards(['first-send'], () => true);
  await markBadgesViewed(['first-send']);
  mockWrites.mockClear();
  await expect(mergeBadgeAwards(['first-send', 'first-send'], () => true)).resolves.toBe(true);
  expect(mockWrites).not.toHaveBeenCalled();
  expect(hasUnreadBadges(mockValues.get(BADGE_STORAGE_KEY), mockValues.get(BADGE_SEEN_STORAGE_KEY))).toBe(false);
});

it('acknowledges only the rendered snapshot so a concurrent new award stays unread', async () => {
  mockValues.set(BADGE_STORAGE_KEY, ['first-send', 'first-deposit']);
  mockValues.set(BADGE_SEEN_STORAGE_KEY, []);
  await markBadgesViewed(['first-send']);
  expect(mockValues.get(BADGE_SEEN_STORAGE_KEY)).toEqual(['first-send']);
  expect(hasUnreadBadges(mockValues.get(BADGE_STORAGE_KEY), mockValues.get(BADGE_SEEN_STORAGE_KEY))).toBe(true);
  await markBadgesViewed(['first-send', 'first-deposit']);
  expect(hasUnreadBadges(mockValues.get(BADGE_STORAGE_KEY), mockValues.get(BADGE_SEEN_STORAGE_KEY))).toBe(false);
});

it('merges simultaneous views instead of losing either acknowledgement', async () => {
  mockValues.set(BADGE_STORAGE_KEY, ['first-send', 'first-swap']);
  mockValues.set(BADGE_SEEN_STORAGE_KEY, []);
  await Promise.all([markBadgesViewed(['first-send']), markBadgesViewed(['first-swap'])]);
  expect(mockValues.get(BADGE_SEEN_STORAGE_KEY)).toEqual(['first-send', 'first-swap']);
});

it('abandons stale award and view writes while waiting on the storage turn', async () => {
  let release: () => void = () => {};
  mockTurn = new Promise(resolve => {
    release = resolve;
  });
  let current = true;
  const award = mergeBadgeAwards(['first-send'], () => current);
  const view = markBadgesViewed(['first-send'], () => current);
  current = false;
  release();
  await expect(Promise.all([award, view])).resolves.toEqual([false, undefined]);
  expect(mockWrites).not.toHaveBeenCalled();
});

it('never acknowledges an unearned or unavailable identifier', async () => {
  mockValues.set(BADGE_STORAGE_KEY, ['first-receive', 'miniapp-explorer']);
  mockBurnerShieldEnabled = false;
  try {
    await markBadgesViewed(['first-send', 'first-receive', 'miniapp-explorer']);
    expect(mockValues.get(BADGE_SEEN_STORAGE_KEY)).toEqual([]);
    expect(mockValues.get(BADGE_STORAGE_KEY)).toEqual(['first-receive', 'miniapp-explorer']);
  } finally {
    mockBurnerShieldEnabled = true;
  }
});

it('merges a first award while the vault check is present and drops queued writes once it is absent', async () => {
  await mergeBadgeAwards(['first-send'], () => true);
  expect(mockValues.get(BADGE_STORAGE_KEY)).toEqual(['first-send']);

  mockWrites.mockClear();
  mockIsStored.mockClear();
  let release: () => void = () => {};
  mockTurn = new Promise(resolve => {
    release = resolve;
  });
  const award = mergeBadgeAwards(['first-deposit'], () => true);
  const view = markBadgesViewed(['first-send'], () => true);
  mockIsStored.mockResolvedValue(false);
  mockValues.delete(BADGE_STORAGE_KEY);
  mockValues.delete(BADGE_SEEN_STORAGE_KEY);
  release();
  await expect(Promise.all([award, view])).resolves.toEqual([false, undefined]);
  expect(mockWrites).not.toHaveBeenCalled();
  expect(mockIsStored).toHaveBeenCalledWith('vault_check');
});

it('does not write when the wallet leaves while the presence read is in flight', async () => {
  let resolvePresence: (present: boolean) => void = () => {};
  let noteRequested: () => void = () => {};
  const presenceRequested = new Promise<void>(resolve => {
    noteRequested = resolve;
  });
  const pending = new Promise<boolean>(resolve => {
    resolvePresence = resolve;
  });
  mockIsStored.mockImplementation(() => {
    noteRequested();
    return pending;
  });
  let current = true;
  const award = mergeBadgeAwards(['first-send'], () => current);
  await presenceRequested;
  current = false;
  resolvePresence(true);
  await expect(award).resolves.toBe(false);
  expect(mockWrites).not.toHaveBeenCalled();

  mockValues.set(BADGE_STORAGE_KEY, ['first-send']);
  let resolveView: (present: boolean) => void = () => {};
  let noteView: () => void = () => {};
  const viewRequested = new Promise<void>(resolve => {
    noteView = resolve;
  });
  const viewPending = new Promise<boolean>(resolve => {
    resolveView = resolve;
  });
  mockIsStored.mockImplementation(() => {
    noteView();
    return viewPending;
  });
  current = true;
  const view = markBadgesViewed(['first-send'], () => current);
  await viewRequested;
  current = false;
  resolveView(true);
  await view;
  expect(mockWrites).not.toHaveBeenCalled();
});

it('signals badge changes with witnesses on new or already-earned witness updates and on view changes', async () => {
  const witness = { 'first-send': { transactionIds: ['a'.repeat(64)], verifiedAt: 100 } };
  await mergeBadgeAwards(['first-send'], () => true, witness);
  expect(mockSignalBadgesChanged.mock.calls).toEqual([[witness], []]);

  mockSignalBadgesChanged.mockClear();
  await mergeBadgeAwards(['first-send'], () => true, witness);
  expect(mockSignalBadgesChanged.mock.calls).toEqual([[witness], []]);

  // Even if a concurrent remote sync writes BADGE_STORAGE_KEY while pre-commit witness persistence awaits,
  // mergeBadgeAwards still emits the post-commit signal so the newly saved Vault witness is not stranded.
  mockValues.delete(BADGE_STORAGE_KEY);
  mockValues.delete(BADGE_SEEN_STORAGE_KEY);
  mockSignalBadgesChanged.mockClear();
  mockSignalBadgesChanged.mockImplementationOnce(async () => {
    mockValues.set(BADGE_STORAGE_KEY, ['first-send']);
    return 'unchanged';
  });
  await expect(mergeBadgeAwards(['first-send'], () => true, witness)).resolves.toBe(true);
  expect(mockSignalBadgesChanged.mock.calls).toEqual([[witness], []]);

  mockSignalBadgesChanged.mockClear();
  await markBadgesViewed(['first-send']);
  expect(mockSignalBadgesChanged.mock.calls).toEqual([[]]);
});

it('persists witnesses before writing BADGE_STORAGE_KEY and aborts without committing on lock or failure', async () => {
  const witness = { 'first-send': { transactionIds: ['a'.repeat(64)], verifiedAt: 100 } };

  await expect(mergeBadgeAwards(['first-send'], () => false, witness)).resolves.toBe(false);
  expect(mockSignalBadgesChanged).not.toHaveBeenCalled();
  expect(mockTurnOrder).toEqual([]);

  for (const failureOutcome of ['locked', 'failed', null] as const) {
    mockSignalBadgesChanged.mockResolvedValueOnce(failureOutcome);
    await expect(mergeBadgeAwards(['first-send'], () => true, witness)).resolves.toBe(false);
    expect(mockTurnOrder).toEqual([]);
    expect(mockWrites).not.toHaveBeenCalled();
    expect(mockValues.has(BADGE_STORAGE_KEY)).toBe(false);
    expect(mockValues.has(BADGE_SEEN_STORAGE_KEY)).toBe(false);
  }

  let current = true;
  mockSignalBadgesChanged.mockClear();
  mockSignalBadgesChanged.mockImplementationOnce(async () => {
    current = false;
    return 'unchanged';
  });
  await expect(mergeBadgeAwards(['first-send'], () => current, witness)).resolves.toBe(false);
  expect(mockTurnOrder).toEqual([]);
  expect(mockWrites).not.toHaveBeenCalled();
  expect(mockSignalBadgesChanged.mock.calls).toEqual([[witness]]);

  mockValues.set(BADGE_STORAGE_KEY, ['first-send']);
  mockIsStored.mockResolvedValueOnce(false);
  mockSignalBadgesChanged.mockClear();
  await expect(mergeBadgeAwards(['first-send'], () => true, witness)).resolves.toBe(false);
  expect(mockSignalBadgesChanged.mock.calls).toEqual([[witness]]);
  mockValues.delete(BADGE_STORAGE_KEY);
  mockTurnOrder.length = 0;

  mockSignalBadgesChanged.mockImplementationOnce(async () => {
    mockTurnOrder.push('signal');
    expect(mockValues.has(BADGE_STORAGE_KEY)).toBe(false);
    return 'unchanged';
  });
  mockWrites.mockImplementation((key: string) => {
    mockTurnOrder.push(`write:${key}`);
  });
  await expect(mergeBadgeAwards(['first-send'], () => true, witness)).resolves.toBe(true);
  expect(mockTurnOrder).toEqual(['signal', 'turn', `write:${BADGE_SEEN_STORAGE_KEY}`, `write:${BADGE_STORAGE_KEY}`]);
  expect(mockValues.get(BADGE_STORAGE_KEY)).toEqual(['first-send']);

  mockValues.set(BADGE_STORAGE_KEY, ['first-send']);
  mockValues.delete(BADGE_SEEN_STORAGE_KEY);
  let active = true;
  mockWrites.mockImplementationOnce((key: string) => {
    if (key === BADGE_SEEN_STORAGE_KEY) active = false;
  });
  mockSignalBadgesChanged.mockClear();
  await expect(mergeBadgeAwards(['first-deposit'], () => active)).resolves.toBe(false);
  expect(mockValues.get(BADGE_STORAGE_KEY)).toEqual(['first-send']);
  expect(mockSignalBadgesChanged).not.toHaveBeenCalled();
});

it('drops miniapp-explorer and its witness from mixed batches when burnerShield turns off before or during signalBadgesChanged', async () => {
  const witnesses = {
    'first-send': { transactionIds: ['a'.repeat(64)], verifiedAt: 100 },
    'miniapp-explorer': { transactionIds: ['b'.repeat(64)], verifiedAt: 100 }
  };
  mockBurnerShieldEnabled = false;
  try {
    await expect(mergeBadgeAwards(['first-send', 'miniapp-explorer'], () => true, witnesses)).resolves.toBe(true);
    expect(mockValues.get(BADGE_STORAGE_KEY)).toEqual(['first-send']);
    expect(mockSignalBadgesChanged).toHaveBeenCalledWith({
      'first-send': { transactionIds: ['a'.repeat(64)], verifiedAt: 100 }
    });
  } finally {
    mockBurnerShieldEnabled = true;
  }

  mockValues.clear();
  mockSignalBadgesChanged.mockClear();
  mockSignalBadgesChanged.mockImplementationOnce(async () => {
    mockBurnerShieldEnabled = false;
    return 'unchanged';
  });
  try {
    await expect(mergeBadgeAwards(['first-send', 'miniapp-explorer'], () => true, witnesses)).resolves.toBe(true);
    expect(mockValues.get(BADGE_STORAGE_KEY)).toEqual(['first-send']);
  } finally {
    mockBurnerShieldEnabled = true;
  }
});
