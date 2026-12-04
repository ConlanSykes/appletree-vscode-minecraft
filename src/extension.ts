import * as os from 'os';
import * as path from 'path';
import { ChildProcess, execFile, spawn } from 'child_process';
import Ajv2020, { ErrorObject, ValidateFunction } from 'ajv/dist/2020';
import * as vscode from 'vscode';
import { PerformanceDashboard } from './performance-dashboard';
import { TestingHub } from './testing-hub';
import type { TestingHubSnapshot } from './testing-hub-model';
import { openTestResult, TestHistoryTreeProvider } from './test-history-view';
import { extractTestMetrics } from './test-metrics';
import {
  createTestingWorkflowValidator,
  executeWorkflowSteps,
  qualifyTestResult,
  resolveTestPolicy,
  selectAutomatedTests,
  validateWorkflowInput,
  type HumanTestVerdict,
  type ProjectWorkflow,
  type TestingWorkflowConfig,
  type TestWorkflowPolicy,
} from './testing-workflow';
import {
  combinedTestingProfileHash,
  runTestProcess,
  withholdProfileQualification,
  type TestProcessOutcome,
} from './testing-runner';
import {
  captureTestingSourceIdentity,
  withholdSourceQualification,
} from './testing-source';
import {
  createInvocationEvidence,
  createQualificationEvidence,
  createSourceIdentityEvidence,
  createWorkflowEvidence,
  preflightTestEvidence,
  preflightWorkflowEvidence,
  type TestingEvidenceContext,
} from './testing-evidence-budget';
import {
  appletreeSchemaVersion,
  type CatalogProjectInput,
  type CatalogError,
  CentralTestStore,
  EvidenceBudgetError,
  classifyResultFreshness,
  createTestCatalog,
  createTestRunId,
  defaultOutputLimitBytes,
  type SchemaValidator,
  sha256Bytes,
  type TestCatalog,
  type TestHistoryExport,
  type TestHistoryFilter,
  type TestResultDraft,
  type TestResultEnvelope,
  type TestResultState,
  type TestEvidencePayload,
  type TestStoreValidators,
  workspaceIdForUri,
} from './test-store';

const taskType = 'minecraft-project';
const source = 'Appletree Minecraft Tools';
const testingWorkflowFile = 'appletree-testing.json';
const standardOperationIcons: Readonly<Record<string, string>> = {
  environment: 'pass',
  buildNative: 'tools',
  build: 'package',
  test: 'beaker',
  launch: 'play',
  visualPrimary: 'eye',
  visualBaseline: 'compare-changes',
  profile: 'pulse',
  profileSummary: 'graph',
  usage: 'dashboard',
};

type Operation = string;

interface ProjectCommand {
  label: string;
  icon?: string;
  executable: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  longRunning?: boolean;
  locks?: string[];
}

interface ProjectTest extends ProjectCommand {
  id: string;
  description?: string;
  storeOutput?: boolean;
}

interface EvidenceConfiguration {
  latestLog?: string;
  crashReportsGlob?: string;
  screenshotsGlob?: string;
}

interface ProjectMetadata {
  loader?: string;
  minecraftVersionProperty?: string;
  modVersionProperty?: string;
  artifactGlob?: string;
  excludeArtifactGlobs?: string[];
}

interface WorldConfiguration {
  directory: string;
  default?: string;
}

interface DeployTarget {
  id: string;
  label: string;
  type: 'copy';
  destination: string;
  cleanMatching?: string;
  requiresConfirmation?: boolean;
  locks?: string[];
}

interface ProjectProfile {
  schemaVersion: 1;
  projectId: string;
  name: string;
  adapter: string;
  platforms?: NodeJS.Platform[];
  architectures?: string[];
  remoteSupported?: boolean;
  metadata?: ProjectMetadata;
  commands: Record<Operation, ProjectCommand>;
  tests?: ProjectTest[];
  evidence?: EvidenceConfiguration;
  worlds?: WorldConfiguration;
  deployTargets?: DeployTarget[];
}

interface LoadedProject {
  folder: vscode.WorkspaceFolder;
  profileUri: vscode.Uri;
  profile: ProjectProfile;
  workspaceId: string;
  profileSha256: string;
  testingWorkflow?: TestingWorkflowConfig;
  properties: Map<string, string>;
}

interface MinecraftTaskDefinition extends vscode.TaskDefinition {
  operation: Operation;
  projectFolder: string;
}

type ProfileValidator = (value: unknown) => ProjectProfile;

class WorldSelectionService {
  constructor(private readonly state: vscode.Memento) {}

  get(project: LoadedProject): string {
    return (
      this.state.get<string>(this.key(project)) ??
      project.profile.worlds?.default ??
      ''
    );
  }

  async choose(project: LoadedProject): Promise<string | undefined> {
    const selected = await promptForWorldSelection(project, this.get(project));
    if (selected !== undefined) {
      await this.state.update(this.key(project), selected);
    }
    return selected;
  }

  private key(project: LoadedProject): string {
    return `selectedWorld:${project.folder.uri.toString()}`;
  }
}

export class OperationLocks {
  private readonly holders = new Map<
    string,
    { owner: string; projectName: string; lock: string; lease: symbol }
  >();

  acquire(
    projectKey: string,
    projectName: string,
    owner: string,
    locks: readonly string[]
  ): () => void {
    const acquired: string[] = [];
    const lease = Symbol(owner);
    for (const lock of locks) {
      const key = lock === 'minecraft-client'
        ? `host\0${lock}`
        : `${projectKey}\0${lock}`;
      const holder = this.holders.get(key) ??
        [...this.holders.values()].find(
          (candidate) =>
            candidate.lease !== lease &&
            ((lock === 'workspace-build' && candidate.lock === 'minecraft-client') ||
              (lock === 'minecraft-client' && candidate.lock === 'workspace-build'))
        );
      if (holder) {
        for (const acquiredKey of acquired) {
          this.holders.delete(acquiredKey);
        }
        throw new Error(
          `Operation blocked: ${holder.owner} in ${holder.projectName} already holds ${holder.lock}.`
        );
      }
      this.holders.set(key, { owner, projectName, lock, lease });
      acquired.push(key);
    }
    return () => {
      for (const key of acquired) {
        if (this.holders.get(key)?.lease === lease) {
          this.holders.delete(key);
        }
      }
    };
  }
}

class ProjectTaskTerminal implements vscode.Pseudoterminal {
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  readonly onDidWrite = this.writeEmitter.event;
  private readonly closeEmitter = new vscode.EventEmitter<number>();
  readonly onDidClose = this.closeEmitter.event;

  private child: ChildProcess | undefined;
  private releaseLocks: (() => void) | undefined;
  private settled = false;

  constructor(
    private readonly project: LoadedProject,
    private readonly command: ProjectCommand,
    private readonly args: string[],
    private readonly cwd: string,
    private readonly env: NodeJS.ProcessEnv,
    private readonly operationLocks: OperationLocks
  ) {}

  open(): void {
    try {
      this.releaseLocks = this.operationLocks.acquire(
        this.project.folder.uri.toString(),
        this.project.folder.name,
        this.command.label,
        this.command.locks ?? []
      );
      this.writeEmitter.fire(
        `> ${formatProcessInvocation(this.command.executable, this.args)}\r\n`
      );
      this.child = spawn(this.command.executable, this.args, {
        cwd: this.cwd,
        env: this.env,
        shell: false,
        detached: process.platform !== 'win32',
      });
      this.child.stdout?.on('data', (chunk: Buffer) =>
        this.writeEmitter.fire(toTerminalLines(chunk.toString()))
      );
      this.child.stderr?.on('data', (chunk: Buffer) =>
        this.writeEmitter.fire(toTerminalLines(chunk.toString()))
      );
      this.child.once('error', (error) => {
        this.writeEmitter.fire(`${messageOf(error)}\r\n`);
        this.finish(1);
      });
      this.child.once('close', (code, signal) => {
        if (signal) {
          this.writeEmitter.fire(`Process exited from signal ${signal}.\r\n`);
        }
        this.finish(code ?? (signal ? 1 : 0));
      });
    } catch (error) {
      this.writeEmitter.fire(`${messageOf(error)}\r\n`);
      this.finish(1);
    }
  }

  close(): void {
    if (this.child) {
      terminateProcessTree(this.child);
    } else {
      this.finish(130);
    }
  }

  private finish(exitCode: number): void {
    if (this.settled) {
      return;
    }
    this.settled = true;
    this.releaseLocks?.();
    this.releaseLocks = undefined;
    this.closeEmitter.fire(exitCode);
    this.writeEmitter.dispose();
    this.closeEmitter.dispose();
  }
}

class ProjectService implements vscode.Disposable {
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changeEmitter.event;

  private cachedProjects: LoadedProject[] | undefined;
  private cachedLoadErrors: CatalogError[] = [];
  private loadingProjects: Promise<LoadedProject[]> | undefined;
  private generation = 0;
  private watchers: vscode.FileSystemWatcher[] = [];

  constructor(
    private readonly validateProfile: ProfileValidator,
    private readonly validateTestingWorkflow: ReturnType<
      typeof createTestingWorkflowValidator
    >
  ) {
    this.resetWatcher();
  }

  dispose(): void {
    for (const watcher of this.watchers) {
      watcher.dispose();
    }
    this.changeEmitter.dispose();
  }

  refresh(): void {
    this.generation += 1;
    this.cachedProjects = undefined;
    this.cachedLoadErrors = [];
    this.loadingProjects = undefined;
    this.resetWatcher();
    this.changeEmitter.fire();
  }

  async getProjects(): Promise<LoadedProject[]> {
    if (!vscode.workspace.isTrusted) {
      return [];
    }
    if (this.cachedProjects) {
      return this.cachedProjects;
    }

    if (this.loadingProjects) {
      return this.loadingProjects;
    }

    const generation = this.generation;
    const loading = this.loadProjects(generation);
    this.loadingProjects = loading;
    try {
      return await loading;
    } finally {
      if (this.loadingProjects === loading) {
        this.loadingProjects = undefined;
      }
    }
  }

