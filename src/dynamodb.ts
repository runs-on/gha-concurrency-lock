import {
  ConditionalCheckFailedException,
  DeleteItemCommand,
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  type AttributeValue,
} from "@aws-sdk/client-dynamodb";

import type { LockOwner, LockStore } from "./lock.js";

type Item = Record<string, AttributeValue>;

interface DynamoClient {
  send(command: PutItemCommand | GetItemCommand | DeleteItemCommand): Promise<unknown>;
}

export class DynamoLockStore implements LockStore {
  constructor(
    private readonly client: DynamoClient,
    private readonly tableName: string,
  ) {}

  async tryCreate(owner: LockOwner): Promise<boolean> {
    return this.conditionalWrite(
      new PutItemCommand({
        TableName: this.tableName,
        Item: toItem(owner),
        ConditionExpression: "attribute_not_exists(lock_key)",
      }),
    );
  }

  async get(lockKey: string): Promise<LockOwner | null> {
    const result = (await this.client.send(
      new GetItemCommand({
        TableName: this.tableName,
        Key: { lock_key: { S: lockKey } },
        ConsistentRead: true,
      }),
    )) as { Item?: Item };
    return result.Item === undefined ? null : fromItem(result.Item);
  }

  async tryReplace(owner: LockOwner, observedOwnerToken: string): Promise<boolean> {
    return this.conditionalWrite(
      new PutItemCommand({
        TableName: this.tableName,
        Item: toItem(owner),
        ConditionExpression: "owner_token = :observed_owner",
        ExpressionAttributeValues: {
          ":observed_owner": { S: observedOwnerToken },
        },
      }),
    );
  }

  async tryRelease(lockKey: string, ownerToken: string): Promise<boolean> {
    return this.conditionalWrite(
      new DeleteItemCommand({
        TableName: this.tableName,
        Key: { lock_key: { S: lockKey } },
        ConditionExpression: "owner_token = :owner",
        ExpressionAttributeValues: { ":owner": { S: ownerToken } },
      }),
    );
  }

  private async conditionalWrite(
    command: PutItemCommand | DeleteItemCommand,
  ): Promise<boolean> {
    try {
      await this.client.send(command);
      return true;
    } catch (error) {
      if (
        error instanceof ConditionalCheckFailedException ||
        (error instanceof Error && error.name === "ConditionalCheckFailedException")
      ) {
        return false;
      }
      throw error;
    }
  }
}

export function createDynamoLockStore(region: string, tableName: string): DynamoLockStore {
  return new DynamoLockStore(new DynamoDBClient({ region }), tableName);
}

function toItem(owner: LockOwner): Item {
  return {
    lock_key: { S: owner.lockKey },
    schema_version: { N: "1" },
    owner_token: { S: owner.ownerToken },
    owner_repository: { S: owner.repository },
    owner_run_id: { N: String(owner.runId) },
    owner_run_attempt: { N: String(owner.runAttempt) },
    owner_url: { S: owner.runUrl },
    owner_sha: { S: owner.sha },
    owner_ref: { S: owner.ref },
    owner_actor: { S: owner.actor },
    acquired_at: { N: String(owner.acquiredAt) },
  };
}

function fromItem(item: Item): LockOwner {
  return {
    lockKey: requiredString(item, "lock_key"),
    ownerToken: requiredString(item, "owner_token"),
    repository: requiredString(item, "owner_repository"),
    runId: requiredNumber(item, "owner_run_id"),
    runAttempt: requiredNumber(item, "owner_run_attempt"),
    runUrl: requiredString(item, "owner_url"),
    sha: requiredString(item, "owner_sha"),
    ref: requiredString(item, "owner_ref"),
    actor: requiredString(item, "owner_actor"),
    acquiredAt: requiredNumber(item, "acquired_at"),
  };
}

function requiredString(item: Item, name: string): string {
  const value = item[name]?.S;
  if (value === undefined) {
    throw new Error(`lock item is missing string attribute ${name}`);
  }
  return value;
}

function requiredNumber(item: Item, name: string): number {
  const value = item[name]?.N;
  if (value === undefined || !Number.isFinite(Number(value))) {
    throw new Error(`lock item is missing numeric attribute ${name}`);
  }
  return Number(value);
}
