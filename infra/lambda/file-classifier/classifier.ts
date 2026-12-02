import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parse as parseYaml } from 'yaml';

const CREDENTIAL_FIELD =
  /(?:password|passwd|secret|token|credential|psk|private[-_]?key|api[-_]?key)/i;

export interface TaskDefinition {
  taskId: string;
  description: string;
  fingerprint: string;
}

export interface CandidateDefinition {
  objectKey: string;
  fingerprint: string;
}

export interface ClassifierInputManifest {
  tasks: TaskDefinition[];
  baselineFingerprint: string;
  candidates: CandidateDefinition[];
}

export interface ConfigDiffEntry {
  path: string;
  baseline: unknown;
  candidate: unknown;
}

export interface CatalogRecord {
  taskId: string;
  description: string;
}

export interface SolutionRecord {
  taskId: string;
  configKey?: string;
  assessment?: string;
  fingerprint?: string;
  status?: string;
}

export interface ReadySolution extends SolutionRecord {
  configKey: string;
  assessment: string;
  fingerprint: string;
  status: 'ready';
}

export interface CandidateDiff {
  candidateId: string;
  objectKey: string;
  diff: ConfigDiffEntry[];
}

export interface RankingResult {
  candidateId: string;
  assessment: string;
}

export interface ClassifierSource {
  listInputs(): Promise<ClassifierInputManifest>;
  readBaseline(): Promise<string>;
  readCandidate(objectKey: string): Promise<string>;
  deleteCandidates(objectKeys: string[]): Promise<void>;
}

export interface TaskCatalog {
  list(): Promise<CatalogRecord[]>;
  put(task: CatalogRecord): Promise<void>;
  delete(taskId: string): Promise<void>;
}

export interface SolutionStore {
  list(): Promise<SolutionRecord[]>;
  markStale(taskId: string, fingerprint: string): Promise<void>;
  put(solution: ReadySolution): Promise<void>;
  delete(taskId: string): Promise<void>;
}

export interface RankInput {
  description: string;
  candidates: Array<Pick<CandidateDiff, 'candidateId' | 'diff'>>;
}

export interface ClassificationDependencies {
  source: ClassifierSource;
  catalog: TaskCatalog;
  solutions: SolutionStore;
  rank(input: RankInput): Promise<RankingResult>;
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

export function decodeTaskDescription(bytes: Uint8Array): string {
  const description = decodeUtf8(bytes).trim();
  if (!description) {
    throw new Error('Task description must not be empty.');
  }
  return description;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseConfig(text: string): Record<string, unknown> {
  const config: unknown = parseYaml(text);
  if (!isRecord(config)) {
    throw new Error('Configuration must be a YAML object.');
  }
  return config;
}

function redactCredentials(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(redactCredentials);
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, nestedValue]) => [
        key,
        CREDENTIAL_FIELD.test(key)
          ? '[REDACTED]'
          : redactCredentials(nestedValue),
      ]),
    );
  }
  return value;
}

function compareValues(
  baseline: unknown,
  candidate: unknown,
  path = '',
): ConfigDiffEntry[] {
  if (isDeepStrictEqual(baseline, candidate)) {
    return [];
  }
  if (
    isRecord(baseline) &&
    isRecord(candidate)
  ) {
    const keys = [...new Set([...Object.keys(baseline), ...Object.keys(candidate)])]
      .sort();
    return keys.flatMap((key) => {
      const childPath = `${path}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`;
      const baselineHasKey = Object.hasOwn(baseline, key);
      const candidateHasKey = Object.hasOwn(candidate, key);
      if (!baselineHasKey || !candidateHasKey) {
        return [
          {
            path: childPath,
            baseline: baselineHasKey ? baseline[key] : '(absent)',
            candidate: candidateHasKey ? candidate[key] : '(absent)',
          },
        ];
      }
      return compareValues(baseline[key], candidate[key], childPath);
    });
  }
  return [
    {
      path,
      baseline,
      candidate,
    },
  ];
}

