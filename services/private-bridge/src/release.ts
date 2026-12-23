// One release: the row, the encrypted body and the alarm. The Durable Object gives the real storage and the tests give
// a fake. The storage calls are synchronous, so no other event can run between a read and the write that depends on it.
import { ApiError, conflict, internalError, invalidRequest, notCancellable, notFound, rateLimited } from './errors';
import { canonicalBody } from './parse';
import { digestBody, openBody, sealBody, type PayloadKeys } from './payload-crypto';
import {
  applyCheck,
  applyLook,
  applyRelease,
  beginAttempt,
  beginLook,
  cancel,
  isFinal,
  loseAttempt,
  nextStep,
  permitSubmit,
  schedule,
  SUBMIT_WINDOW_MS,
  viewOf,
  type Release
} from './state';
import type { CheckResult, ErrorCode, NoteSight, ReleaseBody, ReleaserClient, ReleaseView } from './types';

/** The wait before the next alarm when the storage gave an error. */
const ALARM_ERROR_RETRY_MS = 60_000;

export interface ReleaseStore {
  row(): Release | null;
  body(): Uint8Array<ArrayBuffer> | null;
  /** Write the row and, if given, the body. */
  save(row: Release, body?: Uint8Array<ArrayBuffer>): void;
  deleteBody(): void;
  deleteAll(): Promise<void>;
  alarmAt(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
}

export interface ReleaseDependencies {
  readonly id: () => string;
  readonly store: ReleaseStore;
  readonly releaser: () => ReleaserClient;
  readonly keys: () => PayloadKeys;
  readonly fundingDeadlineMs: number;
  readonly now: () => number;
  /** A number from 0 to 1. */
  readonly random: () => number;
}

export interface PutOutcome {
  readonly created: boolean;
  readonly view: ReleaseView;
}

export class ReleaseController {
  private readonly deps: ReleaseDependencies;

  constructor(deps: ReleaseDependencies) {
    this.deps = deps;
  }

  async put(body: ReleaseBody): Promise<PutOutcome> {
    const { now, keys } = this.deps;
    const id = this.deps.id();
    const text = canonicalBody(body);
    const digest = await digestBody(text, id);
    const known = this.sameRelease(digest);
    if (known !== null) return this.current(known);

    switch (await this.deps.releaser().validate(body)) {
      case 'valid':
        break;
      case 'invalid':
        throw invalidRequest('The notes of the release do not match.');
      case 'busy':
        throw rateLimited();
    }
    const sealed = await sealBody(text, id, keys());
    // A second request with the same ID can store its row during the awaits above. From here to the write of the row
    // there must be no await.
    const other = this.sameRelease(digest);
    if (other !== null) return this.current(other);
    const row = schedule(digest, body.releaseAt, now(), this.deps.fundingDeadlineMs);
    await this.commit(row, sealed);
    return { created: true, view: viewOf(row) };
  }

  async get(): Promise<ReleaseView> {
    const row = this.deps.store.row();
    if (row === null) throw notFound();
    await this.keepAlarm(row);
    return viewOf(row);
  }

  async cancel(): Promise<ReleaseView> {
    const row = this.deps.store.row();
    if (row === null) throw notFound();
    // No await between the read and the write. Either this write or the start of the try is first, never both.
    const cancelled = cancel(row, this.deps.now());
    if (cancelled === null) throw notCancellable();
    await this.commit(cancelled);
    return viewOf(cancelled);
  }

  /**
   * One alarm. Cloudflare repeats an alarm that throws only 6 times, so this function catches each error and sets the
   * next alarm. It throws only if that also fails.
   */
  async alarm(): Promise<void> {
    try {
      await this.step();
    } catch {
      await this.deps.store.setAlarm(this.deps.now() + ALARM_ERROR_RETRY_MS);
    }
  }

  private async step(): Promise<void> {
    const { store, now } = this.deps;
    const row = store.row();
    if (row === null) return;
    switch (nextStep(row, now())) {
      case 'sleep':
        return store.setAlarm(row.wakeAt);
      case 'purge':
        return store.deleteAll();
      case 'look':
        return this.look(row);
      case 'release':
        return this.release(row);
      case 'check':
        return this.check(row);
    }
  }

