import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';

const workflow = parse(
  readFileSync(resolve(__dirname, '../../.github/workflows/deploy.yml'), 'utf8'),
);

describe('GitHub Actions deployment workflow', () => {
  const deployJob = workflow.jobs.deploy;
  const steps = deployJob.steps;

  test('runs on main pushes and manual dispatches', () => {
    expect(workflow.on.push.branches).toContain('main');
    expect(workflow.on.workflow_dispatch).toBeDefined();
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
      ['infra', 'npm test'],
      ['infra', 'npx cdk synth'],
      ['infra', 'npx cdk deploy --require-approval never'],
    ]);

    const credentialsIndex = steps.findIndex(
      (step: { uses?: string }) =>
        step.uses?.startsWith('aws-actions/configure-aws-credentials@'),
    );
    const deployIndex = steps.findIndex(
      (step: { run?: string }) =>
        step.run === 'npx cdk deploy --require-approval never',
    );
    expect(credentialsIndex).toBeGreaterThan(0);
    expect(credentialsIndex).toBeLessThan(deployIndex);
  });
});
