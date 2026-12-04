import {
  appletreeSchemaVersion,
  EvidenceBudgetError,
  metadataEvidenceFileLimit,
  metadataEvidenceFileLimitBytes,
  metadataEvidenceTotalLimitBytes,
  validateTestEvidencePayloads,
  type TestEvidencePayload,
  type TestResultState,
} from './test-store';
import {
  testingSourceIdentityLimits,
  type TestingSourceIdentity,
} from './testing-source';
import type {
  HumanTestVerdict,
  ProjectWorkflow,
  TestingSourcePolicy,
  TestWorkflowPolicy,
} from './testing-workflow';

export interface TestingEvidenceContext {
  runId: string;
  projectId: string;
  workspaceId: string;
  testId: string;
  profileSha256: string;
}

type SourceSnapshot =
  | Extract<TestingSourceIdentity, { available: true }>
  | { available: false; reason: string; reasonTruncated: boolean };

const reasonCodePointLimit = 512;
const maximumChildRunId = 'r'.repeat(128);
const maximumRecordedAt = '+275760-09-13T00:00:00.000Z';
const resultStates: Record<TestResultState, true> = {
  passed: true,
  failed: true,
  blocked: true,
  unsupported: true,
  cancelled: true,
  error: true,
  inconclusive: true,
  'awaiting-human-verdict': true,
};
const humanVerdicts: Record<HumanTestVerdict, true> = {
  passed: true,
  failed: true,
  inconclusive: true,
};
const maximumResultState = longestJsonString(Object.keys(resultStates) as TestResultState[]);
const maximumVerdict = longestJsonString(Object.keys(humanVerdicts) as HumanTestVerdict[]);
const sourceCandidates: TestingSourceIdentity[] = [
  {
    available: true,
    sha256: 'f'.repeat(64),
    method: longestJsonString(['git-visible-content-sha256-v1', 'declared-content-sha256-v1']),
    fileCount: testingSourceIdentityLimits.maxFiles,
    byteLength: testingSourceIdentityLimits.maxBytes,
    head: 'f'.repeat(64),
  },
  // Every code point can need six JSON bytes. Exactly 512 also reserves the
  // longer `reasonTruncated: false`, rather than the shorter true value.
  { available: false, reason: '\u0000'.repeat(reasonCodePointLimit) },
];
const futureSourceIdentity = sourceCandidates.reduce((largest, candidate) =>
  snapshotBytes(normalizeSnapshot(candidate)) > snapshotBytes(normalizeSnapshot(largest))
    ? candidate
    : largest
);
const reservedSnapshotBytes = snapshotBytes(normalizeSnapshot(futureSourceIdentity));

// Evidence-only normalization: qualification must continue using the original
// producer identities, never metadata parsed back from this payload.
export function createSourceIdentityEvidence(
  context: TestingEvidenceContext,
  scope: TestingSourcePolicy | undefined,
  before: TestingSourceIdentity,
  after: TestingSourceIdentity
): TestEvidencePayload {
  return jsonEvidence('source-identity.json', {
    ...contextFields(context),
    scope: scope === undefined
      ? { mode: 'git-visible-project' }
      : {
          paths: [...scope.paths],
          ...(scope.exclude === undefined ? {} : { exclude: [...scope.exclude] }),
        },
    before: boundedSnapshot(before),
    after: boundedSnapshot(after),
  });
}

export function createQualificationEvidence(
  context: TestingEvidenceContext,
  policy: TestWorkflowPolicy,
  verdict: HumanTestVerdict | undefined,
  recordedAt: string
): TestEvidencePayload {
  assertRecordedAt(recordedAt);
  if (verdict !== undefined && !Object.hasOwn(humanVerdicts, verdict)) {
    throw new TypeError('Qualification evidence requires a declared human verdict or no verdict.');
  }
  return jsonEvidence('qualification.json', {
    ...contextFields(context),
    recordedAt,
    verdict: verdict ?? null,
    expectedResult: policy.expectedResult,
    instructions: [...(policy.instructions ?? [])],
  });
}

// The caller must approve argv for recording (no secrets); no environment or
// additional invocation/context fields are serialized.
export function createInvocationEvidence(
  context: TestingEvidenceContext,
  invocation: { executable: string; args: readonly string[]; cwd: string; world: string }
): TestEvidencePayload {
  return jsonEvidence('invocation.json', {
    ...contextFields(context),
    executable: invocation.executable,
    args: [...invocation.args],
    cwd: invocation.cwd,
    world: invocation.world,
  });
}

export function createWorkflowEvidence(
  context: TestingEvidenceContext,
  workflow: ProjectWorkflow,
  world: string,
  steps: readonly { testId: string; runId: string; state: TestResultState }[],
  state: TestResultState
): TestEvidencePayload {
  if (!Object.hasOwn(resultStates, state)) {
    throw new TypeError('Workflow evidence requires a declared result state.');
  }
  if (steps.length > workflow.testIds.length) {
    throw new TypeError('Workflow evidence steps must be an ordered prefix of the planned tests.');
  }
  const receipts = steps.map((step, index) => {
    if (step.testId !== workflow.testIds[index]) {
      throw new TypeError('Workflow evidence steps must be an ordered prefix of the planned tests.');
    }
    if (
      step.runId.length < 1 || step.runId.length > maximumChildRunId.length ||
      !/^[A-Za-z0-9]/u.test(step.runId) || /[^A-Za-z0-9._-]/u.test(step.runId)
    ) {
      throw new TypeError('Workflow evidence requires valid v1 child run IDs of at most 128 characters.');
    }
    if (!Object.hasOwn(resultStates, step.state)) {
      throw new TypeError('Workflow evidence requires declared step result states.');
    }
    return { testId: step.testId, runId: step.runId, state: step.state };
  });
  return jsonEvidence('workflow.json', {
    ...contextFields(context),
    workflowId: workflow.id,
    world,
    plannedTests: [...workflow.testIds],
    steps: receipts,
    notRun: workflow.testIds.slice(receipts.length),
    state,
  });
}

