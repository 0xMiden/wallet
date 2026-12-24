import type {
  EpochClient,
  EpochOrder,
  EpochSettings,
  OrderSight,
  QuoteResult,
  SubmitOrderResult
} from '../src/epoch-types';
import { ReleaseController, type ReleaseStore } from '../src/release';
import { FUNDING_DEADLINE_MS, type Release } from '../src/state';
import type {
  CheckResult,
  CirclePayload,
  CollateralTerms,
  EpochPayload,
  NoteSight,
  ReleaseBody,
  ReleaserClient,
  ReleaseResult,
  SubmitPermit,
  ValidateResult
} from '../src/types';

export const START = 1_700_000_000_000;
export const ID = 'ab'.repeat(32);
export const KEY_A = '11'.repeat(32);
export const KEY_B = '22'.repeat(32);

export const WORD = `0x${'5e'.repeat(32)}`;

type CircleBody = CirclePayload & { readonly releaseAt: number };
type EpochBody = EpochPayload & { readonly releaseAt: number };

export function body(changes: Partial<CircleBody> = {}): CircleBody {
  return {
    note: 'aa01',
    burn: 'bb02',
    sponsorship: 'cc03',
    attachments: [
      { commitment: WORD, felts: ['1', '2', '3', '4'] },
      { commitment: WORD, felts: ['5', '6', '7', '8'] }
    ],
    releaseAt: START,
    ...changes
  };
}

export const ALLOCATOR = `0x${'a1'.repeat(15)}`;
export const MIN_RECLAIM_BLOCKS = 1_000;
export const RECLAIM_HEIGHT = 5_000;
export const NONCE = '77';

export const order: EpochOrder = {
  sponsor: `0x${'1a'.repeat(20)}`,
  witnessType:
    'address tokenIn,uint256 tokenInAmount,address tokenOut,uint256 minTokenOut,uint256 destinationChainId,' +
    'bytes4 taskType,bytes32 protocolHashIdentifier,address recipient,uint256 midenReclaimHeight,' +
    'string midenSourceAccount,string midenFaucetId,string midenNoteType,string midenNoteId',
  mandate: {
    tokenIn: `0x${'0'.repeat(40)}`,
    tokenInAmount: '6000000',
    tokenOut: `0x${'2b'.repeat(20)}`,
    minTokenOut: '5700000',
    destinationChainId: '11155111',
    taskType: '0xb492b7f5',
    protocolHashIdentifier: `0x${'0'.repeat(64)}`,
    recipient: `0x${'3c'.repeat(20)}`,
    midenReclaimHeight: String(RECLAIM_HEIGHT),
    midenSourceAccount: `0x${'4d'.repeat(15)}`,
    midenFaucetId: `0x${'5e'.repeat(15)}`,
    midenNoteType: 'P2IDE',
    midenNoteId: ''
  }
};

export function epochBody(changes: Partial<EpochBody> = {}): EpochBody {
  return {
    route: 'epoch',
    note: 'aa01',
    collateral: 'dd04',
    attachments: [{ commitment: WORD, felts: ['1', '2', '3', '4', '5', '0', '0', '0'] }],
    order,
    releaseAt: START,
    ...changes
  };
}

/** Epoch with a list of answers. Without a list, the settings and the quote are good and an order call has no answer. */
export class FakeEpoch implements EpochClient {
  readonly calls: string[] = [];
  readonly quotes: QuoteResult[] = [];
  readonly nonces: (string | null)[] = [];
  readonly submits: (SubmitOrderResult | Error)[] = [];
  readonly sights: OrderSight[] = [];
  current: EpochSettings | null = { allocatorId: ALLOCATOR, minReclaimBlocks: MIN_RECLAIM_BLOCKS };

  async settings(): Promise<EpochSettings | null> {
    this.calls.push('settings');
    return this.current;
  }

  async quote(): Promise<QuoteResult> {
    this.calls.push('quote');
    return this.quotes.shift() ?? 'good';
  }

  async nonce(): Promise<string | null> {
    this.calls.push('nonce');
    return this.nonces.shift() ?? null;
  }

  async submit(_order: EpochOrder, noteId: string, nonce: string): Promise<SubmitOrderResult> {
    this.calls.push(`submit ${noteId} ${nonce}`);
    const next = this.submits.shift() ?? 'unknown';
    if (next instanceof Error) throw next;
    return next;
  }

