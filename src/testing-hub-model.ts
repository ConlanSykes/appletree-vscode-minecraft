import type { ResultFreshness, TestResultState } from './test-store';

export interface TestingHubSnapshot {
  projects: TestingHubProject[];
  issues: string[];
  busy: boolean;
}

export interface TestingHubProject {
  projectId: string;
  workspaceId: string;
  name: string;
  workspaceName: string;
  sourceRevision: string | null;
  profileSha256: string;
  tests: TestingHubTest[];
  workflows: TestingHubWorkflow[];
}

export interface TestingHubTest {
  testId: string;
  label: string;
  description?: string;
  category: string;
  mode: 'automated' | 'guided' | 'analysis';
  requiresInputs: boolean;
  includeInRunAll?: boolean;
  blockedReason?: string;
  latest?: {
    runId: string;
    state: TestResultState;
    freshness: ResultFreshness;
    finishedAt: string;
    durationMillis: number;
    message: string | null;
  };
}

export interface TestingHubWorkflow {
  workflowId: string;
  label: string;
  description?: string;
  mode: 'automated' | 'guided';
  testIds: string[];
  blockedReason?: string;
}

export type TestingHubMessage =
  | { type: 'refresh' }
  | { type: 'cancel' }
  | { type: 'runAutomated'; projectId: string; workspaceId: string }
  | { type: 'runTest'; projectId: string; workspaceId: string; testId: string }
  | { type: 'runWorkflow'; projectId: string; workspaceId: string; workflowId: string }
  | {
      type: 'showResult';
      projectId: string;
      workspaceId: string;
      testId: string;
      runId: string;
    };

export interface TestingHubResultModel {
  state: TestResultState | 'unrun';
  stateLabel: string;
  freshness: ResultFreshness | 'unrun';
  freshnessLabel: string;
  explanation: string;
  tone: 'neutral' | 'success' | 'warning' | 'error';
  currentRecordedPass: boolean;
  runId: string | null;
  linkDisabledReason?: string;
}

export interface TestingHubTestModel {
  test: TestingHubTest;
  result: TestingHubResultModel;
  needsInput: boolean;
  blockedReason?: string;
  runDisabledReason?: string;
}

export interface TestingHubWorkflowModel {
  workflow: TestingHubWorkflow;
  steps: { testId: string; test?: TestingHubTestModel }[];
  needsInput: boolean;
  blockedReason?: string;
  runDisabledReason?: string;
}

export interface TestingHubProjectModel {
  project: TestingHubProject;
  groups: { category: string; tests: TestingHubTestModel[] }[];
  tests: TestingHubTestModel[];
  workflows: TestingHubWorkflowModel[];
  automatedCount: number;
  currentRecordedPasses: number;
  runAutomatedDisabledReason?: string;
}

export interface TestingHubModel {
  projects: TestingHubProjectModel[];
  issues: string[];
  busy: boolean;
  canCancel: boolean;
  loading: boolean;
  error: string | null;
}

export interface TestingHubViewState {
  loading?: boolean;
  actionPending?: boolean;
  error?: string | null;
}

export const testingHubIdLimit = 256;

function validId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= testingHubIdLimit &&
    value.trim().length > 0 &&
    !/[\u0000-\u001f\u007f]/u.test(value)
  );
}

function unique<T>(items: readonly T[], predicate: (item: T) => boolean): T | undefined {
  const matches = items.filter(predicate);
  return matches.length === 1 ? matches[0] : undefined;
}

function explicitBlock(reason: string | undefined): string | undefined {
  return reason === undefined ? undefined : reason.trim() || 'Blocked by the project profile.';
}

function sameProject(left: TestingHubProject, right: TestingHubProject): boolean {
  return left.projectId === right.projectId && left.workspaceId === right.workspaceId;
}

