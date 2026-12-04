import * as assert from 'node:assert';
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020';
import {
  appletreeSchemaVersion,
  CentralTestStore,
  createTestCatalog,
  createTestRunId,
  type SchemaValidator,
  sha256Bytes,
  type TestCatalog,
  type TestHistoryExport,
  type TestResultDraft,
  type TestResultEnvelope,
  workspaceIdForUri,
} from '../test-store';

function loadJson(relativePath: string): object {
  return JSON.parse(
    require('node:fs').readFileSync(
      path.join(__dirname, '../../schemas', relativePath),
      'utf8'
    )
  ) as object;
}

function createValidator<T>(
  schema: object,
  dependencies: readonly object[] = []
): SchemaValidator<T> {
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  for (const dependency of dependencies) {
    ajv.addSchema(dependency);
  }
  const validate = ajv.compile(schema) as ValidateFunction<T>;
  return (value: unknown): T => {
    if (!validate(value)) {
      throw new Error(
        (validate.errors ?? [])
          .map(
            (error) =>
              `${error.instancePath || '/'} ${error.message ?? 'is invalid'}`
          )
          .join('; ')
      );
    }
    return value;
  };
}

const projectSchema = loadJson('minecraft-project.schema.json');
const catalogSchema = loadJson('test-catalog.schema.json');
const resultSchema = loadJson('test-result.schema.json');
const historySchema = loadJson('test-history-export.schema.json');

function validators() {
  return {
    catalog: createValidator<TestCatalog>(catalogSchema),
    result: createValidator<TestResultEnvelope>(resultSchema),
    history: createValidator<TestHistoryExport>(historySchema, [
      catalogSchema,
      resultSchema,
    ]),
  };
}

function result(overrides: Partial<TestResultDraft> = {}): TestResultDraft {
  return {
    schemaVersion: appletreeSchemaVersion,
    runId: createTestRunId(
      new Date('2026-09-04T12:00:00.000Z'),
      '12345678-1234-4234-8234-123456789abc'
    ),
    projectId: 'fixture-project',
    workspaceId: '1'.repeat(64),
    testId: 'unit',
    state: 'passed',
    startedAt: '2026-09-04T12:00:00.000Z',
    finishedAt: '2026-09-04T12:00:01.000Z',
    durationMillis: 1000,
    sourceRevision: '0123456789012345678901234567890123456789',
    profileSha256: '2'.repeat(64),
    exitCode: 0,
    signal: null,
    message: null,
    ...overrides,
  };
}

