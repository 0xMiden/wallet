import { formatErrorReport } from './error-report';

const mockPlatform = { ios: false, android: false, desktop: false, extension: false };
jest.mock('lib/platform', () => ({
  isIOS: () => mockPlatform.ios,
  isAndroid: () => mockPlatform.android,
  isDesktop: () => mockPlatform.desktop,
  isExtension: () => mockPlatform.extension
}));

const ORIGINAL_VERSION = process.env.VERSION;

beforeEach(() => {
  process.env.VERSION = '1.19.5';
  Object.assign(mockPlatform, { ios: false, android: false, desktop: false, extension: true });
});

afterAll(() => {
  if (ORIGINAL_VERSION === undefined) delete process.env.VERSION;
  else process.env.VERSION = ORIGINAL_VERSION;
});

describe('formatErrorReport', () => {
  it('gives one labelled line for each fact, in a fixed order', () => {
    expect(
      formatErrorReport({
        context: 'Swap payout claim',
        error: 'Transaction failed',
        rawError: 'note script failed 0xdeadbeef',
        rowId: 'row-1',
        transactionId: '0xtx',
        noteIds: ['0xnote1', '0xnote2'],
        failedAt: 1_700_000_000,
        nextAttemptAt: 1_700_000_900
      })
    ).toBe(
      [
        'Miden Wallet error report',
        'What: Swap payout claim',
        'Error: Transaction failed',
        'Full error: note script failed 0xdeadbeef',
        'Wallet row: row-1',
        'Transaction: 0xtx',
        'Notes: 0xnote1, 0xnote2',
        'Failed at: 2023-11-14T22:13:20.000Z',
        'Next automatic attempt: 2023-11-14T22:28:20.000Z',
        'Version: 1.19.5 (extension)'
      ].join('\n')
    );
  });

  it('leaves out every fact that is not given', () => {
    expect(formatErrorReport({})).toBe('Miden Wallet error report\nVersion: 1.19.5 (extension)');
  });

  it('leaves out empty facts and an empty note list', () => {
    expect(formatErrorReport({ context: 'Claim', error: '', rawError: '', rowId: '', noteIds: [] })).toBe(
      'Miden Wallet error report\nWhat: Claim\nVersion: 1.19.5 (extension)'
    );
  });

  it('writes a time of zero seconds as the epoch, not as a missing time', () => {
    expect(formatErrorReport({ failedAt: 0 })).toContain('Failed at: 1970-01-01T00:00:00.000Z');
  });

  it('names an unknown version when the build defines none', () => {
    delete process.env.VERSION;
    expect(formatErrorReport({})).toContain('Version: unknown (extension)');
  });

  it.each([
    ['ios', { ios: true, android: false, desktop: false, extension: false }],
    ['android', { ios: false, android: true, desktop: false, extension: false }],
    ['desktop', { ios: false, android: false, desktop: true, extension: false }],
    ['extension', { ios: false, android: false, desktop: false, extension: true }],
    ['unknown', { ios: false, android: false, desktop: false, extension: false }]
  ])('names the %s platform', (name, platform) => {
    Object.assign(mockPlatform, platform);
    expect(formatErrorReport({})).toContain(`Version: 1.19.5 (${name})`);
  });
});
