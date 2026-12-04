import Ajv2020, { type ErrorObject } from 'ajv/dist/2020';
import type { TestResultState } from './test-store';

export type TestMode = 'automated' | 'guided' | 'analysis';

export interface WorkflowTestDefinition {
  id: string;
  label: string;
  description?: string;
  longRunning?: boolean;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export interface WorkflowInput {
  id: string;
  label: string;
  type: 'text' | 'file' | 'directory' | 'choice';
  description?: string;
  default?: string;
  choices?: string[];
  pattern?: string;
}

export interface TestWorkflowPolicy {
  category: string;
  mode: TestMode;
  includeInRunAll?: boolean;
  instructions?: string[];
  expectedResult?: string;
  inputs?: WorkflowInput[];
  blockedReason?: string;
  timeoutSeconds?: number;
}

export interface ProjectWorkflow {
  id: string;
  label: string;
  description?: string;
  mode: 'automated' | 'guided';
  testIds: string[];
}

export interface TestingSourcePolicy {
  paths: string[];
  exclude?: string[];
}

export interface TestingWorkflowConfig {
  schemaVersion: 1;
  projectId: string;
  tests: Record<string, TestWorkflowPolicy>;
  workflows: ProjectWorkflow[];
  sourceIdentity?: TestingSourcePolicy;
}

export type HumanTestVerdict = 'passed' | 'failed' | 'inconclusive';

export function createTestingWorkflowValidator(
  schema: object
): (
  value: unknown,
  projectId: string,
  tests: readonly WorkflowTestDefinition[]
) => TestingWorkflowConfig {
  const ajv = new Ajv2020({
    allErrors: true,
    strict: true,
    ownProperties: true,
  });
  const validate = ajv.compile<TestingWorkflowConfig>(schema);
  return (value, projectId, tests) => {
    if (!validate(value)) {
      throw new Error(
        `testing workflow schema validation failed: ${formatSchemaErrors(validate.errors)}`
      );
    }
    if (value.projectId !== projectId) {
      throw new Error(
        `testing workflow projectId "${value.projectId}" does not match primary project "${projectId}".`
      );
    }
    if (value.sourceIdentity !== undefined) {
      assertTestingSourcePolicy(value.sourceIdentity);
    }
    assertUniqueIds(tests, 'primary test');
    const primaryTests = new Map(tests.map((test) => [test.id, test]));
    for (const testId of Object.keys(value.tests)) {
      if (!primaryTests.has(testId)) {
        throw new Error(`testing workflow policy references unknown primary test: ${testId}`);
      }
    }
    for (const test of tests) {
      const policy = resolveTestPolicy(test, value);
      const inputs = policy.inputs ?? [];
      if (policy.mode === 'automated' && inputs.length > 0) {
        throw new Error(`automated test "${test.id}" cannot declare manual inputs.`);
      }
      assertUniqueIds(inputs, `input in test "${test.id}"`);
      for (const input of inputs) {
        compileInputPattern(input);
        for (const choice of input.choices ?? []) {
          validateWorkflowInput(input, choice);
        }
        if (input.default !== undefined) {
          validateWorkflowInput(input, input.default);
        }
      }
    }
    assertUniqueIds(value.workflows, 'workflow');
    for (const workflow of value.workflows) {
      const resultTestId = `workflow-${workflow.id}`;
      if (primaryTests.has(resultTestId)) {
        throw new Error(
          `workflow "${workflow.id}" result test ID "${resultTestId}" collides with a primary test ID.`
        );
      }
      assertUniqueIds(
        workflow.testIds.map((id) => ({ id })),
        `step in workflow "${workflow.id}"`
      );
      for (const testId of workflow.testIds) {
        const test = primaryTests.get(testId);
        if (!test) {
          throw new Error(
            `workflow "${workflow.id}" references unknown primary test: ${testId}`
          );
        }
        const policy = resolveTestPolicy(test, value);
        if (
          workflow.mode === 'automated' &&
          (policy.mode !== 'automated' || (policy.inputs?.length ?? 0) > 0)
        ) {
          throw new Error(
            `automated workflow "${workflow.id}" cannot include ${policy.mode} test "${testId}" or manual inputs.`
          );
        }
      }
    }
    return value;
  };
}

export function resolveTestPolicy(
  test: WorkflowTestDefinition,
  config?: TestingWorkflowConfig
): TestWorkflowPolicy {
  const configured = config && Object.hasOwn(config.tests, test.id)
    ? config.tests[test.id]
    : undefined;
  const policy: TestWorkflowPolicy = configured ?? (test.longRunning
    ? {
        category: 'Guided checks',
        mode: 'guided',
        instructions: [
          'Observe the running application for the behavior described by this test and record any errors or unexpected behavior.',
          'Close the application normally, then record a passed, failed, or inconclusive human verdict.',
        ],
        expectedResult:
          'The described behavior is observed without unexpected errors. A successful process exit alone does not establish a pass.',
      }
    : { category: 'Automated checks', mode: 'automated' });
  if (test.longRunning && policy.mode !== 'guided') {
    throw new Error(`long-running test "${test.id}" must use guided mode.`);
  }
  assertDeclaredInputReferences(test, policy.inputs ?? []);
  return policy;
}

export function selectAutomatedTests<T extends WorkflowTestDefinition>(
  tests: readonly T[],
  config?: TestingWorkflowConfig
): T[] {
  return tests.filter((test) => {
    const policy = resolveTestPolicy(test, config);
    return policy.mode === 'automated' &&
      policy.includeInRunAll !== false &&
      policy.blockedReason === undefined &&
      (policy.inputs?.length ?? 0) === 0;
  });
}

export function validateWorkflowInput(
  input: WorkflowInput,
  value: string
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`input "${input.id}" must not be blank.`);
  }
  if (Array.from(value).length > 4096) {
    throw new Error(`input "${input.id}" must not exceed 4096 characters.`);
  }
  if (/[\u0000\r\n]/u.test(value)) {
    throw new Error(`input "${input.id}" must not contain NUL, CR, or LF.`);
  }
  if (input.type === 'choice') {
    if (!input.choices?.length) {
      throw new Error(`choice input "${input.id}" must declare choices.`);
    }
    if (!input.choices.includes(value)) {
      throw new Error(`input "${input.id}" must match one of its declared choices.`);
    }
  } else if (input.choices !== undefined) {
    throw new Error(`only choice input "${input.id}" may declare choices.`);
  }
  const pattern = compileInputPattern(input);
  if (pattern && !pattern.test(value)) {
    throw new Error(`input "${input.id}" does not match its declared pattern.`);
  }
  return value;
}

