/**
 * The public backfill's node reads (#2266). They run without the client lock,
 * so these tests also pin what the read keeps: only the tag matches the account
 * can consume and that are not spent. Its failure accounting decides whether
 * the ONE-SHOT `guardianNoteRecoveryPending` flag clears, so an undercount
 * loses notes permanently.
 */

const NOTE_TYPE_PRIVATE = 0;
const NOTE_TYPE_PUBLIC = 1;
const NOTE_TAG = { tag: 'note-tag' };

interface FakeRpc {
  syncNotes: jest.Mock;
  getNotesById: jest.Mock;
  getBlockHeaderByNumber: jest.Mock;
  syncNullifiers: jest.Mock;
}

let fakeRpc: FakeRpc;
/** Ids each `getNotesById` call asked for, as strings read before the call moved them. */
let requestedIdBatches: string[][];
/** Notes the account cannot consume, by id. */
let otherAccountNotes: Set<string>;
const mockRetireUnheldTrap = jest.fn();

/** A nullifier word whose fourth element carries `prefix` in its top 16 bits. */
function nullifierWord(id: string, prefix = 1) {
  return {
    toHex: () => `nullifier-${id}`,
    toU64s: () => new BigUint64Array([0n, 0n, 0n, BigInt(prefix) << 48n])
  };
}

function sdkNote(id: string) {
  return { id, nullifier: () => nullifierWord(id) };
}

/**
 * A `FetchedNote`-shaped entry: `noteId`/`noteType` are properties,
 * `asInputNote()` a method. A body-less note defaults to PRIVATE, which is what
 * the SDK documents a missing body to mean.
 */
function fetchedNote(id: string, { withBody = true, noteType }: { withBody?: boolean; noteType?: number } = {}) {
  return {
    noteId: id,
    noteType: noteType ?? (withBody ? NOTE_TYPE_PUBLIC : NOTE_TYPE_PRIVATE),
    asInputNote: () => (withBody ? { note: () => sdkNote(id) } : undefined)
  };
}

/**
 * A `NoteId` handle with the SDK's ownership semantics. Passing one into an RPC
 * call MOVES it, so reading the handle afterwards traps. Against plain strings,
 * code that reads a requested id after the call passes and traps for real.
 */
function noteIdHandle(id: string) {
  let moved = false;
  return {
    move: () => {
      moved = true;
    },
    toString: () => {
      if (moved) throw new Error('null pointer passed to rust');
      return id;
    }
  };
}

function committedNote(id: string) {
  return { noteId: () => noteIdHandle(id) };
}

function blockHeader(blockNum: number, timestamp: number) {
  return { blockNum: () => blockNum, timestamp: () => timestamp };
}

async function loadReader() {
  jest.doMock('@miden-sdk/miden-sdk/lazy', () => ({
    RpcClient: jest.fn(() => ({
      ...fakeRpc,
      // Delegates to the mock, then consumes the ids exactly as the real call does.
      getNotesById: async (ids: Array<{ move?: () => void }>) => {
        requestedIdBatches.push(ids.map(String));
        try {
          return await fakeRpc.getNotesById(ids);
        } finally {
          for (const id of ids) id.move?.();
        }
      }
    })),
    Endpoint: jest.fn(url => ({ url })),
    NoteId: { fromHex: jest.fn((id: string) => noteIdHandle(id)) },
    NoteScript: { p2ide: () => ({ root: () => ({ toHex: () => 'p2ide' }) }) },
    Note: {
      deserialize: jest.fn((bytes: Uint8Array) => {
        const id = new TextDecoder().decode(bytes);
        return {
          id: () => noteIdHandle(id),
          nullifier: () => nullifierWord(id),
          metadata: () => ({ sender: () => ({ toString: () => (id.startsWith('foreign') ? 'other' : 'owner') }) }),
          recipient: () => ({
            script: () => ({ root: () => ({ toHex: () => (id.includes('p2id-only') ? 'p2id' : 'p2ide') }) })
          }),
          free: jest.fn()
        };
      })
    },
    InputNote: {
      authenticated: jest.fn((note: { id: () => { toString: () => string } }, proof: { moved?: boolean }) => {
        if (proof.moved) throw new Error('null pointer passed to rust');
        proof.moved = true;
        return { note: () => note, authenticated: true };
      }),
      unauthenticated: jest.fn((note: { id: () => { toString: () => string } }) => ({
        note: () => note,
        authenticated: false
      }))
    },
    NoteType: { Private: NOTE_TYPE_PRIVATE, Public: NOTE_TYPE_PUBLIC },
    Address: { fromAccountId: jest.fn(() => ({ toNoteTag: () => NOTE_TAG })) },
    NoteFile: {
      fromInputNote: jest.fn(
        (inputNote: { note: () => { id: string | (() => { toString: () => string }) }; authenticated?: boolean }) => ({
          serialize: () => {
            const raw = inputNote.note().id;
            const id = typeof raw === 'function' ? raw().toString() : raw;
            const suffix =
              inputNote.authenticated === true ? ':auth' : inputNote.authenticated === false ? ':expected' : '';
            return new TextEncoder().encode(`${id}${suffix}`);
          },
          free: jest.fn()
        })
      )
    }
  }));
  jest.doMock('lib/miden-chain/effective-endpoints', () => ({
    getEffectiveRpcUrl: () => 'https://rpc.example'
  }));
  jest.doMock('./helpers', () => ({
    walletAccountIdToSdk: () => ({
      toString: () => 'owner',
      prefix: () => ({ asInt: () => 1n }),
      suffix: () => ({ asInt: () => 2n })
    })
  }));
  jest.doMock('./miden-client', () => ({ retireWasmClientForUnheldTrap: mockRetireUnheldTrap }));
  jest.doMock('../helpers', () => ({
    mayEverConsume: jest.fn((note: { id: string }, account: { prefix: string; suffix: string }) => {
      expect(account).toEqual({ prefix: '1', suffix: '2' });
      return !otherAccountNotes.has(note.id);
    })
  }));
  return import('./recovery-public-notes');
}

