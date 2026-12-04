import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import {
  createInvocationEvidence,
  createQualificationEvidence,
  createSourceIdentityEvidence,
  createWorkflowEvidence,
  preflightTestEvidence,
  preflightWorkflowEvidence,
  type TestingEvidenceContext,
} from '../testing-evidence-budget';
import {
  EvidenceBudgetError,
  metadataEvidenceFileLimit,
  metadataEvidenceFileLimitBytes,
  metadataEvidenceTotalLimitBytes,
  validateTestEvidencePayloads,
  type TestEvidencePayload,
  type TestResultState,
} from '../test-store';
import {
  testingSourceIdentityLimits,
  withholdSourceQualification,
  type TestingSourceIdentity,
} from '../testing-source';
import {
  createTestingWorkflowValidator,
  type HumanTestVerdict,
  type ProjectWorkflow,
  type TestingSourcePolicy,
  type TestWorkflowPolicy,
} from '../testing-workflow';

const workflowSchema = JSON.parse(readFileSync(
  path.join(__dirname, '../../schemas/testing-workflow.schema.json'), 'utf8'
)) as object;
const resultSchema = JSON.parse(readFileSync(
  path.join(__dirname, '../../schemas/test-result.schema.json'), 'utf8'
)) as { properties: { state: { enum: TestResultState[] }; runId: { pattern: string } } };
const validateWorkflow = createTestingWorkflowValidator(workflowSchema);
const states = resultSchema.properties.state.enum;
const context: TestingEvidenceContext = {
  runId: 'fixture-run',
  projectId: 'evidence-fixture',
  workspaceId: 'a'.repeat(64),
  testId: 'check',
  profileSha256: 'b'.repeat(64),
};
const automated: TestWorkflowPolicy = { category: 'Checks', mode: 'automated' };
const guided: TestWorkflowPolicy = {
  category: 'Observation',
  mode: 'guided',
  instructions: ['Observe the scene.', 'Record a human verdict.'],
  expectedResult: 'The scene remains stable.',
};
const maximumIso = '+275760-09-13T00:00:00.000Z';
const maximalReason: TestingSourceIdentity = { available: false, reason: '\u0000'.repeat(512) };
const available: Extract<TestingSourceIdentity, { available: true }> = {
  available: true,
  sha256: 'c'.repeat(64),
  method: 'git-visible-content-sha256-v1',
  fileCount: testingSourceIdentityLimits.maxFiles,
  byteLength: testingSourceIdentityLimits.maxBytes,
  head: 'd'.repeat(64),
};

function schemaNumber(...keys: string[]): number {
  let node: unknown = workflowSchema;
  for (const key of keys) {
    assert.ok(node !== null && typeof node === 'object');
    node = (node as Record<string, unknown>)[key];
  }
  assert.ok(typeof node === 'number' && Number.isSafeInteger(node));
  return node;
}

const sourcePathLength = schemaNumber('$defs', 'sourcePath', 'maxLength');
const sourceRootCount = schemaNumber('$defs', 'sourceIdentity', 'properties', 'paths', 'maxItems');
const sourceExcludeCount = schemaNumber('$defs', 'sourceIdentity', 'properties', 'exclude', 'maxItems');
const workflowStepCount = schemaNumber('$defs', 'workflow', 'properties', 'testIds', 'maxItems');
const workflowIdLength = schemaNumber('$defs', 'workflow', 'properties', 'id', 'maxLength');
const testIdLength = schemaNumber('$defs', 'testId', 'maxLength');
const instructionCount = schemaNumber('$defs', 'policy', 'properties', 'instructions', 'maxItems');
const instructionLength = schemaNumber('$defs', 'text', 'maxLength');

function bytes(payload: TestEvidencePayload): number {
  return Buffer.byteLength(payload.content, 'utf8');
}

function record(payload: TestEvidencePayload): Record<string, unknown> {
  return JSON.parse(payload.content) as Record<string, unknown>;
}

