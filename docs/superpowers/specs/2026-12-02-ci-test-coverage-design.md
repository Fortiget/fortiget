# CI Test Coverage Design

## Intent

Run repository verification automatically before changes are merged, and make
the current coverage claims reflect the maintained executable source rather
than only the infrastructure package.

## Goals

- Keep deployment isolated from pull request verification.
- Run verification on pull requests and pushes.
- Preserve the infrastructure package's 100% statement, branch, function, and
  line coverage threshold.
- Run the existing backup-fetch tests in CI and collect/enforce coverage for
  the backup-fetch implementation.
- Add focused React client behavior tests and enforce coverage for the client
  application modules.
- Continue building and linting the client, building infrastructure, and
  validating the CDK template.

## Non-goals

- Change production deployment behavior or fix missing AWS deployment
  configuration.
- Claim runtime coverage for generated bundles, assets, styles, configuration
  files, or inline Lambda handler strings.
- Add end-to-end browser tests or external-service integration tests.

## Approaches

1. **Run existing checks in CI only.** Smallest change, but leaves client
   behavior untested and provides no script coverage measurement.
2. **Add coverage-focused checks for each maintained source area (chosen).**
   Introduce focused client tests and source coverage checks for the client and
   backup-fetch script; run those alongside the existing infrastructure
   coverage and build/lint checks. This best matches the request to cover the
   code and keeps infrastructure deployment separate.

## Design

Add a dedicated verification workflow triggered by pull requests and pushes.
It installs dependencies from the existing lockfiles, runs client build/lint
and client tests with coverage, runs the infrastructure build and its
100%-threshold Jest suite, runs the backup-fetch tests with coverage, and
synthesizes the CDK template. The deploy workflow remains responsible for
production deployment only.

Add a client test runner and minimal focused tests for the rendered app and
its interactive behavior. Configure source coverage to exclude non-executable
files and enforce 100% statements, branches, functions, and lines for the
maintained application modules and backup-fetch implementation; add tests for
uncovered behavior as needed. Keep the existing workflow-definition tests
consistent with the deployment workflow, and add verification-workflow
assertions if they fit the existing test structure.

## Constraints and builder calls

- Reuse Node 22 and the existing npm lockfiles and package layout.
- CI must not request AWS credentials or deploy.
- Coverage applies to maintained executable source only; tests, generated
  output, styles, static assets, and configuration are excluded.
- The builder chooses the smallest compatible client test/coverage tooling and
  keeps dependency changes limited to the required package.
