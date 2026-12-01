# Fortiget AWS infrastructure

This CDK app contains deployment infrastructure for the existing client:

- A private S3 bucket for the built client.
- CloudFront with Origin Access Control and HTTPS.
- A bucket deployment that publishes `fortiget-client/dist`.

The client source stays in `fortiget-client`. The backup scripts remain in
`scripts`; this stack does not create an API, Lambda backend, database, or users.

## Requirements

- Node.js 22 or later
- AWS credentials configured for the CDK CLI

## Build and validate

From the repository root:

```sh
cd fortiget-client
npm install
npm run build

cd ../infra
npm install
npm run build
npm test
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

Open the `WebsiteUrl` output after deployment. CloudFront can take a few
minutes to finish its first deployment.

`npx cdk destroy` removes the stack and the deployed client files. AWS resources
can incur charges while deployed.