export function buildTestingHubModel(
  snapshot: TestingHubSnapshot | null,
  viewState: TestingHubViewState = {}
): TestingHubModel {
  const loading = viewState.loading ?? false;
  const busy = Boolean(snapshot?.busy || viewState.actionPending);
  const busyReason = loading
    ? 'Refreshing the catalog. Runs are disabled until the snapshot is ready.'
    : busy
      ? 'Testing is busy. Wait for the active request to finish.'
      : undefined;
  const inspectionDisabledReason = loading
    ? 'Refreshing the catalog. Wait for the current snapshot before inspecting evidence.'
    : busy
      ? 'Evidence inspection resumes after execution.'
      : undefined;
  const runCounts = new Map<string, number>();
  for (const project of snapshot?.projects ?? []) {
    for (const test of project.tests) {
      if (test.latest) {
        runCounts.set(test.latest.runId, (runCounts.get(test.latest.runId) ?? 0) + 1);
      }
    }
  }

  const projects = (snapshot?.projects ?? []).map((project): TestingHubProjectModel => {
    const projectBlock =
      !validId(project.projectId) || !validId(project.workspaceId)
        ? 'Invalid project or workspace identity. Refresh the project profile.'
        : !unique(snapshot!.projects, (candidate) => sameProject(project, candidate))
          ? 'Duplicate project/workspace identity. Resolve the catalog conflict.'
          : undefined;
    const tests = project.tests.map((test): TestingHubTestModel => {
      const identityBlock =
        projectBlock ??
        (!validId(test.testId)
          ? 'Invalid test identity.'
          : !unique(project.tests, (candidate) => candidate.testId === test.testId)
            ? 'Duplicate test identity in this project.'
            : undefined);
      const blockedReason = identityBlock ?? explicitBlock(test.blockedReason);
      const result = resultModel(project, test);
      if (test.latest) {
        result.linkDisabledReason =
          identityBlock ??
          (!validId(test.latest.runId)
            ? 'Invalid recorded run identity.'
            : runCounts.get(test.latest.runId) !== 1
              ? 'Ambiguous recorded run identity.'
              : undefined) ??
          inspectionDisabledReason;
      }
      return {
        test,
        result,
        needsInput: test.requiresInputs || test.latest?.state === 'awaiting-human-verdict',
        blockedReason,
        runDisabledReason: blockedReason ?? busyReason,
      };
    });
    const categories = new Map<string, TestingHubTestModel[]>();
    for (const test of tests) {
      const category = test.test.category.trim() || 'Uncategorized';
      const group = categories.get(category) ?? [];
      group.push(test);
      categories.set(category, group);
    }

    const workflows = project.workflows.map((workflow): TestingHubWorkflowModel => {
      const steps = workflow.testIds.map((testId) => ({
        testId,
        test: unique(tests, (candidate) => candidate.test.testId === testId),
      }));
      const invalidStep = steps.find((step) => !validId(step.testId) || !step.test);
      const blockedStep = steps.find((step) => step.test?.blockedReason);
      const blockedReason =
        projectBlock ??
        explicitBlock(workflow.blockedReason) ??
        (!validId(workflow.workflowId)
          ? 'Invalid workflow identity.'
          : !unique(project.workflows, (candidate) => candidate.workflowId === workflow.workflowId)
            ? 'Duplicate workflow identity in this project.'
            : !steps.length
              ? 'This workflow has no steps.'
              : invalidStep
                ? `Unknown or ambiguous workflow step: ${invalidStep.testId}`
                : blockedStep
                  ? `${blockedStep.test!.test.label}: ${blockedStep.test!.blockedReason}`
                  : undefined);
      return {
        workflow,
        steps,
        needsInput: workflow.mode === 'guided' || steps.some((step) => step.test?.needsInput),
        blockedReason,
        runDisabledReason: blockedReason ?? busyReason,
      };
    });
    const automatedCount = tests.filter(
      ({ test, blockedReason }) =>
        test.mode === 'automated' && test.includeInRunAll !== false &&
        !test.requiresInputs && !blockedReason
    ).length;
    return {
      project,
      tests,
      groups: [...categories].map(([category, group]) => ({ category, tests: group })),
      workflows,
      automatedCount,
      currentRecordedPasses: tests.filter((test) => test.result.currentRecordedPass).length,
      runAutomatedDisabledReason:
        projectBlock ??
        busyReason ??
        (automatedCount ? undefined : 'No unblocked, bulk-eligible automated tests without required inputs.'),
    };
  });

  return {
    projects,
    issues: [...(snapshot?.issues ?? [])],
    busy,
    canCancel: snapshot?.busy === true && !loading,
    loading,
    error: viewState.error ?? null,
  };
}

function resultModel(project: TestingHubProject, test: TestingHubTest): TestingHubResultModel {
  const latest = test.latest;
  if (!latest) {
    return {
      state: 'unrun',
      stateLabel: 'Not run',
      freshness: 'unrun',
      freshnessLabel: 'No recorded result',
      explanation: 'No evidence has been recorded for this test.',
      tone: 'neutral',
      currentRecordedPass: false,
      runId: null,
    };
  }
  const freshness =
    latest.freshness === 'stale'
      ? 'stale'
      : latest.freshness === 'current' && project.sourceRevision?.trim()
        ? 'current'
        : 'unknown';
  const currentRecordedPass = latest.state === 'passed' && freshness === 'current';
  const labels: Record<TestResultState, string> = {
    passed: freshness === 'current' ? 'Passed' : 'Passed (historical)',
    failed: 'Failed',
    blocked: 'Blocked',
    unsupported: 'Unsupported',
    cancelled: 'Cancelled',
    error: 'Error',
    inconclusive: 'Inconclusive',
    'awaiting-human-verdict': 'Awaiting human verdict',
  };
  return {
    state: latest.state,
    stateLabel: labels[latest.state] ?? 'Unrecognized result state',
    freshness,
    freshnessLabel:
      freshness === 'current'
        ? 'Current · source/profile match'
        : freshness === 'stale'
          ? 'Stale · historical only'
          : 'Freshness unknown',
    explanation:
      freshness === 'stale'
        ? 'This result is not evidence for the current source/profile.'
        : freshness === 'unknown'
          ? 'The source/profile match cannot be verified; do not use this as current evidence.'
          : latest.state === 'awaiting-human-verdict'
            ? 'Recorded execution is awaiting a human verdict. No visual pass is implied.'
            : 'Recorded state only. A successful process does not establish a visual verdict.',
    tone: currentRecordedPass
      ? 'success'
      : latest.state === 'failed' || latest.state === 'error'
        ? 'error'
        : latest.state === 'cancelled'
          ? 'neutral'
          : 'warning',
    currentRecordedPass,
    runId: latest.runId,
  };
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Reflect.ownKeys(value);
  return actual.length === keys.length && actual.every((key) => typeof key === 'string' && keys.includes(key));
}