export function createConfigDiff(
  baselineText: string,
  candidateText: string,
): ConfigDiffEntry[] {
  const baseline = redactCredentials(parseConfig(baselineText));
  const candidate = redactCredentials(parseConfig(candidateText));
  return compareValues(baseline, candidate);
}

export function parseRankingResponse(
  text: string,
  candidateIds: readonly string[],
): RankingResult {
  let response: unknown;
  try {
    response = JSON.parse(text);
  } catch {
    throw new Error('Bedrock returned invalid ranking JSON.');
  }
  if (
    !isRecord(response) ||
    typeof response.candidateId !== 'string' ||
    !candidateIds.includes(response.candidateId)
  ) {
    throw new Error('Bedrock selected a candidate ID that was not submitted.');
  }
  if (typeof response.assessment !== 'string' || !response.assessment.trim()) {
    throw new Error('Bedrock returned an invalid ranking assessment.');
  }
  return {
    candidateId: response.candidateId,
    assessment: response.assessment.trim(),
  };
}

function validateInputs(
  inputs: unknown,
): asserts inputs is ClassifierInputManifest {
  if (
    !isRecord(inputs) ||
    !Array.isArray(inputs.tasks) ||
    !Array.isArray(inputs.candidates) ||
    typeof inputs.baselineFingerprint !== 'string' ||
    !inputs.baselineFingerprint
  ) {
    throw new Error('Classifier input manifest is invalid.');
  }

  const taskIds = new Set<string>();
  for (const task of inputs.tasks as unknown[]) {
    if (
      !isRecord(task) ||
      typeof task.taskId !== 'string' ||
      !task.taskId.trim() ||
      typeof task.description !== 'string' ||
      !task.description.trim() ||
      typeof task.fingerprint !== 'string' ||
      !task.fingerprint
    ) {
      throw new Error('Task manifest contains an invalid task.');
    }
    if (taskIds.has(task.taskId)) {
      throw new Error(`Task manifest contains duplicate task ID "${task.taskId}".`);
    }
    taskIds.add(task.taskId);
  }

  const candidateKeys = new Set<string>();
  for (const candidate of inputs.candidates as unknown[]) {
    if (
      !isRecord(candidate) ||
      typeof candidate.objectKey !== 'string' ||
      !candidate.objectKey.startsWith('candidates/') ||
      candidate.objectKey === 'candidates/' ||
      typeof candidate.fingerprint !== 'string' ||
      !candidate.fingerprint
    ) {
      throw new Error('Candidate manifest contains an invalid candidate.');
    }
    if (candidateKeys.has(candidate.objectKey)) {
      throw new Error(
        `Candidate manifest contains duplicate object key "${candidate.objectKey}".`,
      );
    }
    candidateKeys.add(candidate.objectKey);
  }
}

function fingerprintForTask(
  task: TaskDefinition,
  baselineFingerprint: string,
  candidates: CandidateDefinition[],
): string {
  const contents = JSON.stringify({
    taskFingerprint: task.fingerprint,
    baselineFingerprint,
    candidates: candidates.map(({ objectKey, fingerprint }) => ({
      objectKey,
      fingerprint,
    })),
  });
  return createHash('sha256').update(contents).digest('hex');
}

