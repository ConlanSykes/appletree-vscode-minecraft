import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import * as path from 'node:path';

export const appletreeSchemaVersion = 1 as const;
export const defaultRetainedRuns = 200;
export const defaultOutputLimitBytes = 256 * 1024;
export const metadataEvidenceFileLimitBytes = 32 * 1024;
export const metadataEvidenceTotalLimitBytes = 96 * 1024;
export const metadataEvidenceFileLimit = 8;

export type TestResultState =
  | 'passed'
  | 'failed'
  | 'blocked'
  | 'unsupported'
  | 'cancelled'
  | 'error'
  | 'inconclusive'
  | 'awaiting-human-verdict';

export type ResultFreshness = 'current' | 'stale' | 'unknown';

export interface CatalogTest {
  testId: string;
  label: string;
  description?: string;
}

export interface CatalogProject {
  projectId: string;
  name: string;
  workspaceId: string;
  workspaceName: string;
  profileSchemaVersion: 1;
  profileSha256: string;
  sourceRevision: string | null;
  tests: CatalogTest[];
}

export interface CatalogProjectInput extends Omit<CatalogProject, 'tests'> {
  tests: readonly CatalogTest[];
}

export interface CatalogError {
  workspaceId: string;
  workspaceName: string;
  state: 'invalid' | 'unsupported' | 'error';
  message: string;
}

export interface TestCatalog {
  schemaVersion: 1;
  generatedAt: string;
  projects: CatalogProject[];
  errors: CatalogError[];
}

export interface TestEvidenceRecord {
  kind: 'output' | 'log' | 'screenshot' | 'capture' | 'other';
  relativePath: string;
  mediaType: string;
  sha256: string;
  byteLength: number;
  truncated: boolean;
}

export interface TestEvidencePayload {
  name: string;
  kind: TestEvidenceRecord['kind'];
  mediaType: string;
  content: string;
}

export class EvidenceBudgetError extends Error {}

export function validateTestEvidencePayloads(
  attachments: readonly TestEvidencePayload[]
): void {
  if (attachments.length > metadataEvidenceFileLimit) {
    throw new EvidenceBudgetError('At most eight bounded metadata attachments are allowed.');
  }
  const names = new Set(['result.json', 'output.log']);
  let attachmentBytes = 0;
  for (const attachment of attachments) {
    assertStorageSegment(attachment.name, 'evidence name');
    if (names.has(attachment.name)) {
      throw new EvidenceBudgetError(`Duplicate or reserved evidence name: ${attachment.name}`);
    }
    names.add(attachment.name);
    const size = Buffer.byteLength(attachment.content, 'utf8');
    attachmentBytes += size;
    if (
      size > metadataEvidenceFileLimitBytes ||
      attachmentBytes > metadataEvidenceTotalLimitBytes
    ) {
      throw new EvidenceBudgetError('Test metadata evidence exceeds its declared byte limit.');
    }
  }
}

export interface TestMetricRecord {
  id: string;
  label: string;
  value: number;
  unit: string;
  trend: 'higher-is-better' | 'lower-is-better' | 'neutral';
}

export interface TestResultEnvelope {
  schemaVersion: 1;
  runId: string;
  projectId: string;
  workspaceId: string;
  testId: string;
  state: TestResultState;
  startedAt: string;
  finishedAt: string;
  durationMillis: number;
  sourceRevision: string | null;
  sourceVersion?: string | null;
  profileSha256: string;
  exitCode: number | null;
  signal: string | null;
  message: string | null;
  evidence: TestEvidenceRecord[];
  metrics?: TestMetricRecord[];
}

export type TestResultDraft = Omit<TestResultEnvelope, 'evidence'>;

export type TestHistoryRun =
  | {
      valid: true;
      freshness: ResultFreshness;
      result: TestResultEnvelope;
    }
  | {
      valid: false;
      relativePath: string;
      error: string;
    };

export interface TestHistoryExport {
  schemaVersion: 1;
  generatedAt: string;
  catalog: TestCatalog | null;
  catalogError: string | null;
  runs: TestHistoryRun[];
}

