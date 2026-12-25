import { parsePrivateBridgeRecord, privateBridgeTotal, serializePrivateBridgeRecord } from './record';
import { newReleaseId, parseReleaseState } from './release';
import { BODY, RECORD, RELEASE_AT } from './testing/fixtures';

const parse = (value: object) => parsePrivateBridgeRecord(JSON.stringify(value));

describe('the private bridge record', () => {
  it('survives a round trip', () => {
    expect(parsePrivateBridgeRecord(serializePrivateBridgeRecord(RECORD))).toEqual(RECORD);
    const failed = { ...RECORD, status: 'failed' as const, failure: 'note_spent' as const };
    expect(parsePrivateBridgeRecord(serializePrivateBridgeRecord(failed))).toEqual(failed);
    expect(parse({ ...RECORD, status: 'prepared' })?.status).toBe('prepared');
    expect(parse({ ...RECORD, status: 'taken_back' })?.status).toBe('taken_back');
  });

  it('gives the amount that leaves the account', () => {
    expect(privateBridgeTotal(RECORD)).toBe(5_011_000n);
  });

  it.each(Object.keys(RECORD))('refuses a record without %s', key => {
    expect(parse({ ...RECORD, [key]: undefined })).toBeNull();
  });

  it.each<[string, object]>([
    ['a later version', { version: 2 }],
    ['an unknown field', { extra: 1 }],
    ['an unknown status', { status: 'lost' }],
    ['a failure without the status failed', { failure: 'gave_up' }],
    ['the status failed without a failure', { status: 'failed' }],
    ['an unknown failure', { status: 'failed', failure: 'other' }],
    ['a short release ID', { releaseId: '1d' }],
    ['a note ID with no prefix', { noteId: '33'.repeat(32) }],
    ['a zero amount', { amount: '0' }],
    ['an amount with a fraction', { amount: '5.0' }],
    ['a number for the fee', { fee: 10_000 }],
    ['a mixed-case address', { destinationAddress: '0x3b53B7D794090379650819A972DA1670B19DDe07' }],
    ['chain zero', { destinationChainId: 0 }],
    ['an empty network', { network: '' }]
  ])('refuses %s', (_name, change) => {
    expect(parse({ ...RECORD, ...change })).toBeNull();
  });

  it.each<[string, object]>([
    ['an unknown field', { extra: 1 }],
    ['a note that is not hex', { note: '0xaa' }],
    ['an odd number of hex digits', { burn: 'abc' }],
    ['a negative time', { releaseAt: -1 }],
    ['one attachment', { attachments: BODY.attachments.slice(1) }],
    ['an attachment with no felts', { attachments: [BODY.attachments[0], { commitment: RECORD.noteId, felts: [] }] }],
    [
      'a felt with a leading zero',
      { attachments: [BODY.attachments[0], { commitment: RECORD.noteId, felts: ['01'] }] }
    ],
    ['an attachment that is not an object', { attachments: [BODY.attachments[0], 'x'] }]
  ])('refuses a body with %s', (_name, change) => {
    expect(parse({ ...RECORD, body: { ...BODY, ...change } })).toBeNull();
  });

  it.each(['', '{', 'null', '[]', '"text"'])('refuses the text %j', text => {
    expect(parsePrivateBridgeRecord(text)).toBeNull();
  });
});

describe('newReleaseId', () => {
  it('gives 64 hex digits, different each time', () => {
    const ids = Array.from({ length: 20 }, newReleaseId);
    expect(ids.every(id => /^[0-9a-f]{64}$/.test(id))).toBe(true);
    expect(new Set(ids).size).toBe(20);
  });
});

describe('parseReleaseState', () => {
  it('reads each state and ignores unknown fields', () => {
    expect(parseReleaseState({ status: 'scheduled', releaseAt: RELEASE_AT, extra: 1 })).toEqual({
      status: 'scheduled',
      releaseAt: RELEASE_AT
    });
    const failed = { status: 'failed', releaseAt: RELEASE_AT, failure: 'gave_up' };
    expect(parseReleaseState(failed)).toEqual(failed);
  });

  it('refuses a state that it cannot trust', () => {
    expect(parseReleaseState({ status: 'scheduled' })).toBeNull();
    expect(parseReleaseState({ status: 'other', releaseAt: RELEASE_AT })).toBeNull();
    expect(parseReleaseState({ status: 'failed', releaseAt: RELEASE_AT })).toBeNull();
    expect(parseReleaseState({ status: 'released', releaseAt: RELEASE_AT, failure: 'gave_up' })).toBeNull();
    expect(parseReleaseState([])).toBeNull();
  });
});