function workflow(count = 3, idLength = 12): ProjectWorkflow {
  return {
    id: 'review',
    label: 'Review workflow',
    mode: 'guided',
    testIds: Array.from({ length: count }, (_, index) => {
      const prefix = `check-${index}-`;
      return prefix + 'x'.repeat(Math.max(0, idLength - prefix.length));
    }),
  };
}

function workflowContext(plan: ProjectWorkflow): TestingEvidenceContext {
  return { ...context, testId: `workflow-${plan.id}` };
}

function invocation(padding = ''): TestEvidencePayload {
  return createInvocationEvidence(context, {
    executable: 'fixture-tool',
    args: ['check', padding],
    cwd: 'fixture-project',
    world: 'FixtureWorld',
  });
}

function paddedScope(padding: number): TestingSourcePolicy {
  const paths: string[] = [];
  while (padding > 0) {
    const prefix = `source-${paths.length}-`;
    const count = Math.min(sourcePathLength - prefix.length, padding);
    paths.push(prefix + 'x'.repeat(count));
    padding -= count;
  }
  return { paths: paths.length ? paths : ['src'] };
}

function paddedQualification(padding: number): TestWorkflowPolicy {
  const instructions: string[] = [];
  while (padding > 0) {
    const count = Math.min(instructionLength, padding);
    instructions.push('q'.repeat(count));
    padding -= count;
  }
  return { ...guided, instructions: instructions.length ? instructions : ['Observe.'] };
}

function maximumAcceptedPadding(upper: number, check: (padding: number) => void): number {
  let low = 0;
  let high = upper;
  assert.doesNotThrow(() => check(low));
  assert.throws(() => check(high), EvidenceBudgetError);
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    try {
      check(middle);
      low = middle;
    } catch (error) {
      assert.ok(error instanceof EvidenceBudgetError);
      high = middle;
    }
  }
  return low;
}

function reservation(action: () => void): TestEvidencePayload[] {
  const store = require('../test-store') as {
    validateTestEvidencePayloads: typeof validateTestEvidencePayloads;
  };
  const original = store.validateTestEvidencePayloads;
  let calls = 0;
  let captured: TestEvidencePayload[] = [];
  store.validateTestEvidencePayloads = (payloads) => {
    calls++;
    captured = payloads.map((payload) => ({ ...payload }));
    original(payloads);
  };
  try {
    action();
    assert.equal(calls, 1, 'The complete evidence plan must reach the shared store checker once.');
    return captured;
  } finally {
    store.validateTestEvidencePayloads = original;
  }
}

function assertBeforeExecution(check: () => void): void {
  let executed = false;
  const execute = () => { executed = true; };
  assert.throws(() => {
    check();
    execute();
  }, (error) => error instanceof EvidenceBudgetError && /before launch/u.test(error.message));
  assert.equal(executed, false);
}

