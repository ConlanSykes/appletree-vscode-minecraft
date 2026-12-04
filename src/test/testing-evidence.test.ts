import * as assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import Ajv2020 from 'ajv/dist/2020';
import {
  CentralTestStore,
  sha256Bytes,
  type TestCatalog,
  type TestHistoryExport,
  type TestResultDraft,
  type TestResultEnvelope,
} from '../test-store';

function validator<T>(name: string) {
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  for (const dependency of ['test-catalog.schema.json', 'test-result.schema.json']) {
    if (dependency !== name) {
      ajv.addSchema(JSON.parse(readFileSync(path.join(__dirname, '../../schemas', dependency), 'utf8')));
    }
  }
  const validate = ajv.compile<T>(
    JSON.parse(readFileSync(path.join(__dirname, '../../schemas', name), 'utf8'))
  );
  return (value: unknown): T => {
    if (!validate(value)) {
      throw new Error(ajv.errorsText(validate.errors));
    }
    return value;
  };
}

function result(runId: string): TestResultDraft {
  return {
    schemaVersion: 1,
    runId,
    projectId: 'fixture',
    workspaceId: 'a'.repeat(64),
    testId: 'guided-fixture',
    state: 'inconclusive',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.000Z',
    durationMillis: 1000,
    sourceRevision: null,
    profileSha256: 'b'.repeat(64),
    exitCode: 0,
    signal: null,
    message: 'Human observation did not qualify the machine-successful run.',
  };
}

suite('Bounded testing qualification evidence', () => {
  let directory: string;
  let store: CentralTestStore;
  setup(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'appletree-qualification-test-'));
    store = new CentralTestStore(directory, {
      catalog: validator<TestCatalog>('test-catalog.schema.json'),
      result: validator<TestResultEnvelope>('test-result.schema.json'),
      history: validator<TestHistoryExport>('test-history-export.schema.json'),
    });
    await store.initialize();
  });
  teardown(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  test('retains immutable hashed qualification without relabeling process exit', async () => {
    const content = JSON.stringify({
      schemaVersion: 1,
      runId: 'qualified-1',
      verdict: 'inconclusive',
      reason: 'The game was not visible during measurement.',
    });
    const saved = await store.recordResult(result('qualified-1'), '', false, [{
      name: 'qualification.json',
      kind: 'other',
      mediaType: 'application/json',
      content,
    }]);
    assert.equal(saved.exitCode, 0);
    assert.equal(saved.state, 'inconclusive');
    assert.equal(saved.evidence[0].sha256, sha256Bytes(content));
    assert.equal(saved.evidence[0].truncated, false);
    assert.equal(
      new TextDecoder().decode((await store.readEvidence(saved, 'qualification.json')).bytes),
      content
    );
    await assert.rejects(store.readEvidence(saved, '../result.json'), /run-relative/);
    await assert.rejects(store.readEvidence(saved, 'unknown.json'), /not declared/);
    assert.equal(await readFile(path.join(
      directory, 'runs', saved.projectId, saved.workspaceId,
      saved.testId, saved.runId, 'qualification.json'
    ), 'utf8'), content);
    await assert.rejects(store.recordResult(result('qualified-1')), /already exists/);
    const history = await store.queryHistory();
    assert.equal(history.runs.length, 1);
    assert.ok(history.runs[0].valid);
  });

  test('rejects metadata traversal, reserved names and oversized content', async () => {
    for (const name of ['../outside.json', 'result.json', 'output.log']) {
      await assert.rejects(store.recordResult(result('bad-name'), '', false, [{
        name, kind: 'other', mediaType: 'application/json', content: '{}',
      }]));
    }
    await assert.rejects(store.recordResult(result('too-large'), '', false, [{
      name: 'qualification.json',
      kind: 'other',
      mediaType: 'application/json',
      content: 'x'.repeat(32769),
    }]), /byte limit/);
    await assert.rejects(store.recordResult(
      result('total-too-large'),
      '',
      false,
      [0, 1, 2, 3].map((index) => ({
        name: `metadata-${index}.json`,
        kind: 'other' as const,
        mediaType: 'application/json',
        content: 'x'.repeat(32768),
      }))
    ), /byte limit/);
    assert.equal((await store.queryHistory()).runs.length, 0);
  });

  test('supports existing output-only result calls without a new protocol', async () => {
    const saved = await store.recordResult(result('legacy-output'), 'retained log');
    assert.equal(saved.schemaVersion, 1);
    assert.equal(saved.evidence.length, 1);
    assert.equal(saved.evidence[0].kind, 'output');
    const file = path.join(
      directory, 'runs', saved.projectId, saved.workspaceId,
      saved.testId, saved.runId, 'output.log'
    );
    await writeFile(file, 'modified log');
    await assert.rejects(store.readEvidence(saved, 'output.log'), /size|hash/);
  });
});
