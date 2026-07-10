import type { getOctokit } from "@actions/github";

import type { LockOwner, RunAttemptState, RunInspector } from "./lock.js";

type Octokit = ReturnType<typeof getOctokit>;

export class GitHubRunInspector implements RunInspector {
  constructor(
    private readonly client: Octokit,
    private readonly warning: (message: string) => void,
  ) {}

  async getAttempt(owner: LockOwner): Promise<RunAttemptState> {
    const [repositoryOwner, repositoryName] = owner.repository.split("/", 2);
    if (!repositoryOwner || !repositoryName) {
      throw new Error(`invalid owner repository: ${owner.repository}`);
    }

    try {
      const response = await this.client.request(
        "GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}",
        {
          owner: repositoryOwner,
          repo: repositoryName,
          run_id: owner.runId,
          attempt_number: owner.runAttempt,
        },
      );
      if (response.data.status !== "completed") {
        return { kind: "active" };
      }
      const updatedAt = Date.parse(response.data.updated_at);
      if (!Number.isFinite(updatedAt)) {
        return { kind: "unknown" };
      }
      return { kind: "terminal", updatedAt: Math.floor(updatedAt / 1000) };
    } catch (error) {
      if (httpStatus(error) === 404) {
        return { kind: "missing" };
      }
      this.warning(`GitHub run-attempt lookup failed for ${owner.runUrl}: ${errorMessage(error)}`);
      return { kind: "unknown" };
    }
  }
}

function httpStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("status" in error)) {
    return undefined;
  }
  return typeof error.status === "number" ? error.status : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
