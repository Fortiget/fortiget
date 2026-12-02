# CI Test Coverage Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Automatically verify all maintained executable source on pull requests and pushes, with enforced coverage for client, backup-fetch, and infrastructure code.

**Architecture:** Keep `deploy.yml` as the production deployment workflow and add a separate verification workflow with no AWS credentials or deploy step. Use Vitest with V8 coverage for the React client, c8 to collect coverage from the existing Node test subprocesses for the backup-fetch script, and preserve the infrastructure Jest coverage gate.

**Tech Stack:** GitHub Actions, Node.js 22, npm, React/Vite, Vitest, React Testing Library, jsdom, c8, Jest, Node test runner, TypeScript.

**Spec:** `docs/superpowers/specs/2026-12-02-ci-test-coverage-design.md`

## Global Constraints

- CI must not request AWS credentials or deploy.
- Coverage applies to maintained executable source only; tests, generated output, styles, static assets, and configuration are excluded.
- Reuse Node 22 and the existing npm lockfiles and package layout.
- The infrastructure package's 100% statement, branch, function, and line coverage threshold remains enforced.
- Keep dependency changes limited to the required packages.

## Review Focus

- Client initial render and counter interaction: test the rendered app and clicking the counter in `App.test.jsx`.
- Client bootstrap mounts into the existing root element: test the `main.jsx` entry point with a `#root`.
- Invalid or empty backup CLI/config input: test missing option values, malformed config, and no selected devices in `fetch-backups.test.ts`.
- Backup response edge cases: test unsuccessful HTTP responses, absent cookies, and cleanup/error reporting for incomplete output in `fetch-backups.test.ts`.
- CI cannot deploy or require AWS configuration: assert verification triggers and steps in `deploy-workflow.test.ts`, and forbid AWS credential/deploy steps.

---

### Task 1: Add React client behavior tests and coverage

**Files:**
- Commit the approved design and plan documents in this task.
- Modify: `docs/superpowers/specs/2026-12-02-ci-test-coverage-design.md`
- Modify: `docs/superpowers/plans/2026-12-02-ci-test-coverage.md`
- Modify: `fortiget-client/package.json`
- Modify: `fortiget-client/package-lock.json`
- Modify: `fortiget-client/vite.config.js`
- Modify: `fortiget-client/eslint.config.js`
- Create: `fortiget-client/src/App.test.jsx`
- Create: `fortiget-client/src/main.test.jsx`

**Interfaces:**
- Produces: `npm run test:coverage` in `fortiget-client`, running Vitest in jsdom and enforcing 100% statements, branches, functions, and lines for `src/App.jsx` and `src/main.jsx`.
- Uses: Existing React 19 and Vite configuration.

- [x] **Step 1: Add the client test dependencies and npm script**

From `fortiget-client/`, install `vitest`, `@vitest/coverage-v8`, `@testing-library/react`, and `jsdom` as development dependencies. Add `test:coverage` as `vitest run --coverage`.

- [x] **Step 2: Write focused client behavior tests**

In `App.test.jsx`, assert that the “Get started” heading and counter initially render, then click the counter and assert that it increments from 0 to 1.

In `main.test.jsx`, create a `#root`, import `main.jsx`, and assert that the app mounts in that root.

- [x] **Step 3: Run the client tests to verify they characterize current behavior**

Run: `npx vitest run`

Expected: Vitest discovers both tests and they pass against the current app behavior; source coverage thresholds are not enforced yet.

- [x] **Step 4: Configure jsdom and coverage in `vite.config.js`**

Set the test environment to jsdom; collect coverage from `src/App.jsx` and `src/main.jsx`; enforce 100% statements, branches, functions, and lines. Exclude test files and non-executable assets.

- [x] **Step 5: Run client coverage, build, and lint**

Run: `npm run test:coverage && npm run build && npm run lint`

Expected: tests pass and both source modules report 100% coverage in all four metrics; build and lint pass.

- [x] **Step 6: Commit**

```bash
git add fortiget-client/package.json fortiget-client/package-lock.json fortiget-client/vite.config.js fortiget-client/src/App.test.jsx fortiget-client/src/main.test.jsx
git add docs/superpowers/specs/2026-12-02-ci-test-coverage-design.md docs/superpowers/plans/2026-12-02-ci-test-coverage.md
git commit -m "test: add client behavior coverage"
```

### Task 2: Run and enforce backup-fetch source coverage

**Files:**
- Modify: `docs/superpowers/plans/2026-12-02-ci-test-coverage.md`
- Modify: `infra/package.json`
- Modify: `infra/package-lock.json`
- Modify: `scripts/fetch-backups.ts`
- Modify: `scripts/test/fetch-backups.test.ts`
- Create: `scripts/package.json`
- Modify: `infra/README.md`

**Interfaces:**
- Produces: `npm run test:backups:coverage` from `infra/`, invoking the Node test suite under c8 and enforcing 100% statements, branches, functions, and lines for `../scripts/fetch-backups.ts`.
- Exposes: `mergeConfig(defaults, custom)`, `errorMessage(error)`, `assertRequestSucceeded(response, operation)`, and `runCliIfInvoked(argvPath, filename, args)` for focused edge-case tests; CLI startup remains limited to direct script execution.
- Uses: Existing `tsx` dependency, Node test runner, and test execution with `infra/` as the working directory. `scripts/package.json` declares the script package as ESM so c8 measures source branches rather than TSX-generated CommonJS interop branches.

