# Fortiget AWS infrastructure

This CDK app defines the AWS deployment foundation for Fortiget. It hosts the
existing `fortiget-client` and provisions a minimal server-side catalog
architecture:

- A private S3 bucket and CloudFront distribution for the client.
- A separate private S3 bucket for configuration files.
- A retained, on-demand DynamoDB catalog with a category index.
- An S3 upload-triggered Lambda boundary for file classification, with
  permission to read uploaded objects, write catalog records, and invoke one
  configured Amazon Bedrock model.
- A read-only HTTP API with `GET /files` and `GET /categories`, restricted by
  CORS to the CloudFront website origin.

The client source remains in `fortiget-client`. The standalone
`infra/scripts/fetch-backups.ts` utility is kept as a reference and is not
connected to or deployed by this stack.

## Current limitations

The classifier and catalog Lambda handlers are explicit placeholders; they do
not yet classify files or return catalog data. The classifier currently raises
an error when an uploaded object triggers it, and the API returns HTTP 501.
Uploads are stored in S3, but the catalog is not populated until the
classification handler is implemented.

VPN connectivity and scheduled FortiGate fetching, user authentication,
payments, and pushing files to remote devices are not included. The catalog
API is currently unauthenticated and read-only; do not put sensitive data in
catalog metadata until the access model is implemented.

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

The site bucket is deleted with the stack. The file bucket and catalog table
are retained to protect uploaded files and metadata; `cdk destroy` does not
remove them, so clean them up separately if they are no longer needed.

## Cost and security notes

The stack uses on-demand DynamoDB billing and CloudFront's `PriceClass_100`,
but AWS Free Tier eligibility is not guaranteed. File storage, CloudFront
traffic, API/Lambda usage, and especially Bedrock model invocations can incur
charges. Review current regional pricing and configure AWS Budgets before
production use.

The file bucket is private and encrypted at rest. Lambda permissions are
scoped to the resources and actions each handler needs. The API has only GET
routes, but has no authentication yet.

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