/** The ids of the notes a read kept, from the bytes it serialized. */
function keptIds(noteFiles: Uint8Array[]): string[] {
  return noteFiles.map(bytes => new TextDecoder().decode(bytes));
}

describe('pending-note recovery public backfill reads', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    requestedIdBatches = [];
    otherAccountNotes = new Set();
    fakeRpc = {
      syncNotes: jest.fn(async () => ({ notes: () => [] })),
      getNotesById: jest.fn(async () => []),
      getBlockHeaderByNumber: jest.fn(async () => blockHeader(900_000, 0)),
      syncNullifiers: jest.fn(async () => [])
    };
  });

  afterEach(() => {
    jest.resetModules();
    jest.restoreAllMocks();
  });

  describe('readRecoverablePublicNotes', () => {
    it('keeps every unspent tag match of the account that carries a body', async () => {
      fakeRpc.syncNotes.mockResolvedValue({ notes: () => [committedNote('a'), committedNote('b')] });
      fakeRpc.getNotesById.mockResolvedValue([fetchedNote('a'), fetchedNote('b')]);
      const { readRecoverablePublicNotes } = await loadReader();

      const read = await readRecoverablePublicNotes('acct', 0, 200_000);
      expect(keptIds(read.noteFiles)).toEqual(['a', 'b']);
      expect(read).toEqual(expect.objectContaining({ failures: 0, saturated: false, nextNoteOffset: undefined }));
      expect(fakeRpc.syncNotes).toHaveBeenCalledWith(0, 200_000, [NOTE_TAG]);
    });

    it('drops the tag matches another account owns, with no nullifier request for them', async () => {
      // The tag is a 14-bit prefix of the account id, so on a busy chain most
      // matches are other accounts' notes.
      otherAccountNotes = new Set(['a', 'b']);
      fakeRpc.syncNotes.mockResolvedValue({ notes: () => [committedNote('a'), committedNote('b')] });
      fakeRpc.getNotesById.mockResolvedValue([fetchedNote('a'), fetchedNote('b')]);
      const { readRecoverablePublicNotes } = await loadReader();

      const read = await readRecoverablePublicNotes('acct', 0, 200_000);
      expect(read.noteFiles).toEqual([]);
      expect(read.failures).toBe(0);
      expect(fakeRpc.syncNullifiers).not.toHaveBeenCalled();
    });

    it('drops the notes the node shows spent, in one nullifier request from the range start to the tip', async () => {
      fakeRpc.syncNotes.mockResolvedValue({ notes: () => [committedNote('a'), committedNote('b')] });
      fakeRpc.getNotesById.mockResolvedValue([fetchedNote('a'), fetchedNote('b')]);
      fakeRpc.syncNullifiers.mockResolvedValue([{ nullifier: () => nullifierWord('a'), blockNum: () => 5 }]);
      const { readRecoverablePublicNotes } = await loadReader();

      const read = await readRecoverablePublicNotes('acct', 1_000, 200_999);
      expect(keptIds(read.noteFiles)).toEqual(['b']);
      expect(read.failures).toBe(0);
      expect(fakeRpc.syncNullifiers).toHaveBeenCalledTimes(1);
      // One distinct 16-bit prefix for both notes, read over the range start to the tip.
      expect(fakeRpc.syncNullifiers).toHaveBeenCalledWith(new Uint16Array([1]), 1_000, 900_000);
    });

    it('keeps every note when the nullifier check fails, without counting a failure', async () => {
      // The check only saves imports: a spent note imported anyway is marked
      // consumed by the next sync.
      fakeRpc.syncNotes.mockResolvedValue({ notes: () => [committedNote('a')] });
      fakeRpc.getNotesById.mockResolvedValue([fetchedNote('a')]);
      fakeRpc.syncNullifiers.mockRejectedValue(new Error('node unavailable'));
      const { readRecoverablePublicNotes } = await loadReader();

      const read = await readRecoverablePublicNotes('acct', 0, 200_000);
      expect(keptIds(read.noteFiles)).toEqual(['a']);
      expect(read.failures).toBe(0);
    });

    it('does not count a body-less tag match as a failure', async () => {
      // A tag match with no body is a PRIVATE note: unreachable here by design,
      // and the transport drain owns it. Counting it would keep the recovery
      // pending forever for any account that ever received a private note.
      fakeRpc.syncNotes.mockResolvedValue({ notes: () => [committedNote('a')] });
      fakeRpc.getNotesById.mockResolvedValue([fetchedNote('a', { withBody: false })]);
      const { readRecoverablePublicNotes } = await loadReader();

      await expect(readRecoverablePublicNotes('acct', 0, 200_000)).resolves.toEqual({
        noteFiles: [],
        failures: 0,
        saturated: false,
        nextNoteOffset: undefined
      });
    });

    it('counts a public note the node returned without a body', async () => {
      // The SDK documents a missing body as the PRIVATE case; a public note with
      // no body is the node failing to serve what it said it had.
      fakeRpc.syncNotes.mockResolvedValue({ notes: () => [committedNote('a')] });
      fakeRpc.getNotesById.mockResolvedValue([fetchedNote('a', { withBody: false, noteType: NOTE_TYPE_PUBLIC })]);
      const { readRecoverablePublicNotes } = await loadReader();

      const read = await readRecoverablePublicNotes('acct', 0, 200_000);
      expect(read.failures).toBe(1);
      expect(read.noteFiles).toEqual([]);
    });

    // A right-length response can still be the wrong notes. Counting length
    // alone reads that as a clean chunk, and a clean chunk is what lets the
    // orchestrator clear the one-shot flag.
    it('counts a duplicated id as one answer, not two', async () => {
      fakeRpc.syncNotes.mockResolvedValue({ notes: () => [committedNote('a'), committedNote('b')] });
      fakeRpc.getNotesById.mockResolvedValue([fetchedNote('a'), fetchedNote('a')]);
      const { readRecoverablePublicNotes } = await loadReader();

      const read = await readRecoverablePublicNotes('acct', 0, 200_000);
      expect(keptIds(read.noteFiles)).toEqual(['a']);
      expect(read.failures).toBe(1);
    });

    it('counts an id it never asked for as no answer at all', async () => {
      fakeRpc.syncNotes.mockResolvedValue({ notes: () => [committedNote('a')] });
      fakeRpc.getNotesById.mockResolvedValue([fetchedNote('substituted')]);
      const { readRecoverablePublicNotes } = await loadReader();

      const read = await readRecoverablePublicNotes('acct', 0, 200_000);
      expect(read.noteFiles).toEqual([]);
      expect(read.failures).toBe(1);
    });

    it('counts ids the node omitted from its response as failures', async () => {
      fakeRpc.syncNotes.mockResolvedValue({
        notes: () => [committedNote('a'), committedNote('b'), committedNote('c')]
      });
      fakeRpc.getNotesById.mockResolvedValue([fetchedNote('a')]);
      const { readRecoverablePublicNotes } = await loadReader();

      const read = await readRecoverablePublicNotes('acct', 0, 200_000);
      expect(keptIds(read.noteFiles)).toEqual(['a']);
      expect(read.failures).toBe(2);
    });

    it('reports saturation without reading a body when a wide range holds too many matches', async () => {
      const many = Array.from({ length: 201 }, (_, i) => committedNote(`n${i}`));
      fakeRpc.syncNotes.mockResolvedValue({ notes: () => many });
      const { readRecoverablePublicNotes } = await loadReader();

      await expect(readRecoverablePublicNotes('acct', 0, 200_000)).resolves.toEqual({
        noteFiles: [],
        failures: 0,
        saturated: true
      });
      expect(fakeRpc.getNotesById).not.toHaveBeenCalled();
    });

    // A range too narrow to split still has to be read, but not all at once:
    // anyone can aim volume at a note tag. So it pages by note.
    it('pages a dense unsplittable range instead of reading it all at once', async () => {
      const many = Array.from({ length: 450 }, (_, i) => committedNote(`n${i}`));
      fakeRpc.syncNotes.mockResolvedValue({ notes: () => many });
      fakeRpc.getNotesById.mockImplementation(async (ids: unknown[]) => ids.map(id => fetchedNote(String(id))));
      const { readRecoverablePublicNotes } = await loadReader();

      const first = await readRecoverablePublicNotes('acct', 0, 999);
      expect(first.noteFiles).toHaveLength(200);
      expect(first.nextNoteOffset).toBe(200);

      const second = await readRecoverablePublicNotes('acct', 0, 999, first.nextNoteOffset);
      expect(second.noteFiles).toHaveLength(200);
      expect(second.nextNoteOffset).toBe(400);

      // The last page finishes the range: no cursor back.
      const third = await readRecoverablePublicNotes('acct', 0, 999, second.nextNoteOffset);
      expect(third.noteFiles).toHaveLength(50);
      expect(third.nextNoteOffset).toBeUndefined();
    });

    it('reads the notes of the requested page, not the first ones again', async () => {
      const many = Array.from({ length: 250 }, (_, i) => committedNote(`n${i}`));
      fakeRpc.syncNotes.mockResolvedValue({ notes: () => many });
      fakeRpc.getNotesById.mockImplementation(async (ids: unknown[]) => ids.map(id => fetchedNote(String(id))));
      const { readRecoverablePublicNotes } = await loadReader();

      await readRecoverablePublicNotes('acct', 0, 999, 200);

      expect(requestedIdBatches).toEqual([Array.from({ length: 50 }, (_, i) => `n${200 + i}`)]);
    });

    it('does not page a range it can still narrow', async () => {
      const many = Array.from({ length: 450 }, (_, i) => committedNote(`n${i}`));
      fakeRpc.syncNotes.mockResolvedValue({ notes: () => many });
      const { readRecoverablePublicNotes } = await loadReader();

      await expect(readRecoverablePublicNotes('acct', 0, 200_000)).resolves.toEqual({
        noteFiles: [],
        failures: 0,
        saturated: true
      });
    });

    // One case per phrase the classifier accepts: these strings ARE the
    // contract with the node, and dropping one silently turns a splittable
    // range into a permanently failing source.
    it.each([
      'BlockPagination: requested block range is too large',
      'PaginationError: page too large',
      'query exceeded the safety cap',
      'query spans too many blocks',
      'block range exceeds the maximum number of blocks'
    ])('reports "%s" as saturation instead of throwing', async message => {
      fakeRpc.syncNotes.mockRejectedValue(new Error(message));
      const { readRecoverablePublicNotes } = await loadReader();

      await expect(readRecoverablePublicNotes('acct', 0, 200_000)).resolves.toEqual({
        noteFiles: [],
        failures: 0,
        saturated: true
      });
    });

    it('reports a rejected <= 1,000 multi-block span as saturation so the caller can bisect it', async () => {
      fakeRpc.syncNotes.mockRejectedValue(new Error('BlockPagination: requested block range is too large'));
      const { readRecoverablePublicNotes } = await loadReader();

      await expect(readRecoverablePublicNotes('acct', 0, 999)).resolves.toEqual({
        noteFiles: [],
        failures: 0,
        saturated: true
      });
    });

    it('propagates a too-wide span on a single block that cannot be narrowed any further', async () => {
      fakeRpc.syncNotes.mockRejectedValue(new Error('BlockPagination: requested block range is too large'));
      const { readRecoverablePublicNotes } = await loadReader();

      await expect(readRecoverablePublicNotes('acct', 0, 0)).rejects.toThrow('BlockPagination');
    });

    // Each message below ALSO looks like a span complaint ("block" plus "too
    // many"/"maximum number"), which is the only case where the rate-limit
    // guard changes the outcome: without it, splitting would answer a node that
    // is already rate-limiting by doubling the request rate against it.
    it.each([
      ['429', new Error('429 Too Many Requests: too many block range queries')],
      ['rate limit', new Error('rate limit exceeded: maximum number of block queries per minute')],
      ['ResourceExhausted', new Error('ResourceExhausted: too many block requests')]
    ])('treats a %s error as a real error even though it also mentions blocks', async (_label, error) => {
      fakeRpc.syncNotes.mockRejectedValue(error);
      const { readRecoverablePublicNotes } = await loadReader();

      await expect(readRecoverablePublicNotes('acct', 0, 200_000)).rejects.toThrow(error.message);
    });

    it('does not split for an unrelated node error', async () => {
      fakeRpc.syncNotes.mockRejectedValue(new Error('internal server error'));
      const { readRecoverablePublicNotes } = await loadReader();

      await expect(readRecoverablePublicNotes('acct', 0, 200_000)).rejects.toThrow('internal server error');
    });
  });

  describe('resolveRecoveryScanRange', () => {
    it('returns the tip after a single header read when the creation time is unknown', async () => {
      // The resume path relies on this: passing 0 must not pay for a search.
      fakeRpc.getBlockHeaderByNumber.mockResolvedValue(blockHeader(500, 1_000_000));
      const { resolveRecoveryScanRange } = await loadReader();

      await expect(resolveRecoveryScanRange(0)).resolves.toEqual({ startBlock: 0, latestBlock: 500 });
      expect(fakeRpc.getBlockHeaderByNumber).toHaveBeenCalledTimes(1);
    });

    it('binary-searches for the block just before the account existed', async () => {
      // Timestamp = block number, so the answer is checkable by hand: target is
      // 10_000 - 600 clock-skew margin = 9_400, so lo must land on 9_399.
      fakeRpc.getBlockHeaderByNumber.mockImplementation(async (blockNum?: number) =>
        blockNum === undefined ? blockHeader(20_000, 20_000) : blockHeader(blockNum, blockNum)
      );
      const { resolveRecoveryScanRange } = await loadReader();

      const { startBlock, latestBlock } = await resolveRecoveryScanRange(10_000);
      expect(latestBlock).toBe(20_000);
      expect(startBlock).toBe(9_399);
    });

    // The scan runs once and a clean pass clears the one-shot flag, so every
    // disagreement between the Guardian's clock and the node's has to widen the
    // scan. Starting at the tip would scan one block, find nothing and report
    // success.
    it('scans from genesis when the account claims to be newer than the chain tip', async () => {
      fakeRpc.getBlockHeaderByNumber.mockResolvedValue(blockHeader(500, 1_000));
      const { resolveRecoveryScanRange } = await loadReader();

      await expect(resolveRecoveryScanRange(5_000)).resolves.toEqual({ startBlock: 0, latestBlock: 500 });
    });

    it('scans from genesis when the node reports no tip timestamp', async () => {
      fakeRpc.getBlockHeaderByNumber.mockResolvedValue(blockHeader(500, 0));
      const { resolveRecoveryScanRange } = await loadReader();

      await expect(resolveRecoveryScanRange(5_000)).resolves.toEqual({ startBlock: 0, latestBlock: 500 });
      expect(fakeRpc.getBlockHeaderByNumber).toHaveBeenCalledTimes(1);
    });

    it('abandons the search when a block reports no timestamp', async () => {
      // The bisection is only sound over increasing timestamps; a zero would
      // push the start block past the account's real creation block.
      fakeRpc.getBlockHeaderByNumber.mockImplementation(async (blockNum?: number) => {
        if (blockNum === undefined) return blockHeader(20_000, 20_000);
        if (blockNum === 0) return blockHeader(0, 1);
        return blockHeader(blockNum, 0);
      });
      const { resolveRecoveryScanRange } = await loadReader();

      await expect(resolveRecoveryScanRange(10_000)).resolves.toEqual({ startBlock: 0, latestBlock: 20_000 });
    });

    it('scans from genesis when the chain is younger than the account timestamp', async () => {
      fakeRpc.getBlockHeaderByNumber.mockImplementation(async (blockNum?: number) =>
        blockNum === undefined ? blockHeader(500, 9_999) : blockHeader(0, 9_000)
      );
      const { resolveRecoveryScanRange } = await loadReader();

      await expect(resolveRecoveryScanRange(5_000)).resolves.toEqual({ startBlock: 0, latestBlock: 500 });
    });

    it('abandons the search on its overall budget', async () => {
      // Each read is bounded, but ~log2(tip) of them is not. Giving up only
      // widens the scan, which is safe.
      const realNow = Date.now;
      let clock = realNow();
      jest.spyOn(Date, 'now').mockImplementation(() => clock);
      fakeRpc.getBlockHeaderByNumber.mockImplementation(async (blockNum?: number) => {
        clock += 9_000;
        return blockNum === undefined ? blockHeader(10_000_000, 10_000_000) : blockHeader(blockNum, blockNum);
      });
      const { resolveRecoveryScanRange } = await loadReader();

      const { startBlock } = await resolveRecoveryScanRange(5_000_000);
      // Bailed out early, so the start block is older (smaller) than the true
      // creation block - a wider scan, never a narrower one.
      expect(startBlock).toBeLessThan(4_999_400);
      expect(fakeRpc.getBlockHeaderByNumber.mock.calls.length).toBeLessThan(10);
    });
  });

  describe('readGuardianHistoryP2ideNoteFiles', () => {
    const enc = (id: string) => new TextEncoder().encode(id);
    const fullFetched = (id: string, script = 'p2ide', sender = 'owner', proof = true) => ({
      noteId: id,
      noteType: NOTE_TYPE_PUBLIC,
      inclusionProof: proof ? { proofFor: id } : undefined,
      asInputNote: () => ({
        authenticated: proof,
        note: () => ({
          id: () => noteIdHandle(id),
          metadata: () => ({ sender: () => ({ toString: () => sender }) }),
          recipient: () => ({ script: () => ({ root: () => ({ toHex: () => script }) }) }),
          free: jest.fn()
        })
      })
    });

    it('makes no RPC calls when there are no P2IDE candidates', async () => {
      const { readGuardianHistoryP2ideNoteFiles } = await loadReader();
      await expect(
        readGuardianHistoryP2ideNoteFiles({ fullNotes: [], partialPublicNoteIds: [] }, 'owner')
      ).resolves.toEqual([]);
      expect(fakeRpc.getNotesById).not.toHaveBeenCalled();
    });

    it('batches full and partial public candidates into one getNotesById call and deduplicates ids', async () => {
      fakeRpc.getNotesById.mockResolvedValue([
        fullFetched('partial-p2ide', 'p2ide', 'owner', true),
        fullFetched('partial-p2id', 'p2id', 'owner', true),
        fullFetched('partial-foreign', 'p2ide', 'other', true),
        fullFetched('full-1', 'p2ide', 'owner', true),
        fullFetched('full-2', 'p2ide', 'owner', false)
      ]);
      const { readGuardianHistoryP2ideNoteFiles } = await loadReader();
      const files = await readGuardianHistoryP2ideNoteFiles(
        {
          fullNotes: [
            { id: 'full-1', bytes: enc('full-1') },
            { id: 'full-1', bytes: enc('full-1') },
            { id: 'full-2', bytes: enc('full-2') },
            { id: 'foreign-full', bytes: enc('foreign-full') },
            { id: 'p2id-only-full', bytes: enc('p2id-only-full') }
          ],
          partialPublicNoteIds: ['partial-p2ide', 'partial-p2ide', 'partial-p2id', 'partial-foreign', 'full-1']
        },
        'owner'
      );
      expect(fakeRpc.getNotesById).toHaveBeenCalledTimes(1);
      expect(requestedIdBatches).toEqual([['full-1', 'full-2', 'partial-p2ide', 'partial-p2id', 'partial-foreign']]);
      expect(keptIds(files)).toEqual(['full-1:auth', 'full-2:expected', 'partial-p2ide:auth']);
    });

    it('throws when a partial public output note is missing from the node', async () => {
      fakeRpc.getNotesById.mockResolvedValue([]);
      const { readGuardianHistoryP2ideNoteFiles } = await loadReader();
      await expect(
        readGuardianHistoryP2ideNoteFiles({ fullNotes: [], partialPublicNoteIds: ['missing-partial'] }, 'owner')
      ).rejects.toThrow('Public output note is missing from the node');
    });

    it('falls back to unauthenticated for full-only proof lookup failures and rethrows for partial failures', async () => {
      fakeRpc.getNotesById.mockRejectedValueOnce(new Error('node down'));
      const { readGuardianHistoryP2ideNoteFiles } = await loadReader();
      await expect(
        readGuardianHistoryP2ideNoteFiles(
          { fullNotes: [{ id: 'full-1', bytes: enc('full-1') }], partialPublicNoteIds: [] },
          'owner'
        )
      ).resolves.toEqual([enc('full-1:expected')]);

      fakeRpc.getNotesById.mockRejectedValueOnce(new Error('node down'));
      await expect(
        readGuardianHistoryP2ideNoteFiles({ fullNotes: [], partialPublicNoteIds: ['partial-1'] }, 'owner')
      ).rejects.toThrow('node down');
    });

    it('chunks lookups at 100 note ids per getNotesById request', async () => {
      const fullNotes = Array.from({ length: 120 }, (_, i) => ({ id: `full-${i}`, bytes: enc(`full-${i}`) }));
      fakeRpc.getNotesById.mockImplementation(async () => []);
      const { readGuardianHistoryP2ideNoteFiles } = await loadReader();
      const files = await readGuardianHistoryP2ideNoteFiles({ fullNotes, partialPublicNoteIds: [] }, 'owner');
      expect(requestedIdBatches.map(batch => batch.length)).toEqual([100, 20]);
      expect(files).toHaveLength(120);
    });

    it('rejects a fetched partial note whose note id does not match fetched.noteId', async () => {
      const free = jest.fn();
      fakeRpc.getNotesById.mockResolvedValue([
        {
          noteId: 'requested-id',
          noteType: NOTE_TYPE_PUBLIC,
          asInputNote: () => ({
            free,
            note: () => ({
              id: () => noteIdHandle('different-id'),
              metadata: () => ({ sender: () => ({ toString: () => 'owner' }) }),
              recipient: () => ({ script: () => ({ root: () => ({ toHex: () => 'p2ide' }) }) })
            })
          })
        }
      ]);
      const { readGuardianHistoryP2ideNoteFiles } = await loadReader();
      await expect(
        readGuardianHistoryP2ideNoteFiles({ fullNotes: [], partialPublicNoteIds: ['requested-id'] }, 'owner')
      ).rejects.toThrow('Public output note is missing from the node');
      expect(free).toHaveBeenCalledTimes(1);
    });

    it('frees collected inclusion proofs on error and skips free after a WASM trap', async () => {
      const proofFree = jest.fn();
      const fullNotes = Array.from({ length: 100 }, (_, i) => ({ id: `full-${i}`, bytes: enc(`full-${i}`) }));
      fakeRpc.getNotesById
        .mockResolvedValueOnce([
          {
            noteId: 'full-0',
            noteType: NOTE_TYPE_PUBLIC,
            inclusionProof: { proofFor: 'full-0', free: proofFree },
            asInputNote: () => undefined
          }
        ])
        .mockRejectedValueOnce(new Error('rpc down'));
      const { readGuardianHistoryP2ideNoteFiles } = await loadReader();
      await expect(
        readGuardianHistoryP2ideNoteFiles({ fullNotes, partialPublicNoteIds: ['missing-partial'] }, 'owner')
      ).rejects.toThrow('rpc down');
      expect(proofFree).toHaveBeenCalledTimes(1);

      const trapProofFree = jest.fn();
      const trap = new WebAssembly.RuntimeError('unreachable');
      const wasm = jest.requireMock('@miden-sdk/miden-sdk/lazy');
      wasm.InputNote.authenticated.mockImplementationOnce(() => {
        throw trap;
      });
      fakeRpc.getNotesById.mockResolvedValueOnce([
        {
          noteId: 'full-0',
          noteType: NOTE_TYPE_PUBLIC,
          inclusionProof: { proofFor: 'full-0', free: trapProofFree },
          asInputNote: () => undefined
        }
      ]);
      await expect(
        readGuardianHistoryP2ideNoteFiles(
          { fullNotes: [{ id: 'full-0', bytes: enc('full-0') }], partialPublicNoteIds: [] },
          'owner'
        )
      ).rejects.toBe(trap);
      expect(trapProofFree).not.toHaveBeenCalled();
    });

    it('defers RpcClient.free until a timed-out getNotesById settles and skips free if it traps', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
      try {
        const rpcFree = jest.fn();
        let rejectRead!: (err: Error) => void;
        const pendingRead = new Promise<never[]>((_res, rej) => {
          rejectRead = rej;
        });
        const { readGuardianHistoryP2ideNoteFiles } = await loadReader();
        const wasm = jest.requireMock('@miden-sdk/miden-sdk/lazy');
        wasm.RpcClient.mockImplementationOnce(() => ({
          ...fakeRpc,
          free: rpcFree,
          getNotesById: (ids: Array<{ move?: () => void }>) => {
            for (const id of ids) id.move?.();
            return pendingRead;
          }
        }));
        const call = readGuardianHistoryP2ideNoteFiles(
          { fullNotes: [{ id: 'full-0', bytes: enc('full-0') }], partialPublicNoteIds: ['partial-1'] },
          'owner'
        ).catch((err: unknown) => err);
        await jest.advanceTimersByTimeAsync(15_001);
        expect(await call).toBeInstanceOf(Error);
        expect(rpcFree).not.toHaveBeenCalled();
        rejectRead(new Error('late rpc failure'));
        await jest.advanceTimersByTimeAsync(0);
        expect(rpcFree).toHaveBeenCalledTimes(1);

        const trapRpcFree = jest.fn();
        let rejectTrap!: (err: Error) => void;
        const pendingTrap = new Promise<never[]>((_res, rej) => {
          rejectTrap = rej;
        });
        wasm.RpcClient.mockImplementationOnce(() => ({
          ...fakeRpc,
          free: trapRpcFree,
          getNotesById: (ids: Array<{ move?: () => void }>) => {
            for (const id of ids) id.move?.();
            return pendingTrap;
          }
        }));
        const trapCall = readGuardianHistoryP2ideNoteFiles(
          { fullNotes: [{ id: 'full-0', bytes: enc('full-0') }], partialPublicNoteIds: ['partial-1'] },
          'owner'
        ).catch((err: unknown) => err);
        await jest.advanceTimersByTimeAsync(15_001);
        expect(await trapCall).toBeInstanceOf(Error);
        const lateTrap = new WebAssembly.RuntimeError('unreachable');
        rejectTrap(lateTrap);
        await jest.advanceTimersByTimeAsync(0);
        expect(trapRpcFree).not.toHaveBeenCalled();
        expect(mockRetireUnheldTrap).toHaveBeenCalledWith(lateTrap);
      } finally {
        jest.useRealTimers();
      }
    });

    it('checks yield between getNotesById chunks', async () => {
      const checkYield = jest.fn(async () => {
        if (checkYield.mock.calls.length === 2) throw new Error('yielded');
      });
      const fullNotes = Array.from({ length: 120 }, (_, i) => ({ id: `full-${i}`, bytes: enc(`full-${i}`) }));
      fakeRpc.getNotesById.mockResolvedValue([]);
      const { readGuardianHistoryP2ideNoteFiles } = await loadReader();
      await expect(
        readGuardianHistoryP2ideNoteFiles({ fullNotes, partialPublicNoteIds: [] }, 'owner', checkYield)
      ).rejects.toThrow('yielded');
      expect(checkYield).toHaveBeenCalledTimes(2);
    });

    it('skips noteFile.free and retires unheld trap when noteFile.serialize traps on full or partial note', async () => {
      mockRetireUnheldTrap.mockClear();
      const trap = new WebAssembly.RuntimeError('unreachable');
      const noteFileFree = jest.fn();
      const proofFree = jest.fn();
      const { readGuardianHistoryP2ideNoteFiles } = await loadReader();
      const wasm = jest.requireMock('@miden-sdk/miden-sdk/lazy');
      wasm.NoteFile.fromInputNote.mockImplementationOnce(() => ({
        serialize: () => {
          throw trap;
        },
        free: noteFileFree
      }));
      fakeRpc.getNotesById.mockResolvedValueOnce([
        {
          noteId: 'full-1',
          noteType: NOTE_TYPE_PUBLIC,
          inclusionProof: { proofFor: 'full-1', free: proofFree },
          asInputNote: () => undefined
        }
      ]);
      await expect(
        readGuardianHistoryP2ideNoteFiles(
          {
            fullNotes: [
              { id: 'full-0', bytes: enc('full-0') },
              { id: 'full-1', bytes: enc('full-1') }
            ],
            partialPublicNoteIds: []
          },
          'owner'
        )
      ).rejects.toBe(trap);
      expect(noteFileFree).not.toHaveBeenCalled();
      expect(proofFree).not.toHaveBeenCalled();
      expect(mockRetireUnheldTrap).toHaveBeenCalledWith(trap);

      mockRetireUnheldTrap.mockClear();
      const partialFree = jest.fn();
      wasm.NoteFile.fromInputNote.mockImplementationOnce(() => ({
        serialize: () => {
          throw trap;
        },
        free: partialFree
      }));
      fakeRpc.getNotesById.mockResolvedValueOnce([fullFetched('partial-p2ide', 'p2ide', 'owner', true)]);
      await expect(
        readGuardianHistoryP2ideNoteFiles({ fullNotes: [], partialPublicNoteIds: ['partial-p2ide'] }, 'owner')
      ).rejects.toBe(trap);
      expect(partialFree).not.toHaveBeenCalled();
      expect(mockRetireUnheldTrap).toHaveBeenCalledWith(trap);
    });

    it('reads fetched.inclusionProof once per needed full note and never for partial entries', async () => {
      let fullGetterReads = 0;
      let partialGetterReads = 0;
      fakeRpc.getNotesById.mockResolvedValueOnce([
        {
          noteId: 'full-1',
          noteType: NOTE_TYPE_PUBLIC,
          get inclusionProof() {
            fullGetterReads++;
            return { proofFor: 'full-1' };
          },
          asInputNote: () => undefined
        },
        {
          noteId: 'partial-p2ide',
          noteType: NOTE_TYPE_PUBLIC,
          get inclusionProof() {
            partialGetterReads++;
            return { proofFor: 'partial-p2ide' };
          },
          asInputNote: () => fullFetched('partial-p2ide', 'p2ide', 'owner', true).asInputNote()
        }
      ]);
      const { readGuardianHistoryP2ideNoteFiles } = await loadReader();
      await readGuardianHistoryP2ideNoteFiles(
        { fullNotes: [{ id: 'full-1', bytes: enc('full-1') }], partialPublicNoteIds: ['partial-p2ide'] },
        'owner'
      );
      expect(fullGetterReads).toBe(1);
      expect(partialGetterReads).toBe(0);
    });

    it('attaches ready full noteFiles when throwing PartialPublicNoteMissingError', async () => {
      fakeRpc.getNotesById.mockResolvedValueOnce([
        {
          noteId: 'full-1',
          noteType: NOTE_TYPE_PUBLIC,
          inclusionProof: { proofFor: 'full-1' },
          asInputNote: () => undefined
        }
      ]);
      const { PartialPublicNoteMissingError, readGuardianHistoryP2ideNoteFiles } = await loadReader();
      let caught: unknown;
      try {
        await readGuardianHistoryP2ideNoteFiles(
          { fullNotes: [{ id: 'full-1', bytes: enc('full-1') }], partialPublicNoteIds: ['missing-1'] },
          'owner'
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(PartialPublicNoteMissingError);
      expect((caught as Error).message).toBe('Public output note is missing from the node');
      expect((caught as { noteFiles: Uint8Array[] }).noteFiles).toHaveLength(1);
    });

    it('retires a timed-out full-only RpcClient before issuing later chunks', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
      try {
        const firstFree = jest.fn();
        const secondFree = jest.fn();
        const firstGetNotes = jest.fn((ids: Array<{ move?: () => void }>) => {
          for (const id of ids) id.move?.();
          return pendingFirst;
        });
        const secondGetNotes = jest.fn(async (ids: Array<{ move?: () => void }>) => {
          for (const id of ids) id.move?.();
          return [];
        });
        let rejectFirst!: (err: Error) => void;
        const pendingFirst = new Promise<never[]>((_res, rej) => {
          rejectFirst = rej;
        });
        const { readGuardianHistoryP2ideNoteFiles } = await loadReader();
        const wasm = jest.requireMock('@miden-sdk/miden-sdk/lazy');
        wasm.RpcClient.mockImplementationOnce(() => ({
          ...fakeRpc,
          free: firstFree,
          getNotesById: firstGetNotes
        })).mockImplementationOnce(() => ({ ...fakeRpc, free: secondFree, getNotesById: secondGetNotes }));
        const fullNotes = Array.from({ length: 120 }, (_, i) => ({ id: `full-${i}`, bytes: enc(`full-${i}`) }));
        const run = readGuardianHistoryP2ideNoteFiles({ fullNotes, partialPublicNoteIds: [] }, 'owner');
        await Promise.resolve();
        await jest.advanceTimersByTimeAsync(15_001);
        const files = await run;
        expect(files).toHaveLength(120);
        expect(firstGetNotes).toHaveBeenCalledTimes(1);
        expect(secondGetNotes).toHaveBeenCalledTimes(1);
        expect(firstFree).not.toHaveBeenCalled();
        expect(secondFree).toHaveBeenCalledTimes(1);
        rejectFirst(new Error('late timeout'));
        await Promise.resolve();
        await Promise.resolve();
        expect(firstFree).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });
  });
});
