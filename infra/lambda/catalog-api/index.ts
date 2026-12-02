import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  ScanCommand,
  type ScanCommandOutput,
} from '@aws-sdk/lib-dynamodb';

interface ApiEvent {
  rawPath?: string;
  requestContext?: {
    http?: {
      method?: string;
      path?: string;
    };
  };
}

interface ApiResponse {
  statusCode: number;
  headers: { 'content-type': string };
  body: string;
}

interface HandlerOptions {
  dynamoClient?: DynamoDBDocumentClient;
  tableName?: string;
  logger?: Pick<Console, 'error'>;
}

function jsonResponse(statusCode: number, body: unknown): ApiResponse {
  return {
    statusCode,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

export function createHandler({
  dynamoClient,
  tableName = process.env.TASK_CATALOG_TABLE_NAME,
  logger = console,
}: HandlerOptions = {}) {
  if (!tableName) {
    throw new Error('Missing required environment variable TASK_CATALOG_TABLE_NAME.');
  }
  const dynamo =
    dynamoClient ??
    DynamoDBDocumentClient.from(new DynamoDBClient({ maxAttempts: 3 }));

  return async (event?: ApiEvent): Promise<ApiResponse> => {
    const path = event?.rawPath ?? event?.requestContext?.http?.path;
    const method = event?.requestContext?.http?.method;
    if (path !== '/api/tasks') {
      return jsonResponse(404, { error: 'not_found' });
    }
    if (method !== 'GET') {
      return jsonResponse(405, { error: 'method_not_allowed' });
    }

    try {
      const items: Record<string, unknown>[] = [];
      let exclusiveStartKey: ScanCommandOutput['LastEvaluatedKey'];
      do {
        const response = await dynamo.send(
          new ScanCommand({
            TableName: tableName,
            ...(exclusiveStartKey
              ? { ExclusiveStartKey: exclusiveStartKey }
              : {}),
          }),
        );
        items.push(...(response.Items ?? []));
        exclusiveStartKey = response.LastEvaluatedKey;
      } while (exclusiveStartKey);

      const tasks = items
        .map(({ taskId, description }) => ({
          taskId: taskId as string,
          description: description as string,
        }))
        .sort((left, right) => left.taskId.localeCompare(right.taskId));
      return jsonResponse(200, { tasks });
    } catch (error) {
      logger.error('Failed to read task catalogue.', error);
      return jsonResponse(500, { error: 'internal_error' });
    }
  };
}

let lambdaHandler: ReturnType<typeof createHandler> | undefined;

export async function handler(event: ApiEvent): Promise<ApiResponse> {
  lambdaHandler ??= createHandler();
  return lambdaHandler(event);
}
