import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import Ajv2020 from 'ajv/dist/2020';
import {
  assertTestingSourcePolicy,
  createTestingWorkflowValidator,
  executeWorkflowSteps,
  qualifyTestResult,
  resolveTestPolicy,
  selectAutomatedTests,
  validateWorkflowInput,
  type HumanTestVerdict,
  type TestingWorkflowConfig,
  type TestingSourcePolicy,
  type TestMode,
  type WorkflowInput,
  type WorkflowTestDefinition,
} from '../testing-workflow';
import type { TestResultState } from '../test-store';

const schema = JSON.parse(readFileSync(
  path.join(__dirname, '../../schemas/testing-workflow.schema.json'),
  'utf8'
)) as object;
const validateSchema = new Ajv2020({
  allErrors: true,
  strict: true,
  ownProperties: true,
}).compile(schema);
const validate = createTestingWorkflowValidator(schema);
const projectId = 'workflow-fixture';

function primaryTests(): WorkflowTestDefinition[] {
  return [
    { id: 'build', label: 'Build', args: ['check'] },
    {
      id: 'launch',
      label: 'Observe test world',
      description: 'Inspect terrain and transparency while moving.',
      longRunning: true,
      args: ['launch', '--world', '${input.world}'],
      cwd: '${workspaceFolder}',
    },
    {
      id: 'analyze',
      label: 'Analyze capture',
      args: ['analyze', '${input.capture}'],
      cwd: '${input.workspace}',
      env: { REPORT_NAME: '${input.report}' },
    },
  ];
}

function configuration(): TestingWorkflowConfig {
  return {
    schemaVersion: 1,
    projectId,
    tests: {
      build: { category: 'Automated checks', mode: 'automated', timeoutSeconds: 120 },
      launch: {
        category: 'Visual validation',
        mode: 'guided',
        instructions: [
          'Select the test world and approve this guided launch.',
          'Move around the glass structure and observe terrain and transparency.',
          'Close the client and record a verdict with any screenshots.',
        ],
        expectedResult: 'Terrain and glass remain stable during camera motion.',
        timeoutSeconds: 7200,
        inputs: [{
          id: 'world',
          label: 'Test world',
          type: 'choice',
          description: 'Choose the reproducible observation scene.',
          choices: ['FixtureWorld', 'ComparisonWorld'],
          default: 'FixtureWorld',
        }],
      },
      analyze: {
        category: 'Capture analysis',
        mode: 'analysis',
        inputs: [
          {
            id: 'capture',
            label: 'Capture file',
            type: 'file',
            default: 'captures/example.json',
          },
          {
            id: 'workspace',
            label: 'Report directory',
            type: 'directory',
            default: 'reports',
          },
          {
            id: 'report',
            label: 'Report name',
            type: 'text',
            default: 'baseline',
            pattern: '^[a-z0-9-]+$',
          },
        ],
      },
    },
    workflows: [
      { id: 'checks', label: 'Automated checks', mode: 'automated', testIds: ['build'] },
      {
        id: 'visual-review',
        label: 'Guided visual review',
        description: 'Build, observe, then analyze the captured evidence.',
        mode: 'guided',
        testIds: ['build', 'launch', 'analyze'],
      },
    ],
  };
}

function changed(edit: (config: TestingWorkflowConfig) => void): TestingWorkflowConfig {
  const config = configuration();
  edit(config);
  return config;
}

const nonPassingStates: readonly TestResultState[] = [
  'failed',
  'blocked',
  'unsupported',
  'cancelled',
  'error',
  'inconclusive',
  'awaiting-human-verdict',
];

