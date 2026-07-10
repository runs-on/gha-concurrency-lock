export interface LockOwner {
  lockKey: string;
  ownerToken: string;
  repository: string;
  runId: number;
  runAttempt: number;
  runUrl: string;
  sha: string;
  ref: string;
  actor: string;
  acquiredAt: number;
}

export interface LockStore {
  tryCreate(owner: LockOwner): Promise<boolean>;
  get(lockKey: string): Promise<LockOwner | null>;
  tryReplace(owner: LockOwner, observedOwnerToken: string): Promise<boolean>;
  tryRelease(lockKey: string, ownerToken: string): Promise<boolean>;
}

export type RunAttemptState =
  | { kind: "active" }
  | { kind: "terminal"; updatedAt: number }
  | { kind: "missing" }
  | { kind: "unknown" };

export interface RunInspector {
  getAttempt(owner: LockOwner): Promise<RunAttemptState>;
}

export interface LockRuntime {
  now(): number;
  sleep(milliseconds: number): Promise<void>;
  randomInteger(minimum: number, maximum: number): number;
  info(message: string): void;
  warning(message: string): void;
}

export interface LockOptions {
  staleGraceSeconds: number;
  pollMinimumSeconds: number;
  pollMaximumSeconds: number;
}

export interface AcquireResult {
  recovered: boolean;
  waitedSeconds: number;
}

export class ConcurrencyLock {
  constructor(
    private readonly store: LockStore,
    private readonly runs: RunInspector,
    private readonly runtime: LockRuntime,
    private readonly options: LockOptions,
  ) {}

  async acquire(ownerTemplate: LockOwner): Promise<AcquireResult> {
    let recovered = false;
    let waitedSeconds = 0;

    while (true) {
      // A workflow may wait for hours. Record when this attempt actually tries
      // to own the mutex, not when its runner first entered the queue.
      const owner = { ...ownerTemplate, acquiredAt: this.runtime.now() };
      if (await this.store.tryCreate(owner)) {
        this.runtime.info(`acquired ${owner.lockKey} as ${owner.ownerToken}`);
        return { recovered, waitedSeconds };
      }

      const current = await this.store.get(owner.lockKey);
      if (current === null) {
        // Release raced the failed conditional create; retry atomically.
        continue;
      }
      if (current.ownerToken === owner.ownerToken) {
        this.runtime.info(`already own ${owner.lockKey} as ${owner.ownerToken}`);
        return { recovered, waitedSeconds };
      }

      const state = await this.runs.getAttempt(current);
      const staleSince = this.staleSince(current, state);
      if (staleSince !== null) {
        const remaining = this.options.staleGraceSeconds - (this.runtime.now() - staleSince);
        if (remaining > 0) {
          this.runtime.info(
            `terminal owner ${current.runUrl} is quarantined for ${Math.ceil(remaining)}s`,
          );
          waitedSeconds += Math.ceil(remaining);
          await this.runtime.sleep(Math.ceil(remaining) * 1000);
          continue;
        }

        // Compare-and-swap closes the recovery race: only one waiter can
        // replace the exact owner that all contenders observed.
        if (await this.store.tryReplace(owner, current.ownerToken)) {
          recovered = true;
          this.runtime.info(`recovered ${owner.lockKey} from ${current.ownerToken}`);
          return { recovered, waitedSeconds };
        }
        continue;
      }

      if (state.kind === "unknown") {
        this.runtime.warning(
          `could not verify ${current.runUrl}; refusing stale takeover`,
        );
      }
      const delay = this.runtime.randomInteger(
        this.options.pollMinimumSeconds,
        this.options.pollMaximumSeconds,
      );
      this.runtime.info(`lock held by ${current.runUrl}; retrying in ${delay}s`);
      waitedSeconds += delay;
      await this.runtime.sleep(delay * 1000);
    }
  }

  async release(lockKey: string, ownerToken: string): Promise<boolean> {
    if (await this.store.tryRelease(lockKey, ownerToken)) {
      this.runtime.info(`released ${lockKey} as ${ownerToken}`);
      return true;
    }

    const current = await this.store.get(lockKey);
    if (current === null) {
      this.runtime.info(`${lockKey} was already released`);
      return false;
    }
    throw new Error(
      `refusing to release ${lockKey}: owned by ${current.ownerToken}, not ${ownerToken}`,
    );
  }

  private staleSince(owner: LockOwner, state: RunAttemptState): number | null {
    if (state.kind === "terminal") {
      return state.updatedAt;
    }
    if (state.kind === "missing") {
      return owner.acquiredAt;
    }
    return null;
  }
}
