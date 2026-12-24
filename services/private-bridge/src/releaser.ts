// The Releaser: one operation at a time, each with a time limit. It has no Workers import, so the tests give a fake
// session and fake operations.
import { SerialQueue } from './queue';
import { takeQuota, type QuotaStore } from './quota';
import type {
  CheckResult,
  CollateralTerms,
  NoteSight,
  ReleasePayload,
  ReleaserClient,
  ReleaseResult,
  SubmitPermit,
  ValidateResult
} from './types';

const SECOND = 1_000;

/** The most operations that wait. A caller above this gets `busy` and tries again later. */
export const MAX_WAITING = 32;
/** A PUT waits for the validation, so its limits are short. */
export const VALIDATE_WAIT_MS = 12 * SECOND;
export const VALIDATE_LIMIT_MS = 12 * SECOND;
export const CHECK_WAIT_MS = 180 * SECOND;
export const CHECK_LIMIT_MS = 45 * SECOND;
/** A normal try takes 6 to 10 seconds. */
export const RELEASE_LIMIT_MS = 150 * SECOND;
/** A try with less time than this before its last submit does not start. */
export const RELEASE_MIN_TIME_MS = 30 * SECOND;
/** WebAssembly memory never becomes smaller. Above this size, the next operation gets a new instance. */
export const MAX_WASM_BYTES = 80 * 1024 * 1024;

/** The operations that use the Miden SDK. `Sdk` is one instance of the WebAssembly module. */
export interface Operations<Sdk> {
  validate(sdk: Sdk, payload: ReleasePayload, allocatorId?: string): boolean;
  /** Call `permit` immediately before the submit. After the answer true, the try counts as submitted. */
  release(sdk: Sdk, payload: ReleasePayload, permit: SubmitPermit, terms?: CollateralTerms): Promise<ReleaseResult>;
  check(sdk: Sdk, payload: ReleasePayload): Promise<CheckResult>;
  look(sdk: Sdk, payload: ReleasePayload): Promise<NoteSight>;
}

/** The owner of the SDK instance. */
export interface Session<Sdk> {
  /** Give the instance. Make a new one if there is none. */
  acquire(): Promise<Sdk>;
  /** Stop all requests of the instance and forget it. */
  drop(): void;
  /** Delete the databases of the last operation. */
  clearDatabases(): void;
  wasmBytes(sdk: Sdk): number;
  /** Call `onTrap` for a WebAssembly trap that leaves an operation without an end. Returns the stop function. */
  watchTraps(onTrap: () => void): () => void;
}

export class ReleaserCore<Sdk> implements ReleaserClient {
  private readonly queue = new SerialQueue(MAX_WAITING);
  private readonly session: Session<Sdk>;
  private readonly operations: Operations<Sdk>;
  private readonly quota: QuotaStore;
  private readonly now: () => number;

  constructor(session: Session<Sdk>, operations: Operations<Sdk>, quota: QuotaStore, now: () => number) {
    this.session = session;
    this.operations = operations;
    this.quota = quota;
    this.now = now;
  }

  /** A release calls this one time, before it is stored. Only a valid one counts for the limit of new releases. */
  async validate(payload: ReleasePayload, allocatorId?: string): Promise<ValidateResult> {
    if (takeQuota(this.quota.read(), this.now()) === null) return 'busy';
    const result = await this.queue.run(
      () => this.bounded(VALIDATE_LIMIT_MS, async sdk => this.operations.validate(sdk, payload, allocatorId)),
      { maxWaitMs: VALIDATE_WAIT_MS, urgent: true }
    );
    if (!result.started || result.value === null) return 'busy';
    if (!result.value) return 'invalid';
    // Read again: other validations can end during the await. From here to the write there is no await.
    const quota = takeQuota(this.quota.read(), this.now());
    if (quota === null) return 'busy';
    this.quota.write(quota);
    return 'valid';
  }

  async check(payload: ReleasePayload): Promise<CheckResult> {
    const result = await this.queue.run(
      () => this.bounded(CHECK_LIMIT_MS, sdk => this.operations.check(sdk, payload)),
      { maxWaitMs: CHECK_WAIT_MS }
    );
    return (result.started ? result.value : null) ?? { kind: 'unavailable' };
  }

  async look(payload: ReleasePayload): Promise<NoteSight> {
    const result = await this.queue.run(() => this.bounded(CHECK_LIMIT_MS, sdk => this.operations.look(sdk, payload)), {
      maxWaitMs: CHECK_WAIT_MS
    });
    return (result.started ? result.value : null) ?? 'unavailable';
  }

  async release(
    payload: ReleasePayload,
    submitBefore: number,
    permit: SubmitPermit,
    terms?: CollateralTerms
  ): Promise<ReleaseResult> {
    const result = await this.queue.run(() => this.runRelease(payload, submitBefore, permit, terms), {
      maxWaitMs: submitBefore - RELEASE_MIN_TIME_MS - this.now()
    });
    return result.started ? result.value : { kind: 'busy' };
  }

  private async runRelease(
    payload: ReleasePayload,
    submitBefore: number,
    permit: SubmitPermit,
    terms?: CollateralTerms
  ): Promise<ReleaseResult> {
    const submit: { closed: boolean; expirationBlock: number | null } = { closed: false, expirationBlock: null };
    const open: SubmitPermit = async expirationBlock => {
      if (!(await permit(expirationBlock))) return false;
      // The time limit can end during the await.
      if (submit.closed || this.now() >= submitBefore) return false;
      submit.expirationBlock = expirationBlock;
      return true;
    };
    const result = await this.bounded(RELEASE_LIMIT_MS, sdk => this.operations.release(sdk, payload, open, terms));
    // The operation can still run after its time limit. From here it cannot submit.
    submit.closed = true;
    if (result !== null) return result;
    const { expirationBlock } = submit;
    return expirationBlock === null ? { kind: 'unavailable' } : { kind: 'unknown', expirationBlock, refused: false };
  }

  /**
   * Run one operation. Null means: it failed or its time is over. Then the instance can be damaged or in use, so the
   * next operation gets a new one. An operation returns its normal failures as a result.
   */
  private async bounded<T>(limitMs: number, work: (sdk: Sdk) => Promise<T>): Promise<T | null> {
    const run = async (): Promise<T> => {
      const sdk = await this.session.acquire();
      const value = await work(sdk);
      if (this.session.wasmBytes(sdk) > MAX_WASM_BYTES) this.session.drop();
      return value;
    };
    let stop = (): void => undefined;
    const stopped = new Promise<never>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('time_limit')), limitMs);
      const unwatch = this.session.watchTraps(() => reject(new Error('trap')));
      stop = () => {
        clearTimeout(timer);
        unwatch();
      };
    });
    try {
      return await Promise.race([run(), stopped]);
    } catch {
      this.session.drop();
      return null;
    } finally {
      stop();
      this.session.clearDatabases();
    }
  }
}
