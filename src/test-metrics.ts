import type { TestMetricRecord } from './test-store';

export const testMetricPrefix = 'APPLETREE_METRIC ';

export function extractTestMetrics(output: string): TestMetricRecord[] {
  const metrics: TestMetricRecord[] = [];
  const ids = new Set<string>();
  for (const line of output.split(/\r?\n/gu)) {
    if (!line.startsWith(testMetricPrefix)) {
      continue;
    }
    if (metrics.length >= 64) {
      throw new Error('Test output contains more than 64 Appletree metrics.');
    }
    let value: unknown;
    try {
      value = JSON.parse(line.slice(testMetricPrefix.length)) as unknown;
    } catch (error) {
      throw new Error(`Invalid Appletree metric JSON: ${messageOf(error)}`);
    }
    const metric = parseMetric(value);
    if (ids.has(metric.id)) {
      throw new Error(`Duplicate Appletree metric id: ${metric.id}`);
    }
    ids.add(metric.id);
    metrics.push(metric);
  }
  return metrics;
}

function parseMetric(value: unknown): TestMetricRecord {
  if (!isRecord(value)) {
    throw new Error('Appletree metric must be a JSON object.');
  }
  const keys = Object.keys(value).sort();
  const expected = ['id', 'label', 'trend', 'unit', 'value'];
  if (
    keys.length !== expected.length ||
    keys.some((key, index) => key !== expected[index])
  ) {
    throw new Error('Appletree metric fields must be id, label, value, unit, and trend.');
  }
  if (
    typeof value.id !== 'string' ||
    !/^[a-z0-9][a-z0-9.-]{0,63}$/u.test(value.id)
  ) {
    throw new Error('Appletree metric id is invalid.');
  }
  if (
    typeof value.label !== 'string' ||
    value.label.length < 1 ||
    value.label.length > 80
  ) {
    throw new Error(`Appletree metric ${value.id} has an invalid label.`);
  }
  if (typeof value.value !== 'number' || !Number.isFinite(value.value)) {
    throw new Error(`Appletree metric ${value.id} must have a finite numeric value.`);
  }
  if (
    typeof value.unit !== 'string' ||
    value.unit.length < 1 ||
    value.unit.length > 24
  ) {
    throw new Error(`Appletree metric ${value.id} has an invalid unit.`);
  }
  if (
    value.trend !== 'higher-is-better' &&
    value.trend !== 'lower-is-better' &&
    value.trend !== 'neutral'
  ) {
    throw new Error(`Appletree metric ${value.id} has an invalid trend.`);
  }
  return {
    id: value.id,
    label: value.label,
    value: value.value,
    unit: value.unit,
    trend: value.trend,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}