  private async loadProjects(generation: number): Promise<LoadedProject[]> {
    const projects: LoadedProject[] = [];
    const loadErrors: CatalogError[] = [];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      try {
        const project = await this.loadProject(folder);
        if (project) {
          projects.push(project);
        }
      } catch (error) {
        const message = messageOf(error);
        loadErrors.push({
          workspaceId: workspaceIdForUri(folder.uri.toString()),
          workspaceName: folder.name,
          state: message.includes('schema validation failed')
            ? 'invalid'
            : 'error',
          message: message.slice(-16384),
        });
      }
    }
    if (this.generation === generation) {
      this.cachedProjects = projects;
      this.cachedLoadErrors = loadErrors;
    }
    return projects;
  }

  async getLoadErrors(): Promise<readonly CatalogError[]> {
    await this.getProjects();
    return this.cachedLoadErrors;
  }

  async getProject(
    folderUri?: vscode.Uri | string
  ): Promise<LoadedProject | undefined> {
    const projects = await this.getProjects();
    if (folderUri === undefined) {
      return projects.length === 1 ? projects[0] : undefined;
    }
    const key =
      typeof folderUri === 'string' ? folderUri : folderUri.toString();
    return projects.find((project) => project.folder.uri.toString() === key);
  }

  async requireProject(
    folderUri?: vscode.Uri | string
  ): Promise<LoadedProject> {
    if (folderUri !== undefined) {
      const project = await this.getProject(folderUri);
      if (project) {
        return project;
      }
      throw new Error(
        'The selected workspace folder has no valid Minecraft project profile.'
      );
    }

    const projects = await this.getProjects();
    if (projects.length === 1) {
      return projects[0];
    }
    if (!projects.length) {
      throw new Error(
        'No minecraft-project.json profile was found in the workspace.'
      );
    }
    const selected = await vscode.window.showQuickPick(
      projects.map((project) => ({
        label: project.profile.name,
        description: project.folder.name,
        project,
      })),
      { placeHolder: 'Choose a Minecraft project', ignoreFocusOut: true }
    );
    if (!selected) {
      throw new Error('No Minecraft project was selected.');
    }
    return selected.project;
  }

  private async loadProject(
    folder: vscode.WorkspaceFolder
  ): Promise<LoadedProject | undefined> {
    const profileFile = vscode.workspace
      .getConfiguration('minecraftProjectDeploy', folder.uri)
      .get<string>('profileFile', 'minecraft-project.json');
    const profileUri = vscode.Uri.joinPath(folder.uri, profileFile);

    try {
      const raw = await vscode.workspace.fs.readFile(profileUri);
      const profileText = new TextDecoder().decode(raw);
      const profile = this.validateProfile(JSON.parse(profileText));
      let workflowRaw: Uint8Array | undefined;
      try {
        workflowRaw = await vscode.workspace.fs.readFile(
          vscode.Uri.joinPath(folder.uri, testingWorkflowFile)
        );
      } catch (error) {
        if (!isFileNotFound(error)) {
          throw error;
        }
      }
      const testingWorkflow =
        workflowRaw === undefined
          ? undefined
          : this.validateTestingWorkflow(
              JSON.parse(new TextDecoder().decode(workflowRaw)),
              profile.projectId,
              profile.tests ?? []
            );
      return {
        folder,
        profileUri,
        profile,
        workspaceId: workspaceIdForUri(folder.uri.toString()),
        profileSha256: combinedTestingProfileHash(raw, workflowRaw),
        testingWorkflow,
        properties: await readProperties(
          vscode.Uri.joinPath(folder.uri, 'gradle.properties')
        ),
      };
    } catch (error) {
      if (isFileNotFound(error)) {
        return undefined;
      }
      throw new Error(
        `Unable to load ${profileFile} from ${folder.name}: ${messageOf(error)}`
      );
    }
  }

  private resetWatcher(): void {
    for (const watcher of this.watchers) {
      watcher.dispose();
    }
    this.watchers = [];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const profileFile = vscode.workspace
        .getConfiguration('minecraftProjectDeploy', folder.uri)
        .get<string>('profileFile', 'minecraft-project.json');
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(folder, profileFile)
      );
      watcher.onDidCreate(() => this.refresh());
      watcher.onDidChange(() => this.refresh());
      watcher.onDidDelete(() => this.refresh());
      this.watchers.push(watcher);
      const workflowWatcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(folder, testingWorkflowFile)
      );
      workflowWatcher.onDidCreate(() => this.refresh());
      workflowWatcher.onDidChange(() => this.refresh());
      workflowWatcher.onDidDelete(() => this.refresh());
      this.watchers.push(workflowWatcher);
      const propertiesWatcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(folder, 'gradle.properties')
      );
      propertiesWatcher.onDidCreate(() => this.refresh());
      propertiesWatcher.onDidChange(() => this.refresh());
      propertiesWatcher.onDidDelete(() => this.refresh());
      this.watchers.push(propertiesWatcher);
    }
  }
}

class ProjectNode extends vscode.TreeItem {
  constructor(
    label: string,
    description: string | undefined,
    icon: string,
    command?: vscode.Command,
    readonly children: ProjectNode[] = []
  ) {
    super(
      label,
      children.length
        ? vscode.TreeItemCollapsibleState.Expanded
        : vscode.TreeItemCollapsibleState.None
    );
    this.description = description;
    this.iconPath = new vscode.ThemeIcon(icon);
    this.command = command;
  }
}

class ProjectTreeProvider
  implements vscode.TreeDataProvider<ProjectNode>, vscode.Disposable
{
  private readonly changeEmitter = new vscode.EventEmitter<
    ProjectNode | undefined
  >();
  readonly onDidChangeTreeData = this.changeEmitter.event;
  private readonly projectChanged: vscode.Disposable;

  constructor(
    private readonly projects: ProjectService,
    private readonly worldSelections: WorldSelectionService
  ) {
    this.projectChanged = projects.onDidChange(() =>
      this.changeEmitter.fire(undefined)
    );
  }

  dispose(): void {
    this.projectChanged.dispose();
    this.changeEmitter.dispose();
  }

  getTreeItem(element: ProjectNode): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: ProjectNode): Promise<ProjectNode[]> {
    if (element) {
      return element.children;
    }
    const nodes = await Promise.all(
      (await this.projects.getProjects()).map((project) =>
        this.projectNode(project)
      )
    );
    nodes.push(
      ...(await this.projects.getLoadErrors()).map(
        (error) =>
          new ProjectNode(
            error.workspaceName,
            error.state,
            'error',
            undefined,
            [new ProjectNode('Profile error', error.message, 'error')]
          )
      )
    );
    return nodes;
  }

  private async projectNode(project: LoadedProject): Promise<ProjectNode> {
    const metadata = project.profile.metadata;
    const minecraftVersion = propertyValue(
      project,
      metadata?.minecraftVersionProperty
    );
    const modVersion = propertyValue(project, metadata?.modVersionProperty);
    const nodes = [
      new ProjectNode(project.profile.name, project.profile.adapter, 'game'),
      new ProjectNode(
        'Host',
        hostDescription(project.profile),
        hostCompatible(project.profile) ? 'vm' : 'warning'
      ),
      new ProjectNode(
        'Loader',
        metadata?.loader ?? 'not specified',
        'symbol-interface'
      ),
      new ProjectNode(
        'Minecraft',
        minecraftVersion ?? 'not detected',
        'versions'
      ),
      new ProjectNode('Mod version', modVersion ?? 'not detected', 'tag'),
      new ProjectNode(
        'Profile',
        path.basename(project.profileUri.fsPath),
        'json',
        {
          command: 'minecraftProjectDeploy.openProfile',
          title: 'Open profile',
          arguments: [project.folder.uri.toString()],
        }
      ),
    ];

    if (project.profile.worlds) {
      nodes.splice(
        5,
        0,
        new ProjectNode(
          'Development world',
          this.worldSelections.get(project) || 'not selected',
          'globe',
          {
            command: 'minecraftProjectDeploy.selectWorld',
            title: 'Select development world',
            arguments: [project.folder.uri.toString()],
          }
        )
      );
    }

    const artifact = await findArtifact(project);
    nodes.push(
      new ProjectNode(
        'Artifact',
        artifact ? path.basename(artifact.fsPath) : 'build required',
        artifact ? 'package' : 'circle-slash',
        artifact
          ? {
              command: 'revealFileInOS',
              title: 'Reveal artifact',
              arguments: [artifact],
            }
          : undefined
      )
    );
    return new ProjectNode(
      project.profile.name,
      project.folder.name,
      'game',
      undefined,
      nodes
    );
  }
}

class ActionsTreeProvider
  implements vscode.TreeDataProvider<ProjectNode>, vscode.Disposable
{
  private readonly changeEmitter = new vscode.EventEmitter<
    ProjectNode | undefined
  >();
  readonly onDidChangeTreeData = this.changeEmitter.event;
  private readonly projectChanged: vscode.Disposable;

  constructor(
    private readonly projects: ProjectService,
    private readonly worldSelections: WorldSelectionService
  ) {
    this.projectChanged = projects.onDidChange(() =>
      this.changeEmitter.fire(undefined)
    );
  }

  dispose(): void {
    this.projectChanged.dispose();
    this.changeEmitter.dispose();
  }

  getTreeItem(element: ProjectNode): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: ProjectNode): Promise<ProjectNode[]> {
    if (element) {
      return element.children;
    }
    return (await this.projects.getProjects()).map((project) =>
      this.projectNode(project)
    );
  }

  private projectNode(project: LoadedProject): ProjectNode {
    const nodes: ProjectNode[] = [];
    if (project.profile.worlds) {
      nodes.push(
        new ProjectNode(
          'Select development world…',
          this.worldSelections.get(project) || 'not selected',
          'globe',
          {
            command: 'minecraftProjectDeploy.selectWorld',
            title: 'Select development world',
            arguments: [project.folder.uri.toString()],
          }
        )
      );
    }
    nodes.push(
      ...Object.entries(project.profile.commands).map(
        ([operation, command]) =>
          new ProjectNode(
            command.label,
            command.args?.some((argument) => argument.includes('${world}'))
              ? this.worldSelections.get(project) || 'world required'
              : undefined,
            command.icon ?? standardOperationIcons[operation] ?? 'run',
            {
              command: 'minecraftProjectDeploy.runOperation',
              title: command.label,
              arguments: [project.folder.uri.toString(), operation],
            }
          )
      )
    );

    if (project.profile.deployTargets?.length) {
      nodes.push(
        new ProjectNode('Deploy mod artifact…', undefined, 'cloud-upload', {
          command: 'minecraftProjectDeploy.deploy',
          title: 'Deploy mod artifact',
          arguments: [project.folder.uri.toString()],
        })
      );
    }
    return new ProjectNode(
      project.profile.name,
      project.folder.name,
      'game',
      undefined,
      nodes
    );
  }
}

class EvidenceTreeProvider
  implements vscode.TreeDataProvider<ProjectNode>, vscode.Disposable
{
  private readonly changeEmitter = new vscode.EventEmitter<
    ProjectNode | undefined
  >();
  readonly onDidChangeTreeData = this.changeEmitter.event;
  private readonly projectChanged: vscode.Disposable;

  constructor(private readonly projects: ProjectService) {
    this.projectChanged = projects.onDidChange(() =>
      this.changeEmitter.fire(undefined)
    );
  }

  dispose(): void {
    this.projectChanged.dispose();
    this.changeEmitter.dispose();
  }

  getTreeItem(element: ProjectNode): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: ProjectNode): Promise<ProjectNode[]> {
    if (element) {
      return element.children;
    }
    const roots: ProjectNode[] = [];
    for (const project of await this.projects.getProjects()) {
      const node = await this.projectNode(project);
      if (node) {
        roots.push(node);
      }
    }
    return roots;
  }

  private async projectNode(
    project: LoadedProject
  ): Promise<ProjectNode | undefined> {
    const evidence = project.profile.evidence;
    if (!evidence) {
      return undefined;
    }
    const nodes: ProjectNode[] = [];
    if (evidence.latestLog) {
      const log = vscode.Uri.joinPath(project.folder.uri, evidence.latestLog);
      let description = 'not found';
      try {
        description = formatModifiedTime(
          (await vscode.workspace.fs.stat(log)).mtime
        );
      } catch (error) {
        if (!isFileNotFound(error)) {
          throw error;
        }
      }
      nodes.push(
        new ProjectNode('Latest log', description, 'output', {
          command: 'minecraftProjectDeploy.openLatestLog',
          title: 'Open latest Minecraft log',
          arguments: [project.folder.uri.toString()],
        })
      );
    }
    if (evidence.crashReportsGlob) {
      const crash = await findNewestFile(
        project.folder,
        evidence.crashReportsGlob
      );
      nodes.push(
        new ProjectNode(
          'Latest crash report',
          crash ? path.basename(crash.fsPath) : 'none',
          crash ? 'bug' : 'pass',
          crash
            ? {
                command: 'minecraftProjectDeploy.openLatestCrash',
                title: 'Open latest crash report',
                arguments: [project.folder.uri.toString()],
              }
            : undefined
        )
      );
    }
    if (evidence.screenshotsGlob) {
      const screenshots = await vscode.workspace.findFiles(
        new vscode.RelativePattern(project.folder, evidence.screenshotsGlob),
        undefined,
        1000
      );
      nodes.push(
        new ProjectNode(
          'Screenshots',
          `${screenshots.length}`,
          'device-camera',
          {
            command: 'minecraftProjectDeploy.openScreenshots',
            title: 'Open Minecraft screenshots',
            arguments: [project.folder.uri.toString()],
          }
        )
      );
    }
    return new ProjectNode(
      project.profile.name,
      project.folder.name,
      'game',
      undefined,
      nodes
    );
  }
}

