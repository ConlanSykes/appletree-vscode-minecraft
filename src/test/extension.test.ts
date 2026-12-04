import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  type AppletreeApiV1,
  assertNoUnexpandedVariables,
  createProfileValidator,
  expandVariables,
  formatProcessInvocation,
  OperationLocks,
  simpleGlob,
  toTerminalLines,
} from '../extension';

suite('Extension Test Suite', () => {
  test('expands known profile variables without interpreting shell syntax', () => {
    const variables = new Map([
      ['workspaceFolder', '/tmp/My Project'],
      ['world', 'ExampleWorld'],
    ]);

    assert.strictEqual(
      expandVariables('${workspaceFolder}/run/saves/${world}', variables),
      '/tmp/My Project/run/saves/ExampleWorld'
    );
    assert.strictEqual(expandVariables('${unknown}', variables), '${unknown}');
  });

  test('excludes conflicting operations before process spawn', () => {
    const locks = new OperationLocks();
    const release = locks.acquire('file:///project-a', 'Project A', 'Build', [
      'workspace-build',
    ]);
    assert.throws(
      () =>
        locks.acquire('file:///project-a', 'Project A', 'Test', [
          'workspace-build',
        ]),
      /Build in Project A already holds workspace-build/u
    );
    assert.doesNotThrow(() => {
      const releaseOther = locks.acquire(
        'file:///project-b',
        'Project B',
        'Build',
        ['workspace-build']
      );
      releaseOther();
    });
    release();
    assert.doesNotThrow(() =>
      locks.acquire('file:///project-a', 'Project A', 'Test', [
        'workspace-build',
      ])()
    );
  });

  test('accepts profile-defined actions during runtime validation', () => {
    const schema = JSON.parse(
      fs.readFileSync(
        path.join(__dirname, '../../schemas/minecraft-project.schema.json'),
        'utf8'
      )
    ) as object;
    const validate = createProfileValidator(schema);
    const profile = validate({
      schemaVersion: 1,
      projectId: 'fixture-project',
      name: 'Fixture',
      adapter: 'script',
      commands: {
        generateAssets: {
          label: 'Generate assets',
          icon: 'file-media',
          executable: 'bash',
          locks: ['workspace-build'],
        },
      },
    });
    assert.strictEqual(profile.name, 'Fixture');
    assert.strictEqual(
      profile.commands.generateAssets.label,
      'Generate assets'
    );
    assert.throws(
      () =>
        validate({
          schemaVersion: 1,
          projectId: 'broken-project',
          name: 'Broken',
          adapter: 'script',
          commands: { broken: { label: 'Missing executable' } },
        }),
      /schema validation failed/u
    );
  });

  test('host client ownership excludes cross-project launches and builds', () => {
    const locks = new OperationLocks();
    const release = locks.acquire('file:///a', 'Project A', 'Visible run', [
      'workspace-build',
      'minecraft-client',
    ]);
    assert.throws(
      () => locks.acquire('file:///b', 'Project B', 'Second game', ['minecraft-client']),
      /Visible run in Project A/
    );
    assert.throws(
      () => locks.acquire('file:///b', 'Project B', 'Build', ['workspace-build']),
      /minecraft-client/
    );
    release();
    const releaseBuild = locks.acquire('file:///b', 'Project B', 'Build', ['workspace-build']);
    assert.throws(
      () => locks.acquire('file:///a', 'Project A', 'Game', ['workspace-build', 'minecraft-client']),
      /Build in Project B/
    );
    releaseBuild();
    assert.doesNotThrow(() =>
      locks.acquire('file:///a', 'Project A', 'Game', ['workspace-build', 'minecraft-client'])()
    );
  });

  test('a released lease cannot delete a later owner with the same label', () => {
    const locks = new OperationLocks();
    const releaseFirst = locks.acquire('file:///a', 'A', 'Build', ['workspace-build']);
    releaseFirst();
    const releaseSecond = locks.acquire('file:///a', 'A', 'Build', ['workspace-build']);
    releaseFirst();
    assert.throws(
      () => locks.acquire('file:///a', 'A', 'Another build', ['workspace-build']),
      /blocked/
    );
    releaseSecond();
  });

  test('rejects duplicate primary test identities before catalog generation', () => {
    const validate = createProfileValidator(
      JSON.parse(fs.readFileSync(
        path.join(__dirname, '../../schemas/minecraft-project.schema.json'),
        'utf8'
      )) as object
    );
    assert.throws(
      () => validate({
        schemaVersion: 1,
        projectId: 'duplicate-test-fixture',
        name: 'Duplicate test fixture',
        adapter: 'script',
        commands: { test: { label: 'Test', executable: 'true' } },
        tests: [
          { id: 'same', label: 'First', executable: 'true' },
          { id: 'same', label: 'Second', executable: 'true' },
        ],
      }),
      /duplicate test id/
    );
  });

  test('accepts standard world and visual comparison workflows', () => {
    const schema = JSON.parse(
      fs.readFileSync(
        path.join(__dirname, '../../schemas/minecraft-project.schema.json'),
        'utf8'
      )
    ) as object;
    const validate = createProfileValidator(schema);
    const profile = validate({
      schemaVersion: 1,
      projectId: 'visual-fixture',
      name: 'Visual Fixture',
      adapter: 'script',
      commands: {
        launch: {
          label: 'Launch world',
          executable: './project-tool',
          args: ['launch', '${world}'],
        },
        visualPrimary: {
          label: 'Launch primary renderer',
          icon: 'eye',
          executable: './project-tool',
          args: ['visual', 'primary', '${world}'],
        },
        visualBaseline: {
          label: 'Launch baseline renderer',
          icon: 'compare-changes',
          executable: './project-tool',
          args: ['visual', 'baseline', '${world}'],
        },
      },
      worlds: {
        directory: 'run/saves',
        default: 'DevelopmentWorld',
      },
    });

    assert.strictEqual(profile.worlds?.default, 'DevelopmentWorld');
    assert.strictEqual(profile.commands.visualPrimary.icon, 'eye');
  });

  test('requires explicit v1 project identity', () => {
    const schema = JSON.parse(
      fs.readFileSync(
        path.join(__dirname, '../../schemas/minecraft-project.schema.json'),
        'utf8'
      )
    ) as object;
    const validate = createProfileValidator(schema);
    const base = {
      schemaVersion: 1,
      projectId: 'catalog-fixture',
      name: 'Catalog Fixture',
      adapter: 'script',
      commands: { test: { label: 'Test', executable: 'true' } },
    };

    assert.deepEqual(validate(base), base);
    assert.throws(
      () => validate({ ...base, schemaVersion: 2 }),
      /schema validation failed/u
    );
    assert.throws(
      () => validate({ ...base, projectId: 'Not Stable' }),
      /schema validation failed/u
    );
    const { projectId: _projectId, ...withoutProjectId } = base;
    assert.throws(
      () => validate(withoutProjectId),
      /schema validation failed/u
    );
  });

  test('rejects unknown variables before launching project code', () => {
    assert.doesNotThrow(() =>
      assertNoUnexpandedVariables(['/tmp/project', 'ExampleWorld'])
    );
    assert.throws(
      () => assertNoUnexpandedVariables(['/tmp/${unknown}']),
      /unknown variable/u
    );
  });

  test('matches only files selected by a simple deployment glob', () => {
    const matcher = simpleGlob('example-mod-*.jar');

    assert.strictEqual(matcher.test('example-mod-0.1.0.jar'), true);
    assert.strictEqual(matcher.test('example-mod-0.1.0-sources.jar'), true);
    assert.strictEqual(matcher.test('other-mod.jar'), false);
    assert.strictEqual(matcher.test('example-mod-0.1.0.zip'), false);
  });

  test('formats external test output for the VS Code test terminal', () => {
    assert.strictEqual(toTerminalLines('one\ntwo\r\n'), 'one\r\ntwo\r\n');
  });

  test('renders external test invocations without shell execution', () => {
    assert.strictEqual(
      formatProcessInvocation('bash', ['script.sh', 'New World']),
      'bash script.sh "New World"'
    );
  });

  test('isolates catalog identity and command execution across workspace roots', async function () {
    this.timeout(15_000);
    const extension = vscode.extensions.getExtension<AppletreeApiV1>(
      'local-prototype.appletree-minecraft-tools'
    );
    assert.ok(extension);
    const api = await extension.activate();
    const folders = vscode.workspace.workspaceFolders ?? [];
    assert.equal(folders.length, 3);
    const first = folders.find((folder) => folder.name === 'multi-root-a');
    const second = folders.find((folder) => folder.name === 'multi-root-b');
    assert.ok(first);
    assert.ok(second);

    const history = await waitForCatalog(api, 2);
    assert.deepEqual(
      history.catalog?.projects.map((project) => project.projectId).sort(),
      ['fixture-a', 'fixture-b']
    );
    assert.equal(history.catalog?.errors.length, 1);
    assert.equal(
      history.catalog?.errors[0]?.workspaceName,
      'multi-root-invalid'
    );
    assert.equal(history.catalog?.errors[0]?.state, 'invalid');

    const firstMarker = path.join(first.uri.fsPath, '.appletree-target');
    const secondMarker = path.join(second.uri.fsPath, '.appletree-target');
    fs.rmSync(firstMarker, { force: true });
    fs.rmSync(secondMarker, { force: true });
    try {
      const completion = waitForTask('mark', second.uri.toString());
      await vscode.commands.executeCommand(
        'minecraftProjectDeploy.runOperation',
        second.uri.toString(),
        'mark'
      );
      assert.equal(await completion, 0);
      assert.equal(fs.existsSync(firstMarker), false);
      assert.equal(fs.readFileSync(secondMarker, 'utf8'), 'fixture-b');
    } finally {
      fs.rmSync(firstMarker, { force: true });
      fs.rmSync(secondMarker, { force: true });
    }
  });

  test('persists multi-root Test Explorer results in central history', async function () {
    this.timeout(15_000);
    const extension = vscode.extensions.getExtension<AppletreeApiV1>(
      'local-prototype.appletree-minecraft-tools'
    );
    assert.ok(extension);
    const api = await extension.activate();
    const catalog = await waitForCatalog(api, 2);

    for (const project of catalog.catalog!.projects) {
      await vscode.commands.executeCommand(
        'minecraftProjectDeploy.runProjectTest',
        project.projectId,
        project.workspaceId,
        'shared-test'
      );
    }
    const history = await waitForRuns(api, 2);
    const results = history.runs
      .filter((entry) => entry.valid)
      .map((entry) => (entry.valid ? entry : undefined))
      .filter((entry) => entry !== undefined);
    assert.equal(results.length, 2);
    assert.deepEqual(results.map((entry) => entry.result.projectId).sort(), [
      'fixture-a',
      'fixture-b',
    ]);
    for (const entry of results) {
      assert.ok(entry.freshness === 'current' || entry.freshness === 'unknown');
      assert.equal(entry.result.state, 'passed');
      assert.equal(entry.result.testId, 'shared-test');
      const expectedEvidence = entry.result.projectId === 'fixture-b' ? 3 : 1;
      assert.equal(entry.result.evidence.length, expectedEvidence);
      if (entry.result.evidence[0]) {
        assert.match(entry.result.evidence[0].sha256, /^[a-f0-9]{64}$/u);
      }
    }
  });

  test('automated command excludes guided and explicit-only lanes end to end', async function () {
    this.timeout(30_000);
    const api = await fixtureApi();
    const initial = await waitForCatalog(api, 2);
    const project = initial.catalog!.projects.find((entry) => entry.projectId === 'fixture-a');
    assert.ok(project);
    const before = new Set(initial.runs.flatMap((entry) => entry.valid ? [entry.result.runId] : []));
    await vscode.commands.executeCommand(
      'minecraftProjectDeploy.runAutomatedTests',
      project.projectId,
      project.workspaceId
    );
    const created = (await api.queryTestHistory()).runs.flatMap((entry) =>
      entry.valid && !before.has(entry.result.runId) ? [entry.result] : []
    );
    assert.deepEqual(created.map((entry) => entry.testId).sort(), ['automatic-ok', 'shared-test']);
    assert.ok(created.every((entry) => entry.state === 'passed'));
  });

  test('declared workflow stops at the first failed step and persists its summary', async function () {
    this.timeout(30_000);
    const api = await fixtureApi();
    const initial = await waitForCatalog(api, 2);
    const project = initial.catalog!.projects.find((entry) => entry.projectId === 'fixture-a');
    assert.ok(project);
    const before = new Set(initial.runs.flatMap((entry) => entry.valid ? [entry.result.runId] : []));
    await vscode.commands.executeCommand(
      'minecraftProjectDeploy.runTestingWorkflow',
      project.projectId,
      project.workspaceId,
      'stop-on-failure'
    );
    const created = (await api.queryTestHistory()).runs.flatMap((entry) =>
      entry.valid && !before.has(entry.result.runId) ? [entry.result] : []
    );
    assert.deepEqual(created.map((entry) => entry.testId).sort(), [
      'automatic-fail', 'automatic-ok', 'workflow-stop-on-failure',
    ]);
    const summary = created.find((entry) => entry.testId === 'workflow-stop-on-failure');
    assert.ok(summary);
    assert.equal(summary.state, 'failed');
    assert.equal(summary.exitCode, null);
    assert.ok(summary.evidence.some((entry) => entry.relativePath === 'workflow.json'));
  });

  test('explicit selection cannot bypass a blocked runtime declaration', async function () {
    this.timeout(30_000);
    const api = await fixtureApi();
    const initial = await waitForCatalog(api, 2);
    const project = initial.catalog!.projects.find((entry) => entry.projectId === 'fixture-a');
    assert.ok(project);
    const before = new Set(initial.runs.flatMap((entry) => entry.valid ? [entry.result.runId] : []));
    await vscode.commands.executeCommand(
      'minecraftProjectDeploy.runProjectTest',
      project.projectId,
      project.workspaceId,
      'blocked-runtime'
    );
    const created = (await api.queryTestHistory()).runs.flatMap((entry) =>
      entry.valid && !before.has(entry.result.runId) ? [entry.result] : []
    );
    assert.equal(created.length, 1);
    assert.equal(created[0].state, 'blocked');
    assert.equal(created[0].exitCode, null);
    assert.match(created[0].message ?? '', /prerequisites/);
    const commands = await vscode.commands.getCommands(true);
    assert.ok(commands.includes('minecraftProjectDeploy.openTestingHub'));
    assert.ok(commands.includes('minecraftProjectDeploy.cancelTesting'));
  });

  test('source mutation withholds individual and final-workflow passes in the real provider', async function () {
    this.timeout(45_000);
    const api = await fixtureApi();
    const initial = await waitForCatalog(api, 2);
    const project = initial.catalog!.projects.find((entry) => entry.projectId === 'fixture-a');
    const folder = vscode.workspace.workspaceFolders?.find((entry) => entry.name === 'multi-root-a');
    assert.ok(project);
    assert.ok(folder);
    const markers = new Set<string>();
    try {
      let before = new Set(initial.runs.flatMap((entry) => entry.valid ? [entry.result.runId] : []));
      await vscode.commands.executeCommand(
        'minecraftProjectDeploy.runProjectTest',
        project.projectId, project.workspaceId, 'source-drift'
      );
      let history = await api.queryTestHistory();
      const individual = history.runs.flatMap((entry) =>
        entry.valid && !before.has(entry.result.runId) ? [entry.result] : []
      );
      assert.equal(individual.length, 1);
      const individualMarker = path.join(
        folder.uri.fsPath, `source-drift-fixture-${individual[0].runId}.js`
      );
      markers.add(individualMarker);
      assert.equal(individual[0].exitCode, 0);
      assert.equal(individual[0].state, 'inconclusive');
      assert.ok(individual[0].evidence.some((entry) => entry.relativePath === 'source-identity.json'));
      fs.rmSync(individualMarker, { force: true });
      markers.delete(individualMarker);
      before = new Set(history.runs.flatMap((entry) => entry.valid ? [entry.result.runId] : []));
      await vscode.commands.executeCommand(
        'minecraftProjectDeploy.runTestingWorkflow',
        project.projectId, project.workspaceId, 'source-drift-final'
      );
      history = await api.queryTestHistory();
      const created = history.runs.flatMap((entry) =>
        entry.valid && !before.has(entry.result.runId) ? [entry.result] : []
      );
      const finalStep = created.find((entry) => entry.testId === 'source-drift');
      const workflow = created.find((entry) => entry.testId === 'workflow-source-drift-final');
      assert.ok(finalStep);
      assert.ok(workflow);
      markers.add(path.join(
        folder.uri.fsPath, `source-drift-fixture-${finalStep.runId}.js`
      ));
      assert.equal(finalStep.exitCode, 0);
      assert.equal(finalStep.state, 'inconclusive');
      assert.equal(workflow.state, 'inconclusive');
      assert.doesNotMatch(workflow.message ?? '', /^Every declared step completed/);
    } finally {
      for (const marker of markers) {
        fs.rmSync(marker, { force: true });
      }
    }
  });
});

async function fixtureApi(): Promise<AppletreeApiV1> {
  const extension = vscode.extensions.getExtension<AppletreeApiV1>(
    'local-prototype.appletree-minecraft-tools'
  );
  assert.ok(extension);
  return extension.activate();
}

async function waitForCatalog(api: AppletreeApiV1, projectCount: number) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const history = await api.queryTestHistory();
    if (history.catalog?.projects.length === projectCount) {
      return history;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${projectCount} catalog projects.`);
}

async function waitForRuns(api: AppletreeApiV1, runCount: number) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const history = await api.queryTestHistory();
    if (history.runs.filter((entry) => entry.valid).length >= runCount) {
      return history;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${runCount} stored test runs.`);
}

function waitForTask(
  operation: string,
  projectFolder: string
): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      subscription.dispose();
      reject(
        new Error(`Timed out waiting for ${operation} in ${projectFolder}.`)
      );
    }, 10_000);
    const subscription = vscode.tasks.onDidEndTaskProcess((event) => {
      if (
        event.execution.task.definition.operation !== operation ||
        event.execution.task.definition.projectFolder !== projectFolder
      ) {
        return;
      }
      clearTimeout(timer);
      subscription.dispose();
      resolve(event.exitCode);
    });
  });
}
