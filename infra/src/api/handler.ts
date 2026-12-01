import { randomUUID } from 'node:crypto';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  PutCommand,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyStructuredResultV2,
} from 'aws-lambda';

export interface ItemsApiEvent {
  requestContext: { http: { method: string } };
  rawPath: string;
  body?: string | null;
  pathParameters?: Record<string, string | undefined> | null;
}

export interface Item {
  id: string;
  text: string;
  createdAt: string;
}

export interface ItemStore {
  list(): Promise<Item[]>;
  create(item: Item): Promise<void>;
  delete(id: string): Promise<void>;
}

function jsonResponse(
  statusCode: number,
  body: unknown,
): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body),
  };
}

export function createItemsHandler(
  store: ItemStore,
): (event: ItemsApiEvent) => Promise<APIGatewayProxyStructuredResultV2> {
  return async (event) => {
    const method = event.requestContext.http.method;

    if (method === 'GET' && event.rawPath === '/api/items') {
      return jsonResponse(200, await store.list());
    }

    if (method === 'POST' && event.rawPath === '/api/items') {
      let body: unknown;
      try {
        body = JSON.parse(event.body ?? '');
      } catch {
        return jsonResponse(400, { message: 'Request body must be valid JSON.' });
      }

      if (
        typeof body !== 'object'
        || body === null
        || !('text' in body)
        || typeof body.text !== 'string'
        || body.text.trim().length === 0
      ) {
        return jsonResponse(400, { message: 'Item text is required.' });
      }

      const item: Item = {
        id: randomUUID(),
        text: body.text.trim(),
        createdAt: new Date().toISOString(),
      };
      await store.create(item);
      return jsonResponse(201, item);
    }

    if (method === 'DELETE' && event.rawPath.startsWith('/api/items/')) {
      const id = event.pathParameters?.id;
      if (!id) return jsonResponse(400, { message: 'Item id is required.' });

      await store.delete(id);
      return { statusCode: 204 };
    }

    return jsonResponse(404, { message: 'Not found.' });
  };
}

const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({}));

function createDynamoItemStore(tableName: string): ItemStore {
  return {
    async list() {
      const result = await dynamo.send(new ScanCommand({ TableName: tableName }));
      return (result.Items ?? []).map((value): Item => {
        const { id, text, createdAt } = value;
        if (
          typeof id !== 'string'
          || typeof text !== 'string'
          || typeof createdAt !== 'string'
        ) {
          throw new Error('DynamoDB returned an item with an invalid shape.');
        }
        return { id, text, createdAt };
      });
    },
    async create(item) {
      await dynamo.send(new PutCommand({ TableName: tableName, Item: item }));
    },
    async delete(id) {
      await dynamo.send(new DeleteCommand({ TableName: tableName, Key: { id } }));
    },
  };
}

export async function handler(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyStructuredResultV2> {
  const tableName = process.env.TABLE_NAME;
  if (!tableName) throw new Error('TABLE_NAME environment variable is required.');

  return createItemsHandler(createDynamoItemStore(tableName))(event);
}
