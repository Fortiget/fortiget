import {
  createConfigDiff,
  decodeTaskDescription,
  parseRankingResponse,
  runClassification,
} from '../lambda/file-classifier/classifier.ts';
import { createAwsAdapters } from '../lambda/file-classifier/aws-adapters.ts';
import type { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';
import type { S3Client } from '@aws-sdk/client-s3';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

function asAwsClient<Client>(client: { send: jest.Mock }): Client {
  return client as unknown as Client;
}

type Task = {
  taskId: string;
  description: string;
  fingerprint: string;
};
type CandidateInfo = { objectKey: string; fingerprint: string };
type CatalogEntry = { taskId: string; description: string };
type SolutionEntry = {
  taskId: string;
  configKey?: string;
  assessment?: string;
  fingerprint?: string;
  status?: string;
};
type Snapshot = {
  tasks: Task[];
  baselineFingerprint: string;
  candidates: CandidateInfo[];
};
type DiffEntry = {
  path: string;
  baseline?: unknown;
  candidate?: unknown;
};
type RankInput = {
  description: string;
  candidates: Array<{ candidateId: string; diff: DiffEntry[] }>;
};
type RankResult = { candidateId: string; assessment: string };
type DependenciesOptions = {
  tasks?: Task[];
  candidates?: CandidateInfo[];
  baselineFingerprint?: string;
  baselineText?: string;
  candidateTexts?: Record<string, string>;
  initialCatalog?: CatalogEntry[];
  initialSolutions?: SolutionEntry[];
  rankResult?: RankResult;
  rankError?: Error;
};
type SdkCommand = {
  constructor: { name: string };
  input: Record<string, unknown>;
};

const task: Task = {
  taskId: 'vlan-task',
  description: 'Configure the required VLAN.',
  fingerprint: 'task-revision-1',
};
const baseline = 'system:\n  hostname: base\n  password: base-secret\n';
const candidateKey = 'candidates/solution-a.yaml';
const candidate = 'system:\n  hostname: target\n  password: candidate-secret\n';

function makeDependencies(options: DependenciesOptions = {}) {
  const {
    tasks = [task],
    candidates = [{ objectKey: candidateKey, fingerprint: 'candidate-revision-1' }],
    baselineFingerprint = 'baseline-revision-1',
    baselineText = baseline,
    candidateTexts = { [candidateKey]: candidate },
    initialCatalog = [],
    initialSolutions = [],
    rankResult = {
      candidateId: 'candidate-1',
      assessment: 'This candidate best meets the task.',
    },
    rankError,
  } = options;
  const catalogRows = new Map<string, CatalogEntry>(
    initialCatalog.map((entry) => [entry.taskId, entry]),
  );
  const solutionRows = new Map<string, SolutionEntry>(
    initialSolutions.map((entry) => [entry.taskId, entry]),
  );
  const deletedCandidates: string[] = [];
  const source = {
    listInputs: jest.fn<Promise<Snapshot>, []>(async () => ({
      tasks,
      baselineFingerprint,
      candidates,
    })),
    readBaseline: jest.fn<Promise<string>, []>(async () => baselineText),
    readCandidate: jest.fn<Promise<string>, [string]>(async (key) => {
      const contents = candidateTexts[key];
      if (contents === undefined) {
        throw new Error(`Missing candidate fixture for ${key}.`);
      }
      return contents;
    }),
    deleteCandidates: jest.fn<Promise<void>, [string[]]>(async (keys) => {
      deletedCandidates.push(...keys);
    }),
  };
  const catalog = {
    list: jest.fn<Promise<CatalogEntry[]>, []>(async () => [
      ...catalogRows.values(),
    ]),
    put: jest.fn<Promise<void>, [CatalogEntry]>(async (entry) => {
      catalogRows.set(entry.taskId, entry);
    }),
    delete: jest.fn<Promise<void>, [string]>(async (taskId) => {
      catalogRows.delete(taskId);
    }),
  };
  const solutions = {
    list: jest.fn<Promise<SolutionEntry[]>, []>(async () => [
      ...solutionRows.values(),
    ]),
    markStale: jest.fn<Promise<void>, [string, string]>(
      async (taskId, fingerprint) => {
        const previous = solutionRows.get(taskId) ?? { taskId };
        solutionRows.set(taskId, {
          ...previous,
          status: 'stale',
          fingerprint,
        });
      },
    ),
    put: jest.fn<Promise<void>, [SolutionEntry]>(async (entry) => {
      solutionRows.set(entry.taskId, entry);
    }),
    delete: jest.fn<Promise<void>, [string]>(async (taskId) => {
      solutionRows.delete(taskId);
    }),
  };
  const rank = jest.fn<Promise<RankResult>, [RankInput]>(async () => {
    if (rankError) {
      throw rankError;
    }
    return rankResult;
  });

  return {
    source,
    catalog,
    solutions,
    rank,
    state: { catalogRows, solutionRows, deletedCandidates },
  };
}

describe('classifier config helpers', () => {
  test('decodes UTF-8 task descriptions and rejects empty or invalid input', () => {
    expect(decodeTaskDescription(Buffer.from('Configure a VLAN.\n'))).toBe(
      'Configure a VLAN.',
    );
    expect(() => decodeTaskDescription(Buffer.from('  \n'))).toThrow(
      'Task description must not be empty.',
    );
    expect(() => decodeTaskDescription(Buffer.from([0xff]))).toThrow();
  });

  test('creates baseline-relative YAML diffs without credential values', () => {
    const diff = createConfigDiff(
      baseline,
      'system:\n  hostname: target\n  password: other-secret\n  timezone: UTC\n',
    );
    const serialized = JSON.stringify(diff);

    expect(serialized).toContain('target');
    expect(serialized).toContain('timezone');
    expect(serialized).not.toContain('base-secret');
    expect(serialized).not.toContain('other-secret');

    const arrayDiff = createConfigDiff(
      'system:\n  interfaces:\n    - name: wan\n      password: first-secret\n',
      'system:\n  interfaces:\n    - name: wan\n      password: second-secret\n      address: 192.0.2.1\n',
    );
    expect(JSON.stringify(arrayDiff)).toContain('192.0.2.1');
    expect(JSON.stringify(arrayDiff)).not.toContain('first-secret');
    expect(JSON.stringify(arrayDiff)).not.toContain('second-secret');
    expect(createConfigDiff(baseline, baseline)).toEqual([]);
    expect(
      createConfigDiff(
        'system:\n  hostname: target\n  timezone: UTC\n',
        'system:\n  hostname: target\n',
      ),
    ).toContainEqual(
      expect.objectContaining({
        path: '/system/timezone',
        candidate: '(absent)',
      }),
    );
  });

  test('rejects malformed or non-object YAML configs', () => {
    expect(() => createConfigDiff('system: [', candidate)).toThrow();
    expect(() => createConfigDiff('null', candidate)).toThrow(
      'Configuration must be a YAML object.',
    );
    expect(() => createConfigDiff('[one, two]', candidate)).toThrow(
      'Configuration must be a YAML object.',
    );
  });

  test('accepts only well-formed ranking JSON that selects a submitted candidate', () => {
    expect(
      parseRankingResponse(
        '{"candidateId":"candidate-1","assessment":"best fit"}',
        ['candidate-1'],
      ),
    ).toEqual({
      candidateId: 'candidate-1',
      assessment: 'best fit',
    });
    expect(() => parseRankingResponse('not JSON', ['candidate-1'])).toThrow();
    expect(
      () =>
        parseRankingResponse(
          '{"candidateId":"candidate-unknown","assessment":"best fit"}',
          ['candidate-1'],
        ),
    ).toThrow('Bedrock selected a candidate ID that was not submitted.');
    expect(
      () =>
        parseRankingResponse(
          '{"candidateId":"candidate-1","assessment":"  "}',
          ['candidate-1'],
        ),
    ).toThrow('Bedrock returned an invalid ranking assessment.');
  });
});

describe('runClassification', () => {
  test('rejects an invalid manifest and duplicate task or candidate identifiers', async () => {
    const invalidManifest = makeDependencies({ baselineFingerprint: '' });
    await expect(runClassification(invalidManifest)).rejects.toThrow(
      'Classifier input manifest is invalid.',
    );

    const duplicateTask = makeDependencies({
      tasks: [task, { ...task }],
    });
    await expect(runClassification(duplicateTask)).rejects.toThrow(
      'Task manifest contains duplicate task ID',
    );

    const duplicateCandidate = makeDependencies({
      candidates: [
        { objectKey: candidateKey, fingerprint: 'one' },
        { objectKey: candidateKey, fingerprint: 'two' },
      ],
    });
    await expect(runClassification(duplicateCandidate)).rejects.toThrow(
      'Candidate manifest contains duplicate object key',
    );

    const invalidCandidate = makeDependencies({
      candidates: [
        { objectKey: 'outside/solution.yaml', fingerprint: 'one' },
      ],
    });
    await expect(runClassification(invalidCandidate)).rejects.toThrow(
      'Candidate manifest contains an invalid candidate.',
    );
  });

  test('writes the only candidate without invoking Bedrock', async () => {
    const deps = makeDependencies();

    await runClassification(deps);

    expect(deps.rank).not.toHaveBeenCalled();
    expect(deps.state.solutionRows.get(task.taskId)).toMatchObject({
      taskId: task.taskId,
      configKey: candidateKey,
      status: 'ready',
    });
    expect(deps.source.deleteCandidates).toHaveBeenCalledWith([]);
  });

  test('ranks multiple candidates using redacted baseline-relative diffs', async () => {
    const secondKey = 'candidates/solution-b.yaml';
    const deps = makeDependencies({
      candidates: [
        { objectKey: candidateKey, fingerprint: 'candidate-a' },
        { objectKey: secondKey, fingerprint: 'candidate-b' },
      ],
      candidateTexts: {
        [candidateKey]: candidate,
        [secondKey]: 'system:\n  hostname: alternate\n  password: second-secret\n',
      },
    });

    await runClassification(deps);

    expect(deps.rank).toHaveBeenCalledTimes(1);
    const rankingInput = deps.rank.mock.calls[0]?.[0];
    expect(rankingInput?.description).toBe(task.description);
    expect(rankingInput?.candidates.map(({ candidateId }) => candidateId)).toEqual([
      'candidate-1',
      'candidate-2',
    ]);
    expect(JSON.stringify(rankingInput?.candidates)).not.toContain(
      'candidate-secret',
    );
    expect(deps.state.solutionRows.get(task.taskId)).toMatchObject({
      configKey: candidateKey,
      assessment: 'This candidate best meets the task.',
      status: 'ready',
    });
  });

  describe('classifier AWS adapters', () => {
    const env = {
      FILES_BUCKET_NAME: 'files-bucket',
      TASKS_BUCKET_NAME: 'tasks-bucket',
      TASK_CATALOG_TABLE_NAME: 'task-catalog',
      SOLUTIONS_TABLE_NAME: 'solutions',
      BEDROCK_MODEL_ID: 'amazon.nova-micro-v1:0',
    };

    test('requires all bucket, table, and model settings', () => {
      expect(() => createAwsAdapters({ env: {} })).toThrow(
        'Missing required environment variable FILES_BUCKET_NAME.',
      );
    });

    test('uses Lambda environment and default AWS clients when not injected', () => {
      const previousEnv = process.env;
      process.env = { ...previousEnv, ...env };
      try {
        expect(createAwsAdapters()).toHaveProperty('source');
      } finally {
        process.env = previousEnv;
      }
    });

    test('rejects truncated S3 listings without a continuation token', async () => {
      const s3Client = {
        send: jest.fn<Promise<Record<string, unknown>>, [SdkCommand]>(
          async () => ({ IsTruncated: true }),
        ),
      };
      const adapters = createAwsAdapters({
        env,
        s3Client: asAwsClient<S3Client>(s3Client),
      });

      await expect(adapters.source.listInputs()).rejects.toThrow(
        'S3 returned a truncated object list without a continuation token.',
      );
    });

    test('lists and decodes task objects, fingerprints config metadata, and paginates', async () => {
      const calls: SdkCommand[] = [];
      const s3Client = {
        send: jest.fn<Promise<Record<string, unknown>>, [SdkCommand]>(async (command) => {
          calls.push(command);
          const { Bucket, ContinuationToken } = command.input;
          if (command.constructor.name === 'HeadObjectCommand') {
            return { ETag: '"baseline-v1"', ContentLength: 10 };
          }
          if (command.constructor.name === 'ListObjectsV2Command') {
            if (Bucket === 'tasks-bucket') {
              return ContinuationToken
                ? { Contents: [{ Key: 'task-folder/' }, {}] }
                : {
                    Contents: [
                      { Key: 'vlan-task', ETag: '"task-v1"', Size: 20 },
                    ],
                    IsTruncated: true,
                    NextContinuationToken: 'next-task-page',
                  };
            }
            return {
              Contents: [
                { Key: 'candidates/folder/' },
                {},
                {
                  Key: 'candidates/solution-a.yaml',
                  ETag: '"candidate-v1"',
                  Size: 40,
                },
              ],
            };
          }
          if (command.constructor.name === 'GetObjectCommand') {
            return {
              Body: {
                transformToByteArray: async () => Buffer.from(
                  'Configure the required VLAN.',
                ),
              },
            };
          }
          throw new Error(`Unexpected S3 command: ${command.constructor.name}`);
        }),
      };
      const adapters = createAwsAdapters({
        env,
        s3Client: asAwsClient<S3Client>(s3Client),
      });

      const inputs = await adapters.source.listInputs();

      expect(inputs.tasks).toEqual([
        {
          taskId: 'vlan-task',
          description: 'Configure the required VLAN.',
          fingerprint: expect.any(String),
        },
      ]);
      expect(inputs.baselineFingerprint).toEqual(expect.any(String));
      expect(inputs.candidates).toEqual([
        {
          objectKey: 'candidates/solution-a.yaml',
          fingerprint: expect.any(String),
        },
      ]);
      expect(
        calls.some(
          ({ input }) => input.ContinuationToken === 'next-task-page',
        ),
      ).toBe(true);
    });

    test('rejects objects without fingerprint metadata', async () => {
      const s3Client = {
        send: jest.fn<Promise<Record<string, unknown>>, [SdkCommand]>(
          async (command) => {
            if (command.constructor.name === 'ListObjectsV2Command') {
              return command.input.Bucket === 'tasks-bucket'
                ? { Contents: [] }
                : { Contents: [{ Key: 'candidates/missing-etag.yaml', Size: 4 }] };
            }
            return { ETag: '"baseline-v1"', ContentLength: 10 };
          },
        ),
      };
      const adapters = createAwsAdapters({
        env,
        s3Client: asAwsClient<S3Client>(s3Client),
      });

      await expect(adapters.source.listInputs()).rejects.toThrow(
        'S3 object is missing fingerprint metadata.',
      );
    });

    test('reads and deletes only requested config objects', async () => {
      const s3Client = {
        send: jest.fn<Promise<Record<string, unknown>>, [SdkCommand]>(async (command) => {
          if (command.constructor.name === 'GetObjectCommand') {
            return {
              Body: {
                transformToByteArray: async () => Buffer.from(candidate),
              },
            };
          }
          return {};
        }),
      };
      const adapters = createAwsAdapters({
        env,
        s3Client: asAwsClient<S3Client>(s3Client),
      });

      await expect(adapters.source.readBaseline()).resolves.toBe(candidate);
      await expect(
        adapters.source.readCandidate(candidateKey),
      ).resolves.toBe(candidate);
      await adapters.source.deleteCandidates([
        candidateKey,
        'candidates/solution-b.yaml',
      ]);

      expect(
        s3Client.send.mock.calls
          .map(([command]) => command.constructor.name)
          .filter((name) => name === 'DeleteObjectCommand'),
      ).toHaveLength(2);
      await expect(adapters.source.readCandidate('outside/file.yaml')).rejects.toThrow(
        'Candidate key is outside the candidates/ prefix.',
      );
      await expect(
        adapters.source.deleteCandidates(['outside/file.yaml']),
      ).rejects.toThrow('Candidate key is outside the candidates/ prefix.');
    });

    test('paginates table scans and writes only the intended task and solution records', async () => {
      const calls: SdkCommand[] = [];
      let solutionScans = 0;
      const dynamoClient = {
        send: jest.fn<Promise<Record<string, unknown>>, [SdkCommand]>(async (command) => {
          calls.push(command);
          if (command.constructor.name === 'ScanCommand') {
            if (command.input.TableName === 'task-catalog') {
              return command.input.ExclusiveStartKey
                ? {
                    Items: [
                      { taskId: 'second', description: 'Second task' },
                    ],
                  }
                : {
                  Items: [{ taskId: 'first', description: 'First task' }],
                  LastEvaluatedKey: { taskId: 'first' },
                };
            }
            if (solutionScans > 0) {
              return {};
            }
            solutionScans += 1;
            return {
              Items: [
                {
                  taskId: 'first',
                  configKey: candidateKey,
                  assessment: 'best fit',
                  fingerprint: 'fingerprint-v1',
                  status: 'ready',
                },
              ],
            };
          }
          return {};
        }),
      };
      const adapters = createAwsAdapters({
        env,
        dynamoClient: asAwsClient<DynamoDBDocumentClient>(dynamoClient),
      });

      await expect(adapters.catalog.list()).resolves.toEqual([
        { taskId: 'first', description: 'First task' },
        { taskId: 'second', description: 'Second task' },
      ]);
      await expect(adapters.solutions.list()).resolves.toEqual([
        {
          taskId: 'first',
          configKey: candidateKey,
          assessment: 'best fit',
          fingerprint: 'fingerprint-v1',
          status: 'ready',
        },
      ]);
      await expect(adapters.solutions.list()).resolves.toEqual([]);
      await adapters.catalog.put({ taskId: 'next', description: 'Next task' });
      await adapters.catalog.delete('removed');
      await adapters.solutions.markStale('first', 'fingerprint-new');
      await adapters.solutions.put({
        taskId: 'first',
        configKey: candidateKey,
        assessment: 'best fit',
        fingerprint: 'fingerprint-new',
        status: 'ready',
      });
      await adapters.solutions.delete('removed');

      const putCommands = calls.filter(
        ({ constructor }) => constructor.name === 'PutCommand',
      );
      expect(putCommands[0]?.input).toMatchObject({
        Item: { taskId: 'next', description: 'Next task' },
      });
      expect(putCommands[1]?.input).toMatchObject({
        Item: { configKey: candidateKey },
      });
      expect(
        calls.filter(
          ({ constructor }) => constructor.name === 'ScanCommand',
        ),
      ).toHaveLength(4);
    });

    test('invokes Bedrock with compact IDs and parses its structured result', async () => {
      const bedrockClient = {
        send: jest.fn<Promise<Record<string, unknown>>, [SdkCommand]>(async () => ({
          output: {
            message: {
              content: [
                {
                  text: '{"candidateId":"candidate-1","assessment":"best fit"}',
                },
              ],
            },
          },
        })),
      };
      const adapters = createAwsAdapters({
        env,
        bedrockClient: asAwsClient<BedrockRuntimeClient>(bedrockClient),
      });

      await expect(
        adapters.rank({
          description: 'Configure a VLAN.',
          candidates: [
            {
              candidateId: 'candidate-1',
              diff: [
                {
                  path: '/system/hostname',
                  baseline: '(absent)',
                  candidate: 'target',
                },
              ],
            },
            {
              candidateId: 'candidate-2',
              diff: [
                {
                  path: '/system/hostname',
                  baseline: '(absent)',
                  candidate: 'alternate',
                },
              ],
            },
          ],
        }),
      ).resolves.toEqual({
        candidateId: 'candidate-1',
        assessment: 'best fit',
      });

      const request = bedrockClient.send.mock.calls[0]?.[0];
      expect(request?.input.inferenceConfig).toMatchObject({ maxTokens: 256 });
      expect(JSON.stringify(request?.input.messages)).not.toContain('candidates/');
      expect(JSON.stringify(request?.input.messages)).not.toContain('candidateKey');
    });

    test('fails explicitly when Bedrock returns no text', async () => {
      const bedrockClient = {
        send: jest.fn<Promise<Record<string, unknown>>, [SdkCommand]>(async () => ({
          output: { message: { content: [{ image: {} }] } },
        })),
      };
      const adapters = createAwsAdapters({
        env,
        bedrockClient: asAwsClient<BedrockRuntimeClient>(bedrockClient),
      });

      await expect(
        adapters.rank({
          description: 'Configure a VLAN.',
          candidates: [{ candidateId: 'candidate-1', diff: [] }],
        }),
      ).rejects.toThrow('Bedrock returned no ranking response text.');
    });
  });

  test('retains a ready result when its input fingerprint is unchanged', async () => {
    const deps = makeDependencies();
    await runClassification(deps);
    deps.rank.mockClear();
    deps.source.readCandidate.mockClear();

    await runClassification(deps);

    expect(deps.rank).not.toHaveBeenCalled();
    expect(deps.source.readCandidate).not.toHaveBeenCalled();
  });

  test('marks changed results stale and skips pruning when ranking fails', async () => {
    const previousSolution = {
      taskId: task.taskId,
      configKey: candidateKey,
      assessment: 'previous result',
      fingerprint: 'old-fingerprint',
      status: 'ready',
    };
    const deps = makeDependencies({
      tasks: [{ ...task, fingerprint: 'task-revision-2' }],
      initialSolutions: [previousSolution],
      candidates: [
        { objectKey: candidateKey, fingerprint: 'candidate-a' },
        { objectKey: 'candidates/solution-b.yaml', fingerprint: 'candidate-b' },
      ],
      candidateTexts: {
        [candidateKey]: candidate,
        'candidates/solution-b.yaml': candidate,
      },
      rankError: new Error('Bedrock unavailable'),
    });

    await expect(runClassification(deps)).rejects.toThrow('Bedrock unavailable');

    expect(deps.state.solutionRows.get(task.taskId)?.status).toBe('stale');
    expect(deps.source.deleteCandidates).not.toHaveBeenCalled();
  });

  test('keeps an existing result stale when Bedrock returns an unknown candidate ID', async () => {
    const previousSolution = {
      taskId: task.taskId,
      configKey: candidateKey,
      fingerprint: 'old-fingerprint',
      status: 'ready',
    };
    const deps = makeDependencies({
      candidates: [
        { objectKey: candidateKey, fingerprint: 'candidate-a' },
        { objectKey: 'candidates/solution-b.yaml', fingerprint: 'candidate-b' },
      ],
      candidateTexts: {
        [candidateKey]: candidate,
        'candidates/solution-b.yaml': candidate,
      },
      initialSolutions: [previousSolution],
      rankResult: {
        candidateId: 'candidate-unknown',
        assessment: 'unknown',
      },
    });

    await expect(runClassification(deps)).rejects.toThrow(
      'Bedrock selected a candidate ID that was not submitted.',
    );

    expect(deps.state.solutionRows.get(task.taskId)?.status).toBe('stale');
    expect(deps.source.deleteCandidates).not.toHaveBeenCalled();
  });

  test('keeps an existing result stale when Bedrock returns an empty assessment', async () => {
    const deps = makeDependencies({
      candidates: [
        { objectKey: candidateKey, fingerprint: 'candidate-a' },
        { objectKey: 'candidates/solution-b.yaml', fingerprint: 'candidate-b' },
      ],
      candidateTexts: {
        [candidateKey]: candidate,
        'candidates/solution-b.yaml': candidate,
      },
      initialSolutions: [
        {
          taskId: task.taskId,
          configKey: candidateKey,
          fingerprint: 'old-fingerprint',
          status: 'ready',
        },
      ],
      rankResult: {
        candidateId: 'candidate-1',
        assessment: '  ',
      },
    });

    await expect(runClassification(deps)).rejects.toThrow(
      'Bedrock returned an invalid ranking assessment.',
    );

    expect(deps.state.solutionRows.get(task.taskId)?.status).toBe('stale');
    expect(deps.source.deleteCandidates).not.toHaveBeenCalled();
  });

  test('does not make table changes when a task description is invalid', async () => {
    const deps = makeDependencies({
      tasks: [{ ...task, description: '' }],
    });

    await expect(runClassification(deps)).rejects.toThrow();

    expect(deps.catalog.put).not.toHaveBeenCalled();
    expect(deps.solutions.markStale).not.toHaveBeenCalled();
    expect(deps.source.deleteCandidates).not.toHaveBeenCalled();
  });

  test('does not make table changes when the baseline is missing', async () => {
    const deps = makeDependencies();
    deps.source.readBaseline.mockRejectedValue(new Error('baseline missing'));

    await expect(runClassification(deps)).rejects.toThrow('baseline missing');

    expect(deps.catalog.put).not.toHaveBeenCalled();
    expect(deps.solutions.markStale).not.toHaveBeenCalled();
    expect(deps.source.deleteCandidates).not.toHaveBeenCalled();
  });

  test('validates changed candidates before any table writes', async () => {
    const deps = makeDependencies({
      candidates: [
        { objectKey: candidateKey, fingerprint: 'candidate-a' },
        { objectKey: 'candidates/bad.yaml', fingerprint: 'candidate-b' },
      ],
      candidateTexts: {
        [candidateKey]: candidate,
        'candidates/bad.yaml': 'system: [',
      },
    });

    await expect(runClassification(deps)).rejects.toThrow();

    expect(deps.catalog.put).not.toHaveBeenCalled();
    expect(deps.solutions.markStale).not.toHaveBeenCalled();
    expect(deps.source.deleteCandidates).not.toHaveBeenCalled();
  });

  test('keeps task metadata and removes its solution when there are no candidates', async () => {
    const existing = {
      taskId: task.taskId,
      description: 'old description',
    };
    const deps = makeDependencies({
      candidates: [],
      initialCatalog: [existing],
      initialSolutions: [
        {
          taskId: task.taskId,
          configKey: candidateKey,
          status: 'ready',
          fingerprint: 'old',
        },
      ],
    });

    await runClassification(deps);

    expect(deps.state.catalogRows.get(task.taskId)).toEqual({
      taskId: task.taskId,
      description: task.description,
    });
    expect(deps.state.solutionRows.has(task.taskId)).toBe(false);
    expect(deps.rank).not.toHaveBeenCalled();
  });

  test('removes deleted tasks and prunes candidates after an empty manifest succeeds', async () => {
    const deps = makeDependencies({
      tasks: [],
      candidates: [{ objectKey: candidateKey, fingerprint: 'candidate-a' }],
      initialCatalog: [task],
      initialSolutions: [
        {
          taskId: task.taskId,
          configKey: candidateKey,
          status: 'ready',
          fingerprint: 'old',
        },
      ],
    });

    await runClassification(deps);

    expect(deps.state.catalogRows.has(task.taskId)).toBe(false);
    expect(deps.state.solutionRows.has(task.taskId)).toBe(false);
    expect(deps.source.deleteCandidates).toHaveBeenCalledWith([candidateKey]);
  });

  test('preserves a candidate selected by multiple tasks while pruning losers', async () => {
    const secondTask = {
      taskId: 'address-task',
      description: 'Configure the address.',
      fingerprint: 'task-revision-2',
    };
    const losingKey = 'candidates/solution-b.yaml';
    const deps = makeDependencies({
      tasks: [task, secondTask],
      candidates: [
        { objectKey: candidateKey, fingerprint: 'candidate-a' },
        { objectKey: losingKey, fingerprint: 'candidate-b' },
      ],
      candidateTexts: {
        [candidateKey]: candidate,
        [losingKey]: candidate,
      },
    });

    await runClassification(deps);

    expect(deps.state.solutionRows.get(task.taskId)?.configKey).toBe(candidateKey);
    expect(deps.state.solutionRows.get(secondTask.taskId)?.configKey).toBe(
      candidateKey,
    );
    expect(deps.source.deleteCandidates).toHaveBeenCalledWith([losingKey]);
  });

  test('does not prune candidates when any solution write fails', async () => {
    const deps = makeDependencies();
    deps.solutions.put.mockRejectedValueOnce(new Error('DynamoDB unavailable'));

    await expect(runClassification(deps)).rejects.toThrow(
      'DynamoDB unavailable',
    );

    expect(deps.source.deleteCandidates).not.toHaveBeenCalled();
  });
});