// Run before hashing/prompts, then with the exact recorded invocation before
// spawn. Keep context/policy/scope pinned; only guided runs add qualification.
export function preflightTestEvidence(
  context: TestingEvidenceContext,
  policy: TestWorkflowPolicy,
  scope: TestingSourcePolicy | undefined,
  invocation?: TestEvidencePayload
): void {
  preflight(() => {
    const payloads = [
      createSourceIdentityEvidence(context, scope, futureSourceIdentity, futureSourceIdentity),
    ];
    if (policy.mode === 'guided') {
      payloads.push(createQualificationEvidence(context, policy, maximumVerdict, maximumRecordedAt));
    }
    if (invocation !== undefined) {
      payloads.push(invocation);
    }
    return payloads;
  });
}

// Reserve the summary before any step, using the same pinned context/world.
// Child runs still need their own test preflight; extra attachments are not reserved.
export function preflightWorkflowEvidence(
  context: TestingEvidenceContext,
  workflow: ProjectWorkflow,
  scope: TestingSourcePolicy | undefined,
  world: string
): void {
  preflight(() => [
    // Every completed receipt costs more than its corresponding notRun ID.
    // Reserving all receipts also covers cancellation before the first step.
    createWorkflowEvidence(context, workflow, world, workflow.testIds.map((testId) => ({
      testId,
      runId: maximumChildRunId,
      state: maximumResultState,
    })), maximumResultState),
    createSourceIdentityEvidence(context, scope, futureSourceIdentity, futureSourceIdentity),
  ]);
}

function preflight(payloads: () => TestEvidencePayload[]): void {
  try {
    validateTestEvidencePayloads(payloads());
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'Invalid metadata evidence.';
    throw new EvidenceBudgetError(
      `Evidence preflight failed before launch (${metadataEvidenceFileLimitBytes} bytes/file, ${metadataEvidenceTotalLimitBytes} bytes total, ${metadataEvidenceFileLimit} files): ${detail}`,
      { cause: error }
    );
  }
}

function contextFields(context: TestingEvidenceContext) {
  return {
    schemaVersion: appletreeSchemaVersion,
    runId: context.runId,
    projectId: context.projectId,
    workspaceId: context.workspaceId,
    testId: context.testId,
    profileSha256: context.profileSha256,
  };
}

function jsonEvidence(name: string, record: object): TestEvidencePayload {
  return {
    name,
    kind: 'other',
    mediaType: 'application/json',
    content: JSON.stringify(record, null, 2),
  };
}

function normalizeSnapshot(identity: TestingSourceIdentity): SourceSnapshot {
  if (identity.available) {
    return {
      available: true,
      sha256: identity.sha256,
      method: identity.method,
      fileCount: identity.fileCount,
      byteLength: identity.byteLength,
      head: identity.head,
    };
  }
  let reason = '';
  let count = 0;
  let reasonTruncated = false;
  for (const character of identity.reason) {
    if (count === reasonCodePointLimit) {
      reasonTruncated = true;
      break;
    }
    reason += character;
    count++;
  }
  return { available: false, reason, reasonTruncated };
}

function boundedSnapshot(identity: TestingSourceIdentity): SourceSnapshot {
  const snapshot = normalizeSnapshot(identity);
  if (snapshotBytes(snapshot) > reservedSnapshotBytes) {
    throw new TypeError('Generated source identity exceeds its bounded producer metadata contract.');
  }
  return snapshot;
}

function snapshotBytes(snapshot: SourceSnapshot): number {
  // The wrapper reproduces the actual nested indentation, including the
  // different numbers of fields in available and unavailable snapshots.
  return Buffer.byteLength(JSON.stringify({ snapshot }, null, 2), 'utf8');
}

function longestJsonString<T extends string>(values: readonly T[]): T {
  return values.reduce((largest, value) =>
    Buffer.byteLength(JSON.stringify(value), 'utf8') > Buffer.byteLength(JSON.stringify(largest), 'utf8')
      ? value
      : largest
  );
}

function assertRecordedAt(recordedAt: string): void {
  if (recordedAt.length > maximumRecordedAt.length) {
    throw new TypeError('Qualification evidence requires a bounded UTC ISO timestamp.');
  }
  const date = new Date(recordedAt);
  if (
    !Number.isFinite(date.getTime()) ||
    (date.toISOString() !== recordedAt && date.toISOString().replace('.000Z', 'Z') !== recordedAt)
  ) {
    throw new TypeError('Qualification evidence requires a canonical UTC ISO timestamp.');
  }
}