suite('Appletree v1 central test store', () => {
  let storeRoot: string;

  setup(async () => {
    storeRoot = await mkdtemp(path.join(os.tmpdir(), 'appletree-store-'));
  });

  teardown(async () => {
    await rm(storeRoot, { recursive: true, force: true });
  });

  test('validates published project and result conformance fixtures', () => {
    const validateProject = createValidator(projectSchema);
    const validateCatalog = createValidator<TestCatalog>(catalogSchema);
    const validateResult = createValidator<TestResultEnvelope>(resultSchema);
    const validateHistory = createValidator<TestHistoryExport>(historySchema, [
      catalogSchema,
      resultSchema,
    ]);
    const validProject = loadJson('fixtures/project-v1.valid.json');
    const invalidProject = loadJson('fixtures/project-v1.invalid.json');
    const validCatalog = loadJson('fixtures/test-catalog-v1.valid.json');
    const invalidCatalog = loadJson('fixtures/test-catalog-v1.invalid.json');
    const validResult = loadJson('fixtures/test-result-v1.valid.json');
    const invalidResult = loadJson('fixtures/test-result-v1.invalid.json');
    const validHistory = loadJson('fixtures/test-history-export-v1.valid.json');
    const invalidHistory = loadJson(
      'fixtures/test-history-export-v1.invalid.json'
    );

    assert.doesNotThrow(() => validateProject(validProject));
    assert.throws(() => validateProject(invalidProject));
    assert.doesNotThrow(() => validateCatalog(validCatalog));
    assert.throws(() => validateCatalog(invalidCatalog));
    assert.doesNotThrow(() => validateResult(validResult));
    assert.throws(() => validateResult(invalidResult));
    assert.doesNotThrow(() => validateHistory(validHistory));
    assert.throws(() => validateHistory(invalidHistory));
    assert.deepEqual(
      validateResult(validResult).metrics?.map((metric) => metric.id),
      ['fps.average', 'fps.median']
    );
  });

  test('builds a deterministic catalog with isolated multi-root instances', () => {
    const sharedProject = {
      projectId: 'fixture-project',
      name: 'Fixture Project',
      profileSchemaVersion: appletreeSchemaVersion,
      profileSha256: '2'.repeat(64),
      sourceRevision: '0123456789012345678901234567890123456789',
      tests: [{ testId: 'unit', label: 'Unit tests' }],
    } as const;
    const firstWorkspaceId = workspaceIdForUri('file:///workspace/first');
    const secondWorkspaceId = workspaceIdForUri('file:///workspace/second');
    const catalog = createTestCatalog(
      [
        {
          ...sharedProject,
          workspaceId: secondWorkspaceId,
          workspaceName: 'Second',
        },
        {
          ...sharedProject,
          workspaceId: firstWorkspaceId,
          workspaceName: 'First',
        },
      ],
      new Date('2026-09-04T12:00:00.000Z')
    );

    assert.deepEqual(
      catalog.projects.map((project) => project.workspaceId),
      [firstWorkspaceId, secondWorkspaceId].sort()
    );
    assert.throws(
      () =>
        createTestCatalog([catalog.projects[0]!, { ...catalog.projects[0]! }]),
      /duplicate project instance/u
    );
  });

  test('stores immutable hashed output and reports stale or corrupt evidence', async () => {
    const store = new CentralTestStore(storeRoot, validators(), 10, 8);
    await store.initialize();
    await store.replaceCatalog(
      createTestCatalog(
        [
          {
            projectId: 'fixture-project',
            name: 'Fixture Project',
            workspaceId: '1'.repeat(64),
            workspaceName: 'Fixture',
            profileSchemaVersion: appletreeSchemaVersion,
            profileSha256: '2'.repeat(64),
            sourceRevision: '0123456789012345678901234567890123456789',
            tests: [{ testId: 'unit', label: 'Unit tests' }],
          },
        ],
        new Date('2026-09-04T12:00:00.000Z')
      )
    );

    const stored = await store.recordResult(result(), 'x-output', true);
    assert.equal(stored.evidence.length, 1);
    assert.equal(stored.evidence[0]?.truncated, true);
    assert.equal(stored.evidence[0]?.byteLength, 8);
    assert.equal(stored.evidence[0]?.sha256, sha256Bytes('x-output'));
    await assert.rejects(
      store.recordResult(result(), 'duplicate'),
      /already exists/u
    );

    let history = await store.queryHistory();
    assert.equal(history.runs.length, 1);
    assert.equal(history.runs[0]?.valid, true);
    if (history.runs[0]?.valid) {
      assert.equal(history.runs[0].freshness, 'current');
    }

    await store.replaceCatalog(
      createTestCatalog([
        {
          ...history.catalog!.projects[0]!,
          profileSha256: '3'.repeat(64),
        },
      ])
    );
    history = await store.queryHistory();
    assert.equal(history.runs[0]?.valid, true);
    if (history.runs[0]?.valid) {
      assert.equal(history.runs[0].freshness, 'stale');
    }

    const outputPath = path.join(
      storeRoot,
      'runs',
      'fixture-project',
      '1'.repeat(64),
      'unit',
      result().runId,
      'output.log'
    );
    await writeFile(outputPath, 'tampered');
    history = await store.queryHistory();
    assert.equal(history.runs[0]?.valid, false);
    if (history.runs[0] && !history.runs[0].valid) {
      assert.match(history.runs[0].error, /evidence hash mismatch/u);
    }
  });

  test('bounds retained runs and exports corrupt records explicitly', async () => {
    const store = new CentralTestStore(storeRoot, validators(), 2);
    await store.initialize();
    await store.replaceCatalog(createTestCatalog([]));
    for (let index = 0; index < 3; index += 1) {
      await store.recordResult(
        result({
          runId: `20260904T12000${index}000Z-12345678`,
          finishedAt: `2026-09-04T12:00:0${index}.000Z`,
        })
      );
    }
    const corruptDirectory = path.join(
      storeRoot,
      'runs',
      'fixture-project',
      '1'.repeat(64),
      'unit',
      'corrupt-record'
    );
    await mkdir(corruptDirectory, { recursive: true });
    await writeFile(
      path.join(corruptDirectory, 'result.json'),
      '{"schemaVersion":999}\n'
    );

    const destination = path.join(storeRoot, 'history-export.json');
    const history = await store.exportHistory(destination);
    assert.equal(history.runs.length, 3);
    assert.equal(history.runs.filter((entry) => entry.valid).length, 2);
    assert.equal(history.runs.filter((entry) => !entry.valid).length, 1);
    const exported = JSON.parse(await readFile(destination, 'utf8')) as {
      schemaVersion: number;
    };
    assert.equal(exported.schemaVersion, appletreeSchemaVersion);
  });

  test('rejects a result whose identity crosses its storage root', async () => {
    const store = new CentralTestStore(storeRoot, validators());
    await store.initialize();
    await store.replaceCatalog(createTestCatalog([]));
    const stored = await store.recordResult(result());
    const resultPath = path.join(
      storeRoot,
      'runs',
      stored.projectId,
      stored.workspaceId,
      stored.testId,
      stored.runId,
      'result.json'
    );
    await writeFile(
      resultPath,
      `${JSON.stringify({ ...stored, projectId: 'other-project' })}\n`
    );

    const history = await store.queryHistory();
    assert.equal(history.runs[0]?.valid, false);
    if (history.runs[0] && !history.runs[0].valid) {
      assert.match(history.runs[0].error, /identity does not match/u);
    }
  });

  test('serializes concurrent retention and removes abandoned catalog writes', async () => {
    const temporaryCatalog = path.join(storeRoot, 'catalog.json.abandoned.tmp');
    const pendingRun = path.join(
      storeRoot,
      'runs',
      'fixture-project',
      'workspace',
      'unit',
      '.pending-run.abandoned.tmp'
    );
    await writeFile(temporaryCatalog, 'partial');
    await mkdir(pendingRun, { recursive: true });
    await writeFile(path.join(pendingRun, 'output.log'), 'partial');
    const store = new CentralTestStore(storeRoot, validators(), 3);
    await store.initialize();
    assert.equal(
      (await readdir(storeRoot)).includes(path.basename(temporaryCatalog)),
      false
    );
    await assert.rejects(readFile(path.join(pendingRun, 'output.log')), {
      code: 'ENOENT',
    });
    await store.replaceCatalog(createTestCatalog([]));

    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        store.recordResult(
          result({
            runId: `20260904T1200${String(index).padStart(2, '0')}000Z-${String(index).padStart(8, '0')}`,
            finishedAt: `2026-09-04T12:00:${String(index).padStart(2, '0')}.000Z`,
          })
        )
      )
    );

    const history = await store.queryHistory();
    assert.equal(history.runs.filter((entry) => entry.valid).length, 3);
  });
});