/** Only allowlisted actions and current catalog targets can cross the webview boundary. */
export function validateTestingHubMessage(
  value: unknown,
  snapshot: TestingHubSnapshot | null
): TestingHubMessage | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return undefined;
  }
  const message = value as Record<string, unknown>;
  if (message.type === 'refresh') {
    return exactKeys(message, ['type']) ? { type: 'refresh' } : undefined;
  }
  if (message.type === 'cancel') {
    return exactKeys(message, ['type']) && snapshot?.busy === true
      ? { type: 'cancel' }
      : undefined;
  }
  if (!snapshot || !validId(message.projectId) || !validId(message.workspaceId)) {
    return undefined;
  }
  const model = buildTestingHubModel(snapshot);
  const project = unique(
    model.projects,
    (candidate) =>
      candidate.project.projectId === message.projectId &&
      candidate.project.workspaceId === message.workspaceId
  );
  if (!project) {
    return undefined;
  }
  const identity = {
    projectId: message.projectId,
    workspaceId: message.workspaceId,
  };
  const projectKeys = ['type', 'projectId', 'workspaceId'];
  switch (message.type) {
    case 'runAutomated':
      return exactKeys(message, projectKeys) && !project.runAutomatedDisabledReason
        ? { type: 'runAutomated', ...identity }
        : undefined;
    case 'runTest': {
      const test = unique(project.tests, (candidate) => candidate.test.testId === message.testId);
      return exactKeys(message, [...projectKeys, 'testId']) &&
        validId(message.testId) && test && !test.runDisabledReason
        ? { type: 'runTest', ...identity, testId: message.testId }
        : undefined;
    }
    case 'runWorkflow': {
      const workflow = unique(
        project.workflows,
        (candidate) => candidate.workflow.workflowId === message.workflowId
      );
      return exactKeys(message, [...projectKeys, 'workflowId']) &&
        validId(message.workflowId) && workflow && !workflow.runDisabledReason
        ? { type: 'runWorkflow', ...identity, workflowId: message.workflowId }
        : undefined;
    }
    case 'showResult': {
      const test = unique(project.tests, (candidate) => candidate.test.testId === message.testId);
      return !model.busy && exactKeys(message, [...projectKeys, 'testId', 'runId']) &&
        validId(message.testId) && validId(message.runId) &&
        test?.result.runId === message.runId && !test.result.linkDisabledReason
        ? { type: 'showResult', ...identity, testId: message.testId, runId: message.runId }
        : undefined;
    }
    default:
      return undefined;
  }
}

export function escapeTestingHubHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function testingHubModeLabel(mode: TestingHubTest['mode']): string {
  switch (mode) {
    case 'automated': return 'Automated';
    case 'guided': return 'Guided · separate approval';
    case 'analysis': return 'Analysis · on demand';
  }
}

const escape = escapeTestingHubHtml;