suite('Testing workflow schema and policy', () => {
  test('accepts a complete guided plan without duplicating primary commands', () => {
    const config = {
      $schema: 'https://schemas.appletree.tools/testing-workflow/v1/schema.json',
      ...configuration(),
    };
    const tests = primaryTests();
    const originalConfig = structuredClone(config);
    const originalTests = structuredClone(tests);
    assert.equal(validateSchema(config), true);
    assert.equal(validate(config, projectId, tests), config);
    assert.equal(resolveTestPolicy(tests[1], config), config.tests.launch);
    assert.deepEqual(config, originalConfig);
    assert.deepEqual(tests, originalTests);
  });

  test('accepts literal source roots and prefix exclusions without mutating them', () => {
    const config = changed((candidate) => {
      candidate.sourceIdentity = {
        paths: ['src', 'native', 'build.gradle', 'Folder With Spaces'],
        exclude: ['native/generated', 'src/generated.bin', '.git'],
      };
    });
    const original = structuredClone(config);
    assert.equal(validateSchema(config), true);
    assert.doesNotThrow(() => validate(config, projectId, primaryTests()));
    assert.deepEqual(config, original);
    const sourceOnly = { ...config, tests: {}, workflows: [] };
    assert.doesNotThrow(() => validate(sourceOnly, projectId, []));
    assert.doesNotThrow(() => assertTestingSourcePolicy({ paths: ['.'], exclude: [] }));
  });

  const invalidSourcePolicies: unknown[] = [
    null, {}, { paths: [] }, { paths: 'src' }, { paths: [5] },
    { paths: ['src'], extra: true }, { paths: ['src'], exclude: 'build' }, { paths: ['src'], exclude: null },
    { paths: ['src', 'src'] }, { paths: ['src'], exclude: ['build', 'build'] },
    { paths: Array.from({ length: 65 }, (_, index) => `src${index}`) },
    { paths: ['src'], exclude: Array.from({ length: 129 }, (_, index) => `build${index}`) },
    ...[
      '', ' ', '/src', '//server/source', 'C:/src', 'C:src', '\\\\server\\src',
      '..', '../src', 'src/../outside', 'src/./file', './src', 'src/',
      'src//file', 'src\\file', 'src/**', 'src/*.ts', 'src/file?.ts',
      'src/[ab]', 'src/{a,b}', 'src/@(a|b)', 'src/+(a)', 'src/!(generated)',
      'src\0file', 'src\nfile', 'src\rfile', 'x'.repeat(1025),
    ].flatMap((entry) => [{ paths: [entry] }, { paths: ['src'], exclude: [entry] }]),
    { paths: ['.git'] }, { paths: ['src/.git/config'] }, { paths: ['.GIT/objects'] },
  ];
  for (const [index, policy] of invalidSourcePolicies.entries()) {
    test(`schema and pure semantic checks reject unsafe source policy ${index + 1}`, () => {
      const config = { ...configuration(), sourceIdentity: policy };
      assert.equal(validateSchema(config), false);
      assert.throws(() => assertTestingSourcePolicy(policy), /source identity/);
      assert.throws(
        () => validate(config, projectId, primaryTests()),
        /testing workflow schema validation failed/
      );
    });
  }

  test('preserves source path case and permits distinct literal case-sensitive roots', () => {
    const sourceIdentity: TestingSourcePolicy = { paths: ['Source', 'source'] };
    const config = { ...configuration(), sourceIdentity };
    assert.doesNotThrow(() => validate(config, projectId, primaryTests()));
    assert.deepEqual(config.sourceIdentity.paths, ['Source', 'source']);
  });

  const invalidSchemaCases: Array<[string, () => unknown]> = [
    ['null', () => null],
    ['empty object', () => ({})],
    ['array', () => []],
    ['wrong version', () => ({ ...configuration(), schemaVersion: 2 })],
    ['missing tests', () => {
      const { tests: _tests, ...rest } = configuration();
      return rest;
    }],
    ['missing workflows', () => {
      const { workflows: _workflows, ...rest } = configuration();
      return rest;
    }],
    ['empty companion', () => ({ ...configuration(), tests: {}, workflows: [] })],
    ['tests array', () => ({ ...configuration(), tests: [] })],
    ['invalid project identity', () => ({ ...configuration(), projectId: 'Invalid identity' })],
    ['unknown top-level property', () => ({ ...configuration(), commands: {} })],
    ['malformed test key', () => changed((config) => {
      config.tests['Not a test ID'] = config.tests.build;
    })],
    ['blank category', () => changed((config) => { config.tests.build.category = '  '; })],
    ['invalid policy mode', () => changed((config) => {
      Object.assign(config.tests.build, { mode: 'manual' });
    })],
    ['non-boolean Run All policy', () => changed((config) => {
      Object.assign(config.tests.build, { includeInRunAll: 'false' });
    })],
    ['empty instruction list', () => changed((config) => { config.tests.launch.instructions = []; })],
    ['blank expected result', () => changed((config) => { config.tests.launch.expectedResult = ''; })],
    ['blank blocked reason', () => changed((config) => { config.tests.build.blockedReason = '\t'; })],
    ['zero deadline', () => changed((config) => { config.tests.build.timeoutSeconds = 0; })],
    ['fractional deadline', () => changed((config) => { config.tests.build.timeoutSeconds = 1.5; })],
    ['excessive deadline', () => changed((config) => { config.tests.build.timeoutSeconds = 86401; })],
    ['empty workflow steps', () => changed((config) => { config.workflows[0].testIds = []; })],
    ['analysis workflow', () => changed((config) => {
      Object.assign(config.workflows[0], { mode: 'analysis' });
    })],
    ['unknown workflow property', () => changed((config) => {
      Object.assign(config.workflows[0], { executable: 'not-a-command-catalog' });
    })],
    ['invalid input type', () => changed((config) => {
      Object.assign(config.tests.launch.inputs![0], { type: 'password' });
    })],
    ['malformed input identity', () => changed((config) => {
      config.tests.launch.inputs![0].id = 'world.name';
    })],
    ['unknown input property', () => changed((config) => {
      Object.assign(config.tests.launch.inputs![0], { executable: 'not-executable' });
    })],
    ['choice without choices', () => changed((config) => {
      delete config.tests.launch.inputs![0].choices;
    })],
    ['empty choices', () => changed((config) => { config.tests.launch.inputs![0].choices = []; })],
    ['duplicate choices', () => changed((config) => {
      config.tests.launch.inputs![0].choices = ['FixtureWorld', 'FixtureWorld'];
    })],
    ['choices on text input', () => changed((config) => {
      config.tests.analyze.inputs![2].choices = ['baseline'];
    })],
    ['blank input default', () => changed((config) => {
      config.tests.analyze.inputs![0].default = '  ';
    })],
    ['newline input default', () => changed((config) => {
      config.tests.analyze.inputs![0].default = 'capture.json\n';
    })],
    ['NUL choice', () => changed((config) => {
      config.tests.launch.inputs![0].choices = ['FixtureWorld\u0000'];
    })],
    ['empty input pattern', () => changed((config) => {
      config.tests.analyze.inputs![2].pattern = '';
    })],
    ['oversize label', () => changed((config) => { config.workflows[0].label = 'a'.repeat(257); })],
    ['oversize description', () => changed((config) => {
      config.workflows[0].description = 'a'.repeat(4097);
    })],
    ['oversize default', () => changed((config) => {
      config.tests.analyze.inputs![0].default = 'a'.repeat(4097);
    })],
    ['oversize pattern', () => changed((config) => {
      config.tests.analyze.inputs![2].pattern = 'a'.repeat(1025);
    })],
    ['too many inputs', () => changed((config) => {
      config.tests.analyze.inputs = Array.from({ length: 33 }, (_, index) => ({
        id: `input${index}`, label: 'Input', type: 'text',
      }));
    })],
    ['too many instructions', () => changed((config) => {
      config.tests.launch.instructions = Array.from({ length: 65 }, () => 'Observe.');
    })],
    ['too many choices', () => changed((config) => {
      config.tests.launch.inputs![0].choices = Array.from({ length: 129 }, (_, i) => `world${i}`);
    })],
    ['too many steps', () => changed((config) => {
      config.workflows[0].testIds = Array.from({ length: 513 }, (_, i) => `check-${i}`);
    })],
    ['too many workflows', () => changed((config) => {
      config.workflows = Array.from({ length: 129 }, (_, i) => ({
        id: `workflow-${i}`, label: 'Checks', mode: 'automated', testIds: ['build'],
      }));
    })],
    ['too many policies', () => changed((config) => {
      config.tests = Object.fromEntries(Array.from({ length: 513 }, (_, i) => [
        `check-${i}`, { category: 'Checks', mode: 'automated' },
      ]));
    })],
  ];

  for (const [label, value] of invalidSchemaCases) {
    test(`schema and runtime both reject ${label}`, () => {
      const candidate = value();
      assert.equal(validateSchema(candidate), false);
      assert.throws(
        () => validate(candidate, projectId, primaryTests()),
        /testing workflow schema validation failed: \//
      );
    });
  }

  for (const key of ['executable', 'args', 'cwd', 'env', 'longRunning']) {
    test(`policy cannot redefine the primary command's ${key}`, () => {
      const config = changed((candidate) => {
        Object.assign(candidate.tests.build, { [key]: 'not-authoritative' });
      });
      assert.equal(validateSchema(config), false);
      assert.throws(() => validate(config, projectId, primaryTests()), /additional properties/);
    });
  }

  test('preserves safe legacy defaults, including unannotated tests in a companion', () => {
    const tests = [
      { id: 'build', label: 'Build' },
      { id: 'legacy', label: 'Legacy check' },
      { id: 'client', label: 'Legacy client', longRunning: true },
    ];
    const config = changed((candidate) => {
      candidate.tests = { build: candidate.tests.build };
      candidate.workflows = [];
    });
    assert.doesNotThrow(() => validate(config, projectId, tests));
    assert.deepEqual(resolveTestPolicy(tests[1]), {
      category: 'Automated checks', mode: 'automated',
    });
    assert.deepEqual(resolveTestPolicy(tests[1], config), resolveTestPolicy(tests[1]));
    const client = resolveTestPolicy(tests[2], config);
    assert.equal(client.mode, 'guided');
    assert.match(client.instructions!.join(' '), /Observe.*human verdict/);
    assert.match(client.expectedResult!, /exit alone does not establish a pass/);
    assert.deepEqual(selectAutomatedTests(tests), tests.slice(0, 2));
  });

  test('allows workflow-only configuration using safe legacy policies', () => {
    const config = changed((candidate) => {
      candidate.tests = {};
      candidate.workflows = [candidate.workflows[0]];
    });
    assert.doesNotThrow(() => validate(config, projectId, [primaryTests()[0]]));
  });

  test('ignores inherited properties rather than treating them as policies', () => {
    assert.equal(
      resolveTestPolicy({ id: 'constructor', label: 'Constructor check' }, configuration()).mode,
      'automated'
    );
  });

  test('rejects project mismatch', () => {
    assert.throws(
      () => validate(configuration(), 'other-project', primaryTests()),
      /projectId .* does not match primary project/
    );
  });

  test('rejects unknown primary policy and workflow references', () => {
    const policy = changed((config) => { config.tests.unknown = config.tests.build; });
    const workflow = changed((config) => { config.workflows[0].testIds = ['unknown']; });
    for (const config of [policy, workflow]) {
      assert.equal(validateSchema(config), true);
      assert.throws(() => validate(config, projectId, primaryTests()), /unknown primary test: unknown/);
    }
  });

  test('caps workflow IDs so summary test IDs fit the existing 64-character contract', () => {
    for (const length of [1, 55, 56]) {
      const config = changed((candidate) => { candidate.workflows[0].id = 'w'.repeat(length); });
      assert.equal(validateSchema(config), length <= 55);
      if (length <= 55) {
        assert.doesNotThrow(() => validate(config, projectId, primaryTests()));
        assert.equal(`workflow-${config.workflows[0].id}`.length, length + 9);
      } else {
        assert.throws(
          () => validate(config, projectId, primaryTests()),
          /\/workflows\/0\/id must NOT have more than 55 characters/
        );
      }
    }
  });

  for (const workflowId of ['checks', 'visual-review', 'w'.repeat(55)]) {
    test(`rejects primary ID collisions with workflow summary ${workflowId}`, () => {
      const config = configuration();
      if (workflowId.length === 55) {
        config.workflows[0].id = workflowId;
      }
      const tests = [
        ...primaryTests(),
        { id: `workflow-${workflowId}`, label: 'Primary check with colliding ID' },
      ];
      assert.equal(validateSchema(config), true);
      assert.throws(
        () => validate(config, projectId, tests),
        /workflow ".*" result test ID "workflow-.*" collides with a primary test ID/
      );
    });
  }

  test('rejects duplicate primary, workflow, step, and input IDs', () => {
    const tests = primaryTests();
    assert.throws(
      () => validate(configuration(), projectId, [...tests, { ...tests[0], label: 'Different label' }]),
      /duplicate primary test id: build/
    );
    const duplicateWorkflow = changed((config) => {
      config.workflows.push({ ...config.workflows[0], label: 'Different label' });
    });
    assert.throws(
      () => validate(duplicateWorkflow, projectId, tests),
      /duplicate workflow id: checks/
    );
    const duplicateStep = changed((config) => { config.workflows[0].testIds.push('build'); });
    assert.equal(validateSchema(duplicateStep), false);
    assert.throws(() => validate(duplicateStep, projectId, tests), /duplicate/);
    const duplicateInput = changed((config) => {
      config.tests.launch.inputs!.push({ id: 'world', label: 'Other world', type: 'text' });
    });
    assert.throws(
      () => validate(duplicateInput, projectId, tests),
      /duplicate input in test "launch" id: world/
    );
  });

  for (const mode of ['automated', 'analysis'] as const) {
    test(`a long-running test cannot bypass guided gating as ${mode}`, () => {
      const config = changed((candidate) => {
        candidate.tests.launch.mode = mode;
        delete candidate.tests.launch.inputs;
      });
      assert.throws(() => validate(config, projectId, primaryTests()), /long-running.*guided/);
      assert.throws(() => resolveTestPolicy(primaryTests()[1], config), /long-running.*guided/);
      assert.throws(() => selectAutomatedTests(primaryTests(), config), /long-running.*guided/);
    });
  }

  test('automated policies cannot collect manual inputs, even with defaults', () => {
    for (const defaultValue of [undefined, 'automatic-looking-default']) {
      const config = changed((candidate) => {
        candidate.tests.build.inputs = [{
          id: 'name', label: 'Name', type: 'text', default: defaultValue,
        }];
      });
      assert.equal(validateSchema(config), false);
      assert.throws(() => validate(config, projectId, primaryTests()), /inputs.*must NOT have more than 0 items/);
    }
  });

  for (const testId of ['launch', 'analyze']) {
    test(`automated workflows cannot depend on ${testId}`, () => {
      const config = changed((candidate) => { candidate.workflows[0].testIds.push(testId); });
      assert.equal(validateSchema(config), true);
      assert.throws(() => validate(config, projectId, primaryTests()), /automated workflow.*cannot include/);
    });
  }

  test('automated workflows cannot depend on legacy long-running defaults', () => {
    const config = changed((candidate) => {
      candidate.tests = { build: candidate.tests.build };
      candidate.workflows = [{
        id: 'legacy', label: 'Legacy', mode: 'automated', testIds: ['client'],
      }];
    });
    assert.throws(
      () => validate(config, projectId, [
        primaryTests()[0], { id: 'client', label: 'Client', longRunning: true },
      ]),
      /automated workflow.*cannot include guided/
    );
  });

  test('Run All preserves identity and order, excluding guided, analysis, blocked, and input policies', () => {
    const tests = [
      { id: 'first', label: 'First', executable: 'fixture-tool' },
      { id: 'guided', label: 'Guided', executable: 'fixture-tool' },
      { id: 'analysis', label: 'Analysis', executable: 'fixture-tool' },
      { id: 'blocked', label: 'Blocked', executable: 'fixture-tool' },
      { id: 'prompted', label: 'Prompted', executable: 'fixture-tool', args: ['${input.value}'] },
      { id: 'last', label: 'Last', executable: 'fixture-tool' },
    ];
    const config: TestingWorkflowConfig = {
      schemaVersion: 1, projectId, workflows: [],
      tests: {
        guided: { category: 'Guided', mode: 'guided' },
        analysis: { category: 'Analysis', mode: 'analysis' },
        blocked: { category: 'Checks', mode: 'automated', blockedReason: 'Needs hardware.' },
        prompted: {
          category: 'Checks', mode: 'automated',
          inputs: [{ id: 'value', label: 'Value', type: 'text', default: 'a default still needs approval' }],
        },
      },
    };
    // Selection remains fail-closed for a caller that skipped companion validation.
    const selected = selectAutomatedTests(tests, config);
    assert.deepEqual(selected, [tests[0], tests[5]]);
    assert.equal(selected[0], tests[0]);
    assert.equal(selected[0].executable, 'fixture-tool');
  });

  test('automated Run All inclusion defaults to true and preserves leaf checks when aggregates opt out', () => {
    const tests = [...primaryTests(), { id: 'leaf', label: 'Independent leaf check' }];
    for (const includeInRunAll of [undefined, true, false]) {
      const config = changed((candidate) => { candidate.tests.build.includeInRunAll = includeInRunAll; });
      assert.equal(validateSchema(config), true);
      assert.doesNotThrow(() => validate(config, projectId, tests));
      assert.deepEqual(
        selectAutomatedTests(tests, config).map((test) => test.id),
        includeInRunAll === false ? ['leaf'] : ['build', 'leaf']
      );
    }
  });

  test('an opted-out automated aggregate remains available for explicit selection and workflows', async () => {
    const config = changed((candidate) => { candidate.tests.build.includeInRunAll = false; });
    const tests = primaryTests();
    assert.doesNotThrow(() => validate(config, projectId, tests));
    const policy = resolveTestPolicy(tests[0], config);
    assert.equal(policy.mode, 'automated');
    assert.equal(policy.blockedReason, undefined);
    assert.equal(policy.includeInRunAll, false);
    assert.deepEqual(selectAutomatedTests(tests, config), []);
    const executed: string[] = [];
    const results = await executeWorkflowSteps(config.workflows[0].testIds, async (testId) => {
      executed.push(testId);
      return { runId: 'explicit-aggregate-run', state: 'passed' };
    });
    assert.deepEqual(executed, ['build']);
    assert.deepEqual(results, [{
      testId: 'build', runId: 'explicit-aggregate-run', state: 'passed',
    }]);
  });

  test('includeInRunAll cannot opt guided or analysis policies into automated execution', () => {
    const config = changed((candidate) => {
      candidate.tests.launch.includeInRunAll = true;
      candidate.tests.analyze.includeInRunAll = true;
    });
    const tests = primaryTests();
    assert.doesNotThrow(() => validate(config, projectId, tests));
    assert.deepEqual(selectAutomatedTests(tests, config), [tests[0]]);
  });

  const undeclaredReferences: Array<[string, Partial<WorkflowTestDefinition>]> = [
    ['args', { args: ['${input.unknown}'] }],
    ['cwd', { cwd: '${input.unknown}/reports' }],
    ['env', { env: { REPORT_NAME: '${input.unknown}' } }],
  ];
  for (const [field, changes] of undeclaredReferences) {
    test(`rejects undeclared primary input references in ${field}`, () => {
      const tests = primaryTests();
      tests[2] = { ...tests[2], ...changes };
      assert.throws(
        () => validate(configuration(), projectId, tests),
        /test "analyze".*references undeclared input "unknown"/
      );
    });
  }

  test('missing policy never permits undeclared inputs, including legacy long-running tests', () => {
    const test = { id: 'legacy', label: 'Legacy', args: ['${input.capture}'] };
    assert.throws(() => resolveTestPolicy(test), /undeclared input "capture"/);
    assert.throws(() => selectAutomatedTests([test]), /undeclared input "capture"/);
    assert.throws(() => resolveTestPolicy({ ...test, longRunning: true }), /undeclared input "capture"/);
    const config = changed((candidate) => { delete candidate.tests.launch; });
    assert.throws(() => validate(config, projectId, primaryTests()), /undeclared input "world"/);
  });

  test('allows ordinary profile variables and repeated declared references without expanding them', () => {
    const tests = primaryTests();
    tests[1].args = [
      '${workspaceFolder}', '${world}', '${userHome}', '${runId}', '${input.world}/${input.world}',
    ];
    tests[1].cwd = '${userHome}/${runId}';
    tests[1].env = { WORLD: '${world}', WORKSPACE: '${workspaceFolder}' };
    const original = structuredClone(tests[1]);
    assert.doesNotThrow(() => validate(configuration(), projectId, tests));
    assert.deepEqual(tests[1], original);
  });

  test('rejects malformed input references before execution', () => {
    for (const reference of ['${input.world', '${input.}', '${input.world name}']) {
      const tests = primaryTests();
      tests[1].args = [reference];
      assert.throws(
        () => validate(configuration(), projectId, tests),
        /malformed input reference|undeclared input/
      );
    }
  });

  test('input IDs are scoped per test rather than globally', () => {
    const config = changed((candidate) => {
      candidate.tests.analyze.inputs!.push({ id: 'world', label: 'World note', type: 'text' });
    });
    assert.doesNotThrow(() => validate(config, projectId, primaryTests()));
  });

  test('validates regex syntax even without a default or input reference', () => {
    const config = changed((candidate) => {
      candidate.tests.analyze.inputs!.push({
        id: 'optionalNote', label: 'Note', type: 'text', pattern: '[',
      });
    });
    assert.equal(validateSchema(config), true);
    assert.throws(() => validate(config, projectId, primaryTests()), /invalid regular expression/);
  });

  test('rejects defaults outside their choices or declared pattern', () => {
    const wrongChoice = changed((config) => { config.tests.launch.inputs![0].default = 'MissingWorld'; });
    const wrongPattern = changed((config) => { config.tests.analyze.inputs![2].default = 'NOT-LOWERCASE'; });
    for (const config of [wrongChoice, wrongPattern]) {
      assert.equal(validateSchema(config), true);
      assert.throws(() => validate(config, projectId, primaryTests()), /declared choices|declared pattern/);
    }
  });

  test('rejects a declared choice that its pattern would make impossible to select', () => {
    const config = changed((candidate) => {
      candidate.tests.launch.inputs![0].pattern = '^FixtureWorld$';
    });
    assert.throws(() => validate(config, projectId, primaryTests()), /declared pattern/);
  });
});

