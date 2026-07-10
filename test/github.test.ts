import assert from "node:assert/strict";
import { test } from "node:test";

import { GitHubRunInspector } from "../src/github.js";
import type { LockOwner } from "../src/lock.js";

const owner: LockOwner = {
  lockKey: "deploy-preview",
  ownerToken: "runs-on/monorepo:200:2",
  repository: "runs-on/monorepo",
  runId: 200,
  runAttempt: 2,
  runUrl: "https://github.com/runs-on/monorepo/actions/runs/200/attempts/2",
  sha: "abc123",
  ref: "refs/pull/1/merge",
  actor: "octocat",
  acquiredAt: 1_700_000_000,
};

function inspectorWith(request: (...arguments_: unknown[]) => Promise<unknown>) {
  return new GitHubRunInspector(
    { request } as never,
    () => undefined,
  );
}

test("checks the exact repository run attempt", async () => {
  const calls: unknown[][] = [];
  const inspector = inspectorWith(async (...arguments_) => {
    calls.push(arguments_);
    return {
      data: { status: "completed", updated_at: "2023-11-14T22:13:20Z" },
    };
  });

  assert.deepEqual(await inspector.getAttempt(owner), {
    kind: "terminal",
    updatedAt: 1_700_000_000,
  });
  assert.deepEqual(calls[0]?.[1], {
    owner: "runs-on",
    repo: "monorepo",
    run_id: 200,
    attempt_number: 2,
  });
});

test("reports active attempts without authorizing takeover", async () => {
  const inspector = inspectorWith(async () => ({
    data: { status: "in_progress", updated_at: "2023-11-14T22:13:20Z" },
  }));

  assert.deepEqual(await inspector.getAttempt(owner), { kind: "active" });
});

test("distinguishes missing attempts from GitHub failures", async () => {
  const missing = inspectorWith(async () => {
    throw { status: 404 };
  });
  const unavailable = inspectorWith(async () => {
    throw { status: 500 };
  });

  assert.deepEqual(await missing.getAttempt(owner), { kind: "missing" });
  assert.deepEqual(await unavailable.getAttempt(owner), { kind: "unknown" });
});
