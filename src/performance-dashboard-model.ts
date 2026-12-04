import type {
  TestHistoryExport,
  TestResultEnvelope,
  TestResultState,
} from './test-store';

export interface PerformanceVersion {
  sourceRevision: string;
  sourceVersion: string | null;
  label: string;
  finishedAt: string;
  averageFps: number | null;
  medianFps: number | null;
  sampleCount: number;
  passedTests: number;
  totalTests: number;
}

export interface PerformanceSeries {
  projectId: string;
  workspaceId: string;
  testId: string;
  projectLabel: string;
  workspaceLabel: string;
  benchmarkLabel: string;
  versions: PerformanceVersion[];
}

export interface RecentTestResult {
  runId: string;
  projectId: string;
  workspaceId: string;
  testId: string;
  projectLabel: string;
  testLabel: string;
  state: TestResultState;
  finishedAt: string;
  durationMillis: number;
  versionLabel: string;
}

export interface PerformanceDashboardModel {
  series: PerformanceSeries[];
  recentResults: RecentTestResult[];
  invalidRunCount: number;
}

interface VersionAccumulator {
  sourceRevision: string;
  sourceVersion: string | null;
  finishedAt: string;
  averageFps: number[];
  medianFps: number[];
  performanceRuns: Set<string>;
  latestTests: Map<string, TestResultEnvelope>;
}

interface SeriesAccumulator {
  projectId: string;
  workspaceId: string;
  testId: string;
  projectLabel: string;
  workspaceLabel: string;
  benchmarkLabel: string;
  versions: Map<string, VersionAccumulator>;
}

