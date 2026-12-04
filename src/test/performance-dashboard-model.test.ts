import * as assert from 'node:assert';
import { buildPerformanceDashboardModel } from '../performance-dashboard-model';
import type {
  TestCatalog,
  TestHistoryExport,
  TestResultEnvelope,
} from '../test-store';

const workspaceId = '1'.repeat(64);
const profileSha256 = '2'.repeat(64);

function result(
  runId: string,
  revision: string,
  finishedAt: string,
  testId: string,
  state: TestResultEnvelope['state'],
  averageFps?: number,
  medianFps?: number
): TestResultEnvelope {
  const metrics = [
    averageFps === undefined
      ? undefined
      : {
          id: 'fps.average',
          label: 'Average FPS',
          value: averageFps,
          unit: 'fps',
          trend: 'higher-is-better' as const,
        },
    medianFps === undefined
      ? undefined
      : {
          id: 'fps.median',
          label: 'Median FPS',
          value: medianFps,
          unit: 'fps',
          trend: 'higher-is-better' as const,
        },
  ].filter((metric): metric is NonNullable<typeof metric> => metric !== undefined);
  return {
    schemaVersion: 1,
    runId,
    projectId: 'metaler-render',
    workspaceId,
    testId,
    state,
    startedAt: finishedAt,
    finishedAt,
    durationMillis: 1000,
    sourceRevision: revision,
    sourceVersion: '1.4.0',
    profileSha256,
    exitCode: state === 'passed' ? 0 : 1,
    signal: null,
    message: null,
    evidence: [],
    metrics: metrics.length ? metrics : undefined,
  };
}

function history(results: TestResultEnvelope[]): TestHistoryExport {
  const catalog: TestCatalog = {
    schemaVersion: 1,
    generatedAt: '2026-09-07T12:00:00.000Z',
    projects: [
      {
        projectId: 'metaler-render',
        name: 'Metaler',
        workspaceId,
        workspaceName: 'Metaler Render',
        profileSchemaVersion: 1,
        profileSha256,
        sourceRevision: 'b'.repeat(40),
        tests: [
          { testId: 'fps-profile', label: 'Interactive FPS profile' },
          { testId: 'jni-contract', label: 'JNI contract' },
        ],
      },
    ],
    errors: [],
  };
  return {
    schemaVersion: 1,
    generatedAt: '2026-09-07T12:00:00.000Z',
    catalog,
    catalogError: null,
    runs: results.map((entry) => ({ valid: true, freshness: 'current', result: entry })),
  };
}

suite('Appletree performance dashboard model', () => {
  test('aggregates repeated FPS samples and latest tests by revision', () => {
    const firstRevision = 'a'.repeat(40);
    const secondRevision = 'b'.repeat(40);
    const model = buildPerformanceDashboardModel(
      history([
        result('run-1', firstRevision, '2026-09-07T10:00:00.000Z', 'fps-profile', 'passed', 50, 52),
        result('run-2', firstRevision, '2026-09-07T10:05:00.000Z', 'fps-profile', 'passed', 60, 58),
        result('run-3', firstRevision, '2026-09-07T10:06:00.000Z', 'jni-contract', 'failed'),
        result('run-4', firstRevision, '2026-09-07T10:07:00.000Z', 'jni-contract', 'passed'),
        result('run-5', secondRevision, '2026-09-07T11:00:00.000Z', 'fps-profile', 'passed', 70, 72),
        result('run-6', secondRevision, '2026-09-07T11:01:00.000Z', 'jni-contract', 'failed'),
      ])
    );

    assert.equal(model.series.length, 1);
    const versions = model.series[0]!.versions;
    assert.deepEqual(
      versions.map((version) => ({
        averageFps: version.averageFps,
        medianFps: version.medianFps,
        sampleCount: version.sampleCount,
        passedTests: version.passedTests,
        totalTests: version.totalTests,
      })),
      [
        {
          averageFps: 55,
          medianFps: 55,
          sampleCount: 2,
          passedTests: 2,
          totalTests: 2,
        },
        {
          averageFps: 70,
          medianFps: 72,
          sampleCount: 1,
          passedTests: 1,
          totalTests: 2,
        },
      ]
    );
    assert.equal(versions[1]?.label, `1.4.0 · ${'b'.repeat(7)}`);
    assert.equal(model.recentResults[0]?.testLabel, 'JNI contract');
  });
});