  async look(_order: EpochOrder, noteId: string, nonce: string): Promise<OrderSight> {
    this.calls.push(`look ${noteId} ${nonce}`);
    return this.sights.shift() ?? 'unavailable';
  }
}

type Try = (permit: SubmitPermit) => Promise<ReleaseResult>;

/** A Releaser with a list of answers. It fails the test when a call has no answer. */
export class FakeReleaser implements ReleaserClient {
  readonly calls: string[] = [];
  readonly tries: Try[] = [];
  readonly checks: (CheckResult | Error)[] = [];
  readonly looks: (NoteSight | Error)[] = [];
  valid: ValidateResult = 'valid';
  allocatorId: string | undefined;
  terms: CollateralTerms | undefined;
  onValidate = async (): Promise<void> => undefined;

  async validate(_payload: unknown, allocatorId?: string): Promise<ValidateResult> {
    this.calls.push('validate');
    this.allocatorId = allocatorId;
    await this.onValidate();
    return this.valid;
  }

  async release(
    _payload: unknown,
    _submitBefore: number,
    permit: SubmitPermit,
    terms?: CollateralTerms
  ): Promise<ReleaseResult> {
    this.calls.push('release');
    this.terms = terms;
    const next = this.tries.shift();
    if (next === undefined) throw new Error('No answer for this try');
    return next(permit);
  }

  async check(): Promise<CheckResult> {
    this.calls.push('check');
    const next = this.checks.shift() ?? new Error('No answer for this check');
    if (next instanceof Error) throw next;
    return next;
  }

  async look(): Promise<NoteSight> {
    this.calls.push('look');
    const next = this.looks.shift() ?? new Error('No answer for this look');
    if (next instanceof Error) throw next;
    return next;
  }

  /** Tries that end with this result and submit nothing. */
  answer(...results: ReleaseResult[]): void {
    for (const result of results) this.tries.push(async () => result);
  }

  /** A try that submits, then ends with `end`. */
  submit(expirationBlock: number, end: ReleaseResult | Error): void {
    this.tries.push(async permit => {
      if (!(await permit(expirationBlock))) return { kind: 'unavailable' };
      this.calls.push('submit');
      if (end instanceof Error) throw end;
      return end;
    });
  }
}

/** The storage, the alarm and the clock of one release. A new controller over it is a restart of the object. */
export class World {
  now = START;
  alarm: number | null = null;
  row: Release | null = null;
  stored: Uint8Array<ArrayBuffer> | null = null;
  keys: { current: string | undefined; previous: string | undefined } = { current: KEY_A, previous: undefined };
  alarmError: Error | null = null;
  readonly releaser = new FakeReleaser();
  readonly epoch = new FakeEpoch();
  controller = this.restart();

  restart(): ReleaseController {
    const store: ReleaseStore = {
      row: () => structuredClone(this.row),
      body: () => this.stored,
      save: (row, sealed) => {
        this.row = structuredClone(row);
        if (sealed !== undefined) this.stored = sealed;
      },
      deleteBody: () => {
        this.stored = null;
      },
      deleteAll: async () => {
        this.row = null;
        this.stored = null;
        this.alarm = null;
      },
      alarmAt: async () => this.alarm,
      setAlarm: async at => {
        if (this.alarmError !== null) throw this.alarmError;
        this.alarm = at;
      }
    };
    this.controller = new ReleaseController({
      id: () => ID,
      store,
      releaser: () => this.releaser,
      epoch: this.epoch,
      keys: () => this.keys,
      fundingDeadlineMs: FUNDING_DEADLINE_MS,
      now: () => this.now,
      random: () => 0
    });
    return this.controller;
  }

  /** Move the clock to the alarm and run it, as the runtime does: the alarm is not set while its handler runs. */
  async fire(): Promise<void> {
    if (this.alarm === null) throw new Error('No alarm is set');
    this.now = Math.max(this.now, this.alarm);
    this.alarm = null;
    await this.controller.alarm();
  }

  async scheduled(changes: Partial<CircleBody> = {}): Promise<void> {
    await this.store(body(changes));
  }

  async store(release: ReleaseBody): Promise<void> {
    await this.controller.put(release);
    this.releaser.calls.length = 0;
    this.epoch.calls.length = 0;
  }

  get status(): string {
    const { row } = this;
    if (row === null) return 'none';
    return row.failure === null ? row.status : `${row.status}/${row.failure}`;
  }

  /** The time from now to the next alarm. */
  get wait(): number {
    if (this.alarm === null) throw new Error('No alarm is set');
    return this.alarm - this.now;
  }
}
