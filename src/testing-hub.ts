import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import {
  buildTestingHubModel,
  renderTestingHubHtml,
  validateTestingHubMessage,
  type TestingHubSnapshot,
} from './testing-hub-model';

/** The producer owns execution, approvals, cancellation, and rechecking gates against live state. */
export interface TestingHubCallbacks {
  snapshot(): Promise<TestingHubSnapshot>;
  runAutomated(projectId: string, workspaceId: string): Promise<void>;
  runTest(projectId: string, workspaceId: string, testId: string): Promise<void>;
  runWorkflow(projectId: string, workspaceId: string, workflowId: string): Promise<void>;
  showResult(runId: string): Promise<void>;
  cancel(): void;
}

export class TestingHub implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private currentSnapshot: TestingHubSnapshot | null = null;
  private renderSequence = 0;
  private loading = false;
  private runPending = false;
  private error: string | null = null;
  private disposed = false;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly callbacks: TestingHubCallbacks
  ) {}

  async open(): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.One);
    } else {
      const panel = vscode.window.createWebviewPanel(
        'minecraftProjectDeploy.testingHub',
        'Appletree Testing',
        vscode.ViewColumn.One,
        {
          enableScripts: true,
          enableCommandUris: false,
          localResourceRoots: [],
          retainContextWhenHidden: true,
        }
      );
      this.panel = panel;
      panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'media', 'appletree-icon.png');
      const subscriptions: vscode.Disposable[] = [];
      subscriptions.push(
        panel.webview.onDidReceiveMessage((message: unknown) => {
          void this.receiveMessage(panel, message);
        }),
        panel.onDidDispose(() => {
          if (this.panel === panel) {
            this.panel = undefined;
            this.currentSnapshot = null;
            this.renderSequence++;
          }
          for (const subscription of subscriptions) {
            subscription.dispose();
          }
        })
      );
    }
    await this.loadSnapshot();
  }

  refresh(): void {
    void this.loadSnapshot();
  }

  dispose(): void {
    this.disposed = true;
    this.renderSequence++;
    this.currentSnapshot = null;
    const panel = this.panel;
    this.panel = undefined;
    panel?.dispose();
  }

  private async loadSnapshot(actionError: string | null = null): Promise<void> {
    const panel = this.panel;
    if (!panel || this.disposed) {
      return;
    }
    const sequence = ++this.renderSequence;
    this.currentSnapshot = null;
    this.loading = true;
    this.error = actionError;
    this.render();
    try {
      const snapshot = await this.callbacks.snapshot();
      if (this.panel !== panel || this.disposed || sequence !== this.renderSequence) {
        return;
      }
      this.currentSnapshot = snapshot;
      this.loading = false;
      this.render();
    } catch (error) {
      if (this.panel !== panel || this.disposed || sequence !== this.renderSequence) {
        return;
      }
      this.currentSnapshot = null;
      this.loading = false;
      this.error = [actionError, `The testing catalog could not be loaded: ${messageOf(error)}`]
        .filter(Boolean).join('\n');
      this.render();
    }
  }

  private render(): void {
    if (this.panel && !this.disposed) {
      this.panel.webview.html = renderTestingHubHtml(
        buildTestingHubModel(this.currentSnapshot, {
          loading: this.loading,
          actionPending: this.runPending,
          error: this.error,
        }),
        randomBytes(16).toString('hex')
      );
    }
  }

  private async receiveMessage(panel: vscode.WebviewPanel, value: unknown): Promise<void> {
    if (this.disposed || this.panel !== panel) {
      return;
    }
    const message = validateTestingHubMessage(value, this.currentSnapshot);
    if (!message) {
      return;
    }
    if (message.type === 'refresh') {
      this.refresh();
      return;
    }
    if (message.type === 'cancel') {
      try {
        this.callbacks.cancel();
      } catch (error) {
        if (!this.disposed && this.panel === panel) {
          this.error = `The cancellation request could not be completed: ${messageOf(error)}`;
          this.render();
        }
      }
      return;
    }
    if (message.type === 'showResult') {
      if (this.runPending || this.loading) {
        return;
      }
      try {
        await this.callbacks.showResult(message.runId);
      } catch (error) {
        if (!this.disposed && this.panel === panel) {
          this.error = `The recorded result could not be opened: ${messageOf(error)}`;
          this.render();
        }
      }
      return;
    }
    if (this.runPending || this.loading) {
      return;
    }
    // Take the local lock before the callback can await, prompt, or trigger a refresh.
    this.runPending = true;
    this.error = null;
    this.render();
    let actionError: string | null = null;
    try {
      switch (message.type) {
        case 'runAutomated':
          await this.callbacks.runAutomated(message.projectId, message.workspaceId);
          break;
        case 'runTest':
          await this.callbacks.runTest(message.projectId, message.workspaceId, message.testId);
          break;
        case 'runWorkflow':
          await this.callbacks.runWorkflow(message.projectId, message.workspaceId, message.workflowId);
          break;
      }
    } catch (error) {
      actionError = `The testing request could not be completed: ${messageOf(error)}`;
    } finally {
      this.runPending = false;
      await this.loadSnapshot(actionError);
    }
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