export type SchemaValidator<T> = (value: unknown) => T;

export interface TestStoreValidators {
  catalog: SchemaValidator<TestCatalog>;
  result: SchemaValidator<TestResultEnvelope>;
  history: SchemaValidator<TestHistoryExport>;
}

export interface TestHistoryFilter {
  projectId?: string;
  workspaceId?: string;
  testId?: string;
}

export function sha256Bytes(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function workspaceIdForUri(uri: string): string {
  return sha256Bytes(uri);
}

export function createTestRunId(
  now: Date = new Date(),
  uniqueId: string = randomUUID()
): string {
  const timestamp = now.toISOString().replace(/[-:.]/gu, '');
  return `${timestamp}-${uniqueId}`;
}

export function createTestCatalog(
  inputs: readonly CatalogProjectInput[],
  now: Date = new Date(),
  errors: readonly CatalogError[] = []
): TestCatalog {
  const instances = new Set<string>();
  const projects = inputs.map((input) => {
    const instanceKey = `${input.projectId}\0${input.workspaceId}`;
    if (instances.has(instanceKey)) {
      throw new Error(
        `duplicate project instance: ${input.projectId}/${input.workspaceId}`
      );
    }
    instances.add(instanceKey);
    const testIds = new Set<string>();
    const tests = input.tests.map((test) => {
      if (testIds.has(test.testId)) {
        throw new Error(
          `duplicate test id in ${input.projectId}: ${test.testId}`
        );
      }
      testIds.add(test.testId);
      return { ...test };
    });
    tests.sort((left, right) => left.testId.localeCompare(right.testId));
    return { ...input, tests };
  });
  projects.sort((left, right) =>
    `${left.projectId}\0${left.workspaceId}`.localeCompare(
      `${right.projectId}\0${right.workspaceId}`
    )
  );
  return {
    schemaVersion: appletreeSchemaVersion,
    generatedAt: now.toISOString(),
    projects,
    errors: [...errors].sort((left, right) =>
      left.workspaceId.localeCompare(right.workspaceId)
    ),
  };
}

export function classifyResultFreshness(
  result: TestResultEnvelope,
  catalog: TestCatalog | null
): ResultFreshness {
  if (!catalog) {
    return 'unknown';
  }
  const project = catalog.projects.find(
    (candidate) =>
      candidate.projectId === result.projectId &&
      candidate.workspaceId === result.workspaceId
  );
  if (!project || project.profileSha256 !== result.profileSha256) {
    return 'stale';
  }
  if (project.sourceRevision === null || result.sourceRevision === null) {
    return 'unknown';
  }
  return project.sourceRevision === result.sourceRevision ? 'current' : 'stale';
}

export class CentralTestStore {
  private readonly catalogPath: string;
  private readonly runsPath: string;
  private catalogTail: Promise<void> = Promise.resolve();
  private pruneTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly rootPath: string,
    private readonly validators: TestStoreValidators,
    private retainedRuns: number = defaultRetainedRuns,
    private readonly outputLimitBytes: number = defaultOutputLimitBytes
  ) {
    assertPositiveInteger(retainedRuns, 'retainedRuns');
    if (!Number.isSafeInteger(outputLimitBytes) || outputLimitBytes < 1) {
      throw new Error('outputLimitBytes must be a positive integer.');
    }
    this.catalogPath = path.join(rootPath, 'catalog.json');
    this.runsPath = path.join(rootPath, 'runs');
  }

  async initialize(): Promise<void> {
    await mkdir(this.runsPath, { recursive: true });
    await removeTemporaryEntries(this.rootPath);
  }

  async setRetainedRuns(retainedRuns: number): Promise<void> {
    assertPositiveInteger(retainedRuns, 'retainedRuns');
    this.retainedRuns = retainedRuns;
    await this.enqueuePrune();
  }

  async replaceCatalog(catalog: TestCatalog): Promise<void> {
    const validated = this.validators.catalog(catalog);
    const next = this.catalogTail.then(async () => {
      await mkdir(this.rootPath, { recursive: true });
      await writeJsonAtomically(this.catalogPath, validated);
    });
    this.catalogTail = next.catch(() => undefined);
    await next;
  }

  async readCatalog(): Promise<TestCatalog | null> {
    try {
      return this.validators.catalog(await readJson(this.catalogPath));
    } catch (error) {
      if (isNotFound(error)) {
        return null;
      }
      throw new Error(`catalog is invalid: ${messageOf(error)}`);
    }
  }

  async recordResult(
    draft: TestResultDraft,
    output: string = '',
    outputWasTruncated: boolean = false,
    attachments: readonly TestEvidencePayload[] = []
  ): Promise<TestResultEnvelope> {
    assertStorageSegment(draft.projectId, 'projectId');
    assertStorageSegment(draft.workspaceId, 'workspaceId');
    assertStorageSegment(draft.testId, 'testId');
    assertStorageSegment(draft.runId, 'runId');
    validateTestEvidencePayloads(attachments);

    const parent = path.join(
      this.runsPath,
      draft.projectId,
      draft.workspaceId,
      draft.testId
    );
    const runDirectory = path.join(parent, draft.runId);
    const temporaryDirectory = path.join(
      parent,
      `.${draft.runId}.${randomUUID()}.tmp`
    );
    await mkdir(parent, { recursive: true });
    try {
      await stat(runDirectory);
      throw new Error(`test run already exists: ${draft.runId}`);
    } catch (error) {
      if (!isNotFound(error)) {
        throw error;
      }
    }
    await mkdir(temporaryDirectory);

    try {
      const evidence: TestEvidenceRecord[] = [];
      const outputBytes = boundedTail(
        Buffer.from(output, 'utf8'),
        this.outputLimitBytes
      );
      if (outputBytes.value.byteLength > 0) {
        const outputName = 'output.log';
        await writeFile(
          path.join(temporaryDirectory, outputName),
          outputBytes.value,
          { flag: 'wx' }
        );
        evidence.push({
          kind: 'output',
          relativePath: outputName,
          mediaType: 'text/plain; charset=utf-8',
          sha256: sha256Bytes(outputBytes.value),
          byteLength: outputBytes.value.byteLength,
          truncated: outputWasTruncated || outputBytes.truncated,
        });
      }
      for (const attachment of attachments) {
        const bytes = Buffer.from(attachment.content, 'utf8');
        await writeFile(
          path.join(temporaryDirectory, attachment.name),
          bytes,
          { flag: 'wx' }
        );
        evidence.push({
          kind: attachment.kind,
          relativePath: attachment.name,
          mediaType: attachment.mediaType,
          sha256: sha256Bytes(bytes),
          byteLength: bytes.byteLength,
          truncated: false,
        });
      }
      const result = this.validators.result({ ...draft, evidence });
      await writeFile(
        path.join(temporaryDirectory, 'result.json'),
        encodeJson(result),
        { flag: 'wx' }
      );
      try {
        await rename(temporaryDirectory, runDirectory);
      } catch (error) {
        if (isAlreadyExists(error) || isDirectoryNotEmpty(error)) {
          throw new Error(`test run already exists: ${draft.runId}`);
        }
        throw error;
      }
      await this.enqueuePrune();
      return result;
    } catch (error) {
      await rm(temporaryDirectory, { recursive: true, force: true });
      throw error;
    }
  }

  async readEvidence(
    result: TestResultEnvelope,
    relativePath: string
  ): Promise<{ record: TestEvidenceRecord; bytes: Uint8Array }> {
    const validated = this.validators.result(result);
    for (const [label, value] of Object.entries({
      projectId: validated.projectId,
      workspaceId: validated.workspaceId,
      testId: validated.testId,
      runId: validated.runId,
    })) {
      assertStorageSegment(value, label);
    }
    if (
      path.isAbsolute(relativePath) ||
      relativePath.split(/[/\\]/u).some((part) => !part || part === '.' || part === '..')
    ) {
      throw new Error('Evidence must be a declared run-relative file.');
    }
    const runsRoot = await realpath(this.runsPath);
    const runDirectory = await realpath(path.join(
      this.runsPath, validated.projectId, validated.workspaceId,
      validated.testId, validated.runId
    ));
    if (!runDirectory.startsWith(`${runsRoot}${path.sep}`)) {
      throw new Error('Evidence run resolves outside the owned history store.');
    }
    const stored = this.validators.result(
      JSON.parse(await readFile(path.join(runDirectory, 'result.json'), 'utf8'))
    );
    if (
      stored.runId !== validated.runId ||
      stored.projectId !== validated.projectId ||
      stored.workspaceId !== validated.workspaceId ||
      stored.testId !== validated.testId ||
      stored.profileSha256 !== validated.profileSha256
    ) {
      throw new Error('Stored evidence identity does not match the selected run.');
    }
    const record = stored.evidence.find((entry) => entry.relativePath === relativePath);
    if (!record) {
      throw new Error('The selected file is not declared by this run.');
    }
    const evidencePath = await realpath(path.join(runDirectory, relativePath));
    if (!evidencePath.startsWith(`${runDirectory}${path.sep}`)) {
      throw new Error('Evidence resolves outside its owning run.');
    }
    const info = await stat(evidencePath);
    if (
      !info.isFile() ||
      info.size !== record.byteLength ||
      info.size > Math.max(this.outputLimitBytes, 32768)
    ) {
      throw new Error('Evidence size or type does not match its bounded record.');
    }
    const bytes = await readFile(evidencePath);
    if (bytes.byteLength !== record.byteLength || sha256Bytes(bytes) !== record.sha256) {
      throw new Error('Evidence content hash does not match its immutable record.');
    }
    return { record, bytes };
  }

  async queryHistory(
    filter: TestHistoryFilter = {}
  ): Promise<TestHistoryExport> {
    let catalog: TestCatalog | null = null;
    let catalogError: string | null = null;
    try {
      catalog = await this.readCatalog();
    } catch (error) {
      catalogError = messageOf(error);
    }

    const runs: TestHistoryRun[] = [];
    for (const resultPath of await findResultFiles(this.runsPath)) {
      try {
        const result = this.validators.result(await readJson(resultPath));
        assertResultPathIdentity(this.runsPath, resultPath, result);
        if (!matchesFilter(result, filter)) {
          continue;
        }
        await verifyEvidence(path.dirname(resultPath), result.evidence);
        runs.push({
          valid: true,
          freshness: classifyResultFreshness(result, catalog),
          result,
        });
      } catch (error) {
        runs.push({
          valid: false,
          relativePath: path.relative(this.rootPath, resultPath),
          error: messageOf(error),
        });
      }
    }
    runs.sort(compareHistoryRuns);
    return this.validators.history({
      schemaVersion: appletreeSchemaVersion,
      generatedAt: new Date().toISOString(),
      catalog,
      catalogError,
      runs,
    });
  }

  async exportHistory(
    destination: string,
    filter: TestHistoryFilter = {}
  ): Promise<TestHistoryExport> {
    const history = await this.queryHistory(filter);
    await writeJsonAtomically(destination, history);
    return history;
  }

  private async pruneRuns(): Promise<void> {
    const resultPaths = await findResultFiles(this.runsPath);
    const dated = await Promise.all(
      resultPaths.map(async (resultPath) => {
        try {
          const value = (await readJson(resultPath)) as {
            finishedAt?: unknown;
          };
          const parsed =
            typeof value.finishedAt === 'string'
              ? Date.parse(value.finishedAt)
              : Number.NaN;
          return {
            resultPath,
            timestamp: Number.isFinite(parsed)
              ? parsed
              : (await stat(resultPath)).mtimeMs,
          };
        } catch {
          return {
            resultPath,
            timestamp: (await stat(resultPath)).mtimeMs,
          };
        }
      })
    );
    dated.sort((left, right) => right.timestamp - left.timestamp);
    await Promise.all(
      dated
        .slice(this.retainedRuns)
        .map(({ resultPath }) =>
          rm(path.dirname(resultPath), { recursive: true, force: true })
        )
    );
  }

  private enqueuePrune(): Promise<void> {
    const next = this.pruneTail.then(() => this.pruneRuns());
    this.pruneTail = next.catch(() => undefined);
    return next;
  }
}