export function renderTestingHubHtml(model: TestingHubModel, nonce: string): string {
  if (!/^[a-zA-Z0-9]{16,128}$/u.test(nonce)) {
    throw new Error('Invalid Testing Hub nonce.');
  }
  const status = model.loading
    ? 'Loading the current catalog and recorded results…'
    : model.busy
      ? 'Testing is busy. Run controls are disabled. Evidence inspection resumes after execution. See VS Code Test Explorer and progress notifications for execution progress.'
      : model.error !== null
        ? 'The last request failed. Review the error below; no success is implied.'
        : 'Snapshot ready. Choose a project and a test or workflow.';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
  <title>Appletree Testing</title>
  <style nonce="${nonce}">${styles}</style>
</head>
<body>
  <a class="skip-link" href="#main">Skip to testing projects</a>
  <header class="hub-header">
    <div><p class="eyebrow">Appletree · central testing</p><h1>Testing dashboard</h1>
      <p class="muted">The full test and tool catalog, scoped to each workspace root.</p></div>
    <div class="hub-actions">
      ${model.canCancel ? '<button type="button" data-action="cancel" data-focus-key="cancel">Cancel owned test/workflow</button>' : ''}
      <button type="button" data-action="refresh" data-focus-key="refresh"${model.loading ? ' disabled' : ''}>Refresh</button>
    </div>
  </header>
  <p id="hub-status" class="status-line" role="status" aria-live="polite">${status}</p>
  <p class="policy-note">Run Automated includes only unblocked automated tests without required inputs, excluding Explicit only entries.
    Guided workflows require separate approval in VS Code. Analysis is on demand.
    A successful process is not a visual verdict; stale or unknown results are not current evidence.</p>
  <div class="hub-search">
    <label for="hub-search">Search tests and workflows</label>
    <div class="search-controls">
      <input type="search" id="hub-search" data-focus-key="hub-search" placeholder="Search names, IDs, status…" aria-describedby="search-help search-count">
      <button type="button" id="search-clear" data-focus-key="search-clear">Clear search</button>
    </div>
    <p id="search-help" class="muted">All search terms must match, ignoring case. Filtering is display-only:
      Run Automated still runs all eligible entries in that project, including hidden entries. Clear or press Escape to show everything.</p>
    <p id="search-count" role="status" aria-live="polite" aria-atomic="true"></p>
    <p id="search-empty" hidden>No tests or workflows match your search. Clear search to show everything.</p>
  </div>
  ${model.error === null ? '' : `<section class="notice error" role="alert"><h2>Request could not be completed</h2><p>${escape(model.error)}</p><p>Use Refresh to retry reading the catalog.</p></section>`}
  ${model.issues.length ? `<section class="notice warning" role="alert"><h2>Catalog issues</h2><ul>${model.issues.map((issue) => `<li>${escape(issue)}</li>`).join('')}</ul></section>` : ''}
  ${model.projects.length > 1 ? `<nav class="project-nav" aria-label="Workspace projects">${model.projects.map(({ project }, index) => `<a href="#project-${index}" data-project-target="project-${index}">${escape(project.name)} · ${escape(project.workspaceName)}</a>`).join('')}</nav>` : ''}
  <main id="main" tabindex="-1" aria-busy="${model.loading}">
    ${model.projects.map(renderProject).join('')}
    ${model.projects.length || model.loading || model.error !== null ? '' : '<section class="empty-state"><h2>No testing projects found</h2><p>Open a workspace with an Appletree project profile and review any catalog issues above. No tests have been run by opening this dashboard.</p></section>'}
    ${model.loading ? '<section class="empty-state"><h2>Loading testing projects</h2><p>Run controls will be available after the current snapshot is loaded.</p></section>' : ''}
  </main>
  <script nonce="${nonce}">${script}</script>
</body>
</html>`;
}

function renderProject(model: TestingHubProjectModel, index: number): string {
  const { project } = model;
  const id = `project-${index}`;
  const scope = scopeAttributes(project);
  return `<section class="project" id="${id}" data-search-group aria-labelledby="${id}-title">
    <header class="project-header">
      <div><p class="eyebrow">${escape(project.workspaceName)}</p><h2 id="${id}-title">${escape(project.name)}</h2></div>
      <div class="primary-action">
        ${button('Run Automated', 'runAutomated', scope, `${id}-automated`, model.runAutomatedDisabledReason, `Run automated tests for ${project.name} in ${project.workspaceName}`, true)}
        <span class="muted">${model.automatedCount} eligible · guided, analysis, and explicit-only excluded</span>
        ${disabledReason(model.runAutomatedDisabledReason)}
      </div>
    </header>
    <dl class="identity">
      <div><dt>Project ID</dt><dd><code>${escape(project.projectId)}</code></dd></div>
      <div><dt>Workspace ID</dt><dd><code>${escape(project.workspaceId)}</code></dd></div>
      <div><dt>Current source revision</dt><dd><code>${escape(project.sourceRevision?.trim() ? project.sourceRevision : 'Unknown — freshness cannot be verified')}</code></dd></div>
      <div><dt>Profile SHA-256</dt><dd><code>${escape(project.profileSha256)}</code></dd></div>
    </dl>
    <p class="catalog-summary">${project.tests.length} catalog entries · ${model.currentRecordedPasses} current recorded ${model.currentRecordedPasses === 1 ? 'pass' : 'passes'} · ${project.workflows.length} workflows</p>
    <section data-search-group aria-labelledby="${id}-workflows"><h3 id="${id}-workflows">Workflows</h3>
      <p class="muted">Steps run in the listed order. VS Code handles approvals, inputs, execution, and cancellation.</p>
      <div class="card-grid">${model.workflows.map((workflow, workflowIndex) => renderWorkflow(project, workflow, `${id}-workflow-${workflowIndex}`)).join('')}</div>
      ${model.workflows.length ? '' : '<p class="empty-inline">No workflows are defined for this project.</p>'}
    </section>
    <section class="catalog" data-search-group aria-labelledby="${id}-catalog"><h3 id="${id}-catalog">Tests &amp; tools</h3>
      ${model.groups.map((group, groupIndex) => `<section class="category" data-search-group aria-labelledby="${id}-category-${groupIndex}"><h4 id="${id}-category-${groupIndex}">${escape(group.category)} <span class="count">${group.tests.length}</span></h4><div class="card-grid">${group.tests.map((test, testIndex) => renderTest(project, test, `${id}-test-${groupIndex}-${testIndex}`)).join('')}</div></section>`).join('')}
      ${model.tests.length ? '' : '<p class="empty-inline">This project has no catalog entries.</p>'}
    </section>
  </section>`;
}

function renderWorkflow(
  project: TestingHubProject,
  model: TestingHubWorkflowModel,
  id: string
): string {
  const { workflow } = model;
  const search = searchAttributes(project, 'workflow', [
    workflow.workflowId, workflow.label, workflow.description, testingHubModeLabel(workflow.mode),
    model.needsInput ? 'Needs input / approval' : undefined,
    model.blockedReason ? `Blocked ${model.blockedReason}` : undefined, model.runDisabledReason,
    ...model.steps.flatMap(({ testId, test }) => [
      testId, test?.test.label, test?.result.stateLabel, test?.result.freshnessLabel,
    ]),
  ]);
  return `<article class="card workflow" ${search} aria-labelledby="${id}-title">
    <h4 id="${id}-title">${escape(workflow.label)}</h4>
    ${workflow.description ? `<p>${escape(workflow.description)}</p>` : ''}
    <div class="badges">${modeBadge(workflow.mode)}${model.needsInput ? '<span class="badge warning">Needs input / approval</span>' : ''}</div>
    <ol class="workflow-steps">${model.steps.map((step) => `<li>
      ${step.test
        ? `<strong>${escape(step.test.test.label)}</strong><div class="badges">${modeBadge(step.test.test.mode)}${explicitOnlyBadge(step.test.test)}${resultBadges(step.test.result)}${step.test.needsInput ? '<span class="badge warning">Needs input</span>' : ''}</div>${step.test.blockedReason ? `<p class="warning">${escape(step.test.blockedReason)}</p>` : ''}`
        : `<strong class="error">Missing or ambiguous test: ${escape(step.testId)}</strong>`}
    </li>`).join('')}</ol>
    ${model.blockedReason ? `<p class="blocked"><strong>Blocked:</strong> ${escape(model.blockedReason)}</p>` : ''}
    <div class="card-actions">${button('Run Workflow', 'runWorkflow', `${scopeAttributes(project)} data-workflow-id="${escape(workflow.workflowId)}"`, id, model.runDisabledReason, `Run workflow ${workflow.label} for ${project.name} in ${project.workspaceName}`)}</div>
    ${model.runDisabledReason && !model.blockedReason ? disabledReason(model.runDisabledReason) : ''}
  </article>`;
}

function renderTest(project: TestingHubProject, model: TestingHubTestModel, id: string): string {
  const { test, result } = model;
  const scope = `${scopeAttributes(project)} data-test-id="${escape(test.testId)}"`;
  const search = searchAttributes(project, 'test', [
    test.testId, test.label, test.description, test.category.trim() || 'Uncategorized',
    testingHubModeLabel(test.mode), result.stateLabel, result.freshnessLabel,
    model.needsInput ? 'Needs input' : undefined,
    test.mode === 'automated' && test.includeInRunAll === false ? 'Explicit only' : undefined,
    model.blockedReason ? `Blocked ${model.blockedReason}` : undefined, model.runDisabledReason,
  ]);
  return `<article class="card" ${search} aria-labelledby="${id}-title">
    <h5 id="${id}-title">${escape(test.label)}</h5>
    ${test.description ? `<p>${escape(test.description)}</p>` : ''}
    <div class="badges">${modeBadge(test.mode)}${explicitOnlyBadge(test)}${model.needsInput ? '<span class="badge warning">Needs input</span>' : ''}</div>
    <div class="recorded-result"><p class="eyebrow">Latest recorded result</p>
      <div class="badges">${resultBadges(result)}</div>
      <p class="muted">${escape(result.explanation)}</p>
      ${test.latest ? `<p class="result-meta">${formatDate(test.latest.finishedAt)} · ${formatDuration(test.latest.durationMillis)}</p>${test.latest.message ? `<p class="result-message">${escape(test.latest.message)}</p>` : ''}` : ''}
    </div>
    ${model.blockedReason ? `<p class="blocked"><strong>Blocked:</strong> ${escape(model.blockedReason)}</p>` : ''}
    <div class="card-actions">
      ${button('Run Test', 'runTest', scope, `${id}-run`, model.runDisabledReason, `Run ${test.label} for ${project.name} in ${project.workspaceName}`)}
      ${result.runId === null ? '' : button('Show Result', 'showResult', `${scope} data-run-id="${escape(result.runId)}"`, `${id}-result`, result.linkDisabledReason, `Show exact recorded result for ${test.label} in ${project.workspaceName}`)}
    </div>
    ${model.runDisabledReason && !model.blockedReason ? disabledReason(model.runDisabledReason) : ''}
    ${result.linkDisabledReason ? disabledReason(result.linkDisabledReason) : ''}
  </article>`;
}

function searchAttributes(
  project: TestingHubProject,
  kind: 'test' | 'workflow',
  terms: (string | undefined)[]
): string {
  return `data-search-kind="${kind}" data-search="${escape([
    project.projectId, project.workspaceId, project.name, project.workspaceName, ...terms,
  ].filter((term) => term !== undefined).join(' '))}"`;
}

