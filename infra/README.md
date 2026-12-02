# Fortiget AWS infrastructure

This CDK app hosts the existing `fortiget-client` and provisions the backend
foundation for private configuration recommendations:

- A private S3 bucket and CloudFront distribution for the client.
- A private `FilesBucket` for candidate configs and a baseline config.
- A separate private `TasksBucket` for task descriptions.
- Retained, on-demand DynamoDB tables for public task metadata and private
  solution references.
- A change-aware Lambda classifier that can compare configs with task
  descriptions using Amazon Bedrock.
- A public, read-only HTTP API at `GET /api/tasks`, routed through CloudFront
  under the same origin as the website.

The client source remains in `fortiget-client`. The standalone
`infra/scripts/fetch-backups.ts` utility is kept as a reference and is not
connected to or deployed by this stack.

## Configuration and task storage

The retained, encrypted `FilesBucket` uses this layout:

- `baseline/default.yaml`: the baseline config used for comparisons.
- `candidates/<object-name>.yaml`: configs eligible for classification and
  pruning.

The retained, encrypted `TasksBucket` stores one UTF-8 task description per
object. Each object's key is its task ID (for example, `configure-vlan`), and
its body is the task description.

The classifier reconciles one `TaskCatalog` row per task. The public API reads
only that table and returns task IDs and descriptions. The separate private
`Solutions` table stores the winning config object's S3 key, assessment,
fingerprint, and status; neither the API nor its IAM role can read it or either
S3 bucket.

The website calls `GET /api/tasks`, which returns only task IDs and
descriptions. CloudFront forwards `/api/*` to API Gateway without caching, so
catalogue changes do not remain stale in the website cache. The API is also
publicly reachable through its API Gateway URL; it has no CORS configuration
because same-origin website requests do not need it. CORS is not an
authorization boundary.

For local client development against the deployed API Gateway, run Vite with
the API base URL:

```sh
cd fortiget-client
FORTIGET_API_URL=https://API_ID.execute-api.REGION.amazonaws.com npm run dev
```

Replace `API_ID` and `REGION` with the values from the stack's `ApiUrl`
output. The Vite proxy forwards `/api/tasks` to that base URL. Production
builds use the same-origin CloudFront route and do not embed the API URL.

## Classifier schedule and pruning

The classifier schedule defaults to `never`, so no EventBridge rule is
created and there is no scheduled invocation cost. To enable it, pass a CDK
context value such as:

```sh
npx cdk deploy -c classifierSchedule='rate(1 day)'
```

The setting accepts `never`, EventBridge `rate(...)`, or six-field `cron(...)`
expressions. Choose a frequency appropriate for the expected input changes and
review the current Lambda, DynamoDB, S3, and Bedrock pricing before enabling it.

On each invocation the classifier validates the task manifest and baseline,
updates task metadata and private solution records, and uses Bedrock only when
ranking multiple candidates is needed. It skips model calls for unchanged
inputs and selects a sole candidate directly. Baseline-relative config diffs
are sent to Bedrock with credential-like values redacted; candidate S3 keys
are not sent to the model. After all task and solution writes succeed, unused
objects under `candidates/` are pruned. Keep only configs intended for this
managed candidate set in that prefix.

The public API is unauthenticated and exposes task IDs and descriptions only.
Do not put sensitive information in task descriptions. VPN connectivity, user
authentication, payments, and pushing files to remote devices are not
included.

## Configuration administrator access

The stack outputs `ConfigAdminRoleArn`. The role can list, upload, download,
and delete objects in `FilesBucket` only; it has no task-bucket, table, or
Bedrock permissions. An AWS account administrator must grant the intended
same-account operator role or user `sts:AssumeRole` permission for this ARN.
The operator can then assume it with:

```sh
aws sts assume-role \
  --role-arn <ConfigAdminRoleArn> \
  --role-session-name fortiget-config-admin
```

Use the returned temporary credentials with the AWS CLI or SDK to manage
`FilesBucket`. Limit the `sts:AssumeRole` grant to the intended operators.

## Standalone backup fetcher

The backup-fetch CLI is available from `infra/` and is not invoked by the CDK
app:

```sh
npm run fetch-backups -- --help
```

## Requirements

- Node.js 22 or later
- AWS credentials configured for the CDK CLI

## Build and validate

From the repository root:

```sh
cd fortiget-client
npm install
npm run test:coverage
npm run build

cd ../infra
npm install
npm run build
npm run test:coverage
npm run test:backups:coverage
npx cdk synth
```

Build the client before synthesizing or deploying the stack so
`fortiget-client/dist` exists.

## Deploy

From `infra/`, bootstrap the account and region once, then deploy:

```sh
npx cdk bootstrap
npx cdk deploy
```

The `WebsiteUrl` and `ApiUrl` outputs provide the deployed endpoints. The
classifier's `BedrockModelId` parameter defaults to `amazon.nova-micro-v1:0`;
the selected model must be available and enabled in the deployment region.
Override it at deployment with:

```sh
npx cdk deploy --parameters <stack-name>:BedrockModelId=<model-id>
```

The site bucket is deleted with the stack. Both data buckets and both DynamoDB
tables are retained; `cdk destroy` does not remove them, so clean them up
separately if they are no longer needed.

## Cost and security notes

The stack uses on-demand DynamoDB billing and CloudFront's `PriceClass_100`,
but AWS Free Tier eligibility is not guaranteed. File storage, CloudFront
traffic, API/Lambda usage, and especially Bedrock model invocations can incur
charges. The classifier schedule is disabled by default; when enabled, unchanged
inputs skip ranking calls and tasks with one candidate do not invoke Bedrock.
Review current regional pricing and configure AWS Budgets before production
use.

Both data buckets are private, encrypted at rest, and enforce TLS. Lambda
permissions are scoped to the resources and actions each handler needs. The
classifier can delete only objects under `candidates/`; the API can scan only
`TaskCatalog` and has no access to configs, solution references, or Bedrock.

## GitHub Actions verification

`../.github/workflows/verify.yml` runs client tests with coverage, client build
and lint, infrastructure build and coverage tests, backup-fetch coverage, and
CDK synthesis on pull requests and pushes. It uses read-only repository
permissions and does not require AWS credentials or deploy.

## GitHub Actions deployment

`../.github/workflows/deploy.yml` builds and tests the client and
infrastructure, then deploys on pushes to `main` or a manual workflow run.
Configure these repository settings:

- Variable `AWS_REGION`: the AWS deployment region.
- Secret `AWS_DEPLOY_ROLE_ARN`: the ARN of an AWS role trusted by GitHub's OIDC
  provider for `repo:TZIKADA/fortiget:ref:refs/heads/main`.

Run manual deployments from the `main` branch so the role trust condition
matches.

The role must be allowed to assume the CDK bootstrap deployment and asset
publishing roles. Bootstrap the target account and region once before the
first workflow deployment, using an administrator credential:

```sh
npx cdk bootstrap aws://ACCOUNT_ID/REGION
```

The workflow uses short-lived OIDC credentials; it does not require long-lived
AWS access keys in GitHub.