export function buildPerformanceDashboardModel(
  history: TestHistoryExport
): PerformanceDashboardModel {
  const projectLabels = new Map<string, { project: string; workspace: string }>();
  const testLabels = new Map<string, string>();
  for (const project of history.catalog?.projects ?? []) {
    const key = projectKey(project.projectId, project.workspaceId);
    projectLabels.set(key, {
      project: project.name,
      workspace: project.workspaceName,
    });
    for (const test of project.tests) {
      testLabels.set(testKey(project.projectId, project.workspaceId, test.testId), test.label);
    }
  }

  const results = history.runs
    .filter((entry): entry is Extract<(typeof history.runs)[number], { valid: true }> => entry.valid)
    .map((entry) => entry.result);
  const accumulators = new Map<string, SeriesAccumulator>();

  for (const result of results) {
    if (result.sourceRevision === null || result.state !== 'passed') {
      continue;
    }
    const fpsMetrics = (result.metrics ?? []).filter(
      (metric) => metric.id === 'fps.average' || metric.id === 'fps.median'
    );
    if (!fpsMetrics.length) {
      continue;
    }
    const projectIdentity = projectKey(result.projectId, result.workspaceId);
    const key = seriesKey(result.projectId, result.workspaceId, result.testId);
    const labels = projectLabels.get(projectIdentity);
    let series = accumulators.get(key);
    if (!series) {
      series = {
        projectId: result.projectId,
        workspaceId: result.workspaceId,
        testId: result.testId,
        projectLabel: labels?.project ?? result.projectId,
        workspaceLabel: labels?.workspace ?? 'not in current workspace',
        benchmarkLabel:
          testLabels.get(testKey(result.projectId, result.workspaceId, result.testId)) ??
          result.testId,
        versions: new Map(),
      };
      accumulators.set(key, series);
    }
    let version = series.versions.get(result.sourceRevision);
    if (!version) {
      version = {
        sourceRevision: result.sourceRevision,
        sourceVersion: result.sourceVersion ?? null,
        finishedAt: result.finishedAt,
        averageFps: [],
        medianFps: [],
        performanceRuns: new Set(),
        latestTests: new Map(),
      };
      series.versions.set(result.sourceRevision, version);
    }
    if (result.finishedAt > version.finishedAt) {
      version.finishedAt = result.finishedAt;
      version.sourceVersion = result.sourceVersion ?? version.sourceVersion;
    }
    version.performanceRuns.add(result.runId);
    for (const metric of fpsMetrics) {
      if (metric.id === 'fps.average') {
        version.averageFps.push(metric.value);
      } else {
        version.medianFps.push(metric.value);
      }
    }
  }

  const seriesByProject = new Map<string, SeriesAccumulator[]>();
  for (const series of accumulators.values()) {
    const key = projectKey(series.projectId, series.workspaceId);
    const projectSeries = seriesByProject.get(key) ?? [];
    projectSeries.push(series);
    seriesByProject.set(key, projectSeries);
  }
  for (const result of results) {
    if (result.sourceRevision === null) {
      continue;
    }
    for (const series of seriesByProject.get(projectKey(result.projectId, result.workspaceId)) ?? []) {
      const version = series.versions.get(result.sourceRevision);
      if (version) {
        const previous = version.latestTests.get(result.testId);
        if (!previous || result.finishedAt > previous.finishedAt) {
          version.latestTests.set(result.testId, result);
        }
      }
    }
  }

  const series = [...accumulators.values()]
    .map((entry): PerformanceSeries => ({
      projectId: entry.projectId,
      workspaceId: entry.workspaceId,
      testId: entry.testId,
      projectLabel: entry.projectLabel,
      workspaceLabel: entry.workspaceLabel,
      benchmarkLabel: entry.benchmarkLabel,
      versions: [...entry.versions.values()]
        .map((version): PerformanceVersion => ({
          sourceRevision: version.sourceRevision,
          sourceVersion: version.sourceVersion,
          label: versionLabel(version.sourceVersion, version.sourceRevision),
          finishedAt: version.finishedAt,
          averageFps: average(version.averageFps),
          medianFps: median(version.medianFps),
          sampleCount: version.performanceRuns.size,
          passedTests: [...version.latestTests.values()].filter(
            (result) => result.state === 'passed'
          ).length,
          totalTests: version.latestTests.size,
        }))
        .sort((left, right) => left.finishedAt.localeCompare(right.finishedAt)),
    }))
    .sort((left, right) => {
      const leftDate = left.versions.at(-1)?.finishedAt ?? '';
      const rightDate = right.versions.at(-1)?.finishedAt ?? '';
      return rightDate.localeCompare(leftDate);
    });

  const recentResults = results
    .slice()
    .sort((left, right) => right.finishedAt.localeCompare(left.finishedAt))
    .slice(0, 12)
    .map((result): RecentTestResult => {
      const labels = projectLabels.get(projectKey(result.projectId, result.workspaceId));
      return {
        runId: result.runId,
        projectId: result.projectId,
        workspaceId: result.workspaceId,
        testId: result.testId,
        projectLabel: labels?.project ?? result.projectId,
        testLabel:
          testLabels.get(testKey(result.projectId, result.workspaceId, result.testId)) ??
          result.testId,
        state: result.state,
        finishedAt: result.finishedAt,
        durationMillis: result.durationMillis,
        versionLabel: versionLabel(result.sourceVersion ?? null, result.sourceRevision),
      };
    });

  return {
    series,
    recentResults,
    invalidRunCount: history.runs.filter((entry) => !entry.valid).length,
  };
}

function average(values: readonly number[]): number | null {
  if (!values.length) {
    return null;
  }
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function median(values: readonly number[]): number | null {
  if (!values.length) {
    return null;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1]! + sorted[middle]!) / 2
    : sorted[middle]!;
}

function versionLabel(version: string | null, revision: string | null): string {
  const shortRevision = revision?.slice(0, 7) ?? 'unbound';
  return version ? `${version} · ${shortRevision}` : shortRevision;
}

function projectKey(projectId: string, workspaceId: string): string {
  return `${projectId}\0${workspaceId}`;
}

function testKey(projectId: string, workspaceId: string, testId: string): string {
  return `${projectKey(projectId, workspaceId)}\0${testId}`;
}

function seriesKey(projectId: string, workspaceId: string, testId: string): string {
  return testKey(projectId, workspaceId, testId);
}