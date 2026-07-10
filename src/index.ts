import * as core from "@actions/core";
import { getOctokit } from "@actions/github";

import { createDynamoLockStore } from "./dynamodb.js";
import { GitHubRunInspector } from "./github.js";
import {
  ConcurrencyLock,
  type LockOwner,
  type LockRuntime,
} from "./lock.js";

async function run(): Promise<void> {
  const operation = core.getInput("operation", { required: true });
  if (operation !== "acquire" && operation !== "release") {
    throw new Error(`operation must be acquire or release, got ${operation}`);
  }

  const tableName = core.getInput("table", { required: true });
  const lockKey = core.getInput("lock-key", { required: true });
  const region = core.getInput("region") || process.env.AWS_REGION || "us-east-1";
  const owner = ownerFromEnvironment(lockKey);
  const runtime = actionRuntime();
  const store = createDynamoLockStore(region, tableName);
  const token = core.getInput("github-token", { required: operation === "acquire" });
  const inspector = new GitHubRunInspector(
    token ? getOctokit(token) : getOctokit("unused-for-release"),
    core.warning,
  );
  const pollMinimumSeconds = positiveIntegerInput("poll-min-seconds", 10);
  const pollMaximumSeconds = positiveIntegerInput("poll-max-seconds", 20);
  if (pollMaximumSeconds < pollMinimumSeconds) {
    throw new Error("poll-max-seconds must be greater than or equal to poll-min-seconds");
  }
  const lock = new ConcurrencyLock(store, inspector, runtime, {
    staleGraceSeconds: positiveIntegerInput("stale-grace-seconds", 300),
    pollMinimumSeconds,
    pollMaximumSeconds,
  });

  if (operation === "acquire") {
    const result = await lock.acquire(owner);
    core.setOutput("acquired", "true");
    core.setOutput("recovered", String(result.recovered));
    core.setOutput("owner-token", owner.ownerToken);
    core.setOutput("wait-seconds", String(result.waitedSeconds));
    return;
  }

  const released = await lock.release(owner.lockKey, owner.ownerToken);
  core.setOutput("released", String(released));
  core.setOutput("owner-token", owner.ownerToken);
}

function ownerFromEnvironment(lockKey: string): LockOwner {
  const repository = requiredEnvironment("GITHUB_REPOSITORY");
  const runId = requiredIntegerEnvironment("GITHUB_RUN_ID");
  const runAttempt = requiredIntegerEnvironment("GITHUB_RUN_ATTEMPT");
  const serverUrl = requiredEnvironment("GITHUB_SERVER_URL");
  return {
    lockKey,
    ownerToken: `${repository}:${runId}:${runAttempt}`,
    repository,
    runId,
    runAttempt,
    runUrl: `${serverUrl}/${repository}/actions/runs/${runId}/attempts/${runAttempt}`,
    sha: requiredEnvironment("GITHUB_SHA"),
    ref: requiredEnvironment("GITHUB_REF"),
    actor: requiredEnvironment("GITHUB_ACTOR"),
    acquiredAt: Math.floor(Date.now() / 1000),
  };
}

function actionRuntime(): LockRuntime {
  return {
    now: () => Math.floor(Date.now() / 1000),
    sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
    randomInteger: (minimum, maximum) =>
      Math.floor(Math.random() * (maximum - minimum + 1)) + minimum,
    info: core.info,
    warning: core.warning,
  };
}

function positiveIntegerInput(name: string, fallback: number): number {
  const value = core.getInput(name);
  if (!value) {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function requiredIntegerEnvironment(name: string): number {
  const value = Number(requiredEnvironment(name));
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

run().catch((error: unknown) => {
  core.setFailed(error instanceof Error ? error.message : String(error));
});