suite('Testing workflow input values', () => {
  const input: WorkflowInput = { id: 'capture', label: 'Capture', type: 'text' };

  test('preserves paths, whitespace, and shell-shaped payloads as inert text', () => {
    for (const value of [
      '  reports/file with spaces.json  ',
      'C:\\captures\\file with spaces.json',
      'captures/quote\'"; $(not-a-command) `literal` & | > report.json',
      '${notExpanded}/capture.json',
    ]) {
      assert.equal(validateWorkflowInput(input, value), value);
    }
  });

  test('leaves file existence and path-type checks to the UI', () => {
    for (const type of ['file', 'directory'] as const) {
      assert.equal(validateWorkflowInput({ ...input, type }, 'not-created/fixture'), 'not-created/fixture');
    }
  });

  test('rejects blank, oversized, NUL, CR, and LF values', () => {
    for (const value of ['', ' \t ', '\u00a0', 'x'.repeat(4097), 'x\u0000y', 'x\ry', 'x\ny', 'x\n']) {
      assert.throws(() => validateWorkflowInput(input, value), /blank|4096 characters|NUL, CR, or LF/);
    }
  });

  test('matches JSON Schema character bounds, including Unicode code points', () => {
    for (const character of ['x', '😀']) {
      for (const length of [4096, 4097]) {
        const value = character.repeat(length);
        const config = changed((candidate) => { candidate.tests.analyze.inputs![0].default = value; });
        assert.equal(validateSchema(config), length === 4096);
        if (length === 4096) {
          assert.equal(validateWorkflowInput(input, value), value);
          assert.doesNotThrow(() => validate(config, projectId, primaryTests()));
        } else {
          assert.throws(() => validateWorkflowInput(input, value), /4096 characters/);
        }
      }
    }
  });

  test('enforces exact choices and a Unicode pattern without rewriting input', () => {
    const choice: WorkflowInput = {
      id: 'world', label: 'World', type: 'choice', choices: ['One', '世界'], pattern: '^\\p{L}+$',
    };
    assert.equal(validateWorkflowInput(choice, '世界'), '世界');
    assert.throws(() => validateWorkflowInput(choice, 'one'), /declared choices/);
    assert.throws(() => validateWorkflowInput(choice, ' One '), /declared choices/);
    assert.throws(() => validateWorkflowInput({ ...input, pattern: '^\\d+$' }, 'not-digits'), /declared pattern/);
    assert.throws(() => validateWorkflowInput({ ...choice, choices: [] }, 'One'), /must declare choices/);
    assert.throws(() => validateWorkflowInput({ ...input, choices: ['One'] }, 'One'), /only choice input/);
  });

  test('rejects invalid regular expressions at the input boundary too', () => {
    for (const pattern of ['[', '(?i)text', '\\a', '', 'x'.repeat(1025)]) {
      assert.throws(
        () => validateWorkflowInput({ ...input, pattern }, 'value'),
        /invalid regular expression|1 to 1024 characters/
      );
    }
  });
});