  /** Look for the private note at the funding deadline. The status stays `scheduled`, so a cancel can come first. */
  private async look(scheduled: Release): Promise<void> {
    const { releaser, now, fundingDeadlineMs } = this.deps;
    const { looks } = await this.commit(beginLook(scheduled, now(), fundingDeadlineMs));
    const unavailable: NoteSight = 'unavailable';
    const body = await this.openStoredBody();
    const sight =
      body === null
        ? unavailable
        : await releaser()
            .look(body)
            .catch(() => unavailable);
    const row = this.deps.store.row();
    if (row === null || row.status !== 'scheduled' || row.looks !== looks) return;
    await this.commit(applyLook(row, sight, now()));
  }

  private async release(scheduled: Release): Promise<void> {
    const { releaser, now, random } = this.deps;
    const { attempt } = await this.commit(beginAttempt(scheduled, now()));
    const body = await this.openStoredBody();
    if (body === null) {
      await this.apply(attempt, row => applyRelease(row, { kind: 'unavailable' }, now(), random()));
      return;
    }
    const result = await releaser()
      .release(body, now() + SUBMIT_WINDOW_MS, block => this.permit(attempt, block))
      .catch(() => null);
    await this.apply(attempt, row =>
      result === null ? loseAttempt(row, now(), random()) : applyRelease(row, result, now(), random())
    );
  }

  /** The Releaser calls this before a submit. After the answer true, the block is in the storage. */
  private async permit(attempt: number, expirationBlock: number): Promise<boolean> {
    const row = this.deps.store.row();
    const permitted = row === null ? null : permitSubmit(row, attempt, expirationBlock, this.deps.now());
    if (permitted === null) return false;
    await this.commit(permitted);
    return true;
  }

  private async check(row: Release): Promise<void> {
    const { releaser, now, random } = this.deps;
    const unavailable: CheckResult = { kind: 'unavailable' };
    const body = await this.openStoredBody();
    const result =
      body === null
        ? unavailable
        : await releaser()
            .check(body)
            .catch(() => unavailable);
    await this.apply(row.attempt, current => applyCheck(current, result, now(), random()));
  }

  /** Store a result, but only if the row is still in the same try. */
  private async apply(attempt: number, change: (row: Release) => Release): Promise<void> {
    const row = this.deps.store.row();
    if (row === null || row.status !== 'releasing' || row.attempt !== attempt) return;
    await this.commit(change(row));
  }

  /** The writes have no await between them, so the storage commits all of them or none. */
  private async commit(row: Release, body?: Uint8Array<ArrayBuffer>): Promise<Release> {
    const { store } = this.deps;
    store.save(row, body);
    if (isFinal(row.status)) store.deleteBody();
    await store.setAlarm(row.wakeAt);
    return row;
  }

  /** The stored row if it has the same body. Null when there is no row. */
  private sameRelease(digest: string): Release | null {
    const row = this.deps.store.row();
    if (row !== null && row.digest !== digest) throw conflict();
    return row;
  }

  private async current(row: Release): Promise<PutOutcome> {
    await this.keepAlarm(row);
    return { created: false, view: viewOf(row) };
  }

  /** Set the alarm again if it was lost. */
  private async keepAlarm(row: Release): Promise<void> {
    if ((await this.deps.store.alarmAt()) === null) await this.deps.store.setAlarm(row.wakeAt);
  }

  /** Null when no key opens the body. A later alarm tries again, because an operator can put the key back. */
  private async openStoredBody(): Promise<ReleaseBody | null> {
    const { store, id, keys } = this.deps;
    const stored = store.body();
    if (stored === null) return null;
    return openBody(stored, id(), keys()).catch(() => null);
  }
}

/** A result that can cross the RPC border. An ApiError loses its class there. */
export type Outcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly status: number; readonly code: ErrorCode; readonly message: string };

export async function toOutcome<T>(work: Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await work };
  } catch (error) {
    // The text of an unknown error can contain private data.
    const { status, code, message } = error instanceof ApiError ? error : internalError();
    return { ok: false, status, code, message };
  }
}
