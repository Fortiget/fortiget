# Fortiget full-stack CDK app

This project deploys a small serverless full-stack app:

- A private S3 bucket serves the static site through CloudFront.
- CloudFront forwards `/api/*` requests to an API Gateway HTTP API.
- A TypeScript Lambda handles item listing, creation, and deletion.
- DynamoDB stores items with on-demand billing.

There is no sign-in, user table, or separate AWS account user to create.
The website and item API are public, so anyone with the URL can view and change
items. Do not store private data in this sample.

## Requirements

- Node.js 22 or later
- An AWS account and credentials available to the AWS CDK CLI

## Run locally

From this directory:

```sh
npm install
npm run build
npm test
npx cdk synth
```

## Deploy

Bootstrap the account and region once, then deploy:

```sh
npx cdk bootstrap
npx cdk deploy
```

Open the `WebsiteUrl` output to use the app. CloudFront can take a few minutes
to finish its first deployment.

The sample uses disposable resources. `npx cdk destroy` removes the stack,
including the DynamoDB table and website contents. CloudFront and other AWS
resources can incur charges while deployed.
