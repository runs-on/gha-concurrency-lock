import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ConcurrencyLock,
  type LockOptions,
  type LockOwner,
  type LockRuntime,
  type LockStore,
  type RunAttemptState,
  type RunInspector,
} from "../src/lock.js";

const options: LockOptions = {
  staleGraceSeconds: 300,
  pollMinimumSeconds: 10,
  pollMaximumSeconds: 20,
};

function owner(overrides: Partial<LockOwner> = {}): LockOwner {
  return {
    lockKey: "deploy-preview",
    ownerToken: "runs-on/monorepo:200:2",
    repository: "runs-on/monorepo",
    runId: 200,
    runAttempt: 2,
    runUrl: "https://github.com/runs-on/monorepo/actions/runs/200/attempts/2",
    sha: "abc123",
    ref: "refs/pull/1/merge",
    actor: "octocat",
    acquiredAt: 1_699_999_000,
    ...overrides,
  };
}

class MemoryStore implements LockStore {
  current: LockOwner | null = null;
  replaceResults: boolean[] = [];

  async tryCreate(candidate: LockOwner): Promise<boolean> {
    if (this.current !== null) return false;
    this.current = { ...candidate };
    return true;
  }

  async get(): Promise<LockOwner | null> {
    return this.current === null ? null : { ...this.current };
  }

  async tryReplace(candidate: LockOwner, observedOwnerToken: string): Promise<boolean> {
    const scripted = this.replaceResults.shift();
    if (scripted === false) return false;
    if (this.current?.ownerToken !== observedOwnerToken) return false;
    this.current = { ...candidate };
    return true;
  }

  async tryRelease(lockKey: string, ownerToken: string): Promise<boolean> {
    if (this.current?.lockKey !== lockKey || this.current.ownerToken !== ownerToken) {
      return false;
    }
    this.current = null;
    return true;
  }
}

class SequenceInspector implements RunInspector {
  private index = 0;

  constructor(private readonly states: RunAttemptState[]) {}

  async getAttempt(): Promise<RunAttemptState> {
    const state = this.states[Math.min(this.index, this.states.length - 1)];
    this.index += 1;
    if (state === undefined) throw new Error("missing inspector state");
    return state;
  }
}

class TestRuntime implements LockRuntime {
  nowSeconds = 1_700_000_000;
  sleeps: number[] = [];
  infos: string[] = [];
  warnings: string[] = [];
  onSleep?: () => void;

  now(): number {
    return this.nowSeconds;
  }

  async sleep(milliseconds: number): Promise<void> {
    this.sleeps.push(milliseconds);
    this.nowSeconds += milliseconds / 1000;
    this.onSleep?.();
  }

  randomInteger(): number {
    return 13;
  }

  info(message: string): void {
    this.infos.push(message);
  }

  warning(message: string): void {
    this.warnings.push(message);
  }
}

test("acquires an uncontended lock", async () => {
  const store = new MemoryStore();
  const runtime = new TestRuntime();
  const lock = new ConcurrencyLock(store, new SequenceInspector([]), runtime, options);

  const result = await lock.acquire(owner());

  assert.deepEqual(result, { recovered: false, waitedSeconds: 0 });
  assert.equal(store.current?.ownerToken, "runs-on/monorepo:200:2");
  assert.equal(store.current?.acquiredAt, runtime.nowSeconds);
});

test("treats acquisition by the same run attempt as idempotent", async () => {
  const store = new MemoryStore();
  store.current = owner();
  const lock = new ConcurrencyLock(
    store,
    new SequenceInspector([]),
    new TestRuntime(),
    options,
  );

  const result = await lock.acquire(owner());

  assert.deepEqual(result, { recovered: false, waitedSeconds: 0 });
});

test("waits with jitter instead of stealing from an active holder", async () => {
  const store = new MemoryStore();
  store.current = owner({ ownerToken: "runs-on/monorepo:100:1", runId: 100 });
  const runtime = new TestRuntime();
  runtime.onSleep = () => {
    store.current = null;
  };
  const lock = new ConcurrencyLock(
    store,
    new SequenceInspector([{ kind: "active" }]),
    runtime,
    options,
  );

  const result = await lock.acquire(owner());

  assert.deepEqual(runtime.sleeps, [13_000]);
  assert.equal(result.waitedSeconds, 13);
});

