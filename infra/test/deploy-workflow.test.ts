import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';

const workflow = parse(
  readFileSync(resolve(__dirname, '../../.github/workflows/deploy.yml'), 'utf8'),
);
const readVerificationWorkflow = () =>
  parse(
    readFileSync(
      resolve(__dirname, '../../.github/workflows/verify.yml'),
      'utf8',
    ),
  );
const infraPackage = JSON.parse(
  readFileSync(resolve(__dirname, '../package.json'), 'utf8'),
);
const jestConfig = require('../jest.config.js');

describe('GitHub Actions deployment workflow', () => {
  const deployJob = workflow.jobs.deploy;
  const steps = deployJob.steps;

  test('runs tests with source coverage collection and enforced thresholds', () => {
    expect(infraPackage.scripts['test:coverage']).toBe('jest --coverage');
    expect(jestConfig.collectCoverageFrom).toContain('lib/**/*.ts');
    expect(jestConfig.coverageThreshold.global).toEqual({
      branches: 100,
      functions: 100,
      lines: 100,
      statements: 100,
    });
  });

  describe('GitHub Actions verification workflow', () => {
    test('runs on pull requests and pushes with read-only permissions', () => {
      const verifyWorkflow = readVerificationWorkflow();

      expect(verifyWorkflow.on.pull_request).toBeDefined();
      expect(verifyWorkflow.on.push).toBeDefined();
      expect(verifyWorkflow.permissions).toEqual({ contents: 'read' });
    });

    test('uses Node 22 and caches both dependency lockfiles', () => {
      const verifyWorkflow = readVerificationWorkflow();
      const steps = verifyWorkflow.jobs.verify.steps;
      const setupNodeStep = steps.find(
        (step: { uses?: string }) => step.uses === 'actions/setup-node@v4',
      );

      expect(setupNodeStep?.with).toMatchObject({
        'node-version': 22,
        cache: 'npm',
      });
      expect(setupNodeStep?.with['cache-dependency-path'].trim()).toBe(
        'fortiget-client/package-lock.json\ninfra/package-lock.json',
      );
    });

    test('runs client and infrastructure verification commands', () => {
      const steps = readVerificationWorkflow().jobs.verify.steps;
      const commands = steps
        .filter((step: { run?: string }) => step.run)
        .map((step: { run: string; 'working-directory': string }) => [
          step['working-directory'],
          step.run,
        ]);

      expect(commands).toEqual([
        ['fortiget-client', 'npm ci'],
        ['fortiget-client', 'npm run test:coverage'],
        ['fortiget-client', 'npm run build'],
        ['fortiget-client', 'npm run lint'],
        ['infra', 'npm ci'],
        ['infra', 'npm run build'],
        ['infra', 'npm run test:coverage'],
        ['infra', 'npm run test:backups:coverage'],
        ['infra', 'npx cdk synth'],
      ]);
    });

    test('does not configure AWS credentials or deploy', () => {
      const steps = readVerificationWorkflow().jobs.verify.steps;

      expect(
        steps.some((step: { uses?: string }) =>
          step.uses?.startsWith('aws-actions/configure-aws-credentials@'),
        ),
      ).toBe(false);
      expect(
        steps.some(
          (step: { run?: string }) => step.run?.includes('cdk deploy'),
        ),
      ).toBe(false);
    });
  });

  test('runs on main pushes and manual dispatches', () => {
    expect(workflow.on.push.branches).toContain('main');
    expect(workflow.on.workflow_dispatch).toBeDefined();
  });

  test('uses Node 22 and caches both dependency lockfiles', () => {
    const setupNodeStep = steps.find(
      (step: { uses?: string }) => step.uses === 'actions/setup-node@v4',
    );

    expect(setupNodeStep?.with).toMatchObject({
      'node-version': 22,
      cache: 'npm',
    });
    expect(setupNodeStep?.with['cache-dependency-path'].trim()).toBe(
      'fortiget-client/package-lock.json\ninfra/package-lock.json',
    );
  });

  test('uses GitHub OIDC with read-only repository access', () => {
    expect(deployJob.permissions).toEqual({
      'contents': 'read',
      'id-token': 'write',
    });

    const credentialsStep = steps.find((step: { uses?: string }) =>
      step.uses?.startsWith('aws-actions/configure-aws-credentials@'),
    );
    expect(credentialsStep?.with).toEqual({
      'role-to-assume': '${{ secrets.AWS_DEPLOY_ROLE_ARN }}',
      'aws-region': '${{ vars.AWS_REGION }}',
    });
  });

  test('builds and tests the client and infrastructure before deploying', () => {
    const commands = steps
      .filter((step: { run?: string }) => step.run)
      .map((step: { run: string; 'working-directory': string }) => [
        step['working-directory'],
        step.run,
      ]);

    expect(commands).toEqual([
      ['fortiget-client', 'npm ci'],
      ['fortiget-client', 'npm run build'],
      ['fortiget-client', 'npm run lint'],
      ['infra', 'npm ci'],
      ['infra', 'npm run build'],
      ['infra', 'npm run test:coverage'],
      ['infra', 'npx cdk synth'],
      ['infra', 'npx cdk deploy --require-approval never'],
    ]);

    const synthIndex = steps.findIndex(
      (step: { run?: string }) => step.run === 'npx cdk synth',
    );
    const credentialsIndex = steps.findIndex(
      (step: { uses?: string }) =>
        step.uses?.startsWith('aws-actions/configure-aws-credentials@'),
    );
    const deployIndex = steps.findIndex(
      (step: { run?: string }) =>
        step.run === 'npx cdk deploy --require-approval never',
    );
    expect(deployJob.concurrency).toEqual({
      group: 'deploy-production',
      'cancel-in-progress': false,
    });
    expect(credentialsIndex).toBeGreaterThan(synthIndex);
    expect(credentialsIndex).toBeLessThan(deployIndex);
  });
});
