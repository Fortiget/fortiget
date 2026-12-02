const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient } = require('@aws-sdk/lib-dynamodb');
import type { DynamoDBDocumentClient as DocumentClient } from '@aws-sdk/lib-dynamodb';
import * as catalogApi from '../lambda/catalog-api/index.ts';

type ScanInput = {
  constructor: { name: string };
  input: Record<string, unknown>;
};

function asDynamoClient(client: { send: jest.Mock }): DocumentClient {
  return client as unknown as DocumentClient;
}

const request = (rawPath = '/api/tasks', method = 'GET') => ({
  rawPath,
  requestContext: { http: { method } },
});

describe('task catalogue API', () => {
  test('returns only task metadata from every page in stable task ID order', async () => {
    const calls: ScanInput[] = [];
    const dynamoClient = {
      send: jest.fn(async (command: ScanInput) => {
        calls.push(command);
        return command.input.ExclusiveStartKey
          ? {
              Items: [
                {
                  taskId: 'vlan-task',
                  description: 'Configure a VLAN.',
                  configKey: 'private/config.yaml',
                  assessment: 'private assessment',
                },
              ],
            }
          : {
              Items: [
                {
                  taskId: 'aaa-task',
                  description: 'Configure a router.',
                  configKey: 'private/other.yaml',
                  status: 'ready',
                },
              ],
              LastEvaluatedKey: { taskId: 'aaa-task' },
            };
      }),
    };
    const handler = catalogApi.createHandler({
      dynamoClient: asDynamoClient(dynamoClient),
      tableName: 'task-catalog',
      logger: { error: jest.fn() },
    });

    await expect(handler(request())).resolves.toEqual({
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tasks: [
          { taskId: 'aaa-task', description: 'Configure a router.' },
          { taskId: 'vlan-task', description: 'Configure a VLAN.' },
        ],
      }),
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.input).toEqual({ TableName: 'task-catalog' });
    expect(calls[1]?.input).toEqual({
      TableName: 'task-catalog',
      ExclusiveStartKey: { taskId: 'aaa-task' },
    });
    expect(calls.every(({ constructor }) => constructor.name === 'ScanCommand')).toBe(
      true,
    );
  });

  test('returns not found for unsupported routes and method not allowed for other methods', async () => {
    const dynamoClient = { send: jest.fn(async () => ({})) };
    const handler = catalogApi.createHandler({
      dynamoClient: asDynamoClient(dynamoClient),
      tableName: 'task-catalog',
    });

    await expect(handler(request('/files'))).resolves.toMatchObject({
      statusCode: 404,
      body: JSON.stringify({ error: 'not_found' }),
    });
    await expect(handler(request('/tasks'))).resolves.toMatchObject({
      statusCode: 404,
      body: JSON.stringify({ error: 'not_found' }),
    });
    await expect(handler(undefined)).resolves.toMatchObject({
      statusCode: 404,
      body: JSON.stringify({ error: 'not_found' }),
    });
    await expect(handler(request('/api/tasks', 'POST'))).resolves.toMatchObject({
      statusCode: 405,
      body: JSON.stringify({ error: 'method_not_allowed' }),
    });
    await expect(
      handler({
        requestContext: { http: { path: '/api/tasks', method: 'GET' } },
      }),
    ).resolves.toMatchObject({
      statusCode: 200,
      body: JSON.stringify({ tasks: [] }),
    });
    expect(dynamoClient.send).toHaveBeenCalledTimes(1);
  });

  test('requires the catalogue table name from Lambda environment', () => {
    const previousTableName = process.env.TASK_CATALOG_TABLE_NAME;
    delete process.env.TASK_CATALOG_TABLE_NAME;
    try {
      expect(() => catalogApi.createHandler()).toThrow(
        'Missing required environment variable TASK_CATALOG_TABLE_NAME.',
      );
    } finally {
      if (previousTableName === undefined) {
        delete process.env.TASK_CATALOG_TABLE_NAME;
      } else {
        process.env.TASK_CATALOG_TABLE_NAME = previousTableName;
      }
    }
  });

  test('initializes the exported Lambda handler with runtime AWS clients', async () => {
    const previousTableName = process.env.TASK_CATALOG_TABLE_NAME;
    process.env.TASK_CATALOG_TABLE_NAME = 'task-catalog';
    const documentClient = DynamoDBDocumentClient.from(
      new DynamoDBClient({ region: 'us-east-1' }),
    );
    const send = jest
      .spyOn(documentClient, 'send')
      .mockResolvedValue({ Items: [] } as never);
    const from = jest
      .spyOn(DynamoDBDocumentClient, 'from')
      .mockReturnValue(documentClient);

    try {
      await expect(catalogApi.handler(request())).resolves.toMatchObject({
        statusCode: 200,
        body: JSON.stringify({ tasks: [] }),
      });
      expect(from).toHaveBeenCalledTimes(1);
    } finally {
      send.mockRestore();
      from.mockRestore();
      if (previousTableName === undefined) {
        delete process.env.TASK_CATALOG_TABLE_NAME;
      } else {
        process.env.TASK_CATALOG_TABLE_NAME = previousTableName;
      }
    }
  });

  test('logs table failures and returns a generic response without leaking details', async () => {
    const logger = { error: jest.fn() };
    const dynamoClient = {
      send: jest.fn(async () => {
        throw new Error('sensitive table or account detail');
      }),
    };
    const handler = catalogApi.createHandler({
      dynamoClient: asDynamoClient(dynamoClient),
      tableName: 'task-catalog',
      logger,
    });

    await expect(handler(request())).resolves.toEqual({
      statusCode: 500,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ error: 'internal_error' }),
    });
    expect(logger.error).toHaveBeenCalled();
    expect(JSON.stringify(await handler(request()))).not.toContain(
      'sensitive table or account detail',
    );
  });
});