test("quarantines a terminal holder for the remainder of five minutes", async () => {
  const store = new MemoryStore();
  store.current = owner({ ownerToken: "runs-on/monorepo:100:1", runId: 100 });
  const runtime = new TestRuntime();
  const lock = new ConcurrencyLock(
    store,
    new SequenceInspector([
      { kind: "terminal", updatedAt: runtime.nowSeconds - 100 },
    ]),
    runtime,
    options,
  );

  const result = await lock.acquire(owner());

  assert.deepEqual(runtime.sleeps, [200_000]);
  assert.deepEqual(result, { recovered: true, waitedSeconds: 200 });
});

test("recovers a terminal previous rerun attempt with compare-and-swap", async () => {
  const store = new MemoryStore();
  store.current = owner({
    ownerToken: "runs-on/monorepo:200:1",
    runAttempt: 1,
  });
  const runtime = new TestRuntime();
  const lock = new ConcurrencyLock(
    store,
    new SequenceInspector([
      { kind: "terminal", updatedAt: runtime.nowSeconds - 301 },
    ]),
    runtime,
    options,
  );

  const result = await lock.acquire(owner());

  assert.equal(result.recovered, true);
  assert.equal(store.current?.ownerToken, "runs-on/monorepo:200:2");
});

test("uses acquisition time to quarantine a missing workflow attempt", async () => {
  const store = new MemoryStore();
  const runtime = new TestRuntime();
  store.current = owner({
    ownerToken: "runs-on/monorepo:100:1",
    runId: 100,
    acquiredAt: runtime.nowSeconds - 100,
  });
  const lock = new ConcurrencyLock(
    store,
    new SequenceInspector([{ kind: "missing" }]),
    runtime,
    options,
  );

  const result = await lock.acquire(owner());

  assert.deepEqual(runtime.sleeps, [200_000]);
  assert.equal(result.recovered, true);
});

test("fails closed when the holder cannot be checked", async () => {
  const store = new MemoryStore();
  store.current = owner({ ownerToken: "runs-on/monorepo:100:1", runId: 100 });
  const runtime = new TestRuntime();
  runtime.onSleep = () => {
    store.current = null;
  };
  const lock = new ConcurrencyLock(
    store,
    new SequenceInspector([{ kind: "unknown" }]),
    runtime,
    options,
  );

  await lock.acquire(owner());

  assert.equal(runtime.warnings.length, 1);
  assert.deepEqual(runtime.sleeps, [13_000]);
});

test("a stale takeover loser retries without claiming ownership", async () => {
  const store = new MemoryStore();
  const stale = owner({ ownerToken: "runs-on/monorepo:100:1", runId: 100 });
  const winner = owner({ ownerToken: "runs-on/monorepo:150:1", runId: 150 });
  store.current = stale;
  store.replaceResults.push(false);
  const runtime = new TestRuntime();
  runtime.onSleep = () => {
    store.current = null;
  };
  const inspector = new SequenceInspector([
    { kind: "terminal", updatedAt: runtime.nowSeconds - 301 },
    { kind: "active" },
  ]);
  const originalReplace = store.tryReplace.bind(store);
  store.tryReplace = async (candidate, observed) => {
    const replaced = await originalReplace(candidate, observed);
    if (!replaced) store.current = winner;
    return replaced;
  };
  const lock = new ConcurrencyLock(store, inspector, runtime, options);

  await lock.acquire(owner());

  assert.deepEqual(runtime.sleeps, [13_000]);
  assert.equal(store.current?.ownerToken, "runs-on/monorepo:200:2");
});

test("releases only its own lock and treats a missing lock as idempotent", async () => {
  const store = new MemoryStore();
  store.current = owner();
  const lock = new ConcurrencyLock(
    store,
    new SequenceInspector([]),
    new TestRuntime(),
    options,
  );

  assert.equal(await lock.release("deploy-preview", owner().ownerToken), true);
  assert.equal(await lock.release("deploy-preview", owner().ownerToken), false);
});

test("refuses to release another workflow attempt's lock", async () => {
  const store = new MemoryStore();
  store.current = owner({ ownerToken: "runs-on/monorepo:999:1" });
  const lock = new ConcurrencyLock(
    store,
    new SequenceInspector([]),
    new TestRuntime(),
    options,
  );

  await assert.rejects(
    lock.release("deploy-preview", owner().ownerToken),
    /owned by runs-on\/monorepo:999:1/,
  );
});
