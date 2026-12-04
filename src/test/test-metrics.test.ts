import * as assert from 'node:assert';
import { extractTestMetrics, testMetricPrefix } from '../test-metrics';

suite('Appletree test metrics', () => {
  test('extracts strict metric records from mixed process output', () => {
    const output = [
      'ordinary test output',
      `${testMetricPrefix}{"id":"fps.average","label":"Average FPS","value":59.8,"unit":"fps","trend":"higher-is-better"}`,
      `${testMetricPrefix}{"id":"fps.median","label":"Median FPS","value":60.2,"unit":"fps","trend":"higher-is-better"}`,
      '',
    ].join('\r\n');

    assert.deepEqual(extractTestMetrics(output), [
      {
        id: 'fps.average',
        label: 'Average FPS',
        value: 59.8,
        unit: 'fps',
        trend: 'higher-is-better',
      },
      {
        id: 'fps.median',
        label: 'Median FPS',
        value: 60.2,
        unit: 'fps',
        trend: 'higher-is-better',
      },
    ]);
  });

  test('rejects malformed and duplicate metric records', () => {
    assert.throws(
      () => extractTestMetrics(`${testMetricPrefix}{"id":"fps.average"}`),
      /fields must be/u
    );
    const duplicate = `${testMetricPrefix}{"id":"fps.average","label":"Average FPS","value":60,"unit":"fps","trend":"higher-is-better"}`;
    assert.throws(
      () => extractTestMetrics(`${duplicate}\n${duplicate}`),
      /Duplicate Appletree metric id/u
    );
  });
});