- [x] **Step 1: Add c8 and the backup coverage script**

Install `c8` as an infrastructure development dependency. Add `test:backups:coverage` that runs the Node test suite under c8, includes only `../scripts/fetch-backups.ts`, and checks all four coverage metrics at 100%.

- [x] **Step 2: Run baseline backup coverage to identify uncovered source paths**

Run from `infra/`: `npm run test:backups:coverage`

Expected: the existing five tests pass, while c8 fails the 100% threshold and reports uncovered statements, branches, or functions in `scripts/fetch-backups.ts`.

- [x] **Step 3: Add tests for uncovered CLI, config, and device-selection behavior**

In `fetch-backups.test.ts`, add tests for a missing option value, an unknown option, invalid JSON/config field types, a missing target file, and no selected devices. Assert nonzero exit status and the corresponding actionable error message.

Add direct unit tests for `mergeConfig` with incomplete defaults and `errorMessage` with a non-`Error` value; these defensive paths cannot be reached through ordinary CLI inputs.

- [x] **Step 4: Add tests for response, protocol, and output error paths**

Add focused tests for an HTTP error from the backup endpoint, a successful login without a session cookie, an unsupported URL protocol, and an incomplete output write that verifies cleanup and nonzero status. Keep all HTTP interactions on the test's local server. Add tests for any remaining paths reported by c8.

- [x] **Step 5: Run backup coverage and close any remaining uncovered branches**

Run from `infra/`: `npm run test:backups:coverage`

Expected: all backup tests pass and c8 reports 100% statements, branches, functions, and lines for `scripts/fetch-backups.ts`. Add focused tests for any remaining reported uncovered source paths; do not lower thresholds.

- [x] **Step 6: Document local verification commands**

Update the `infra/README.md` build and validation section to include client coverage and `npm run test:backups:coverage` from `infra/`, while retaining infrastructure coverage and CDK synthesis instructions.

- [x] **Step 7: Run both test suites and commit**

Run from `infra/`: `npm run build && npm run test:coverage && npm run test:backups:coverage`

Expected: TypeScript build passes, the infrastructure suite retains its 100% gate, and backup coverage passes at 100%.

```bash
git add docs/superpowers/plans/2026-12-02-ci-test-coverage.md infra/package.json infra/package-lock.json scripts/fetch-backups.ts scripts/package.json scripts/test/fetch-backups.test.ts infra/README.md
git commit -m "test: enforce backup fetch coverage"
```

### Task 3: Automate repository verification in GitHub Actions

**Files:**
- Modify: `docs/superpowers/plans/2026-12-02-ci-test-coverage.md`
- Create: `.github/workflows/verify.yml`
- Modify: `infra/test/deploy-workflow.test.ts`
- Modify: `infra/README.md`

**Interfaces:**
- Consumes: `npm run test:coverage` from `fortiget-client/`; `npm run build`, `npm run test:coverage`, and `npm run test:backups:coverage` from `infra/`.
- Produces: A separate `verify` job triggered on pull requests and pushes, with read-only repository permissions and no AWS credentials or deployment.

- [x] **Step 1: Add workflow assertions before adding the workflow**

In `deploy-workflow.test.ts`, parse `.github/workflows/verify.yml` and add tests asserting pull-request and push triggers, read-only `contents` permission, the expected client and infrastructure verification commands, and absence of AWS credential and CDK deploy steps.

- [x] **Step 2: Run workflow tests to confirm the new assertions fail**

Run from `infra/`: `npm test -- --runInBand`

Expected: existing deployment workflow tests pass; new verification workflow assertions fail because `verify.yml` does not yet exist.

- [x] **Step 3: Create the verification workflow**

Create `.github/workflows/verify.yml` with `pull_request` and `push` triggers, Node 22, npm caching for both lockfiles, client install/build/lint/coverage steps, infrastructure install/build/Jest coverage/backup coverage/CDK synth steps, and only `contents: read` permissions. Do not copy deployment credentials or `cdk deploy` into this workflow.

- [x] **Step 4: Run workflow and repository checks**

Run from `infra/`: `npm test -- --runInBand && npm run build && npm run test:coverage && npm run test:backups:coverage`

Run from `fortiget-client/`: `npm run test:coverage && npm run build && npm run lint`

Run from `infra/` after the client build: `npx cdk synth`

Expected: workflow assertions pass; all source coverage thresholds, builds, and lint pass.

- [x] **Step 5: Review the final diff and commit**

Confirm `deploy.yml` still deploys only on `main` or manual dispatch and `verify.yml` contains no deployment/credential steps.

```bash
git add docs/superpowers/plans/2026-12-02-ci-test-coverage.md .github/workflows/verify.yml infra/test/deploy-workflow.test.ts infra/README.md
git commit -m "ci: verify source coverage on pull requests"
```