function boundedTail(
  value: Buffer,
  maximumBytes: number
): { value: Buffer; truncated: boolean } {
  if (value.byteLength <= maximumBytes) {
    return { value, truncated: false };
  }
  let start = value.byteLength - maximumBytes;
  while (start < value.byteLength && (value[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return {
    value: value.subarray(start),
    truncated: true,
  };
}

async function verifyEvidence(
  runDirectory: string,
  evidence: readonly TestEvidenceRecord[]
): Promise<void> {
  const resolvedRunDirectory = path.resolve(runDirectory);
  for (const item of evidence) {
    const evidencePath = path.resolve(runDirectory, item.relativePath);
    const relative = path.relative(resolvedRunDirectory, evidencePath);
    if (
      relative === '' ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      throw new Error(`evidence path escapes its run: ${item.relativePath}`);
    }
    const bytes = await readFile(evidencePath);
    if (bytes.byteLength !== item.byteLength) {
      throw new Error(`evidence length mismatch: ${item.relativePath}`);
    }
    if (sha256Bytes(bytes) !== item.sha256) {
      throw new Error(`evidence hash mismatch: ${item.relativePath}`);
    }
  }
}

function assertResultPathIdentity(
  runsPath: string,
  resultPath: string,
  result: TestResultEnvelope
): void {
  const segments = path.relative(runsPath, resultPath).split(path.sep);
  const expected = [
    result.projectId,
    result.workspaceId,
    result.testId,
    result.runId,
    'result.json',
  ];
  if (
    segments.length !== expected.length ||
    segments.some((segment, index) => segment !== expected[index])
  ) {
    throw new Error(
      `result identity does not match storage path: ${segments.join('/')}`
    );
  }
}

async function findResultFiles(directory: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isNotFound(error)) {
      return [];
    }
    throw error;
  }
  const files: string[] = [];
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await findResultFiles(entryPath)));
    } else if (entry.isFile() && entry.name === 'result.json') {
      files.push(entryPath);
    }
  }
  return files;
}