suite('Testing workflow result qualification', () => {
  test('a guided zero exit cannot become a pass without an explicit human verdict', () => {
    assert.equal(qualifyTestResult('passed', 'guided'), 'awaiting-human-verdict');
    for (const verdict of ['passed', 'failed', 'inconclusive'] as const) {
      assert.equal(qualifyTestResult('passed', 'guided', verdict), verdict);
    }
  });

  test('automated and analysis results retain their machine state', () => {
    for (const mode of ['automated', 'analysis'] as const) {
      assert.equal(qualifyTestResult('passed', mode), 'passed');
      assert.equal(qualifyTestResult('passed', mode, 'failed'), 'passed');
    }
  });

  for (const state of nonPassingStates) {
    test(`human verdicts cannot override process state ${state}`, () => {
      const modes: TestMode[] = ['automated', 'guided', 'analysis'];
      const verdicts: Array<HumanTestVerdict | undefined> = [undefined, 'passed', 'failed', 'inconclusive'];
      for (const mode of modes) {
        for (const verdict of verdicts) {
          assert.equal(qualifyTestResult(state, mode, verdict), state);
        }
      }
    });
  }
});

suite('Testing workflow step execution', () => {
  test('executes strictly in order and retains each receipt', async () => {
    const events: string[] = [];
    const results = await executeWorkflowSteps(['build', 'observe', 'analyze'], async (testId) => {
      events.push(`start:${testId}`);
      await Promise.resolve();
      events.push(`finish:${testId}`);
      return { runId: `run-${testId}`, state: 'passed' };
    });
    assert.deepEqual(events, [
      'start:build', 'finish:build', 'start:observe', 'finish:observe', 'start:analyze', 'finish:analyze',
    ]);
    assert.deepEqual(results, ['build', 'observe', 'analyze'].map((testId) => ({
      testId, runId: `run-${testId}`, state: 'passed',
    })));
  });

  for (const state of nonPassingStates) {
    test(`stops on ${state} and does not execute later steps`, async () => {
      const executed: string[] = [];
      const results = await executeWorkflowSteps(['before', 'stop', 'never'], async (testId) => {
        executed.push(testId);
        return { runId: `run-${testId}`, state: testId === 'stop' ? state : 'passed' };
      });
      assert.deepEqual(executed, ['before', 'stop']);
      assert.deepEqual(results, [
        { testId: 'before', runId: 'run-before', state: 'passed' },
        { testId: 'stop', runId: 'run-stop', state },
      ]);
    });
  }

  test('propagates execution exceptions and never starts following steps', async () => {
    const failure = new Error('Fixture execution failure');
    const executed: string[] = [];
    await assert.rejects(
      executeWorkflowSteps(['before', 'throws', 'never'], async (testId) => {
        executed.push(testId);
        if (testId === 'throws') {
          throw failure;
        }
        return { runId: `run-${testId}`, state: 'passed' };
      }),
      (error) => error === failure
    );
    assert.deepEqual(executed, ['before', 'throws']);
  });

  test('an empty request executes nothing', async () => {
    assert.deepEqual(await executeWorkflowSteps([], async () => {
      assert.fail('An empty workflow must not execute a test.');
    }), []);
  });
});