function scopeAttributes(project: TestingHubProject): string {
  return `data-project-id="${escape(project.projectId)}" data-workspace-id="${escape(project.workspaceId)}"`;
}

function button(
  label: string,
  action: TestingHubMessage['type'],
  attributes: string,
  focusKey: string,
  reason: string | undefined,
  accessibleLabel: string,
  primary = false
): string {
  const isRun = action === 'runAutomated' || action === 'runTest' || action === 'runWorkflow';
  return `<button type="button" class="${primary ? 'primary' : 'secondary'}" data-action="${action}" data-focus-key="${focusKey}" ${attributes}${isRun ? ' data-run' : ''}${reason ? ` disabled title="${escape(reason)}"` : ''} aria-label="${escape(accessibleLabel)}">${label}</button>`;
}

function disabledReason(reason: string | undefined): string {
  return reason ? `<p class="disabled-reason">${escape(reason)}</p>` : '';
}

function modeBadge(mode: TestingHubTest['mode']): string {
  return `<span class="badge">${escape(testingHubModeLabel(mode))}</span>`;
}

function explicitOnlyBadge(test: TestingHubTest): string {
  return test.mode === 'automated' && test.includeInRunAll === false
    ? '<span class="badge" title="Excluded from Run Automated; run this test or a workflow explicitly.">Explicit only</span>'
    : '';
}

