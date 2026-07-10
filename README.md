# DynamoDB Concurrency Lock for GitHub Actions

`runs-on/gha-concurrency-lock` serializes GitHub workflow runs through an
owner-checked DynamoDB mutex. It is intended for shared preview environments,
deployment stacks, and other resources where GitHub's native concurrency queue
cannot retain every waiter.

The action uses conditional DynamoDB writes for acquisition, stale takeover,
and release. A lock owner is the immutable tuple
`<repository>:<workflow-run-id>:<run-attempt>`.

## Prerequisites

Create a DynamoDB table with a string partition key named `lock_key`. Do not
enable TTL: DynamoDB TTL deletion is asynchronous and must not decide mutex
ownership.

```bash
aws dynamodb create-table \
  --region us-east-1 \
  --table-name github-actions-locks \
  --attribute-definitions AttributeName=lock_key,AttributeType=S \
  --key-schema AttributeName=lock_key,KeyType=HASH \
  --billing-mode PAY_PER_REQUEST \
  --deletion-protection-enabled
```

The AWS identity configured in the workflow needs only:

```json
{
  "Effect": "Allow",
  "Action": [
    "dynamodb:DeleteItem",
    "dynamodb:GetItem",
    "dynamodb:PutItem"
  ],
  "Resource": "arn:aws:dynamodb:REGION:ACCOUNT_ID:table/github-actions-locks"
}
```

Configure AWS credentials before invoking the action. For GitHub OIDC, use
`aws-actions/configure-aws-credentials` with `id-token: write`.

## Cross-job usage

Acquire immediately before the first job that mutates the shared resource:

```yaml
permissions:
  actions: read
  contents: read
  id-token: write

jobs:
  acquire-lock:
    runs-on: ubuntu-latest
    steps:
      - uses: aws-actions/configure-aws-credentials@v6
        with:
          role-to-assume: ${{ secrets.AWS_ROLE_ARN }}
          aws-region: us-east-1
      - uses: runs-on/gha-concurrency-lock@v1
        with:
          operation: acquire
          table: github-actions-locks
          lock-key: shared-preview
          github-token: ${{ github.token }}

  deploy:
    needs: acquire-lock
    runs-on: ubuntu-latest
    steps:
      - run: ./deploy.sh

  release-lock:
    if: ${{ always() && needs.acquire-lock.result == 'success' }}
    needs: [acquire-lock, deploy]
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: aws-actions/configure-aws-credentials@v6
        with:
          role-to-assume: ${{ secrets.AWS_ROLE_ARN }}
          aws-region: us-east-1
      - uses: runs-on/gha-concurrency-lock@v1
        with:
          operation: release
          table: github-actions-locks
          lock-key: shared-preview
```

For stronger supply-chain guarantees, pin the action to the immutable commit
SHA behind the desired release instead of the moving `v1` tag.

## Recovery behavior

When a lock is already held, acquisition inspects the exact owning workflow
attempt:

- Active or unverifiable owners are never replaced.
- Terminal and missing attempts observe a five-minute quarantine by default.
- Stale takeover uses a compare-and-swap against the observed owner token, so
  only one competing waiter can win.
- Release deletes only a lock owned by the current workflow attempt.

The GitHub token must be able to read every repository that can contend for a
given lock key. The default `GITHUB_TOKEN` is sufficient when all contenders
belong to one repository. Cross-repository mutexes require a GitHub App token
or PAT with Actions read access to every contender repository.

The action deliberately does not provide FIFO fairness, create the DynamoDB
table, configure AWS credentials, or determine whether an external deployment
operation has settled. Those policies belong to the caller.

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `operation` | yes | — | `acquire` or `release` |
| `table` | yes | — | DynamoDB table name |
| `lock-key` | yes | — | Mutex key shared by contenders |
| `github-token` | acquire only | — | Token used to inspect owning workflow attempts |
| `region` | no | `us-east-1` | DynamoDB region |
| `stale-grace-seconds` | no | `300` | Terminal-owner quarantine |
| `poll-min-seconds` | no | `10` | Minimum active-owner retry delay |
| `poll-max-seconds` | no | `20` | Maximum active-owner retry delay |

## Outputs

| Output | Description |
| --- | --- |
| `acquired` | `true` after acquisition |
| `released` | Whether release deleted an item |
| `recovered` | Whether acquisition replaced a terminal owner |
| `owner-token` | Current repository/run/attempt identity |
| `wait-seconds` | Total acquisition wait time |

## License

MIT