async function removeTemporaryEntries(directory: string): Promise<void> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isNotFound(error)) {
      return;
    }
    throw error;
  }
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.name.endsWith('.tmp')) {
      await rm(entryPath, { recursive: true, force: true });
    } else if (entry.isDirectory()) {
      await removeTemporaryEntries(entryPath);
    }
  }
}

function matchesFilter(
  result: TestResultEnvelope,
  filter: TestHistoryFilter
): boolean {
  return (
    (filter.projectId === undefined || result.projectId === filter.projectId) &&
    (filter.workspaceId === undefined ||
      result.workspaceId === filter.workspaceId) &&
    (filter.testId === undefined || result.testId === filter.testId)
  );
}

function compareHistoryRuns(
  left: TestHistoryRun,
  right: TestHistoryRun
): number {
  if (!left.valid) {
    return right.valid
      ? 1
      : left.relativePath.localeCompare(right.relativePath);
  }
  if (!right.valid) {
    return -1;
  }
  return right.result.finishedAt.localeCompare(left.result.finishedAt);
}

function assertStorageSegment(value: string, name: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value)) {
    throw new Error(`${name} is not safe for central storage: ${value}`);
  }
}

async function readJson(filePath: string): Promise<unknown> {
  return JSON.parse(await readFile(filePath, 'utf8')) as unknown;
}

async function writeJsonAtomically(
  destination: string,
  value: unknown
): Promise<void> {
  await mkdir(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, encodeJson(value), { flag: 'wx' });
    try {
      try {
        await rename(temporary, destination);
      } catch (replacementError) {
        throw new Error(
          `unable to replace ${destination}: ${messageOf(replacementError)}`
        );
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'ENOTEMPTY') {
        throw error;
      }
      await rm(destination, { force: true });
      await rename(temporary, destination);
    }
  } finally {
    await rm(temporary, { force: true });
  }
}

function encodeJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function isAlreadyExists(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'EEXIST';
}

function isDirectoryNotEmpty(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOTEMPTY';
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer.`);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