function resultBadges(result: TestingHubResultModel): string {
  return `<span class="badge ${result.tone}">${escape(result.stateLabel)}</span><span class="badge freshness">${escape(result.freshnessLabel)}</span>`;
}

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? 'Unknown finish time'
    : `<time datetime="${date.toISOString()}">${escape(date.toLocaleString())}</time>`;
}

function formatDuration(value: number): string {
  return Number.isFinite(value) && value >= 0
    ? value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(1)} s`
    : 'Unknown duration';
}

const script = String.raw`
  const vscode = acquireVsCodeApi();
  const saved = vscode.getState();
  const previous = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  const search = document.getElementById('hub-search');
  search.value = typeof previous.query === 'string' ? previous.query : '';
  let state = { ...previous, query: search.value };
  let restoring = false;
  const cards = [...document.querySelectorAll('[data-search]')]
    .map((element) => ({ element, text: element.dataset.search.toLowerCase() }));
  const groups = [...document.querySelectorAll('[data-search-group]')];
  const links = [...document.querySelectorAll('[data-project-target]')];
  const totalTests = cards.filter(({ element }) => element.dataset.searchKind === 'test').length;
  const totalWorkflows = cards.length - totalTests;
  const loading = document.getElementById('main').getAttribute('aria-busy') === 'true';

  function filterCards() {
    const terms = search.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    let tests = 0;
    let workflows = 0;
    for (const { element, text } of cards) {
      element.hidden = !terms.every((term) => text.includes(term));
      if (!element.hidden) {
        if (element.dataset.searchKind === 'test') { tests++; } else { workflows++; }
      }
    }
    for (const group of groups) {
      group.hidden = terms.length > 0 &&
        ![...group.querySelectorAll('[data-search]')].some((card) => !card.hidden);
    }
    for (const link of links) {
      link.hidden = document.getElementById(link.dataset.projectTarget).hidden;
    }
    const nav = document.querySelector('.project-nav');
    if (nav) { nav.hidden = links.every((link) => link.hidden); }
    document.getElementById('search-count').textContent = loading
      ? 'Search resumes when the catalog is ready.'
      : tests + ' of ' + totalTests + ' tests · ' + workflows + ' of ' + totalWorkflows + ' workflows';
    document.getElementById('search-empty').hidden = loading || !terms.length || tests + workflows > 0;
  }

  function saveState(changes) {
    state = { ...state, ...changes, query: search.value };
    vscode.setState(state);
  }
  function selection() {
    return {
      selectionStart: search.selectionStart,
      selectionEnd: search.selectionEnd,
      selectionDirection: search.selectionDirection,
    };
  }
  function saveView(focusKey) {
    saveState({ scrollY: window.scrollY, focusKey, ...selection() });
  }
  function clearSearch() {
    search.value = '';
    filterCards();
    search.focus({ preventScroll: true });
    search.setSelectionRange(0, 0);
    saveView('hub-search');
  }
  search.addEventListener('input', () => { filterCards(); saveView('hub-search'); });
  search.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { event.preventDefault(); clearSearch(); }
  });
  search.addEventListener('keyup', () => saveView('hub-search'));
  search.addEventListener('click', () => saveView('hub-search'));
  search.addEventListener('select', () => saveState(selection()));
  document.getElementById('search-clear').addEventListener('click', clearSearch);
  document.addEventListener('focusin', (event) => {
    if (!restoring && event.target instanceof Element && event.target.dataset.focusKey) {
      saveView(event.target.dataset.focusKey);
    }
  });
  filterCards();
  requestAnimationFrame(() => {
    restoring = true;
    try {
      // A loading render has no catalog height; keep the saved scroll for the ready render.
      if (!loading && Number.isFinite(previous.scrollY) && previous.scrollY >= 0) {
        window.scrollTo(0, previous.scrollY);
      }
      const target = [...document.querySelectorAll('[data-focus-key]')]
        .find((element) => element.dataset.focusKey === previous.focusKey);
      if (target && !target.disabled && !target.closest('[hidden]')) {
        target.focus({ preventScroll: true });
        if (target === search && Number.isInteger(previous.selectionStart) &&
            Number.isInteger(previous.selectionEnd) && previous.selectionStart >= 0 &&
            previous.selectionEnd >= previous.selectionStart) {
          search.setSelectionRange(previous.selectionStart, previous.selectionEnd,
            ['forward', 'backward', 'none'].includes(previous.selectionDirection)
              ? previous.selectionDirection : 'none');
        }
      }
    } finally {
      restoring = false;
    }
  });
  document.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) { return; }
    const button = event.target.closest('button[data-action]');
    if (!(button instanceof HTMLButtonElement) || button.disabled) { return; }
    const scope = { projectId: button.dataset.projectId, workspaceId: button.dataset.workspaceId };
    let message;
    switch (button.dataset.action) {
      case 'refresh': message = { type: 'refresh' }; break;
      case 'cancel': message = { type: 'cancel' }; break;
      case 'runAutomated': message = { type: 'runAutomated', ...scope }; break;
      case 'runTest': message = { type: 'runTest', ...scope, testId: button.dataset.testId }; break;
      case 'runWorkflow': message = { type: 'runWorkflow', ...scope, workflowId: button.dataset.workflowId }; break;
      case 'showResult': message = { type: 'showResult', ...scope, testId: button.dataset.testId, runId: button.dataset.runId }; break;
      default: return;
    }
    saveView(button.dataset.focusKey);
    if (button.hasAttribute('data-run')) {
      document.querySelectorAll('button[data-run], button[data-action="showResult"]')
        .forEach((control) => { control.disabled = true; });
      document.getElementById('hub-status').textContent = 'Request sent to VS Code. Evidence inspection resumes after execution. Waiting for the current state…';
    }
    if (message.type === 'cancel') {
      button.disabled = true;
      document.getElementById('hub-status').textContent = 'Cancellation requested. Waiting for VS Code to report the outcome…';
    }
    vscode.postMessage(message);
  });
