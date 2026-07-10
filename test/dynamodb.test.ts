import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DeleteItemCommand,
  GetItemCommand,
  PutItemCommand,
} from "@aws-sdk/client-dynamodb";

import { DynamoLockStore } from "../src/dynamodb.js";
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

class FakeClient {
  calls: Array<PutItemCommand | GetItemCommand | DeleteItemCommand> = [];
  responses: unknown[] = [];

  async send(command: PutItemCommand | GetItemCommand | DeleteItemCommand): Promise<unknown> {
    this.calls.push(command);
    const response = this.responses.shift();
    if (response instanceof Error) throw response;
    return response ?? {};
  }
}

test("creates the lock with an atomic absence condition", async () => {
  const client = new FakeClient();
  const store = new DynamoLockStore(client, "locks");

  assert.equal(await store.tryCreate(owner), true);

  const command = client.calls[0];
  assert.ok(command instanceof PutItemCommand);
  assert.equal(command.input.ConditionExpression, "attribute_not_exists(lock_key)");
  assert.equal(command.input.Item?.owner_token?.S, owner.ownerToken);
  assert.equal(command.input.Item?.schema_version?.N, "1");
});

test("uses the observed owner token for stale compare-and-swap", async () => {
  const client = new FakeClient();
  const store = new DynamoLockStore(client, "locks");

  assert.equal(await store.tryReplace(owner, "old-owner"), true);

  const command = client.calls[0];
  assert.ok(command instanceof PutItemCommand);
  assert.equal(command.input.ConditionExpression, "owner_token = :observed_owner");
  assert.equal(command.input.ExpressionAttributeValues?.[":observed_owner"]?.S, "old-owner");
});

test("uses the caller owner token for conditional release", async () => {
  const client = new FakeClient();
  const store = new DynamoLockStore(client, "locks");

  assert.equal(await store.tryRelease(owner.lockKey, owner.ownerToken), true);

  const command = client.calls[0];
  assert.ok(command instanceof DeleteItemCommand);
  assert.equal(command.input.ConditionExpression, "owner_token = :owner");
  assert.equal(command.input.ExpressionAttributeValues?.[":owner"]?.S, owner.ownerToken);
});

test("maps conditional failures to false", async () => {
  const client = new FakeClient();
  const failure = new Error("conditional request failed");
  failure.name = "ConditionalCheckFailedException";
  client.responses.push(failure);
  const store = new DynamoLockStore(client, "locks");

  assert.equal(await store.tryCreate(owner), false);
});

test("reads the current owner consistently", async () => {
  const client = new FakeClient();
  client.responses.push({
    Item: {
      lock_key: { S: owner.lockKey },
      owner_token: { S: owner.ownerToken },
      owner_repository: { S: owner.repository },
      owner_run_id: { N: String(owner.runId) },
      owner_run_attempt: { N: String(owner.runAttempt) },
      owner_url: { S: owner.runUrl },
      owner_sha: { S: owner.sha },
      owner_ref: { S: owner.ref },
      owner_actor: { S: owner.actor },
      acquired_at: { N: String(owner.acquiredAt) },
    },
  });
  const store = new DynamoLockStore(client, "locks");

  assert.deepEqual(await store.get(owner.lockKey), owner);

  const command = client.calls[0];
  assert.ok(command instanceof GetItemCommand);
  assert.equal(command.input.ConsistentRead, true);
});