class MinecraftTaskProvider implements vscode.TaskProvider {
  constructor(
    private readonly projects: ProjectService,
    private readonly operationLocks: OperationLocks,
    private readonly worldSelections: WorldSelectionService
  ) {}

  async provideTasks(): Promise<vscode.Task[]> {
    if (!vscode.workspace.isTrusted) {
      return [];
    }
    const tasks: vscode.Task[] = [];
    for (const project of await this.projects.getProjects()) {
      if (
        !hostCompatible(project.profile) ||
        (project.profile.remoteSupported === false && vscode.env.remoteName)
      ) {
        continue;
      }
      for (const operation of Object.keys(project.profile.commands)) {
        const task = await createTask(
          project,
          operation,
          false,
          this.operationLocks,
          this.worldSelections
        );
        if (task) {
          tasks.push(task);
        }
      }
    }
    return tasks;
  }

  async resolveTask(task: vscode.Task): Promise<vscode.Task | undefined> {
    if (!vscode.workspace.isTrusted) {
      return undefined;
    }
    const operation = task.definition.operation;
    if (typeof operation !== 'string' || !operation) {
      return undefined;
    }
    const projectFolder = task.definition.projectFolder;
    if (typeof projectFolder !== 'string' || !projectFolder) {
      return undefined;
    }
    try {
      const project = await this.projects.requireProject(projectFolder);
      requireCompatibleHost(project.profile);
      if (!project.profile.commands[operation]) {
        return undefined;
      }
      return createTask(
        project,
        operation,
        false,
        this.operationLocks,
        this.worldSelections
      );
    } catch {
      return undefined;
    }
  }
}

class MinecraftTestProvider implements vscode.Disposable {
  private readonly controller = vscode.tests.createTestController(
    'minecraftProjectDeploy.tests',
    'Minecraft Project Tests'
  );
  private readonly projectChanged: vscode.Disposable;
  private readonly testsByItem = new WeakMap<vscode.TestItem, ProjectTest>();
  private readonly policiesByItem = new WeakMap<
    vscode.TestItem,
    TestWorkflowPolicy
  >();
  private activeCancellation: vscode.CancellationTokenSource | undefined;
  private refreshPending = false;
  private hubSnapshot: TestingHubSnapshot | undefined;
  private activeProgress:
    | vscode.Progress<{ message?: string; increment?: number }>
    | undefined;
  private readonly testItems = new Map<
    string,
    {
      item: vscode.TestItem;
      projectId: string;
      workspaceId: string;
      testId: string;
      projectName: string;
      testLabel: string;
    }
  >();

  constructor(
    private readonly projects: ProjectService,
    private readonly operationLocks: OperationLocks,
    private readonly testStore: CentralTestStore,
    private readonly worldSelections: WorldSelectionService,
    private readonly historyChanged: () => void
  ) {
    this.controller.resolveHandler = async () => this.refresh();
    this.controller.refreshHandler = async () => this.refresh();
    this.controller.createRunProfile(
      'Run automated checks',
      vscode.TestRunProfileKind.Run,
      (request, token) => showError(() => this.run(request, token)),
      true,
      new vscode.TestTag('automated')
    );
    this.controller.createRunProfile(
      'Run selected guided test',
      vscode.TestRunProfileKind.Run,
      (request, token) => showError(() => this.run(request, token, true)),
      false,
      new vscode.TestTag('guided')
    );
    this.controller.createRunProfile(
      'Analyze selected evidence',
      vscode.TestRunProfileKind.Run,
      (request, token) => showError(() => this.run(request, token, true)),
      false,
      new vscode.TestTag('analysis')
    );
    this.projectChanged = projects.onDidChange(() => {
      void this.refresh();
    });
    void this.refresh();
  }

  dispose(): void {
    this.activeCancellation?.cancel();
    this.projectChanged.dispose();
    this.controller.dispose();
  }