export async function runClassification({
  source,
  catalog,
  solutions,
  rank,
}: ClassificationDependencies): Promise<void> {
  const inputs = await source.listInputs();
  validateInputs(inputs);
  const tasks = [...inputs.tasks].sort((a, b) => a.taskId.localeCompare(b.taskId));
  const candidates = [...inputs.candidates].sort((a, b) =>
    a.objectKey.localeCompare(b.objectKey),
  );
  const baselineText = await source.readBaseline();
  parseConfig(baselineText);

  const [catalogRows, solutionRows] = await Promise.all([
    catalog.list(),
    solutions.list(),
  ]);
  const catalogByTask = new Map(
    catalogRows.map((entry) => [entry.taskId, entry]),
  );
  const solutionByTask = new Map(
    solutionRows.map((entry) => [entry.taskId, entry]),
  );
  const fingerprints = new Map(
    tasks.map((task) => [
      task.taskId,
      fingerprintForTask(task, inputs.baselineFingerprint, candidates),
    ]),
  );
  const tasksToClassify = tasks.filter((task) => {
    if (candidates.length === 0) {
      return false;
    }
    const existing = solutionByTask.get(task.taskId);
    return (
      existing?.status !== 'ready' ||
      existing.fingerprint !== fingerprints.get(task.taskId)
    );
  });

  const candidateDiffs: CandidateDiff[] = [];
  if (tasksToClassify.length > 0) {
    for (const [index, candidateInfo] of candidates.entries()) {
      const contents = await source.readCandidate(candidateInfo.objectKey);
      candidateDiffs.push({
        candidateId: `candidate-${index + 1}`,
        objectKey: candidateInfo.objectKey,
        diff: createConfigDiff(baselineText, contents),
      });
    }
  }

  const currentTaskIds = new Set(tasks.map(({ taskId }) => taskId));
  for (const taskId of catalogByTask.keys()) {
    if (!currentTaskIds.has(taskId)) {
      await catalog.delete(taskId);
      catalogByTask.delete(taskId);
    }
  }
  for (const taskId of solutionByTask.keys()) {
    if (!currentTaskIds.has(taskId)) {
      await solutions.delete(taskId);
      solutionByTask.delete(taskId);
    }
  }

  const taskIdsToClassify = new Set(
    tasksToClassify.map(({ taskId }) => taskId),
  );
  for (const task of tasks) {
    const existingTask = catalogByTask.get(task.taskId);
    if (
      !existingTask ||
      existingTask.description !== task.description
    ) {
      const taskRecord = {
        taskId: task.taskId,
        description: task.description,
      };
      await catalog.put(taskRecord);
      catalogByTask.set(task.taskId, taskRecord);
    }

    if (candidates.length === 0) {
      if (solutionByTask.has(task.taskId)) {
        await solutions.delete(task.taskId);
        solutionByTask.delete(task.taskId);
      }
      continue;
    }

    if (!taskIdsToClassify.has(task.taskId)) {
      continue;
    }

    const fingerprint = fingerprints.get(task.taskId)!;
    const previousSolution = solutionByTask.get(task.taskId);
    await solutions.markStale(task.taskId, fingerprint);
    solutionByTask.set(task.taskId, {
      ...previousSolution,
      taskId: task.taskId,
      status: 'stale',
      fingerprint,
    });

    let candidateId: string;
    let assessment: string;
    if (candidateDiffs.length === 1) {
      candidateId = candidateDiffs[0]!.candidateId;
      assessment = 'Only candidate available; Bedrock comparison skipped.';
    } else {
      const ranking = await rank({
        description: task.description,
        candidates: candidateDiffs.map(({ candidateId: id, diff }) => ({
          candidateId: id,
          diff,
        })),
      });
      if (
        !ranking ||
        typeof ranking.candidateId !== 'string' ||
        !candidateDiffs.some(
          ({ candidateId: id }) => id === ranking.candidateId,
        )
      ) {
        throw new Error('Bedrock selected a candidate ID that was not submitted.');
      }
      if (typeof ranking.assessment !== 'string' || !ranking.assessment.trim()) {
        throw new Error('Bedrock returned an invalid ranking assessment.');
      }
      candidateId = ranking.candidateId;
      assessment = ranking.assessment.trim();
    }

    const selectedCandidate = candidateDiffs.find(
      ({ candidateId: id }) => id === candidateId,
    )!;
    const solution: ReadySolution = {
      taskId: task.taskId,
      configKey: selectedCandidate.objectKey,
      assessment,
      fingerprint,
      status: 'ready',
    };
    await solutions.put(solution);
    solutionByTask.set(task.taskId, solution);
  }

  const referencedKeys = new Set(
    [...solutionByTask.values()]
      .map(({ configKey }) => configKey)
      .filter((key) => typeof key === 'string'),
  );
  const unreferencedKeys = candidates
    .map(({ objectKey }) => objectKey)
    .filter((objectKey) => !referencedKeys.has(objectKey));
  await source.deleteCandidates(unreferencedKeys);
}

export { decodeUtf8 };
