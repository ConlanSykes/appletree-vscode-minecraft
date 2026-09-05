import * as vscode from 'vscode';
import {
  CentralTestStore,
  type TestHistoryRun,
  type TestResultEnvelope,
} from './test-store';

interface HistoryTestGroup {
  testId: string;
  label: string;
  runs: TestHistoryRun[];
}

interface HistoryProjectGroup {
  projectId: string;
  workspaceId: string;
  label: string;
  description: string;
  tests: Map<string, HistoryTestGroup>;
}

class TestHistoryNode extends vscode.TreeItem {
  constructor(
    label: string,
    description: string | undefined,
    icon: string,
    readonly children: TestHistoryNode[] = [],
    command?: vscode.Command,
    tooltip?: string
  ) {
    super(
      label,
      children.length
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None
    );
    this.description = description;
    this.iconPath = new vscode.ThemeIcon(icon);
    this.command = command;
    this.tooltip = tooltip;
  }
}

export class TestHistoryTreeProvider
  implements vscode.TreeDataProvider<TestHistoryNode>, vscode.Disposable
{
  private readonly changeEmitter = new vscode.EventEmitter<
    TestHistoryNode | undefined
  >();
  readonly onDidChangeTreeData = this.changeEmitter.event;

  constructor(private readonly store: CentralTestStore) {}

  dispose(): void {
    this.changeEmitter.dispose();
  }

  refresh(): void {
    this.changeEmitter.fire(undefined);
  }

  getTreeItem(element: TestHistoryNode): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: TestHistoryNode): Promise<TestHistoryNode[]> {
    if (element) {
      return element.children;
    }
    const history = await this.store.queryHistory();
    const roots: TestHistoryNode[] = [];
    if (history.catalogError) {
      roots.push(
        new TestHistoryNode(
          'Invalid catalog',
          undefined,
          'error',
          [],
          undefined,
          history.catalogError
        )
      );
    }
    for (const error of history.catalog?.errors ?? []) {
      roots.push(
        new TestHistoryNode(
          error.workspaceName,
          error.state,
          'error',
          [],
          undefined,
          error.message
        )
      );
    }

    const groups = new Map<string, HistoryProjectGroup>();
    for (const project of history.catalog?.projects ?? []) {
      const key = projectKey(project.projectId, project.workspaceId);
      groups.set(key, {
        projectId: project.projectId,
        workspaceId: project.workspaceId,
        label: project.name,
        description: project.workspaceName,
        tests: new Map(
          project.tests.map((test) => [
            test.testId,
            { testId: test.testId, label: test.label, runs: [] },
          ])
        ),
      });
    }

    const invalid: TestHistoryNode[] = [];
    for (const entry of history.runs) {
      if (!entry.valid) {
        invalid.push(
          new TestHistoryNode(
            'Invalid run record',
            entry.relativePath,
            'error',
            [],
            undefined,
            entry.error
          )
        );
        continue;
      }
      const result = entry.result;
      const key = projectKey(result.projectId, result.workspaceId);
      let group = groups.get(key);
      if (!group) {
        group = {
          projectId: result.projectId,
          workspaceId: result.workspaceId,
          label: result.projectId,
          description: 'not in current workspace',
          tests: new Map(),
        };
        groups.set(key, group);
      }
      let test = group.tests.get(result.testId);
      if (!test) {
        test = { testId: result.testId, label: result.testId, runs: [] };
        group.tests.set(result.testId, test);
      }
      test.runs.push(entry);
    }

    for (const group of [...groups.values()].sort(compareProjectGroups)) {
      const tests = [...group.tests.values()]
        .sort((left, right) => left.testId.localeCompare(right.testId))
        .map((test) => testNode(test));
      roots.push(
        new TestHistoryNode(
          group.label,
          group.description,
          'beaker',
          tests,
          undefined,
          `${group.projectId}\n${group.workspaceId}`
        )
      );
    }
    if (invalid.length) {
      roots.push(
        new TestHistoryNode(
          'Invalid records',
          `${invalid.length}`,
          'warning',
          invalid
        )
      );
    }
    if (!roots.length) {
      roots.push(
        new TestHistoryNode(
          'No test catalog yet',
          'Refresh Appletree after adding a v1 project profile',
          'info'
        )
      );
    }
    return roots;
  }
}

export async function openTestResult(
  result: TestResultEnvelope
): Promise<void> {
  const document = await vscode.workspace.openTextDocument({
    language: 'json',
    content: `${JSON.stringify(result, null, 2)}\n`,
  });
  await vscode.window.showTextDocument(document, { preview: true });
}

function testNode(test: HistoryTestGroup): TestHistoryNode {
  const runs = test.runs
    .filter(
      (entry): entry is Extract<TestHistoryRun, { valid: true }> => entry.valid
    )
    .sort((left, right) =>
      right.result.finishedAt.localeCompare(left.result.finishedAt)
    );
  const latest = runs[0];
  return new TestHistoryNode(
    test.label,
    latest
      ? `${latest.result.state} · ${latest.freshness}`
      : 'not run',
    latest ? stateIcon(latest.result.state) : 'circle-outline',
    runs.map((entry) => runNode(entry))
  );
}

function runNode(
  entry: Extract<TestHistoryRun, { valid: true }>
): TestHistoryNode {
  const result = entry.result;
  const finished = new Date(result.finishedAt).toLocaleString();
  return new TestHistoryNode(
    finished,
    `${result.state} · ${entry.freshness}`,
    stateIcon(result.state),
    [],
    {
      command: 'minecraftProjectDeploy.openTestResult',
      title: 'Open test result',
      arguments: [result],
    },
    result.message ?? `${result.durationMillis} ms`
  );
}

function projectKey(projectId: string, workspaceId: string): string {
  return `${projectId}\0${workspaceId}`;
}

function compareProjectGroups(
  left: HistoryProjectGroup,
  right: HistoryProjectGroup
): number {
  return `${left.projectId}\0${left.workspaceId}`.localeCompare(
    `${right.projectId}\0${right.workspaceId}`
  );
}

function stateIcon(state: TestResultEnvelope['state']): string {
  switch (state) {
    case 'passed':
      return 'pass-filled';
    case 'cancelled':
    case 'inconclusive':
    case 'awaiting-human-verdict':
      return 'circle-slash';
    case 'blocked':
    case 'unsupported':
      return 'warning';
    case 'failed':
    case 'error':
      return 'error';
  }
}
