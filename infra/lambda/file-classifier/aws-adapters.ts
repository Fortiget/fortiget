import { createHash } from 'node:crypto';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  S3Client,
  type ListObjectsV2CommandOutput,
} from '@aws-sdk/client-s3';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  PutCommand,
  ScanCommand,
  type ScanCommandOutput,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  BedrockRuntimeClient,
  ConverseCommand,
} from '@aws-sdk/client-bedrock-runtime';
import {
  decodeTaskDescription,
  decodeUtf8,
  parseRankingResponse,
  type CandidateDefinition,
  type CatalogRecord,
  type ClassifierInputManifest,
  type ClassifierSource,
  type RankInput,
  type RankingResult,
  type SolutionRecord,
  type SolutionStore,
  type TaskCatalog,
  type TaskDefinition,
} from './classifier';

interface AdapterOptions {
  env?: NodeJS.ProcessEnv;
  s3Client?: S3Client;
  dynamoClient?: DynamoDBDocumentClient;
  bedrockClient?: BedrockRuntimeClient;
}

interface AwsAdapters {
  source: ClassifierSource;
  catalog: TaskCatalog;
  solutions: SolutionStore;
  rank(input: RankInput): Promise<RankingResult>;
}

type ListedObject = NonNullable<
  ListObjectsV2CommandOutput['Contents']
>[number];

function requiredEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (typeof value !== 'string' || !value) {
    throw new Error(`Missing required environment variable ${name}.`);
  }
  return value;
}

function objectFingerprint(
  etag: string | undefined,
  size: number | undefined,
): string {
  if (typeof etag !== 'string' || !Number.isFinite(size)) {
    throw new Error('S3 object is missing fingerprint metadata.');
  }
  return createHash('sha256')
    .update(JSON.stringify({ etag, size }))
    .digest('hex');
}

async function listObjects(
  s3: S3Client,
  bucket: string,
  prefix?: string,
): Promise<ListedObject[]> {
  const objects: ListedObject[] = [];
  let continuationToken: string | undefined;
  do {
    const response = await s3.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        ...(prefix ? { Prefix: prefix } : {}),
        ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
      }),
    );
    objects.push(...(response.Contents ?? []));
    if (response.IsTruncated && !response.NextContinuationToken) {
      throw new Error('S3 returned a truncated object list without a continuation token.');
    }
    continuationToken = response.IsTruncated
      ? response.NextContinuationToken
      : undefined;
  } while (continuationToken);
  return objects;
}

async function scanAll<T>(
  dynamo: DynamoDBDocumentClient,
  tableName: string,
  mapItem: (item: Record<string, unknown>) => T,
): Promise<T[]> {
  const items: T[] = [];
  let exclusiveStartKey: ScanCommandOutput['LastEvaluatedKey'];
  do {
    const response = await dynamo.send(
      new ScanCommand({
        TableName: tableName,
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      }),
    );
    items.push(...(response.Items ?? []).map(mapItem));
    exclusiveStartKey = response.LastEvaluatedKey;
  } while (exclusiveStartKey);
  return items;
}

function catalogRecord(item: Record<string, unknown>): CatalogRecord {
  return {
    taskId: item.taskId as string,
    description: item.description as string,
  };
}

function solutionRecord(item: Record<string, unknown>): SolutionRecord {
  return {
    taskId: item.taskId as string,
    configKey: item.configKey as string | undefined,
    assessment: item.assessment as string | undefined,
    fingerprint: item.fingerprint as string | undefined,
    status: item.status as string | undefined,
  };
}

async function readObjectBytes(
  s3: S3Client,
  bucket: string,
  key: string,
): Promise<Uint8Array> {
  const response = await s3.send(
    new GetObjectCommand({ Bucket: bucket, Key: key }),
  );
  return response.Body!.transformToByteArray();
}

