import * as classifier from '../lambda/file-classifier/index.ts';
import * as catalogApi from '../lambda/catalog-api/index.ts';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

function asDynamoClient(client: { send: jest.Mock }): DynamoDBDocumentClient {
  return client as unknown as DynamoDBDocumentClient;
}

describe('Lambda handlers', () => {
  test('classifier handler reuses injected dependencies across invocations', async () => {
    const rows = new Map();
    const dependencies = {
      source: {
        listInputs: async () => ({
          tasks: [
            {
              taskId: 'vlan-task',
              description: 'Configure a VLAN.',
              fingerprint: 'task-v1',
            },
          ],
          baselineFingerprint: 'baseline-v1',
          candidates: [],
        }),
        readBaseline: async () => 'system:\n  hostname: base\n',
        readCandidate: async () => {
          throw new Error('No candidate should be read.');
        },
        deleteCandidates: async () => {},
      },
      catalog: {
        list: async () => [],
        put: async (item: { taskId: string; description: string }) => {
          rows.set(item.taskId, item);
        },
        delete: async (taskId: string) => {
          rows.delete(taskId);
        },
      },
      solutions: {
        list: async () => [],
        markStale: async () => {},
        put: async () => {},
        delete: async () => {},
      },
      rank: async () => {
        throw new Error('No candidates should be ranked.');
      },
    };
    const getDependencies = jest.fn(async () => dependencies);
    const handler = classifier.createHandler(getDependencies);

    await handler();
    await handler();

    expect(rows.get('vlan-task')).toEqual({
      taskId: 'vlan-task',
      description: 'Configure a VLAN.',
    });
    expect(getDependencies).toHaveBeenCalledTimes(1);
  });

  test('catalog API handler returns the task catalogue response', async () => {
    const handler = catalogApi.createHandler({
      tableName: 'task-catalog',
      dynamoClient: asDynamoClient({
        send: jest.fn(async () => ({ Items: [] })),
      }),
      logger: { error: jest.fn() },
    });

    await expect(
      handler({
        rawPath: '/api/tasks',
        requestContext: { http: { method: 'GET' } },
      }),
    ).resolves.toEqual({
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tasks: [] }),
    });
  });
});
