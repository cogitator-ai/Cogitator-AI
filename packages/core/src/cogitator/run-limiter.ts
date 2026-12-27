import { CogitatorError, ErrorCode } from '@cogitator-ai/types';

interface Waiter {
  grant(slot: RunSlot): void;
}

/**
 * A run's place among the runs that execute at once. While the run waits for a run one of its tools
 * started, that run may go on in the same slot: with every slot held by a run that waits this way,
 * none would ever come free.
 */
export class RunSlot {
  private released = false;
  private lent = false;
  private readonly borrowers: Waiter[] = [];

  /** @param free Called once, when neither the run nor one it lent the slot to holds it any more */
  constructor(private readonly free: () => void) {}

  /** The slot for a run started inside this one, undefined while another has it */
  lend(): RunSlot | undefined {
    if (this.released || this.lent) return undefined;
    this.lent = true;
    return new RunSlot(() => this.takeBack());
  }

  /** Queues a run started inside this one for the slot, and returns what takes it out again */
  queue(waiter: Waiter): () => void {
    this.borrowers.push(waiter);
    return () => remove(this.borrowers, waiter);
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    if (!this.lent) this.free();
  }

  private takeBack(): void {
    this.lent = false;
    if (this.released) {
      this.free();
      return;
    }
    const next = this.borrowers[0];
    const slot = next && this.lend();
    if (slot) next.grant(slot);
  }
}

/**
 * Caps how many runs execute at once; the rest wait in arrival order.
 *
 * A waiting run leaves the queue when its signal aborts, so a run timeout or a
 * caller's abort also covers the time spent waiting for a slot.
 */
export class RunLimiter {
  private active = 0;
  private readonly waiting: Waiter[] = [];

  constructor(private readonly max: number) {
    if (!Number.isInteger(max) || max < 1) {
      throw new CogitatorError({
        message: `limits.maxConcurrentRuns must be a positive integer, got ${max}`,
        code: ErrorCode.CONFIGURATION_ERROR,
      });
    }
  }

  get running(): number {
    return this.active;
  }

  get queued(): number {
    return this.waiting.length;
  }

  /**
   * Waits for a free slot. A run started from a tool of the run that holds `within` takes that
   * slot when no other is free
   */
  async acquire(signal: AbortSignal, within?: RunSlot): Promise<RunSlot> {
    signal.throwIfAborted();
    if (this.active < this.max) {
      this.active++;
      return this.slot();
    }
    const lent = within?.lend();
    if (lent) return lent;

    return new Promise<RunSlot>((resolve, reject) => {
      const leave = () => {
        signal.removeEventListener('abort', onAbort);
        remove(this.waiting, waiter);
        leaveLender?.();
      };
      const waiter: Waiter = {
        grant: (slot) => {
          leave();
          resolve(slot);
        },
      };
      const onAbort = () => {
        leave();
        reject(signal.reason instanceof Error ? signal.reason : new Error('Run aborted'));
      };
      const leaveLender = within?.queue(waiter);
      signal.addEventListener('abort', onAbort, { once: true });
      this.waiting.push(waiter);
    });
  }

  private slot(): RunSlot {
    return new RunSlot(() => {
      const next = this.waiting[0];
      if (next) {
        next.grant(this.slot());
      } else {
        this.active--;
      }
    });
  }
}

function remove<T>(list: T[], item: T): void {
  const index = list.indexOf(item);
  if (index !== -1) list.splice(index, 1);
}