export function createAwsAdapters({
  env = process.env,
  s3Client,
  dynamoClient,
  bedrockClient,
}: AdapterOptions = {}): AwsAdapters {
  const filesBucket = requiredEnv(env, 'FILES_BUCKET_NAME');
  const tasksBucket = requiredEnv(env, 'TASKS_BUCKET_NAME');
  const taskCatalogTable = requiredEnv(env, 'TASK_CATALOG_TABLE_NAME');
  const solutionsTable = requiredEnv(env, 'SOLUTIONS_TABLE_NAME');
  const modelId = requiredEnv(env, 'BEDROCK_MODEL_ID');
  const s3 = s3Client ?? new S3Client({ maxAttempts: 3 });
  const dynamo =
    dynamoClient ??
    DynamoDBDocumentClient.from(new DynamoDBClient({ maxAttempts: 3 }));
  const bedrock = bedrockClient ?? new BedrockRuntimeClient({ maxAttempts: 2 });

  const source: ClassifierSource = {
    async listInputs(): Promise<ClassifierInputManifest> {
      const taskObjects = await listObjects(s3, tasksBucket);
      const tasks: TaskDefinition[] = [];
      for (const object of taskObjects) {
        if (!object.Key || object.Key.endsWith('/')) {
          continue;
        }
        const bytes = await readObjectBytes(s3, tasksBucket, object.Key);
        tasks.push({
          taskId: object.Key,
          description: decodeTaskDescription(bytes),
          fingerprint: objectFingerprint(object.ETag, object.Size),
        });
      }

      const baseline = await s3.send(
        new HeadObjectCommand({
          Bucket: filesBucket,
          Key: 'baseline/default.yaml',
        }),
      );
      const candidateObjects = await listObjects(
        s3,
        filesBucket,
        'candidates/',
      );
      const candidates: CandidateDefinition[] = [];
      for (const object of candidateObjects) {
        if (!object.Key || object.Key.endsWith('/')) {
          continue;
        }
        candidates.push({
          objectKey: object.Key,
          fingerprint: objectFingerprint(object.ETag, object.Size),
        });
      }

      return {
        tasks,
        baselineFingerprint: objectFingerprint(
          baseline.ETag,
          baseline.ContentLength,
        ),
        candidates,
      };
    },

    readBaseline(): Promise<string> {
      return readObjectText(s3, filesBucket, 'baseline/default.yaml');
    },

    async readCandidate(objectKey: string): Promise<string> {
      if (!objectKey.startsWith('candidates/') || objectKey === 'candidates/') {
        throw new Error('Candidate key is outside the candidates/ prefix.');
      }
      return readObjectText(s3, filesBucket, objectKey);
    },

    async deleteCandidates(objectKeys: string[]): Promise<void> {
      for (const objectKey of objectKeys) {
        if (!objectKey.startsWith('candidates/') || objectKey === 'candidates/') {
          throw new Error('Candidate key is outside the candidates/ prefix.');
        }
        await s3.send(
          new DeleteObjectCommand({ Bucket: filesBucket, Key: objectKey }),
        );
      }
    },
  };

  const catalog: TaskCatalog = {
    list: () => scanAll(dynamo, taskCatalogTable, catalogRecord),
    async put(task: CatalogRecord): Promise<void> {
      await dynamo.send(
        new PutCommand({
          TableName: taskCatalogTable,
          Item: {
            taskId: task.taskId,
            description: task.description,
          },
        }),
      );
    },
    async delete(taskId: string): Promise<void> {
      await dynamo.send(
        new DeleteCommand({
          TableName: taskCatalogTable,
          Key: { taskId },
        }),
      );
    },
  };

  const solutions: SolutionStore = {
    list: () => scanAll(dynamo, solutionsTable, solutionRecord),
    async markStale(taskId: string, fingerprint: string): Promise<void> {
      await dynamo.send(
        new UpdateCommand({
          TableName: solutionsTable,
          Key: { taskId },
          UpdateExpression: 'SET #status = :stale, #fingerprint = :fingerprint',
          ExpressionAttributeNames: {
            '#status': 'status',
            '#fingerprint': 'fingerprint',
          },
          ExpressionAttributeValues: {
            ':stale': 'stale',
            ':fingerprint': fingerprint,
          },
        }),
      );
    },
    async put(solution): Promise<void> {
      await dynamo.send(
        new PutCommand({
          TableName: solutionsTable,
          Item: {
            taskId: solution.taskId,
            configKey: solution.configKey,
            assessment: solution.assessment,
            fingerprint: solution.fingerprint,
            status: solution.status,
          },
        }),
      );
    },
    async delete(taskId: string): Promise<void> {
      await dynamo.send(
        new DeleteCommand({
          TableName: solutionsTable,
          Key: { taskId },
        }),
      );
    },
  };

  const rank = async ({
    description,
    candidates,
  }: RankInput): Promise<RankingResult> => {
    const response = await bedrock.send(
      new ConverseCommand({
        modelId,
        system: [
          {
            text:
              'Choose the candidate that best completes the task. Prefer completion with the fewest helpful changes or steps. Penalize missing and unhelpful changes equally. Return only JSON with candidateId and a concise assessment.',
          },
        ],
        messages: [
          {
            role: 'user',
            content: [
              {
                text: JSON.stringify({
                  task: description,
                  candidates: candidates.map(({ candidateId, diff }) => ({
                    candidateId,
                    diff,
                  })),
                }),
              },
            ],
          },
        ],
        inferenceConfig: {
          maxTokens: 256,
          temperature: 0,
        },
      }),
    );
    const text = response.output?.message?.content?.find(
      (part) => typeof part.text === 'string',
    )?.text;
    if (!text) {
      throw new Error('Bedrock returned no ranking response text.');
    }
    return parseRankingResponse(
      text,
      candidates.map(({ candidateId }) => candidateId),
    );
  };

  return { source, catalog, solutions, rank };
}

async function readObjectText(
  s3: S3Client,
  bucket: string,
  key: string,
): Promise<string> {
  const bytes = await readObjectBytes(s3, bucket, key);
  return decodeUtf8(bytes);
}