suite('Pure testing evidence builders', () => {
  test('source evidence preserves explicit scope, IDs, and all available fields', () => {
    const scope = { paths: ['Source', 'source'], exclude: ['Source/generated'] };
    const before = { ...available };
    const after = { ...available, method: 'declared-content-sha256-v1', head: null };
    const originalScope = structuredClone(scope);
    const payload = createSourceIdentityEvidence(context, scope, before, after);
    assert.equal(payload.name, 'source-identity.json');
    assert.equal(payload.kind, 'other');
    assert.equal(payload.mediaType, 'application/json');
    assert.deepEqual(record(payload), {
      schemaVersion: 1, ...context, scope, before, after,
    });
    assert.deepEqual(scope, originalScope);
    assert.deepEqual(before, available);
    assert.deepEqual(
      record(createSourceIdentityEvidence(context, undefined, before, after)).scope,
      { mode: 'git-visible-project' }
    );
    assert.deepEqual(
      record(createSourceIdentityEvidence(context, { paths: ['src'], exclude: [] }, before, after)).scope,
      { paths: ['src'], exclude: [] }
    );
  });

  test('caps unavailable diagnostics by Unicode code points and marks truncation explicitly', () => {
    for (const reason of [
      '',
      '\u0000'.repeat(512),
      '\u0000'.repeat(513),
      '😀'.repeat(513),
      '"\\\u0001😀\ud800'.repeat(300),
      'unavailable '.repeat(1000),
    ]) {
      const identity: TestingSourceIdentity = { available: false, reason };
      const payload = createSourceIdentityEvidence(context, undefined, identity, identity);
      const data = record(payload);
      const expected = {
        available: false,
        reason: Array.from(reason).slice(0, 512).join(''),
        reasonTruncated: Array.from(reason).length > 512,
      };
      assert.deepEqual(data.before, expected);
      assert.deepEqual(data.after, expected);
      assert.equal(identity.reason, reason);
      assert.deepEqual(Object.keys(identity).sort(), ['available', 'reason']);
      assert.equal(withholdSourceQualification('passed', available, identity).state, 'inconclusive');
    }
  });

  test('records qualifications without converting absence of a human verdict into success', () => {
    const payload = createQualificationEvidence(context, guided, undefined, '2026-09-19T00:00:00.000Z');
    assert.equal(payload.name, 'qualification.json');
    assert.deepEqual(record(payload), {
      schemaVersion: 1,
      ...context,
      recordedAt: '2026-09-19T00:00:00.000Z',
      verdict: null,
      expectedResult: guided.expectedResult,
      instructions: guided.instructions,
    });
  });

  test('captures approved argv exactly but never spreads environments, credentials, or source contents', () => {
    const extraContext = { ...context, credentials: 'must-not-be-recorded' };
    const input = {
      executable: 'fixture-tool',
      args: ['a path with spaces', '"quoted"; $(inert)', '${literal}'],
      cwd: 'fixture-project',
      world: 'FixtureWorld',
      env: { PRIVATE_TOKEN: 'must-not-be-recorded' },
      credentials: 'must-not-be-recorded',
    };
    const payload = createInvocationEvidence(extraContext, input);
    assert.deepEqual(record(payload), { schemaVersion: 1, ...context,
      executable: input.executable, args: input.args, cwd: input.cwd, world: input.world,
    });
    const identity = { ...available, content: 'must-not-be-recorded', env: input.env };
    const source = createSourceIdentityEvidence(extraContext, undefined, identity, identity);
    const scope = { paths: ['src'], credentials: 'must-not-be-recorded' };
    assert.ok(!createSourceIdentityEvidence(extraContext, scope, available, available).content.includes('must-not-be-recorded'));
    assert.ok(!source.content.includes('must-not-be-recorded'));
    assert.ok(!payload.content.includes('must-not-be-recorded'));
  });

  test('workflow evidence includes ordered receipts and the remaining planned test IDs', () => {
    const plan = workflow();
    const steps = [{ testId: plan.testIds[0], runId: 'child-run', state: 'cancelled' as const }];
    const payload = createWorkflowEvidence(workflowContext(plan), plan, 'FixtureWorld', steps, 'cancelled');
    assert.deepEqual(record(payload), {
      schemaVersion: 1,
      ...workflowContext(plan),
      workflowId: plan.id,
      world: 'FixtureWorld',
      plannedTests: plan.testIds,
      steps,
      notRun: plan.testIds.slice(1),
      state: 'cancelled',
    });
  });

  test('enforces receipt and timestamp contracts needed for a conservative reservation', () => {
    const plan = workflow();
    const receipt = { testId: plan.testIds[0], runId: 'child-run', state: 'passed' as const };
    for (const steps of [
      [{ ...receipt, testId: 'not-planned' }],
      [{ ...receipt, runId: 'r'.repeat(129) }],
      [{ ...receipt, runId: 'child\n' }],
      [{ ...receipt, runId: '"escaped"' }],
      Array.from({ length: plan.testIds.length + 1 }, () => receipt),
    ]) {
      assert.throws(
        () => createWorkflowEvidence(workflowContext(plan), plan, 'FixtureWorld', steps, 'passed'),
        /ordered prefix|valid v1 child run IDs/u
      );
    }
    assert.doesNotThrow(() => createQualificationEvidence(context, guided, 'passed', maximumIso));
    assert.doesNotThrow(() => createQualificationEvidence(context, guided, 'passed', '2026-09-19T00:00:00Z'));
    for (const recordedAt of ['not-a-date', '2026-02-31T00:00:00.000Z', `${maximumIso} `]) {
      assert.throws(
        () => createQualificationEvidence(context, guided, 'passed', recordedAt),
        /UTC ISO timestamp/u
      );
    }
  });

  test('does not substitute a success-shaped snapshot for an invalid producer metadata shape', () => {
    const unexpected = { ...available, method: '\u0000'.repeat(metadataEvidenceFileLimitBytes) };
    assert.throws(
      () => createSourceIdentityEvidence(context, undefined, unexpected, available),
      /bounded producer metadata contract/u
    );
    assert.equal(unexpected.available, true);
    assert.equal(unexpected.method.length, metadataEvidenceFileLimitBytes);
  });
});