  private async refresh(): Promise<void> {
    if (this.activeCancellation) {
      this.refreshPending = true;
      return;
    }
    this.controller.items.replace([]);
    this.testItems.clear();
    if (!vscode.workspace.isTrusted) {
      return;
    }

    let projects: LoadedProject[];
    try {
      projects = await this.projects.getProjects();
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Unable to refresh the test catalog: ${messageOf(error)}`
      );
      return;
    }
    for (const project of projects) {
      if (
        !project.profile.tests?.length ||
        !hostCompatible(project.profile) ||
        (project.profile.remoteSupported === false && vscode.env.remoteName)
      ) {
        continue;
      }

      const projectItem = this.controller.createTestItem(
        `project:${project.profile.projectId}:${project.workspaceId}`,
        project.profile.name,
        project.folder.uri
      );
      projectItem.description =
        `${project.folder.name} · ${project.profile.metadata?.loader ?? project.profile.adapter} ${propertyValue(project, project.profile.metadata?.minecraftVersionProperty) ?? ''}`.trim();
      const categories = new Map<string, vscode.TestItem>();
      for (const definition of project.profile.tests) {
        const policy = resolveTestPolicy(
          definition,
          project.testingWorkflow
        );
        const categoryKey = `${policy.category}\0${policy.mode}`;
        let category = categories.get(categoryKey);
        if (!category) {
          category = this.controller.createTestItem(
            `${projectItem.id}:group:${sha256Bytes(categoryKey).slice(0, 16)}`,
            `${policy.category} · ${policy.mode}`,
            project.folder.uri
          );
          categories.set(categoryKey, category);
          projectItem.children.add(category);
        }
        const item = this.controller.createTestItem(
          `${projectItem.id}:test:${definition.id}`,
          definition.label,
          project.folder.uri
        );
        item.description = policy.blockedReason
          ? `${policy.mode} · blocked`
          : policy.mode;
        item.tags = [new vscode.TestTag(policy.mode)];
        category.children.add(item);
        this.testsByItem.set(item, definition);
        this.policiesByItem.set(item, policy);
        this.testItems.set(
          testIdentityKey(
            project.profile.projectId,
            project.workspaceId,
            definition.id
          ),
          {
            item,
            projectId: project.profile.projectId,
            workspaceId: project.workspaceId,
            testId: definition.id,
            projectName: project.profile.name,
            testLabel: definition.label,
          }
        );
      }
      this.controller.items.add(projectItem);
    }
    await this.trySynchronizeCatalog(projects);
  }

  async runTest(
    projectId?: string,
    workspaceId?: string,
    testId?: string
  ): Promise<void> {
    this.requireIdle();
    await this.refresh();
    const hasIdentity =
      projectId !== undefined ||
      workspaceId !== undefined ||
      testId !== undefined;
    let selected;
    if (hasIdentity) {
      if (!projectId || !workspaceId || !testId) {
        throw new Error(
          'A complete projectId, workspaceId, and testId is required.'
        );
      }
      selected = this.testItems.get(
        testIdentityKey(projectId, workspaceId, testId)
      );
      if (!selected) {
        throw new Error('The requested Appletree test identity was not found.');
      }
    } else {
      const choice = await vscode.window.showQuickPick(
        [...this.testItems.values()].map((candidate) => ({
          label: candidate.testLabel,
          description: `${candidate.projectName} · ${candidate.testId}`,
          candidate,
        })),
        { placeHolder: 'Choose a project test', ignoreFocusOut: true }
      );
      selected = choice?.candidate;
    }
    if (!selected) {
      return;
    }
    await this.run(new vscode.TestRunRequest([selected.item]), undefined, true);
  }

  private async run(
    request: vscode.TestRunRequest,
    token?: vscode.CancellationToken,
    allowExplicitNonAutomated = false
  ): Promise<void> {
    await this.withExecution(
      'Appletree: running selected checks',
      (ownedToken) => this.performRun(request, ownedToken, allowExplicitNonAutomated),
      token
    );
  }

  private async performRun(
    request: vscode.TestRunRequest,
    token: vscode.CancellationToken,
    allowExplicitNonAutomated: boolean
  ): Promise<void> {
    const run = this.controller.createTestRun(request);
    const selected = collectRunnableTests(
      request,
      this.controller.items,
      this.testsByItem
    ).filter((item) => {
      const policy = this.policiesByItem.get(item);
      const explicitSingle =
        request.include?.length === 1 && request.include[0] === item;
      return (
        (policy?.mode === 'automated' &&
          (policy.includeInRunAll !== false || explicitSingle)) ||
        (allowExplicitNonAutomated && explicitSingle)
      );
    });
    try {
      requireTrust();
      if (!selected.length) {
        run.appendOutput(
          'Run All contains automated checks only. Select a guided test, analysis, or declared workflow explicitly.\r\n'
        );
        void vscode.window.showInformationMessage(
          'No automated checks selected. Game workflows and analyses require explicit selection.'
        );
        return;
      }
      await this.trySynchronizeCatalog(await this.projects.getProjects());

      for (const item of selected) {
        if (token.isCancellationRequested) {
          run.skipped(item);
          continue;
        }
        const definition = this.testsByItem.get(item);
        if (!definition) {
          continue;
        }
        try {
          const folder = vscode.workspace.getWorkspaceFolder(item.uri!);
          if (!folder) {
            throw new Error(
              'The test project workspace folder is unavailable.'
            );
          }
          const project = await this.projects.requireProject(folder.uri);
          const currentDefinition = project.profile.tests?.find(
            (candidate) => candidate.id === definition.id
          );
          if (!currentDefinition) {
            throw new Error('The selected test was removed from the profile.');
          }
          run.enqueued(item);
          await this.runOne(project, item, currentDefinition, run, token);
        } catch (error) {
          const message = new vscode.TestMessage(messageOf(error));
          run.errored(item, message);
          run.appendOutput(`${message.message}\r\n`, undefined, item);
        }
      }
    } catch (error) {
      const message = new vscode.TestMessage(messageOf(error));
      for (const item of selected) {
        run.errored(item, message);
      }
      run.appendOutput(`${message.message}\r\n`);
    } finally {
      run.end();
    }
  }

  async getHubSnapshot(): Promise<TestingHubSnapshot> {
    if (this.activeCancellation) {
      return this.hubSnapshot
        ? { ...this.hubSnapshot, busy: true }
        : {
            projects: [],
            issues: ['A test is active. Catalog inspection resumes after completion.'],
            busy: true,
          };
    }
    if (!vscode.workspace.isTrusted) {
      return {
        projects: [],
        issues: ['Workspace Trust is required to load project testing declarations.'],
        busy: false,
      };
    }
    const projects = await this.projects.getProjects();
    const errors = await this.projects.getLoadErrors();
    const catalog = createTestCatalog(
      await this.catalogInputs(projects),
      new Date(),
      errors
    );
    const history = await this.testStore.queryHistory();
    const latest = new Map<string, TestResultEnvelope>();
    const issues = errors.map(
      (error) => `${error.workspaceName}: ${error.message}`
    );
    if (history.catalogError) {
      issues.push(history.catalogError);
    }
    for (const entry of history.runs) {
      if (!entry.valid) {
        issues.push(`Invalid history record ${entry.relativePath}: ${entry.error}`);
        continue;
      }
      const result = entry.result;
      const key = testIdentityKey(
        result.projectId,
        result.workspaceId,
        result.testId
      );
      const previous = latest.get(key);
      if (
        !previous ||
        Date.parse(result.finishedAt) > Date.parse(previous.finishedAt)
      ) {
        latest.set(key, result);
      }
    }
    const snapshot: TestingHubSnapshot = {
      busy: false,
      issues,
      projects: projects.map((project, index) => {
        let hostBlock: string | undefined;
        try {
          requireCompatibleHost(project.profile);
        } catch (error) {
          hostBlock = messageOf(error);
        }
        return {
          projectId: project.profile.projectId,
          workspaceId: project.workspaceId,
          name: project.profile.name,
          workspaceName: project.folder.name,
          sourceRevision: catalog.projects[index].sourceRevision,
          profileSha256: project.profileSha256,
          tests: (project.profile.tests ?? []).map((definition) => {
            const policy = resolveTestPolicy(definition, project.testingWorkflow);
            const result = latest.get(
              testIdentityKey(
                project.profile.projectId,
                project.workspaceId,
                definition.id
              )
            );
            const processOnlyPass =
              policy.mode === 'guided' &&
              result?.state === 'passed' &&
              !result.evidence.some(
                (evidence) =>
                  evidence.kind === 'other' &&
                  evidence.relativePath === 'qualification.json' &&
                  !evidence.truncated
              );
            const freshness = result
              ? classifyResultFreshness(result, catalog)
              : 'unknown';
            return {
              testId: definition.id,
              label: definition.label,
              description: definition.description,
              category: policy.category,
              mode: policy.mode,
              includeInRunAll: policy.includeInRunAll,
              requiresInputs: Boolean(policy.inputs?.length),
              blockedReason: hostBlock ?? policy.blockedReason,
              latest: result
                ? {
                    runId: result.runId,
                    state: result.state,
                    freshness:
                      processOnlyPass && freshness === 'current'
                        ? 'unknown' as const
                        : freshness,
                    finishedAt: result.finishedAt,
                    durationMillis: result.durationMillis,
                    message: processOnlyPass
                      ? 'Historical process-only pass: no recorded human qualification.'
                      : result.message,
                  }
                : undefined,
            };
          }),
          workflows: (project.testingWorkflow?.workflows ?? []).map((workflow) => {
            const blocked = workflow.testIds
              .map((testId) => {
                const definition = project.profile.tests?.find(
                  (test) => test.id === testId
                );
                return definition
                  ? resolveTestPolicy(definition, project.testingWorkflow)
                      .blockedReason
                  : `Unknown test ${testId}`;
              })
              .find((reason) => reason !== undefined);
            return {
              workflowId: workflow.id,
              label: workflow.label,
              description: workflow.description,
              mode: workflow.mode,
              testIds: workflow.testIds,
              blockedReason: hostBlock ?? blocked,
            };
          }),
        };
      }),
    };
    this.hubSnapshot = snapshot;
    return snapshot;
  }

  cancel(): void {
    if (!this.activeCancellation) {
      throw new Error('There is no owned Appletree test or workflow to cancel.');
    }
    this.activeCancellation.cancel();
  }

  get busy(): boolean {
    return this.activeCancellation !== undefined;
  }

  async runAutomated(projectId: string, workspaceId: string): Promise<void> {
    this.requireIdle();
    await this.refresh();
    const project = await this.requireTestProject(projectId, workspaceId);
    const definitions = selectAutomatedTests(
      project.profile.tests ?? [],
      project.testingWorkflow
    );
    if (!definitions.length) {
      throw new Error('This project has no eligible automated Run All checks.');
    }
    const items = definitions.map((definition) =>
      this.requireTestItem(project, definition.id)
    );
    await this.run(new vscode.TestRunRequest(items));
  }

  async runWorkflow(
    projectId: string,
    workspaceId: string,
    workflowId: string
  ): Promise<void> {
    this.requireIdle();
    await this.refresh();
    const project = await this.requireTestProject(projectId, workspaceId);
    const workflow = project.testingWorkflow?.workflows.find(
      (candidate) => candidate.id === workflowId
    );
    if (!workflow) {
      throw new Error('The requested workflow is not declared by this project.');
    }
    await this.withExecution(`Appletree: ${workflow.label}`, async (token) => {
      await this.executeDeclaredWorkflow(project, workflow, token);
    });
  }

  private requireIdle(): void {
    if (this.activeCancellation) {
      throw new Error(
        'Another Appletree test or workflow is active. Wait or cancel that owned run first.'
      );
    }
  }

  private async withExecution(
    title: string,
    action: (token: vscode.CancellationToken) => Promise<void>,
    parent?: vscode.CancellationToken
  ): Promise<void> {
    requireTrust();
    this.requireIdle();
    const cancellation = new vscode.CancellationTokenSource();
    this.activeCancellation = cancellation;
    const parentSubscription = parent?.onCancellationRequested(() =>
      cancellation.cancel()
    );
    if (parent?.isCancellationRequested) {
      cancellation.cancel();
    }
    this.historyChanged();
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title, cancellable: true },
        async (progress, token) => {
          this.activeProgress = progress;
          const subscription = token.onCancellationRequested(() =>
            cancellation.cancel()
          );
          try {
            await action(cancellation.token);
          } finally {
            subscription.dispose();
          }
        }
      );
    } finally {
      parentSubscription?.dispose();
      cancellation.dispose();
      this.activeCancellation = undefined;
      this.activeProgress = undefined;
      if (this.refreshPending) {
        this.refreshPending = false;
        await this.refresh();
      }
      this.historyChanged();
    }
  }

  private async requireTestProject(
    projectId: string,
    workspaceId: string
  ): Promise<LoadedProject> {
    requireTrust();
    const project = (await this.projects.getProjects()).find(
      (candidate) =>
        candidate.profile.projectId === projectId &&
        candidate.workspaceId === workspaceId
    );
    if (!project) {
      throw new Error('The requested project/workspace identity is unavailable.');
    }
    return project;
  }

  private requireTestItem(project: LoadedProject, testId: string): vscode.TestItem {
    const entry = this.testItems.get(
      testIdentityKey(project.profile.projectId, project.workspaceId, testId)
    );
    if (!entry) {
      throw new Error(`Test ${testId} is unavailable in the current host catalog.`);
    }
    return entry.item;
  }

  private async catalogInputs(
    projects: readonly LoadedProject[]
  ): Promise<CatalogProjectInput[]> {
    return Promise.all(
      projects.map(async (project) => ({
        projectId: project.profile.projectId,
        name: project.profile.name,
        workspaceId: project.workspaceId,
        workspaceName: project.folder.name,
        profileSchemaVersion: project.profile.schemaVersion,
        profileSha256: project.profileSha256,
        sourceRevision: await readSourceRevision(project.folder.uri.fsPath),
        tests: [
          ...(project.profile.tests ?? []).map((test) => ({
            testId: test.id,
            label: test.label,
            ...(test.description ? { description: test.description } : {}),
          })),
          ...(project.testingWorkflow?.workflows ?? []).map((workflow) => ({
            testId: `workflow-${workflow.id}`,
            label: `Workflow: ${workflow.label}`,
            ...(workflow.description ? { description: workflow.description } : {}),
          })),
        ],
      }))
    );
  }

  private async executeDeclaredWorkflow(
    project: LoadedProject,
    workflow: ProjectWorkflow,
    token: vscode.CancellationToken
  ): Promise<void> {
    const definitions = workflow.testIds.map((testId) => {
      const definition = project.profile.tests?.find((test) => test.id === testId);
      if (!definition) {
        throw new Error(`Workflow references missing test ${testId}.`);
      }
      const policy = resolveTestPolicy(definition, project.testingWorkflow);
      if (policy.blockedReason) {
        throw new Error(`Workflow blocked at ${testId}: ${policy.blockedReason}`);
      }
      return definition;
    });
    requireCompatibleHost(project.profile);
    const startedAt = new Date();
    const runId = createTestRunId(startedAt);
    const world = this.worldSelections.get(project);
    const evidenceContext = testingEvidenceContext(
      project, runId, `workflow-${workflow.id}`
    );
    preflightWorkflowEvidence(
      evidenceContext, workflow, project.testingWorkflow?.sourceIdentity, world
    );
    if (workflow.mode === 'guided') {
      const approval = await vscode.window.showQuickPick(
        [{
          label: 'Run this guided workflow',
          detail: definitions.map((test, index) => `${index + 1}. ${test.label}`).join('\n'),
        }],
        {
          title: `${project.profile.name}: ${workflow.label}`,
          placeHolder: 'Game steps require observation and a separate verdict; nothing starts without approval.',
          ignoreFocusOut: true,
        },
        token
      );
      if (!approval) {
        return;
      }
    }
    const before = await readSourceRevision(project.folder.uri.fsPath);
    const sourceBefore = await captureTestingSourceIdentity(
      project.folder.uri.fsPath,
      project.testingWorkflow?.sourceIdentity
    );
    const run = this.controller.createTestRun(
      new vscode.TestRunRequest(
        definitions.map((definition) => this.requireTestItem(project, definition.id))
      )
    );
    const steps: Array<{ testId: string; runId: string; state: TestResultState }> = [];
    let state: TestResultState = 'error';
    let message: string | null = null;
    let sourceDriftReason: string | null = null;
    try {
      if (!sourceBefore.available) {
        sourceDriftReason = sourceBefore.reason;
        throw new Error(`Source qualification unavailable: ${sourceBefore.reason}`);
      }
      await executeWorkflowSteps(workflow.testIds, async (testId) => {
        if (await readCurrentTestingProfileHash(project) !== project.profileSha256) {
          throw new Error('Project testing declarations changed during the workflow.');
        }
        const sourceNow = await captureTestingSourceIdentity(
          project.folder.uri.fsPath,
          project.testingWorkflow?.sourceIdentity
        );
        const qualification = withholdSourceQualification(
          'passed', sourceBefore, sourceNow
        );
        if (qualification.state !== 'passed') {
          sourceDriftReason = qualification.reason ?? 'Source identity changed.';
          throw new Error(sourceDriftReason);
        }
        const definition = definitions.find((test) => test.id === testId);
        if (!definition) {
          throw new Error(`Workflow test ${testId} is no longer available.`);
        }
        const item = this.requireTestItem(project, testId);
        run.enqueued(item);
        this.activeProgress?.report({
          message: `${steps.length + 1}/${workflow.testIds.length}: ${definition.label}`,
        });
        const result = await this.runOne(project, item, definition, run, token, world);
        steps.push({ testId, runId: result.runId, state: result.state });
        return { runId: result.runId, state: result.state };
      });
      const last = steps.at(-1);
      state = token.isCancellationRequested
        ? 'cancelled'
        : last?.state === 'passed' && steps.length === workflow.testIds.length
          ? 'passed'
          : last?.state ?? 'error';
      message = state === 'passed'
        ? 'Every declared step completed with its required qualification.'
        : `Workflow stopped after ${last?.testId ?? 'no executed step'}: ${state}. Later steps were not run.`;
    } catch (error) {
      state = sourceDriftReason ? 'inconclusive' : 'error';
      message = messageOf(error);
      run.appendOutput(`${message}\r\n`);
    } finally {
      run.end();
    }
    const after = await readSourceRevision(project.folder.uri.fsPath);
    const sourceAfter = await captureTestingSourceIdentity(
      project.folder.uri.fsPath,
      project.testingWorkflow?.sourceIdentity
    );
    const sourceQualification = withholdSourceQualification(
      state, sourceBefore, sourceAfter
    );
    const previouslyPassed = state === 'passed';
    state = sourceQualification.state;
    if (sourceQualification.reason) {
      message = previouslyPassed
        ? `Steps completed, but workflow qualification is withheld: ${sourceQualification.reason}`
        : [message, sourceQualification.reason].filter(Boolean).join('\n');
    }
    const profileQualification = await qualifyCurrentTestingProfile(project, state);
    if (profileQualification.reason) {
      message = state === 'passed'
        ? `Steps completed, but workflow qualification is withheld: ${profileQualification.reason}`
        : [message, profileQualification.reason].filter(Boolean).join('\n');
    }
    state = profileQualification.state;
    const finishedAt = new Date();
    await this.testStore.recordResult(
      {
        schemaVersion: appletreeSchemaVersion,
        runId,
        projectId: project.profile.projectId,
        workspaceId: project.workspaceId,
        testId: `workflow-${workflow.id}`,
        state,
        startedAt: startedAt.toISOString(),
        finishedAt: finishedAt.toISOString(),
        durationMillis: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
        sourceRevision: before !== null && before === after ? before : null,
        sourceVersion: propertyValue(project, project.profile.metadata?.modVersionProperty) ?? null,
        profileSha256: project.profileSha256,
        exitCode: null,
        signal: null,
        message: message?.slice(-16384) ?? null,
      },
      message ?? '',
      false,
      [
        createWorkflowEvidence(evidenceContext, workflow, world, steps, state),
        createSourceIdentityEvidence(
          evidenceContext, project.testingWorkflow?.sourceIdentity, sourceBefore, sourceAfter
        ),
      ]
    );
    this.historyChanged();
  }

  private async runOne(
    project: LoadedProject,
    item: vscode.TestItem,
    definition: ProjectTest,
    run: vscode.TestRun,
    token: vscode.CancellationToken,
    world?: string
  ): Promise<TestResultEnvelope> {
    const startedAt = new Date();
    const started = startedAt.getTime();
    const runId = createTestRunId(startedAt);
    const policy = resolveTestPolicy(definition, project.testingWorkflow);
    const evidenceContext = testingEvidenceContext(project, runId, definition.id);
    preflightTestEvidence(
      evidenceContext, policy, project.testingWorkflow?.sourceIdentity
    );
    const sourceRevisionBefore = await readSourceRevision(
      project.folder.uri.fsPath
    );
    let outcome: TestProcessOutcome = {
      state: 'error',
      exitCode: null,
      signal: null,
      message: 'Test process did not report a result.',
    };
    const sourceBefore = await captureTestingSourceIdentity(
      project.folder.uri.fsPath,
      project.testingWorkflow?.sourceIdentity
    );
    const variables = new Map<string, string>([
      ['workspaceFolder', project.folder.uri.fsPath],
      ['userHome', os.homedir()],
      ['world', world ?? this.worldSelections.get(project)],
      ['runId', runId],
    ]);
    let releaseLocks: (() => void) | undefined;
    let capturedOutput: Buffer = Buffer.alloc(0);
    let capturedOutputTruncated = false;
    let metrics: ReturnType<typeof extractTestMetrics> = [];
    const attachments: TestEvidencePayload[] = [];

    try {
      let hostProblem: string | undefined;
      try {
        requireCompatibleHost(project.profile);
      } catch (error) {
        hostProblem = messageOf(error);
      }
      if (hostProblem || policy.blockedReason || !sourceBefore.available) {
        outcome = {
          state: hostProblem ? 'unsupported' : 'blocked',
          exitCode: null,
          signal: null,
          message: hostProblem ?? policy.blockedReason ??
            (!sourceBefore.available ? `Source qualification unavailable: ${sourceBefore.reason}` : null),
        };
      } else if (
        token.isCancellationRequested ||
        !await this.prepareTest(project, policy, variables, token)
      ) {
        outcome = {
          state: 'cancelled',
          exitCode: null,
          signal: null,
          message: 'Cancelled before process launch.',
        };
      } else {
        const args = (definition.args ?? []).map((argument) =>
          expandVariables(argument, variables)
        );
        const cwd = expandVariables(definition.cwd ?? '${workspaceFolder}', variables);
        const env = {
          ...process.env,
          ...(definition.env ? expandEnvironment(definition.env, variables) : undefined),
          APPLETREE_RUN_ID: runId,
          APPLETREE_TEST_ID: definition.id,
          APPLETREE_EXECUTION_MODE: policy.mode,
          APPLETREE_PROFILE_SHA256: project.profileSha256,
          APPLETREE_WORLD: variables.get('world') ?? '',
        };
        assertNoUnexpandedVariables([
          definition.executable,
          ...args,
          cwd,
          ...Object.values(env).filter((value): value is string => value !== undefined),
        ]);
        const invocation = definition.storeOutput
          ? createInvocationEvidence(evidenceContext, {
              executable: definition.executable,
              args,
              cwd,
              world: variables.get('world') ?? '',
            })
          : undefined;
        preflightTestEvidence(
          evidenceContext, policy, project.testingWorkflow?.sourceIdentity, invocation
        );
        if (invocation) {
          attachments.push(invocation);
        }
        if (await readCurrentTestingProfileHash(project) !== project.profileSha256) {
          throw new Error('Project testing declarations changed before launch.');
        }
        if (!await this.approveGuidedTest(project, definition, policy, token)) {
          outcome = {
            state: 'cancelled',
            exitCode: null,
            signal: null,
            message: 'Guided approval was not granted; no process was launched.',
          };
        } else {
          try {
            releaseLocks = this.operationLocks.acquire(
              project.folder.uri.toString(),
              project.folder.name,
              definition.label,
              definition.locks ?? []
            );
          } catch (error) {
            outcome = {
              state: 'blocked',
              exitCode: null,
              signal: null,
              message: messageOf(error),
            };
          }
        }
        if (releaseLocks) {
          run.started(item);
          this.activeProgress?.report({ message: definition.label });
          const invocation = `> ${formatProcessInvocation(definition.executable, args)}\n`;
          capturedOutput = definition.storeOutput
            ? Buffer.from(invocation, 'utf8')
            : Buffer.alloc(0);
          run.appendOutput(`\r\n${toTerminalLines(invocation)}`, undefined, item);
          outcome = await runTestProcess({
            executable: definition.executable,
            args,
            cwd,
            env,
            cancellation: token,
            timeoutSeconds: policy.timeoutSeconds,
            terminate: terminateProcessTree,
            onOutput: (chunk) => {
              if (definition.storeOutput) {
                capturedOutputTruncated ||= capturedOutput.byteLength + chunk.byteLength > defaultOutputLimitBytes;
                capturedOutput = appendBoundedOutput(capturedOutput, chunk);
              }
              run.appendOutput(toTerminalLines(chunk.toString('utf8')), undefined, item);
            },
          });
          if (outcome.state === 'passed' && policy.mode === 'guided') {
            this.activeProgress?.report({ message: `${definition.label}: awaiting human verdict` });
            const verdict = await this.requestVerdict(definition, policy, runId, token);
            outcome = {
              ...outcome,
              state: token.isCancellationRequested
                ? 'cancelled'
                : qualifyTestResult(outcome.state, policy.mode, verdict),
              message: token.isCancellationRequested
                ? 'Cancelled while awaiting human qualification.'
                : verdict
                  ? `Human verdict: ${verdict}. ${policy.expectedResult ?? ''}`.trim()
                  : 'Machine process completed; no human verdict was recorded. This is not qualified visual or performance evidence.',
            };
            attachments.push(createQualificationEvidence(
              evidenceContext,
              policy,
              token.isCancellationRequested ? undefined : verdict,
              new Date().toISOString()
            ));
          }
          if (await readCurrentTestingProfileHash(project) !== project.profileSha256) {
            outcome = {
              ...outcome,
              state: outcome.state === 'passed' || outcome.state === 'awaiting-human-verdict'
                ? 'inconclusive'
                : outcome.state,
              message: [
                outcome.message,
                'Project testing declarations changed during the run; qualification is withheld.',
              ].filter(Boolean).join('\n'),
            };
          }
          metrics = definition.storeOutput
            ? extractTestMetrics(capturedOutput.toString('utf8'))
            : [];
        }
      }
    } catch (error) {
      if (error instanceof EvidenceBudgetError) {
        throw error;
      }
      outcome = { ...outcome, state: 'error', message: messageOf(error) };
    } finally {
      releaseLocks?.();
    }
    const sourceRevisionAfter = await readSourceRevision(project.folder.uri.fsPath);
    const sourceAfter = await captureTestingSourceIdentity(
      project.folder.uri.fsPath,
      project.testingWorkflow?.sourceIdentity
    );
    const sourceQualification = withholdSourceQualification(
      outcome.state, sourceBefore, sourceAfter
    );
    outcome = {
      ...outcome,
      state: sourceQualification.state,
      message: sourceQualification.reason
        ? [outcome.message, sourceQualification.reason].filter(Boolean).join('\n')
        : outcome.message,
    };
    attachments.push(createSourceIdentityEvidence(
      evidenceContext, project.testingWorkflow?.sourceIdentity, sourceBefore, sourceAfter
    ));
    const profileQualification = await qualifyCurrentTestingProfile(
      project, outcome.state
    );
    outcome = {
      ...outcome,
      state: profileQualification.state,
      message: profileQualification.reason
        ? [outcome.message, profileQualification.reason].filter(Boolean).join('\n')
        : outcome.message,
    };
    const finishedAt = new Date();
    const result: TestResultDraft = {
      schemaVersion: appletreeSchemaVersion,
      runId,
      projectId: project.profile.projectId,
      workspaceId: project.workspaceId,
      testId: definition.id,
      state: outcome.state,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMillis: Math.max(0, finishedAt.getTime() - started),
      sourceRevision:
        sourceRevisionBefore !== null && sourceRevisionBefore === sourceRevisionAfter
          ? sourceRevisionBefore
          : null,
      sourceVersion: propertyValue(project, project.profile.metadata?.modVersionProperty) ?? null,
      profileSha256: project.profileSha256,
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      message: outcome.message?.slice(-16384) ?? null,
      metrics: metrics.length ? metrics : undefined,
    };
    const stored = await this.testStore.recordResult(
      result,
      capturedOutput.toString('utf8'),
      capturedOutputTruncated,
      attachments
    );
    this.historyChanged();
    if (stored.state === 'passed') {
      run.passed(item, stored.durationMillis);
    } else if (stored.state === 'failed') {
      run.failed(item, new vscode.TestMessage(stored.message ?? 'Test failed.'), stored.durationMillis);
    } else if (stored.state === 'error' || stored.state === 'blocked' || stored.state === 'unsupported') {
      run.errored(item, new vscode.TestMessage(stored.message ?? stored.state), stored.durationMillis);
    } else {
      run.skipped(item);
    }
    if (stored.message) {
      run.appendOutput(`${stored.state}: ${stored.message}\r\n`, undefined, item);
    }
    return stored;
  }

  private async prepareTest(
    project: LoadedProject,
    policy: TestWorkflowPolicy,
    variables: Map<string, string>,
    token: vscode.CancellationToken
  ): Promise<boolean> {
    for (const input of policy.inputs ?? []) {
      if (token.isCancellationRequested) {
        return false;
      }
      let value: string | undefined;
      if (input.type === 'file' || input.type === 'directory') {
        const configured = input.default
          ? expandVariables(input.default, variables)
          : project.folder.uri.fsPath;
        const selected = await vscode.window.showOpenDialog({
          title: input.label,
          canSelectFiles: input.type === 'file',
          canSelectFolders: input.type === 'directory',
          canSelectMany: false,
          defaultUri: vscode.Uri.file(
            path.isAbsolute(configured)
              ? configured
              : path.join(project.folder.uri.fsPath, configured)
          ),
          openLabel: 'Use for this run',
        });
        if (selected?.[0]) {
          if (selected[0].scheme !== 'file') {
            throw new Error('Testing inputs must refer to local files or directories.');
          }
          const info = await vscode.workspace.fs.stat(selected[0]);
          const expected = input.type === 'directory'
            ? vscode.FileType.Directory
            : vscode.FileType.File;
          if ((info.type & expected) === 0) {
            throw new Error(`${input.label} has the wrong filesystem type.`);
          }
          value = selected[0].fsPath;
        }
      } else if (input.type === 'choice') {
        value = await vscode.window.showQuickPick(
          input.choices ?? [],
          { title: input.label, placeHolder: input.description, ignoreFocusOut: true },
          token
        );
      } else {
        value = await vscode.window.showInputBox({
          title: input.label,
          prompt: input.description,
          value: input.default ? expandVariables(input.default, variables) : undefined,
          ignoreFocusOut: true,
          validateInput: (candidate) => {
            try {
              validateWorkflowInput(input, candidate);
              return undefined;
            } catch (error) {
              return messageOf(error);
            }
          },
        }, token);
      }
      if (value === undefined || token.isCancellationRequested) {
        return false;
      }
      variables.set(`input.${input.id}`, validateWorkflowInput(input, value));
    }
    return !token.isCancellationRequested;
  }

  private async approveGuidedTest(
    project: LoadedProject,
    definition: ProjectTest,
    policy: TestWorkflowPolicy,
    token: vscode.CancellationToken
  ): Promise<boolean> {
    if (policy.mode === 'guided') {
      const approved = await vscode.window.showQuickPick(
        [{
          label: 'Start this guided test',
          description: project.folder.name,
          detail: (policy.instructions ?? []).join('\n'),
        }],
        {
          title: definition.label,
          placeHolder: 'Observe the actual game during measurement. Exit success alone will not pass this test.',
          ignoreFocusOut: true,
        },
        token
      );
      if (!approved) {
        return false;
      }
    }
    return !token.isCancellationRequested;
  }

  private async requestVerdict(
    definition: ProjectTest,
    policy: TestWorkflowPolicy,
    runId: string,
    token: vscode.CancellationToken
  ): Promise<HumanTestVerdict | undefined> {
    const choices: Array<vscode.QuickPickItem & { verdict: HumanTestVerdict }> = [
      {
        label: 'Pass: I observed the required scene and every criterion',
        detail: 'Confirm visibility during the measured interval, not just that a window appeared or the process exited.',
        verdict: 'passed',
      },
      {
        label: 'Fail: I observed a violation of the declared criteria',
        verdict: 'failed',
      },
      {
        label: 'Inconclusive: not visible, not observed, or controls were wrong',
        detail: 'Retain the raw run without qualifying its visual or performance conclusions.',
        verdict: 'inconclusive',
      },
    ];
    const selected = await vscode.window.showQuickPick(
      choices,
      {
        title: `${definition.label} · ${runId}`,
        placeHolder: policy.expectedResult ?? 'A successful process is not a human verdict. Dismiss to leave qualification awaiting review.',
        ignoreFocusOut: true,
      },
      token
    );
    return selected?.verdict;
  }

  private async trySynchronizeCatalog(
    projects: readonly LoadedProject[]
  ): Promise<void> {
    try {
      const entries = await this.catalogInputs(projects);
      await this.testStore.replaceCatalog(
        createTestCatalog(
          entries,
          new Date(),
          await this.projects.getLoadErrors()
        )
      );
      this.historyChanged();
    } catch (error) {
      void vscode.window.showWarningMessage(
        `Appletree could not refresh the central test catalog: ${messageOf(error)}`
      );
    }
  }
}

function terminateProcessTree(child: ChildProcess): void {
  if (!child.pid) {
    return;
  }
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    killer.unref();
    return;
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    child.kill('SIGTERM');
  }
  const timer = setTimeout(() => {
    try {
      process.kill(-child.pid!, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }, 5000);
  timer.unref();
  child.once('close', () => clearTimeout(timer));
}

function collectRunnableTests(
  request: vscode.TestRunRequest,
  roots: vscode.TestItemCollection,
  definitions: WeakMap<vscode.TestItem, ProjectTest>
): vscode.TestItem[] {
  return collectTestItems(request, roots).filter((item) =>
    definitions.has(item)
  );
}

function testIdentityKey(
  projectId: string,
  workspaceId: string,
  testId: string
): string {
  return `${projectId}\0${workspaceId}\0${testId}`;
}

function collectTestItems(
  request: vscode.TestRunRequest,
  roots: vscode.TestItemCollection
): vscode.TestItem[] {
  const excluded = new Set(request.exclude ?? []);
  const queue: vscode.TestItem[] = [];
  const selected: vscode.TestItem[] = [];
  if (request.include) {
    queue.push(...request.include);
  } else {
    roots.forEach((item) => queue.push(item));
  }
  while (queue.length) {
    const item = queue.shift();
    if (!item || excluded.has(item)) {
      continue;
    }
    selected.push(item);
    item.children.forEach((child) => queue.push(child));
  }
  return selected;
}

export function toTerminalLines(text: string): string {
  return text.replace(/\r?\n/gu, '\r\n');
}

export function formatProcessInvocation(
  executable: string,
  args: readonly string[]
): string {
  return [executable, ...args]
    .map((part) =>
      /^[A-Za-z0-9_./:=+-]+$/u.test(part) ? part : JSON.stringify(part)
    )
    .join(' ');
}

function formatModifiedTime(mtime: number): string {
  if (!mtime) {
    return 'available';
  }
  return new Date(mtime).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export interface AppletreeApiV1 {
  schemaVersion: 1;
  queryTestHistory(filter?: TestHistoryFilter): Promise<TestHistoryExport>;
}

export async function activate(
  context: vscode.ExtensionContext
): Promise<AppletreeApiV1> {
  const [profileValidator, testStoreValidators, workflowSchema] = await Promise.all([
    loadProfileValidator(context),
    loadTestStoreValidators(context),
    loadBundledSchema(context, 'testing-workflow.schema.json'),
  ]);
  const testStore = new CentralTestStore(
    path.join(context.globalStorageUri.fsPath, 'test-store', 'v1'),
    testStoreValidators,
    configuredHistoryRetention()
  );
  await testStore.initialize();
  const projects = new ProjectService(
    profileValidator,
    createTestingWorkflowValidator(workflowSchema)
  );
  const operationLocks = new OperationLocks();
  const worldSelections = new WorldSelectionService(context.workspaceState);
  const projectTree = new ProjectTreeProvider(projects, worldSelections);
  const actionsTree = new ActionsTreeProvider(projects, worldSelections);
  const evidenceTree = new EvidenceTreeProvider(projects);
  const historyTree = new TestHistoryTreeProvider(testStore);
  const performanceDashboard = new PerformanceDashboard(
    testStore,
    context.extensionUri
  );
  let testingHub: TestingHub | undefined;
  const testProvider = new MinecraftTestProvider(
    projects,
    operationLocks,
    testStore,
    worldSelections,
    () => {
      historyTree.refresh();
      performanceDashboard.refresh();
      testingHub?.refresh();
    }
  );
  testingHub = new TestingHub(context.extensionUri, {
    snapshot: () => testProvider.getHubSnapshot(),
    runAutomated: (projectId, workspaceId) =>
      testProvider.runAutomated(projectId, workspaceId),
    runTest: (projectId, workspaceId, testId) =>
      testProvider.runTest(projectId, workspaceId, testId),
    runWorkflow: (projectId, workspaceId, workflowId) =>
      testProvider.runWorkflow(projectId, workspaceId, workflowId),
    cancel: () => testProvider.cancel(),
    showResult: async (runId) => {
      if (testProvider.busy) {
        throw new Error('Evidence inspection is paused during an owned test or workflow.');
      }
      const history = await testStore.queryHistory();
      const matches = history.runs.filter(
        (entry) => entry.valid && entry.result.runId === runId
      );
      if (matches.length !== 1 || !matches[0].valid) {
        throw new Error('The exact run is unavailable or its identity is ambiguous.');
      }
      const result = matches[0].result;
      const selected = await vscode.window.showQuickPick(
        [
          { label: 'Result metadata', description: result.state, path: undefined },
          ...result.evidence.map((evidence) => ({
            label: evidence.relativePath,
            description: `${evidence.mediaType} · ${evidence.byteLength} bytes${evidence.truncated ? ' · truncated' : ''}`,
            path: evidence.relativePath,
          })),
        ],
        { title: `Exact run: ${result.runId}`, ignoreFocusOut: true }
      );
      if (!selected) {
        return;
      }
      if (selected.path === undefined) {
        await openTestResult(result);
        return;
      }
      const evidence = await testStore.readEvidence(result, selected.path);
      if (
        evidence.record.mediaType !== 'application/json' &&
        !evidence.record.mediaType.startsWith('text/')
      ) {
        throw new Error('This binary evidence requires its project-specific viewer.');
      }
      const document = await vscode.workspace.openTextDocument({
        content: new TextDecoder('utf-8', { fatal: true }).decode(evidence.bytes),
        language: evidence.record.mediaType === 'application/json' ? 'json' : 'plaintext',
      });
      await vscode.window.showTextDocument(document, { preview: true });
    },
  });

  context.subscriptions.push(
    projects,
    projectTree,
    actionsTree,
    evidenceTree,
    historyTree,
    performanceDashboard,
    testingHub,
    testProvider,
    vscode.window.registerTreeDataProvider(
      'minecraftProjectDeploy.project',
      projectTree
    ),
    vscode.window.registerTreeDataProvider(
      'minecraftProjectDeploy.actions',
      actionsTree
    ),
    vscode.window.registerTreeDataProvider(
      'minecraftProjectDeploy.evidence',
      evidenceTree
    ),
    vscode.window.registerTreeDataProvider(
      'minecraftProjectDeploy.testHistory',
      historyTree
    ),
    vscode.tasks.registerTaskProvider(
      taskType,
      new MinecraftTaskProvider(projects, operationLocks, worldSelections)
    ),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('minecraftProjectDeploy')) {
        projects.refresh();
      }
      if (
        event.affectsConfiguration('minecraftProjectDeploy.testHistoryLimit')
      ) {
        void testStore
          .setRetainedRuns(configuredHistoryRetention())
          .then(() => historyTree.refresh())
          .catch((error) =>
            vscode.window.showWarningMessage(
              `Appletree could not apply test-history retention: ${messageOf(error)}`
            )
          );
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => projects.refresh()),
    vscode.workspace.onDidGrantWorkspaceTrust(() => projects.refresh()),
    vscode.commands.registerCommand('minecraftProjectDeploy.refresh', () =>
      projects.refresh()
    ),
    vscode.commands.registerCommand(
      'minecraftProjectDeploy.refreshTestHistory',
      () => {
        projects.refresh();
        historyTree.refresh();
        performanceDashboard.refresh();
      }
    ),
    vscode.commands.registerCommand(
      'minecraftProjectDeploy.openTestingHub',
      async () => {
        await showError(async () => {
          await testingHub?.open();
        });
      }
    ),
    vscode.commands.registerCommand(
      'minecraftProjectDeploy.runAutomatedTests',
      async (projectId?: string, workspaceId?: string) => {
        await showError(async () => {
          if (projectId !== undefined || workspaceId !== undefined) {
            if (!projectId || !workspaceId) {
              throw new Error('Both projectId and workspaceId are required.');
            }
            await testProvider.runAutomated(projectId, workspaceId);
            return;
          }
          const project = await projects.requireProject();
          await testProvider.runAutomated(
            project.profile.projectId,
            project.workspaceId
          );
        });
      }
    ),
    vscode.commands.registerCommand(
      'minecraftProjectDeploy.runTestingWorkflow',
      async (projectId?: string, workspaceId?: string, workflowId?: string) => {
        await showError(async () => {
          if (projectId !== undefined || workspaceId !== undefined || workflowId !== undefined) {
            if (!projectId || !workspaceId || !workflowId) {
              throw new Error('A complete projectId, workspaceId and workflowId is required.');
            }
            await testProvider.runWorkflow(projectId, workspaceId, workflowId);
            return;
          }
          const project = await projects.requireProject();
          const workflows = project.testingWorkflow?.workflows ?? [];
          if (!workflows.length) {
            throw new Error('Declare workflows in appletree-testing.json first.');
          }
          const selected = await vscode.window.showQuickPick(
            workflows.map((workflow) => ({
              label: workflow.label,
              description: workflow.mode,
              detail: workflow.description,
              workflow,
            })),
            { placeHolder: 'Choose a declared testing workflow', ignoreFocusOut: true }
          );
          if (selected) {
            await testProvider.runWorkflow(
              project.profile.projectId,
              project.workspaceId,
              selected.workflow.id
            );
          }
        });
      }
    ),
    vscode.commands.registerCommand(
      'minecraftProjectDeploy.cancelTesting',
      async () => showError(async () => testProvider.cancel())
    ),
    vscode.commands.registerCommand(
      'minecraftProjectDeploy.openPerformanceDashboard',
      () => performanceDashboard.open()
    ),
    vscode.commands.registerCommand(
      'minecraftProjectDeploy.openTestResult',
      async (result: TestResultEnvelope) => openTestResult(result)
    ),
    vscode.commands.registerCommand(
      'minecraftProjectDeploy.runProjectTest',
      async (projectId?: string, workspaceId?: string, testId?: string) => {
        await showError(() =>
          testProvider.runTest(projectId, workspaceId, testId)
        );
      }
    ),
    vscode.commands.registerCommand(
      'minecraftProjectDeploy.exportTestHistory',
      async () => {
        await showError(async () => {
          const destination = await vscode.window.showSaveDialog({
            defaultUri: vscode.Uri.file(
              path.join(
                os.homedir(),
                `appletree-test-history-${new Date().toISOString().slice(0, 10)}.json`
              )
            ),
            filters: { JSON: ['json'] },
            saveLabel: 'Export Test History',
          });
          if (!destination) {
            return;
          }
          if (destination.scheme !== 'file') {
            throw new Error(
              'Test history can only be exported to a local file.'
            );
          }
          await testStore.exportHistory(destination.fsPath);
          void vscode.window.showInformationMessage(
            `Exported Appletree test history to ${destination.fsPath}`
          );
        });
      }
    ),
    vscode.commands.registerCommand(
      'minecraftProjectDeploy.openProfile',
      async (projectFolder?: string) => {
        await showError(async () => {
          const project = await projects.requireProject(projectFolder);
          await vscode.window.showTextDocument(project.profileUri);
        });
      }
    ),
    vscode.commands.registerCommand(
      'minecraftProjectDeploy.selectWorld',
      async (projectFolder?: string) => {
        await showError(async () => {
          requireTrust();
          const project = await projects.requireProject(projectFolder);
          if (!project.profile.worlds) {
            throw new Error('The project profile does not define worlds.');
          }
          const selected = await worldSelections.choose(project);
          if (selected !== undefined) {
            projects.refresh();
            vscode.window.setStatusBarMessage(
              `Appletree: selected ${selected} for ${project.profile.name}`,
              4000
            );
          }
        });
      }
    ),
    registerOperationCommand(
      'minecraftProjectDeploy.checkEnvironment',
      'environment',
      projects,
      operationLocks,
      worldSelections
    ),
    registerOperationCommand(
      'minecraftProjectDeploy.buildNative',
      'buildNative',
      projects,
      operationLocks,
      worldSelections
    ),
    registerOperationCommand(
      'minecraftProjectDeploy.build',
      'build',
      projects,
      operationLocks,
      worldSelections
    ),
    registerOperationCommand(
      'minecraftProjectDeploy.test',
      'test',
      projects,
      operationLocks,
      worldSelections
    ),
    registerOperationCommand(
      'minecraftProjectDeploy.launch',
      'launch',
      projects,
      operationLocks,
      worldSelections
    ),
    registerOperationCommand(
      'minecraftProjectDeploy.visualPrimary',
      'visualPrimary',
      projects,
      operationLocks,
      worldSelections
    ),
    registerOperationCommand(
      'minecraftProjectDeploy.visualBaseline',
      'visualBaseline',
      projects,
      operationLocks,
      worldSelections
    ),
    vscode.commands.registerCommand(
      'minecraftProjectDeploy.runOperation',
      async (projectFolder?: string, requestedOperation?: string) => {
        await showError(async () => {
          requireTrust();
          const project = await projects.requireProject(projectFolder);
          requireCompatibleHost(project.profile);
          let operation = requestedOperation;
          if (!operation) {
            const selected = await vscode.window.showQuickPick(
              Object.entries(project.profile.commands).map(([id, command]) => ({
                label: command.label,
                description: id,
                operation: id,
              })),
              { placeHolder: 'Select a project action' }
            );
            if (!selected) {
              return;
            }
            operation = selected.operation;
          }
          const task = await createTask(
            project,
            operation,
            true,
            operationLocks,
            worldSelections
          );
          if (!task) {
            throw new Error(
              `The project profile does not define a ${operation} command.`
            );
          }
          await vscode.tasks.executeTask(task);
        });
      }
    ),
    registerOperationCommand(
      'minecraftProjectDeploy.profile',
      'profile',
      projects,
      operationLocks,
      worldSelections
    ),
    registerOperationCommand(
      'minecraftProjectDeploy.profileSummary',
      'profileSummary',
      projects,
      operationLocks,
      worldSelections
    ),
    registerOperationCommand(
      'minecraftProjectDeploy.usage',
      'usage',
      projects,
      operationLocks,
      worldSelections
    ),
    vscode.commands.registerCommand(
      'minecraftProjectDeploy.deploy',
      async (projectFolder?: string) => {
        await showError(() =>
          deployArtifact(projects, operationLocks, projectFolder)
        );
      }
    ),
    vscode.commands.registerCommand(
      'minecraftProjectDeploy.openLatestLog',
      async (projectFolder?: string) => {
        await showError(async () => {
          const project = await projects.requireProject(projectFolder);
          const relative = project.profile.evidence?.latestLog;
          if (!relative) {
            throw new Error(
              'The project profile does not define a latest log.'
            );
          }
          const uri = vscode.Uri.joinPath(project.folder.uri, relative);
          await vscode.window.showTextDocument(uri, { preview: false });
        });
      }
    ),
    vscode.commands.registerCommand(
      'minecraftProjectDeploy.openLatestCrash',
      async (projectFolder?: string) => {
        await showError(async () => {
          const project = await projects.requireProject(projectFolder);
          const pattern = project.profile.evidence?.crashReportsGlob;
          if (!pattern) {
            throw new Error(
              'The project profile does not define crash reports.'
            );
          }
          const crash = await findNewestFile(project.folder, pattern);
          if (!crash) {
            throw new Error('No Minecraft crash report was found.');
          }
          await vscode.window.showTextDocument(crash, { preview: false });
        });
      }
    ),
    vscode.commands.registerCommand(
      'minecraftProjectDeploy.openScreenshots',
      async (projectFolder?: string) => {
        await showError(async () => {
          const project = await projects.requireProject(projectFolder);
          const pattern = project.profile.evidence?.screenshotsGlob;
          if (!pattern) {
            throw new Error('The project profile does not define screenshots.');
          }
          const screenshot = await findNewestFile(project.folder, pattern);
          const target = screenshot
            ? vscode.Uri.file(path.dirname(screenshot.fsPath))
            : vscode.Uri.file(
                path.dirname(
                  vscode.Uri.joinPath(project.folder.uri, pattern).fsPath
                )
              );
          await vscode.commands.executeCommand('revealFileInOS', target);
        });
      }
    )
  );
  return Object.freeze({
    schemaVersion: appletreeSchemaVersion,
    queryTestHistory: (filter?: TestHistoryFilter) =>
      testStore.queryHistory(filter),
  });
}

function registerOperationCommand(
  commandId: string,
  operation: Operation,
  projects: ProjectService,
  operationLocks: OperationLocks,
  worldSelections: WorldSelectionService
): vscode.Disposable {
  return vscode.commands.registerCommand(
    commandId,
    async (projectFolder?: string) => {
      await showError(async () => {
        requireTrust();
        const project = await projects.requireProject(projectFolder);
        requireCompatibleHost(project.profile);
        const task = await createTask(
          project,
          operation,
          true,
          operationLocks,
          worldSelections
        );
        if (!task) {
          throw new Error(
            `The project profile does not define a ${operation} command.`
          );
        }
        await vscode.tasks.executeTask(task);
      });
    }
  );
}

async function createTask(
  project: LoadedProject,
  operation: Operation,
  promptForWorld = false,
  operationLocks?: OperationLocks,
  worldSelections?: WorldSelectionService
): Promise<vscode.Task | undefined> {
  const command = project.profile.commands[operation];
  if (!command) {
    return undefined;
  }

  let world =
    worldSelections?.get(project) ?? project.profile.worlds?.default ?? '';
  if (
    command.args?.some((argument) => argument.includes('${world}')) &&
    project.profile.worlds &&
    promptForWorld &&
    !world
  ) {
    const selected = worldSelections
      ? await worldSelections.choose(project)
      : await promptForWorldSelection(project, world);
    if (!selected) {
      return undefined;
    }
    world = selected;
  }

  const variables = new Map<string, string>([
    ['workspaceFolder', project.folder.uri.fsPath],
    ['world', world],
    ['userHome', os.homedir()],
  ]);
  const args = (command.args ?? []).map((argument) =>
    expandVariables(argument, variables)
  );
  const cwd = expandVariables(command.cwd ?? '${workspaceFolder}', variables);
  const environment = command.env
    ? expandEnvironment(command.env, variables)
    : undefined;
  assertNoUnexpandedVariables([
    command.executable,
    ...args,
    cwd,
    ...Object.values(environment ?? {}),
  ]);
  const definition: MinecraftTaskDefinition = {
    type: taskType,
    operation,
    projectFolder: project.folder.uri.toString(),
  };
  const execution = operationLocks
    ? new vscode.CustomExecution(
        async () =>
          new ProjectTaskTerminal(
            project,
            command,
            args,
            cwd,
            { ...process.env, ...environment },
            operationLocks
          )
      )
    : new vscode.ProcessExecution(command.executable, args, {
        cwd,
        env: environment,
      });
  const task = new vscode.Task(
    definition,
    project.folder,
    command.label,
    source,
    execution,
    []
  );
  task.presentationOptions = {
    reveal: vscode.workspace
      .getConfiguration('minecraftProjectDeploy')
      .get<boolean>('autoRevealOutput', true)
      ? vscode.TaskRevealKind.Always
      : vscode.TaskRevealKind.Silent,
    panel: command.longRunning
      ? vscode.TaskPanelKind.Dedicated
      : vscode.TaskPanelKind.Shared,
    clear: true,
  };
  if (operation === 'build') {
    task.group = vscode.TaskGroup.Build;
  }
  if (operation === 'test') {
    task.group = vscode.TaskGroup.Test;
  }
  return task;
}

async function promptForWorldSelection(
  project: LoadedProject,
  preferred: string
): Promise<string | undefined> {
  const worlds = project.profile.worlds;
  if (!worlds) {
    return preferred;
  }

  const directory = vscode.Uri.joinPath(project.folder.uri, worlds.directory);
  let names: string[] = [];
  try {
    const entries = await vscode.workspace.fs.readDirectory(directory);
    names = entries
      .filter(([, type]) => type === vscode.FileType.Directory)
      .map(([name]) => name)
      .sort((left, right) => left.localeCompare(right));
  } catch (error) {
    if (!isFileNotFound(error)) {
      throw error;
    }
  }

  if (!names.length) {
    return vscode.window.showInputBox({
      prompt: 'World save directory name',
      value: preferred,
      ignoreFocusOut: true,
    });
  }

  const selected = await vscode.window.showQuickPick(
    names.map((name) => ({
      label: name,
      description: name === preferred ? 'default' : undefined,
    })),
    { placeHolder: 'Choose the development world', ignoreFocusOut: true }
  );
  return selected?.label;
}

async function deployArtifact(
  projects: ProjectService,
  operationLocks: OperationLocks,
  projectFolder?: string
): Promise<void> {
  requireTrust();
  const project = await projects.requireProject(projectFolder);
  requireCompatibleHost(project.profile);
  const targets = project.profile.deployTargets ?? [];
  if (!targets.length) {
    throw new Error(
      'The project profile does not define any deployment targets.'
    );
  }

  const selected = await vscode.window.showQuickPick(
    targets.map((target) => ({
      label: target.label,
      description: target.destination,
      target,
    })),
    { placeHolder: 'Choose a deployment target', ignoreFocusOut: true }
  );
  if (!selected) {
    return;
  }

  let releaseLocks = operationLocks.acquire(
    project.folder.uri.toString(),
    project.folder.name,
    `Deploy to ${selected.target.label}`,
    selected.target.locks ?? []
  );
  try {
    const artifact = await findArtifact(project);
    if (!artifact) {
      releaseLocks();
      releaseLocks = () => {};
      const build = await vscode.window.showWarningMessage(
        'No deployable mod artifact was found. Build the project now?',
        { modal: true },
        'Build'
      );
      if (build === 'Build') {
        await vscode.commands.executeCommand(
          'minecraftProjectDeploy.build',
          project.folder.uri.toString()
        );
      }
      return;
    }

    const variables = new Map<string, string>([
      ['workspaceFolder', project.folder.uri.fsPath],
      ['userHome', os.homedir()],
    ]);
    const destinationDirectory = vscode.Uri.file(
      expandVariables(selected.target.destination, variables)
    );
    const destination = vscode.Uri.joinPath(
      destinationDirectory,
      path.basename(artifact.fsPath)
    );
    const alwaysConfirm = vscode.workspace
      .getConfiguration('minecraftProjectDeploy')
      .get<boolean>('confirmDeploy', true);
    if (alwaysConfirm || selected.target.requiresConfirmation !== false) {
      const confirmation = await vscode.window.showWarningMessage(
        `Copy ${path.basename(artifact.fsPath)} to ${destinationDirectory.fsPath}?`,
        { modal: true },
        'Deploy'
      );
      if (confirmation !== 'Deploy') {
        return;
      }
    }

    await vscode.workspace.fs.createDirectory(destinationDirectory);
    if (selected.target.cleanMatching) {
      await cleanDeploymentTarget(
        destinationDirectory,
        selected.target.cleanMatching,
        destination
      );
    }
    await vscode.workspace.fs.copy(artifact, destination, { overwrite: true });
    void vscode.window.showInformationMessage(
      `Deployed ${path.basename(artifact.fsPath)} to ${destinationDirectory.fsPath}.`
    );
    projects.refresh();
  } finally {
    releaseLocks();
  }
}

async function cleanDeploymentTarget(
  directory: vscode.Uri,
  pattern: string,
  keep: vscode.Uri
): Promise<void> {
  const matcher = simpleGlob(pattern);
  for (const [name, type] of await vscode.workspace.fs.readDirectory(
    directory
  )) {
    if (type !== vscode.FileType.File || !matcher.test(name)) {
      continue;
    }
    const candidate = vscode.Uri.joinPath(directory, name);
    if (candidate.fsPath !== keep.fsPath) {
      await vscode.workspace.fs.delete(candidate);
    }
  }
}

async function findArtifact(
  project: LoadedProject
): Promise<vscode.Uri | undefined> {
  const include = project.profile.metadata?.artifactGlob;
  if (!include) {
    return undefined;
  }
  const excluded = project.profile.metadata?.excludeArtifactGlobs ?? [];
  const excludePattern =
    excluded.length === 1
      ? excluded[0]
      : excluded.length > 1
        ? `{${excluded.join(',')}}`
        : undefined;
  const matches = await vscode.workspace.findFiles(
    new vscode.RelativePattern(project.folder, include),
    excludePattern,
    50
  );
  const withStats = await Promise.all(
    matches.map(async (uri) => ({
      uri,
      stat: await vscode.workspace.fs.stat(uri),
    }))
  );
  withStats.sort((left, right) => right.stat.mtime - left.stat.mtime);
  return withStats[0]?.uri;
}

async function findNewestFile(
  folder: vscode.WorkspaceFolder,
  pattern: string
): Promise<vscode.Uri | undefined> {
  const matches = await vscode.workspace.findFiles(
    new vscode.RelativePattern(folder, pattern),
    undefined,
    100
  );
  const withStats = await Promise.all(
    matches.map(async (uri) => ({
      uri,
      stat: await vscode.workspace.fs.stat(uri),
    }))
  );
  withStats.sort((left, right) => right.stat.mtime - left.stat.mtime);
  return withStats[0]?.uri;
}

async function readProperties(uri: vscode.Uri): Promise<Map<string, string>> {
  try {
    const raw = await vscode.workspace.fs.readFile(uri);
    const properties = new Map<string, string>();
    for (const line of new TextDecoder().decode(raw).split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) {
        continue;
      }
      const separator = trimmed.indexOf('=');
      if (separator > 0) {
        properties.set(
          trimmed.slice(0, separator).trim(),
          trimmed.slice(separator + 1).trim()
        );
      }
    }
    return properties;
  } catch (error) {
    if (isFileNotFound(error)) {
      return new Map();
    }
    throw error;
  }
}

function propertyValue(
  project: LoadedProject,
  key: string | undefined
): string | undefined {
  return key ? project.properties.get(key) : undefined;
}

function expandEnvironment(
  environment: Record<string, string>,
  variables: ReadonlyMap<string, string>
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment).map(([key, value]) => [
      key,
      expandVariables(value, variables),
    ])
  );
}

export function expandVariables(
  value: string,
  variables: ReadonlyMap<string, string>
): string {
  return value.replace(
    /\$\{([^}]+)\}/gu,
    (token, name: string) => variables.get(name) ?? token
  );
}

export function assertNoUnexpandedVariables(values: readonly string[]): void {
  const unresolved = values.find((value) => /\$\{[^}]+\}/u.test(value));
  if (unresolved) {
    throw new Error(`Profile contains an unknown variable in: ${unresolved}`);
  }
}

export function simpleGlob(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/gu, '\\$&')
    .replace(/\*/gu, '.*')
    .replace(/\?/gu, '.');
  return new RegExp(`^${escaped}$`, 'u');
}

async function loadProfileValidator(
  context: vscode.ExtensionContext
): Promise<ProfileValidator> {
  const schema = await loadBundledSchema(
    context,
    'minecraft-project.schema.json'
  );
  return createProfileValidator(schema);
}

async function loadTestStoreValidators(
  context: vscode.ExtensionContext
): Promise<TestStoreValidators> {
  const [catalogSchema, resultSchema, historySchema] = await Promise.all([
    loadBundledSchema(context, 'test-catalog.schema.json'),
    loadBundledSchema(context, 'test-result.schema.json'),
    loadBundledSchema(context, 'test-history-export.schema.json'),
  ]);
  return {
    catalog: createSchemaValidator<TestCatalog>(catalogSchema, [], 'catalog'),
    result: createSchemaValidator<TestResultEnvelope>(
      resultSchema,
      [],
      'test result'
    ),
    history: createSchemaValidator<TestHistoryExport>(
      historySchema,
      [catalogSchema, resultSchema],
      'test history export'
    ),
  };
}

async function loadBundledSchema(
  context: vscode.ExtensionContext,
  name: string
): Promise<object> {
  const schemaUri = vscode.Uri.joinPath(context.extensionUri, 'schemas', name);
  try {
    const raw = await vscode.workspace.fs.readFile(schemaUri);
    return JSON.parse(new TextDecoder().decode(raw)) as object;
  } catch (error) {
    throw new Error(
      `Unable to load bundled Appletree schema ${name}; the extension installation may be incomplete: ${messageOf(error)}`
    );
  }
}

function createSchemaValidator<T>(
  schema: object,
  dependencies: readonly object[],
  label: string
): SchemaValidator<T> {
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  for (const dependency of dependencies) {
    ajv.addSchema(dependency);
  }
  const validate = ajv.compile(schema) as ValidateFunction<T>;
  return (value: unknown): T => {
    if (!validate(value)) {
      throw new Error(
        `${label} schema validation failed: ${formatSchemaErrors(validate.errors)}`
      );
    }
    return value;
  };
}

export function createProfileValidator(schema: object): ProfileValidator {
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  const validate = ajv.compile(schema) as ValidateFunction<ProjectProfile>;
  return (value: unknown): ProjectProfile => {
    if (!validate(value)) {
      throw new Error(
        `profile schema validation failed: ${formatSchemaErrors(validate.errors)}`
      );
    }
    const profile = value;
    assertUniqueIds(profile.tests ?? [], 'test');
    assertUniqueIds(profile.deployTargets ?? [], 'deployment target');
    return profile;
  };
}

function formatSchemaErrors(errors: ErrorObject[] | null | undefined): string {
  return (errors ?? [])
    .map(
      (error) => `${error.instancePath || '/'} ${error.message ?? 'is invalid'}`
    )
    .join('; ');
}

function assertUniqueIds(
  entries: readonly { id: string }[],
  kind: string
): void {
  const ids = new Set<string>();
  for (const entry of entries) {
    if (ids.has(entry.id)) {
      throw new Error(`duplicate ${kind} id: ${entry.id}`);
    }
    ids.add(entry.id);
  }
}

function hostDescription(profile: ProjectProfile): string {
  const platforms = profile.platforms?.join(', ') ?? 'any OS';
  const architectures = profile.architectures?.join(', ') ?? 'any architecture';
  return hostCompatible(profile)
    ? `${process.platform}/${process.arch}`
    : `requires ${platforms}/${architectures}`;
}

function hostCompatible(profile: ProjectProfile): boolean {
  return (
    (!profile.platforms?.length ||
      profile.platforms.includes(process.platform)) &&
    (!profile.architectures?.length ||
      profile.architectures.includes(process.arch))
  );
}

function requireCompatibleHost(profile: ProjectProfile): void {
  if (!hostCompatible(profile)) {
    throw new Error(
      `This project requires ${profile.platforms?.join(' or ') ?? 'any OS'} on ${profile.architectures?.join(' or ') ?? 'any architecture'}; the current extension host is ${process.platform}/${process.arch}.`
    );
  }
  if (profile.remoteSupported === false && vscode.env.remoteName) {
    throw new Error(
      `This project must run on the local extension host, not ${vscode.env.remoteName}.`
    );
  }
}

function requireTrust(): void {
  if (!vscode.workspace.isTrusted) {
    throw new Error(
      'Trust this workspace before executing project-controlled build, launch, test, or deployment commands.'
    );
  }
}

async function showError(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    void vscode.window.showErrorMessage(messageOf(error));
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function appendBoundedOutput(current: Buffer, next: Buffer): Buffer {
  if (next.byteLength >= defaultOutputLimitBytes) {
    return next.subarray(next.byteLength - defaultOutputLimitBytes);
  }
  const combined = Buffer.concat([current, next]);
  return combined.byteLength <= defaultOutputLimitBytes
    ? combined
    : combined.subarray(combined.byteLength - defaultOutputLimitBytes);
}

function configuredHistoryRetention(): number {
  const configured = vscode.workspace
    .getConfiguration('minecraftProjectDeploy')
    .get<number>('testHistoryLimit', 200);
  return Math.max(10, Math.min(1000, configured));
}

async function readCurrentTestingProfileHash(
  project: LoadedProject
): Promise<string> {
  const primary = await vscode.workspace.fs.readFile(project.profileUri);
  let workflow: Uint8Array | undefined;
  try {
    workflow = await vscode.workspace.fs.readFile(
      vscode.Uri.joinPath(project.folder.uri, testingWorkflowFile)
    );
  } catch (error) {
    if (!isFileNotFound(error)) {
      throw error;
    }
  }
  return combinedTestingProfileHash(primary, workflow);
}

function testingEvidenceContext(
  project: LoadedProject,
  runId: string,
  testId: string
): TestingEvidenceContext {
  return {
    runId,
    projectId: project.profile.projectId,
    workspaceId: project.workspaceId,
    testId,
    profileSha256: project.profileSha256,
  };
}

async function qualifyCurrentTestingProfile(
  project: LoadedProject,
  state: TestResultState
): Promise<{ state: TestResultState; reason: string | null }> {
  let observed: string | null = null;
  let unavailableReason: string | undefined;
  try {
    observed = await readCurrentTestingProfileHash(project);
  } catch (error) {
    unavailableReason = messageOf(error);
  }
  return withholdProfileQualification(
    state, project.profileSha256, observed, unavailableReason
  );
}

async function readSourceRevision(root: string): Promise<string | null> {
  try {
    const revision = await runGit(root, ['rev-parse', '--verify', 'HEAD']);
    const changes = await runGit(root, [
      'status',
      '--porcelain',
      '--untracked-files=normal',
    ]);
    return changes ? null : revision;
  } catch {
    return null;
  }
}

function runGit(root: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-C', root, ...args],
      { encoding: 'utf8', timeout: 3000 },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(stdout.trim());
      }
    );
  });
}

function isFileNotFound(error: unknown): boolean {
  return (
    error instanceof vscode.FileSystemError && error.code === 'FileNotFound'
  );
}
