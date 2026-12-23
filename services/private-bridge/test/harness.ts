import { ReleaseController, type ReleaseStore } from '../src/release';
import { FUNDING_DEADLINE_MS, type Release } from '../src/state';
import type {
  CheckResult,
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

export function body(changes: Partial<ReleaseBody> = {}): ReleaseBody {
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

type Try = (permit: SubmitPermit) => Promise<ReleaseResult>;

/** A Releaser with a list of answers. It fails the test when a call has no answer. */
export class FakeReleaser implements ReleaserClient {
  readonly calls: string[] = [];
  readonly tries: Try[] = [];
  readonly checks: (CheckResult | Error)[] = [];
  readonly looks: (NoteSight | Error)[] = [];
  valid: ValidateResult = 'valid';
  onValidate = async (): Promise<void> => undefined;

  async validate(): Promise<ValidateResult> {
    this.calls.push('validate');
    await this.onValidate();
    return this.valid;
  }

  async release(_payload: unknown, _submitBefore: number, permit: SubmitPermit): Promise<ReleaseResult> {
    this.calls.push('release');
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

  async scheduled(changes: Partial<ReleaseBody> = {}): Promise<void> {
    await this.controller.put(body(changes));
    this.releaser.calls.length = 0;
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