`;

const styles = String.raw`
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body {
    margin: 0 auto; padding: 24px; max-width: 1500px;
    background: var(--vscode-editor-background); color: var(--vscode-editor-foreground);
    font-family: var(--vscode-font-family, sans-serif); font-size: var(--vscode-font-size, 13px);
    line-height: 1.55; overflow-wrap: anywhere;
  }
  h1, h2, h3, h4, h5, p { margin: 0 0 10px; }
  h1 { font-size: 2rem; line-height: 1.2; font-weight: 600; }
  h2 { font-size: 1.5rem; line-height: 1.3; }
  h3 { font-size: 1.2rem; margin-top: 24px; }
  h4, h5 { font-size: 1rem; }
  code { font-family: var(--vscode-editor-font-family, monospace); font-size: .9em; }
  button, a { -webkit-tap-highlight-color: transparent; }
  button {
    font: inherit; font-weight: 600; padding: 7px 13px; min-height: 34px;
    border: 1px solid var(--vscode-button-border, transparent); border-radius: 4px;
    color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground);
    cursor: pointer; white-space: normal; overflow-wrap: anywhere;
  }
  button:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground); }
  button.primary { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
  button.primary:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); }
  button:disabled { opacity: .65; cursor: not-allowed; }
  a { color: var(--vscode-textLink-foreground); }
  a:hover { color: var(--vscode-textLink-activeForeground); }
  button:focus-visible, a:focus-visible, main:focus-visible, input:focus-visible {
    outline: 2px solid var(--vscode-focusBorder); outline-offset: 3px;
  }
  .skip-link {
    position: absolute; top: 4px; left: 12px; transform: translateY(-150%);
    background: var(--vscode-editor-background); padding: 4px 10px; z-index: 1;
  }
  .skip-link:focus { transform: none; }
  .hub-header, .project-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 20px; }
  .hub-header > div, .project-header > div { min-width: 0; }
  .hub-actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; }
  .eyebrow { font-size: .82rem; font-weight: 600; letter-spacing: .05em; color: var(--vscode-descriptionForeground); }
  .muted, .result-meta, .catalog-summary, .disabled-reason { color: var(--vscode-descriptionForeground); }
  .status-line { margin-top: 16px; font-weight: 600; }
  .policy-note { padding-left: 12px; border-left: 3px solid var(--vscode-textBlockQuote-border); }
  .hub-search { margin: 20px 0; }
  .hub-search label { display: block; font-weight: 600; margin-bottom: 6px; }
  .search-controls { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 8px; }
  .search-controls input {
    flex: 1; min-width: 160px; font: inherit; padding: 7px 10px; border-radius: 4px;
    color: var(--vscode-input-foreground); background: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, var(--vscode-contrastBorder, transparent));
  }
  .search-controls input::placeholder { color: var(--vscode-input-placeholderForeground); }
  .notice, .empty-state {
    border: 1px solid var(--vscode-panel-border, var(--vscode-contrastBorder));
    border-radius: 6px; padding: 16px; margin: 18px 0; background: var(--vscode-sideBar-background);
  }
  .notice h2, .empty-state h2 { font-size: 1.15rem; }
  .notice ul { margin: 0; padding-left: 24px; }
  .project-nav { display: flex; gap: 10px 20px; flex-wrap: wrap; margin: 22px 0; }
  .project { margin: 24px 0 36px; padding-top: 22px; border-top: 1px solid var(--vscode-panel-border); }
  .primary-action { display: flex; align-items: flex-start; flex-direction: column; gap: 6px; max-width: 420px; }
  .primary-action p { margin: 0; }
  .identity { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 24px; margin: 18px 0; }
  .identity > div { min-width: 0; }
  dt { color: var(--vscode-descriptionForeground); font-size: .85rem; }
  dd { margin: 0; user-select: text; }
  .catalog-summary { margin: 8px 0 18px; }
  .card-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 320px), 1fr)); gap: 14px; }
  .card {
    min-width: 0; padding: 16px; display: flex; flex-direction: column;
    background: var(--vscode-sideBar-background); border-radius: 6px;
    border: 1px solid var(--vscode-panel-border, var(--vscode-contrastBorder));
  }
  .card-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: auto; padding-top: 12px; }
  .badges { display: flex; gap: 6px; flex-wrap: wrap; align-items: flex-start; margin-bottom: 8px; }
  .badge {
    display: inline-block; padding: 2px 7px; border-radius: 4px; font-size: .85rem;
    background: var(--vscode-badge-background); color: var(--vscode-badge-foreground);
    border: 1px solid var(--vscode-contrastBorder, transparent);
  }
  .badge.success, .badge.warning, .badge.error, .badge.neutral, .badge.freshness { background: transparent; border-color: currentColor; }
  .success { color: var(--vscode-testing-iconPassed, var(--vscode-foreground)); }
  .warning, .blocked { color: var(--vscode-editorWarning-foreground, var(--vscode-foreground)); }
  .error { color: var(--vscode-errorForeground, var(--vscode-foreground)); }
  .neutral, .freshness { color: var(--vscode-descriptionForeground); }
  .notice.error, .notice.warning { border-color: currentColor; }
  .recorded-result { border-top: 1px solid var(--vscode-panel-border); padding-top: 12px; margin-top: 4px; }
  .recorded-result p { margin-bottom: 8px; }
  .result-message { white-space: pre-wrap; }
  .workflow-steps { padding-left: 22px; margin: 8px 0; }
  .workflow-steps li { padding: 0 0 10px 3px; }
  .workflow-steps .badges { margin: 5px 0 0; }
  .category { margin: 18px 0 24px; }
  .count { font-weight: normal; color: var(--vscode-descriptionForeground); margin-left: 6px; }
  .empty-inline { padding: 12px 0; color: var(--vscode-descriptionForeground); }
  .disabled-reason { font-size: .9rem; margin: 8px 0 0; }
  body.vscode-high-contrast .card, body.vscode-high-contrast-light .card { border-color: var(--vscode-contrastBorder); }
  @media (max-width: 640px) {
    body { padding: 16px; }
    .project-header { flex-direction: column; gap: 12px; }
    .primary-action { max-width: 100%; }
    .identity { grid-template-columns: minmax(0, 1fr); }
    .hub-header { gap: 10px; flex-wrap: wrap; }
    .hub-actions { justify-content: flex-start; }
    h1 { font-size: 1.6rem; }
  }
  @media (forced-colors: active) { button, .card, .notice, .badge { border: 1px solid currentColor; } }
`;