suite('Before-launch evidence reservations', () => {
  test('uses the shared store checker on the whole mandatory plan and supports legacy invocation omission', () => {
    for (const policy of [automated, guided, { category: 'Analysis', mode: 'analysis' as const }]) {
      const withoutInvocation = reservation(() => preflightTestEvidence(context, policy, undefined));
      assert.deepEqual(
        withoutInvocation.map((payload) => payload.name),
        policy.mode === 'guided'
          ? ['source-identity.json', 'qualification.json']
          : ['source-identity.json']
      );
      const exactInvocation = invocation('approved argument');
      const withInvocation = reservation(() => preflightTestEvidence(context, policy, undefined, exactInvocation));
      assert.deepEqual(withInvocation.at(-1), exactInvocation);
      assert.equal(withInvocation.length, withoutInvocation.length + 1);
    }
  });

  test('rejects maximum legal source scope before an execution callback is reached', () => {
    const paths = (count: number, prefix: string) => Array.from({ length: count }, (_, index) => {
      const start = `${prefix}-${index}-`;
      return start + 'x'.repeat(sourcePathLength - start.length);
    });
    const scope = {
      paths: paths(sourceRootCount, 'source'),
      exclude: paths(sourceExcludeCount, 'generated'),
    };
    assert.doesNotThrow(() => validateWorkflow({
      schemaVersion: 1, projectId: context.projectId, tests: {}, workflows: [], sourceIdentity: scope,
    }, context.projectId, []));
    assertBeforeExecution(() => preflightTestEvidence(context, automated, scope));
    assertBeforeExecution(() => preflightWorkflowEvidence(workflowContext(workflow()), workflow(), scope, 'FixtureWorld'));
  });

  for (const idLength of [12, testIdLength]) {
    test(`rejects a legal maximum-step workflow with ${idLength}-character IDs before any step`, () => {
      const plan = { ...workflow(workflowStepCount, idLength), id: 'w'.repeat(workflowIdLength) };
      assert.doesNotThrow(() => validateWorkflow({
        schemaVersion: 1, projectId: context.projectId, tests: {}, workflows: [plan],
      }, context.projectId, plan.testIds.map((id) => ({ id, label: id }))));
      assertBeforeExecution(() =>
        preflightWorkflowEvidence(workflowContext(plan), plan, undefined, 'FixtureWorld')
      );
    });
  }

  test('reserves all possible guided observation metadata before launch', () => {
    const policy: TestWorkflowPolicy = {
      ...guided,
      instructions: Array.from({ length: instructionCount }, () => '\u0001'.repeat(instructionLength)),
      expectedResult: 'x'.repeat(instructionLength),
    };
    assert.doesNotThrow(() => validateWorkflow({
      schemaVersion: 1, projectId: context.projectId, tests: { check: policy }, workflows: [],
    }, context.projectId, [{ id: 'check', label: 'Check' }]));
    assertBeforeExecution(() => preflightTestEvidence(context, policy, undefined));
  });

  test('checks exact expanded argv and JSON escaping before spawn, after static preflight', () => {
    assert.doesNotThrow(() => preflightTestEvidence(context, guided, undefined));
    const oversized = invocation('"'.repeat(metadataEvidenceFileLimitBytes / 2));
    assert.ok(bytes(oversized) > metadataEvidenceFileLimitBytes);
    assertBeforeExecution(() => preflightTestEvidence(context, guided, undefined, oversized));
  });

  test('an unchanged maximum legal source snapshot fits the future reservation exactly or below', () => {
    const reserved = reservation(() => preflightTestEvidence(context, automated, undefined))[0];
    const variants: TestingSourceIdentity[] = [
      available,
      { ...available, head: null },
      { ...available, head: 'a'.repeat(40), method: 'declared-content-sha256-v1' },
      maximalReason,
      { available: false, reason: '\u0000'.repeat(1024) },
      { available: false, reason: '😀'.repeat(1024) },
      { available: false, reason: '\ud800'.repeat(1024) },
      { available: false, reason: '"\\\n\r\t'.repeat(300) },
    ];
    for (const before of variants) {
      for (const after of variants) {
        const actual = createSourceIdentityEvidence(context, undefined, before, after);
        assert.ok(bytes(actual) <= bytes(reserved));
        assert.doesNotThrow(() => validateTestEvidencePayloads([actual]));
      }
    }
    const future = record(reserved).after as { available: boolean; reason: string; reasonTruncated: boolean };
    assert.equal(future.available, false);
    assert.equal(Array.from(future.reason).length, 512);
    assert.equal(future.reasonTruncated, false);
    assert.ok(reserved.content.includes('\\u0000'));
  });

  test('all human verdicts and UTC ISO lengths fit the qualification reservation', () => {
    const payloads = reservation(() => preflightTestEvidence(context, guided, undefined));
    const reserved = payloads.find((payload) => payload.name === 'qualification.json')!;
    const verdicts: Array<HumanTestVerdict | undefined> = [undefined, 'passed', 'failed', 'inconclusive'];
    for (const verdict of verdicts) {
      for (const timestamp of [
        '2026-09-19T00:00:00Z',
        '2026-09-19T00:00:00.000Z',
        '-271821-04-20T00:00:00.000Z',
        maximumIso,
      ]) {
        const actual = createQualificationEvidence(context, guided, verdict, timestamp);
        assert.ok(bytes(actual) <= bytes(reserved));
        assert.doesNotThrow(() => validateTestEvidencePayloads([payloads[0], actual]));
      }
    }
  });

  test('every result state and steps/notRun partition fits the shared workflow reservation', () => {
    const plan = workflow(8, testIdLength);
    const ctx = workflowContext(plan);
    const world = 'Fixture "world" \\ with Unicode 世界';
    const payloads = reservation(() => preflightWorkflowEvidence(ctx, plan, undefined, world));
    const summary = payloads.find((payload) => payload.name === 'workflow.json')!;
    const source = payloads.find((payload) => payload.name === 'source-identity.json')!;
    const reservedSummary = record(summary);
    assert.equal(reservedSummary.state, 'awaiting-human-verdict');
    for (const step of reservedSummary.steps as Array<{ runId: string; state: TestResultState }>) {
      assert.equal(step.runId.length, 128);
      assert.match(step.runId, new RegExp(resultSchema.properties.runId.pattern, 'u'));
      assert.equal(step.state, 'awaiting-human-verdict');
    }
    for (const state of states) {
      for (let completed = 0; completed <= plan.testIds.length; completed++) {
        const steps = plan.testIds.slice(0, completed).map((testId, index) => ({
          testId,
          runId: `${index}`.padEnd(128, 'r'),
          state: index === completed - 1 ? state : 'passed' as TestResultState,
        }));
        const actualSummary = createWorkflowEvidence(ctx, plan, world, steps, state);
        const actualSource = createSourceIdentityEvidence(
          ctx, undefined, available, { available: false, reason: '\u0000😀'.repeat(1000) }
        );
        assert.ok(bytes(actualSummary) <= bytes(summary));
        assert.ok(bytes(actualSource) <= bytes(source));
        assert.deepEqual(record(actualSummary).notRun, plan.testIds.slice(completed));
        assert.doesNotThrow(() => validateTestEvidencePayloads([actualSummary, actualSource]));
      }
    }
  });

  test('accepts a near-limit complete plan, with the store enforcing total and file-count budgets too', () => {
    const scopePadding = maximumAcceptedPadding(sourceRootCount * (sourcePathLength - 16), (padding) =>
      preflightTestEvidence(context, automated, paddedScope(padding))
    );
    const qualificationPadding = maximumAcceptedPadding(instructionCount * instructionLength, (padding) =>
      preflightTestEvidence(context, paddedQualification(padding), undefined)
    );
    const scope = paddedScope(scopePadding);
    const policy = paddedQualification(qualificationPadding);
    const exactInvocation = invocation('i'.repeat(metadataEvidenceFileLimitBytes - bytes(invocation())));
    const source = createSourceIdentityEvidence(context, scope, maximalReason, maximalReason);
    const qualification = createQualificationEvidence(context, policy, 'inconclusive', maximumIso);
    const payloads = [source, qualification, exactInvocation];
    for (const payload of payloads) {
      assert.ok(bytes(payload) <= metadataEvidenceFileLimitBytes);
      assert.ok(metadataEvidenceFileLimitBytes - bytes(payload) < 64);
    }
    assert.doesNotThrow(() => validateTestEvidencePayloads(payloads));
    assert.doesNotThrow(() => preflightTestEvidence(context, policy, scope, exactInvocation));
    assertBeforeExecution(() => preflightTestEvidence(context, policy, paddedScope(scopePadding + 1), exactInvocation));
    assertBeforeExecution(() => preflightTestEvidence(context, paddedQualification(qualificationPadding + 1), scope, exactInvocation));

    const plan = workflow(1);
    const extra = createWorkflowEvidence(workflowContext(plan), plan, 'FixtureWorld', [], 'cancelled');
    assert.ok(bytes(extra) < metadataEvidenceFileLimitBytes);
    assert.ok([...payloads, extra].reduce((total, payload) => total + bytes(payload), 0) > metadataEvidenceTotalLimitBytes);
    assert.throws(() => validateTestEvidencePayloads([...payloads, extra]), EvidenceBudgetError);
    const tooMany = Array.from({ length: metadataEvidenceFileLimit + 1 }, (_, index) => ({
      ...invocation(),
      name: `bounded-${index}.json`,
    }));
    assert.throws(() => validateTestEvidencePayloads(tooMany), EvidenceBudgetError);
  });

  test('near-limit accepted source scopes remain safe for actual control and Unicode error messages', () => {
    const padding = maximumAcceptedPadding(sourceRootCount * (sourcePathLength - 16), (length) =>
      preflightTestEvidence(context, automated, paddedScope(length))
    );
    const scope = paddedScope(padding);
    assert.doesNotThrow(() => validateWorkflow({
      schemaVersion: 1, projectId: context.projectId, tests: {}, workflows: [], sourceIdentity: scope,
    }, context.projectId, []));
    for (const reason of ['\u0000'.repeat(512), '\u0000'.repeat(10000), '😀'.repeat(10000), '\ud800'.repeat(10000)]) {
      const snapshot: TestingSourceIdentity = { available: false, reason };
      const actual = createSourceIdentityEvidence(context, scope, snapshot, snapshot);
      assert.doesNotThrow(() => validateTestEvidencePayloads([actual]));
    }
  });

  test('duplicate optional attachment names fail through the same checker before execution', () => {
    const duplicate = createSourceIdentityEvidence(context, undefined, available, available);
    assertBeforeExecution(() => preflightTestEvidence(context, automated, undefined, duplicate));
  });
});