export function qualifyTestResult(
  processState: TestResultState,
  mode: TestMode,
  verdict?: HumanTestVerdict
): TestResultState {
  if (processState !== 'passed' || mode !== 'guided') {
    return processState;
  }
  return verdict ?? 'awaiting-human-verdict';
}

export async function executeWorkflowSteps(
  testIds: readonly string[],
  execute: (testId: string) => Promise<{ runId: string; state: TestResultState }>
): Promise<Array<{ testId: string; runId: string; state: TestResultState }>> {
  const results: Array<{ testId: string; runId: string; state: TestResultState }> = [];
  for (const testId of testIds) {
    const receipt = await execute(testId);
    results.push({ testId, runId: receipt.runId, state: receipt.state });
    if (receipt.state !== 'passed') {
      break;
    }
  }
  return results;
}

export function assertTestingSourcePolicy(value: unknown): asserts value is TestingSourcePolicy {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('source identity policy must be an object.');
  }
  const policy = value as Partial<TestingSourcePolicy>;
  if (Object.keys(policy).some((key) => key !== 'paths' && key !== 'exclude')) {
    throw new Error('source identity policy contains an unknown property.');
  }
  if (!Object.hasOwn(policy, 'paths')) {
    throw new Error('source identity policy must declare its own paths.');
  }
  for (const [name, entries, minimum, maximum] of [
    ['paths', policy.paths, 1, 64],
    ['exclude', policy.exclude === undefined ? [] : policy.exclude, 0, 128],
  ] as const) {
    if (!Array.isArray(entries) || entries.length < minimum || entries.length > maximum) {
      throw new Error(`source identity ${name} must contain ${minimum} to ${maximum} literal paths.`);
    }
    const seen = new Set<string>();
    for (const entry of entries) {
      if (
        typeof entry !== 'string' || entry.trim().length === 0 ||
        Array.from(entry).length > 1024 ||
        /[\\:*?\[\]{}\u0000\r\n]/u.test(entry) ||
        /[!+@]\(/u.test(entry) ||
        (entry !== '.' && entry.split('/').some((part) => part === '' || part === '.' || part === '..'))
      ) {
        throw new Error(`source identity ${name} requires literal project-relative paths without globs or traversal.`);
      }
      if (name === 'paths' && entry.split('/').some((part) => part.toLowerCase() === '.git')) {
        throw new Error('source identity paths must not include .git internals.');
      }
      if (seen.has(entry)) {
        throw new Error(`duplicate source identity ${name} path: ${entry}`);
      }
      seen.add(entry);
    }
  }
}

function compileInputPattern(input: WorkflowInput): RegExp | undefined {
  if (input.pattern === undefined) {
    return undefined;
  }
  if (input.pattern.length === 0 || Array.from(input.pattern).length > 1024) {
    throw new Error(`input "${input.id}" pattern must contain 1 to 1024 characters.`);
  }
  try {
    return new RegExp(input.pattern, 'u');
  } catch {
    throw new Error(`input "${input.id}" has an invalid regular expression pattern.`);
  }
}

function assertDeclaredInputReferences(
  test: WorkflowTestDefinition,
  inputs: readonly WorkflowInput[]
): void {
  const declared = new Set(inputs.map((input) => input.id));
  const values: Array<[string, string]> = [
    ...(test.args ?? []).map((value, index): [string, string] => [
      `args[${index}]`,
      value,
    ]),
    ['cwd', test.cwd ?? ''],
    ...Object.entries(test.env ?? {}).map(([name, value]): [string, string] => [
      `env.${name}`,
      value,
    ]),
  ];
  const prefix = '${input.';
  for (const [field, value] of values) {
    let start = value.indexOf(prefix);
    while (start !== -1) {
      const end = value.indexOf('}', start + prefix.length);
      if (end === -1) {
        throw new Error(`test "${test.id}" ${field} contains a malformed input reference.`);
      }
      const inputId = value.slice(start + prefix.length, end);
      if (!declared.has(inputId)) {
        throw new Error(
          `test "${test.id}" ${field} references undeclared input "${inputId}".`
        );
      }
      start = value.indexOf(prefix, end + 1);
    }
  }
}

function assertUniqueIds(entries: readonly { id: string }[], kind: string): void {
  const ids = new Set<string>();
  for (const entry of entries) {
    if (ids.has(entry.id)) {
      throw new Error(`duplicate ${kind} id: ${entry.id}`);
    }
    ids.add(entry.id);
  }
}

function formatSchemaErrors(errors: ErrorObject[] | null | undefined): string {
  return (errors ?? [])
    .map((error) => `${error.instancePath || '/'} ${error.message ?? 'is invalid'}`)
    .join('; ');
}
