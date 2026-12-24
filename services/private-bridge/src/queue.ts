// A queue that runs one job at a time. A job that waits too long leaves the queue and never runs.

interface Waiting {
  readonly urgent: boolean;
  readonly start: () => void;
}

export type QueueResult<T> = { readonly started: true; readonly value: T } | { readonly started: false };

export interface QueueOptions {
  /** The job leaves the queue after this time. */
  readonly maxWaitMs: number;
  /** An urgent job goes before all waiting jobs that are not urgent. */
  readonly urgent?: boolean;
}

export class SerialQueue {
  private readonly waiting: Waiting[] = [];
  private busy = false;
  private readonly maxWaiting: number;

  constructor(maxWaiting: number) {
    this.maxWaiting = maxWaiting;
  }

  async run<T>(job: () => Promise<T>, { maxWaitMs, urgent = false }: QueueOptions): Promise<QueueResult<T>> {
    if (!(await this.enter(maxWaitMs, urgent))) return { started: false };
    try {
      return { started: true, value: await job() };
    } finally {
      this.leave();
    }
  }

  private enter(maxWaitMs: number, urgent: boolean): Promise<boolean> {
    if (maxWaitMs <= 0) return Promise.resolve(false);
    if (!this.busy) {
      this.busy = true;
      return Promise.resolve(true);
    }
    if (this.waiting.length >= this.maxWaiting) return Promise.resolve(false);
    return new Promise(resolve => {
      const entry: Waiting = {
        urgent,
        start: () => {
          clearTimeout(timer);
          resolve(true);
        }
      };
      const timer = setTimeout(() => {
        this.waiting.splice(this.waiting.indexOf(entry), 1);
        resolve(false);
      }, maxWaitMs);
      const firstNormal = urgent ? this.waiting.findIndex(other => !other.urgent) : -1;
      this.waiting.splice(firstNormal === -1 ? this.waiting.length : firstNormal, 0, entry);
    });
  }

  private leave(): void {
    const next = this.waiting.shift();
    if (next === undefined) this.busy = false;
    else next.start();
  }
}
