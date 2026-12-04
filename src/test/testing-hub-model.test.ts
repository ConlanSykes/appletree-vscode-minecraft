import * as assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import {
  buildTestingHubModel,
  escapeTestingHubHtml,
  renderTestingHubHtml,
  testingHubIdLimit,
  testingHubModeLabel,
  validateTestingHubMessage,
  type TestingHubModel,
  type TestingHubProject,
  type TestingHubSnapshot,
  type TestingHubTest,
} from '../testing-hub-model';

const nonce = 'a'.repeat(32);

function testEntry(testId: string, overrides: Partial<TestingHubTest> = {}): TestingHubTest {
  return {
    testId,
    label: `Test ${testId}`,
    category: 'Validation',
    mode: 'automated',
    requiresInputs: false,
    ...overrides,
  };
}

function project(overrides: Partial<TestingHubProject> = {}): TestingHubProject {
  return {
    projectId: 'renderer',
    workspaceId: 'root-a',
    name: 'Renderer',
    workspaceName: 'Workspace A',
    sourceRevision: 'a'.repeat(40),
    profileSha256: 'b'.repeat(64),
    tests: [testEntry('build')],
    workflows: [
      { workflowId: 'check', label: 'Check project', mode: 'automated', testIds: ['build'] },
    ],
    ...overrides,
  };
}

function snapshot(projects = [project()], busy = false): TestingHubSnapshot {
  return { projects, busy, issues: [] };
}

function latest(
  runId: string,
  state: NonNullable<TestingHubTest['latest']>['state'] = 'passed',
  freshness: NonNullable<TestingHubTest['latest']>['freshness'] = 'current'
): NonNullable<TestingHubTest['latest']> {
  return {
    runId,
    state,
    freshness,
    finishedAt: '2026-09-19T05:00:00.000Z',
    durationMillis: 1500,
    message: null,
  };
}

function runTestMessage(testId = 'build', workspaceId = 'root-a') {
  return { type: 'runTest', projectId: 'renderer', workspaceId, testId };
}

function resultMessage(runId: string, workspaceId = 'root-a', testId = 'build') {
  return { type: 'showResult', projectId: 'renderer', workspaceId, testId, runId };
}

// Exercise the actual rendered markup and script, with only the DOM APIs they use.
function hubPage(model: TestingHubModel, saved?: unknown) {
  const html = renderTestingHubHtml(model, nonce);
  const decode = (value: string) => value.replace(/&(amp|lt|gt|quot|#39);/g,
    (entity) => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" })[entity]!);
  type Event = { target: unknown; key?: string; preventDefault(): void };
  class Element {
    children: Element[] = [];
    parent?: Element;
    dataset: Record<string, string> = {};
    listeners = new Map<string, ((event: Event) => void)[]>();
    disabled: boolean;
    hidden: boolean;
    value = '';
    selectionStart = 0;
    selectionEnd = 0;
    selectionDirection = 'none';
    private text = '';
    constructor(readonly tag: string, readonly attributes: Record<string, string> = {}) {
      this.disabled = 'disabled' in attributes;
      this.hidden = 'hidden' in attributes;
      for (const [key, value] of Object.entries(attributes)) {
        if (key.startsWith('data-')) {
          this.dataset[key.slice(5).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())] = value;
        }
      }
    }
    get textContent(): string { return this.text + this.children.map((child) => child.textContent).join(''); }
    set textContent(value: string) { this.text = value; this.children = []; }
    appendText(value: string) { this.text += value; }
    getAttribute(name: string) { return this.attributes[name] ?? null; }
    hasAttribute(name: string) { return name === 'hidden' ? this.hidden : name in this.attributes; }
    matches(selector: string): boolean {
      return selector.split(',').some((part) => {
        const match = /^([a-z]+)?(?:\.([\w-]+))?(?:\[([\w-]+)(?:="([^"]*)")?\])?$/.exec(part.trim());
        assert.ok(match, `Unsupported test selector: ${part}`);
        const [, tag, className, attribute, value] = match;
        return (!tag || this.tag === tag) &&
          (!className || (this.attributes.class ?? '').split(' ').includes(className)) &&
          (!attribute || (value === undefined ? this.hasAttribute(attribute) : this.getAttribute(attribute) === value));
      });
    }
    querySelectorAll(selector: string): Element[] {
      return this.children.flatMap((child) => [
        ...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector),
      ]);
    }
    querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
    closest(selector: string): Element | null {
      return this.matches(selector) ? this : this.parent?.closest(selector) ?? null;
    }
    addEventListener(name: string, listener: (event: Event) => void) {
      this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
    }
    dispatch(name: string, event: Event) {
      for (const listener of this.listeners.get(name) ?? []) { listener(event); }
    }
    focus() {
      if (this.disabled || document.activeElement === this) { return; }
      document.activeElement = this;
      document.dispatch('focusin', { target: this, preventDefault() {} });
    }
    setSelectionRange(start: number, end: number, direction = 'none') {
      this.selectionStart = Math.min(start, this.value.length);
      this.selectionEnd = Math.min(end, this.value.length);
      this.selectionDirection = direction;
      this.dispatch('select', { target: this, preventDefault() {} });
    }
  }
  class Button extends Element {}
  const document = Object.assign(new Element('document'), {
    activeElement: undefined as Element | undefined,
    getElementById(id: string): Element {
      const element = document.querySelectorAll('[id]').find((candidate) => candidate.attributes.id === id);
      assert.ok(element, `Missing element: ${id}`);
      return element;
    },
  });
  const stack = [document as Element];
  const body = html.match(/<body>([\s\S]*?)<script nonce=/)![1]!;
  for (const token of body.matchAll(/<\/?([a-z][\w-]*)\b([^>]*?)>|([^<]+)/g)) {
    const [, tag, rawAttributes, text] = token;
    if (text !== undefined) {
      stack.at(-1)!.appendText(decode(text));
    } else if (token[0].startsWith('</')) {
      assert.equal(stack.pop()!.tag, tag);
    } else {
      const attributes = Object.fromEntries([...rawAttributes!.matchAll(/([\w-]+)(?:="([^"]*)")?/g)]
        .map(([, key, value]) => [key!, decode(value ?? '')]));
      const element = tag === 'button' ? new Button(tag, attributes) : new Element(tag!, attributes);
      element.parent = stack.at(-1)!;
      element.parent.children.push(element);
      if (tag !== 'input') { stack.push(element); }
    }
  }
  const messages: unknown[] = [];
  let state = saved;
  const frames: (() => void)[] = [];
  const window = {
    scrollY: 0,
    scrollTo(_x: number, y: number) { this.scrollY = y; },
  };
  runInNewContext(html.match(/<script nonce="[a-zA-Z0-9]+">([\s\S]*?)<\/script>/)![1]!, {
    Element, HTMLButtonElement: Button, document, window,
    requestAnimationFrame: (callback: () => void) => frames.push(callback),
    acquireVsCodeApi: () => ({
      getState: () => state,
      setState: (value: unknown) => { state = JSON.parse(JSON.stringify(value)); },
      postMessage: (value: unknown) => { messages.push(JSON.parse(JSON.stringify(value))); },
    }),
  });
  for (const frame of frames) { frame(); }
  const search = document.getElementById('hub-search');
  return {
    html, document, search, messages, window, Button,
    get state() { return state as Record<string, unknown>; },
    visible(kind: 'test' | 'workflow') {
      return document.querySelectorAll(`[data-search-kind="${kind}"]`)
        .filter((card) => !card.closest('[hidden]'))
        .map((card) => card.getAttribute('aria-labelledby'));
    },
    input(value: string) {
      search.value = value;
      search.focus();
      search.setSelectionRange(value.length, value.length);
      search.dispatch('input', { target: search, preventDefault() {} });
    },
    key(key: string) {
      let prevented = false;
      const event = { target: search, key, preventDefault() { prevented = true; } };
      search.dispatch('keydown', event);
      search.dispatch('keyup', event);
      return prevented;
    },
    click(target: unknown) {
      const event = { target, preventDefault() {} };
      if (target instanceof Element) { target.focus(); target.dispatch('click', event); }
      document.dispatch('click', event);
    },
  };
}

suite('Appletree central testing hub model', () => {
  test('keeps identical project/test IDs in different roots separate', () => {
    const input = snapshot([
      project({ tests: [testEntry('build', { latest: latest('run-a') })] }),
      project({
        workspaceId: 'root-b',
        workspaceName: 'Workspace B',
        tests: [testEntry('build', { latest: latest('run-b', 'failed') })],
      }),
    ]);
    const model = buildTestingHubModel(input);
    assert.equal(model.projects.length, 2);
    assert.equal(model.projects[0]!.currentRecordedPasses, 1);
    assert.equal(model.projects[1]!.currentRecordedPasses, 0);
    assert.deepEqual(validateTestingHubMessage(runTestMessage('build', 'root-b'), input),
      runTestMessage('build', 'root-b'));
    assert.equal(validateTestingHubMessage(resultMessage('run-a', 'root-b'), input), undefined);
    assert.equal(validateTestingHubMessage(resultMessage('run-b'), input), undefined);
    assert.deepEqual(validateTestingHubMessage(resultMessage('run-b', 'root-b'), input),
      resultMessage('run-b', 'root-b'));
    const html = renderTestingHubHtml(model, nonce);
    assert.match(html, /Workspace A/);
    assert.match(html, /Workspace B/);
    assert.match(html, /data-workspace-id="root-a" data-test-id="build" data-run-id="run-a"/);
    assert.match(html, /data-workspace-id="root-b" data-test-id="build" data-run-id="run-b"/);
  });

  test('distinguishes current, stale, unknown, unrun, and awaiting-human evidence', () => {
    const model = buildTestingHubModel(snapshot([project({
      tests: [
        testEntry('current', { latest: latest('run-1') }),
        testEntry('stale', { latest: latest('run-2', 'passed', 'stale') }),
        testEntry('unknown', { latest: latest('run-3', 'passed', 'unknown') }),
        testEntry('unrun'),
        testEntry('visual', {
          mode: 'guided',
          latest: latest('run-4', 'awaiting-human-verdict'),
        }),
      ],
    })]));
    const tests = model.projects[0]!.tests;
    assert.equal(model.projects[0]!.currentRecordedPasses, 1);
    assert.equal(tests[0]!.result.tone, 'success');
    assert.equal(tests[1]!.result.stateLabel, 'Passed (historical)');
    assert.notEqual(tests[1]!.result.tone, 'success');
    assert.match(tests[1]!.result.explanation, /not evidence for the current source\/profile/);
    assert.equal(tests[2]!.result.freshness, 'unknown');
    assert.equal(tests[2]!.result.currentRecordedPass, false);
    assert.equal(tests[3]!.result.state, 'unrun');
    assert.equal(tests[3]!.result.runId, null);
    assert.equal(tests[4]!.needsInput, true);
    assert.equal(tests[4]!.result.currentRecordedPass, false);
    const html = renderTestingHubHtml(model, nonce);
    assert.match(html, /Not run/);
    assert.match(html, /Awaiting human verdict/);
    assert.match(html, /Stale · historical only/);
    assert.match(html, /Freshness unknown/);
    assert.match(html, /Needs input/);
    assert.match(html, /successful process is not a visual verdict/);
  });

  test('never promotes current-looking results when the source revision is unknown', () => {
    const model = buildTestingHubModel(snapshot([project({
      sourceRevision: null,
      tests: [testEntry('build', { latest: latest('run-1') })],
    })]));
    assert.equal(model.projects[0]!.currentRecordedPasses, 0);
    assert.equal(model.projects[0]!.tests[0]!.result.freshness, 'unknown');
    assert.match(renderTestingHubHtml(model, nonce), /Unknown — freshness cannot be verified/);
  });

  test('stale and unknown passed records never render as current qualified passes', () => {
    for (const freshness of ['stale', 'unknown'] as const) {
      const model = buildTestingHubModel(snapshot([project({
        tests: [testEntry('build', { latest: latest('run-1', 'passed', freshness) })],
      })]));
      assert.equal(model.projects[0]!.currentRecordedPasses, 0);
      assert.equal(model.projects[0]!.tests[0]!.result.currentRecordedPass, false);
      const html = renderTestingHubHtml(model, nonce);
      assert.match(html, /Passed \(historical\)/);
      assert.match(html, /0 current recorded passes/);
      assert.doesNotMatch(html, /<span class="badge success">/);
      assert.doesNotMatch(html, /Current · source\/profile match/);
      assert.match(html, /data-run-id="run-1"/);
    }
  });

  test('groups the entire catalog without discarding guided, analysis, or blocked entries', () => {
    const model = buildTestingHubModel(snapshot([project({
      tests: [
        testEntry('build'),
        testEntry('launch', { mode: 'guided', category: 'Game', requiresInputs: true }),
        testEntry('report', { mode: 'analysis', category: 'Reports' }),
        testEntry('blocked', { blockedReason: 'Workspace trust required' }),
        testEntry('prompt', { requiresInputs: true }),
      ],
    })]));
    const entry = model.projects[0]!;
    assert.deepEqual(entry.groups.map((group) => [group.category, group.tests.length]),
      [['Validation', 3], ['Game', 1], ['Reports', 1]]);
    assert.equal(entry.automatedCount, 1);
    assert.equal(entry.tests.length, 5);
    assert.equal(testingHubModeLabel('guided'), 'Guided · separate approval');
    assert.equal(testingHubModeLabel('analysis'), 'Analysis · on demand');
    const html = renderTestingHubHtml(model, nonce);
    assert.match(html, /Guided · separate approval/);
    assert.match(html, /Analysis · on demand/);
    assert.match(html, /Workspace trust required/);
    assert.match(html, /Run Automated/);
    assert.doesNotMatch(html, />Run All</);
  });

  test('preserves ordered workflow steps and blocks missing or blocked steps', () => {
    const input = snapshot([project({
      tests: [
        testEntry('build'),
        testEntry('visual', { mode: 'guided', requiresInputs: true }),
        testEntry('blocked', { blockedReason: 'Unavailable adapter' }),
      ],
      workflows: [
        { workflowId: 'visual-check', label: 'Visual check', mode: 'guided', testIds: ['visual', 'build'] },
        { workflowId: 'missing', label: 'Missing', mode: 'automated', testIds: ['elsewhere'] },
        { workflowId: 'blocked', label: 'Blocked', mode: 'automated', testIds: ['blocked'] },
        { workflowId: 'empty', label: 'Empty', mode: 'automated', testIds: [] },
      ],
    })]);
    const workflows = buildTestingHubModel(input).projects[0]!.workflows;
    assert.deepEqual(workflows[0]!.steps.map((step) => step.testId), ['visual', 'build']);
    assert.equal(workflows[0]!.needsInput, true);
    assert.equal(workflows[0]!.runDisabledReason, undefined);
    assert.match(workflows[1]!.blockedReason!, /Unknown or ambiguous workflow step/);
    assert.match(workflows[2]!.blockedReason!, /Unavailable adapter/);
    assert.match(workflows[3]!.blockedReason!, /no steps/);
    const request = { type: 'runWorkflow', projectId: 'renderer', workspaceId: 'root-a' };
    assert.equal(validateTestingHubMessage({ ...request, workflowId: 'missing' }, input), undefined);
    assert.deepEqual(validateTestingHubMessage({ ...request, workflowId: 'visual-check' }, input),
      { ...request, workflowId: 'visual-check' });
    const html = renderTestingHubHtml(buildTestingHubModel(input), nonce);
    const steps = html.match(/<ol class="workflow-steps">([\s\S]*?)<\/ol>/)![1]!;
    assert.ok(steps.indexOf('Test visual') < steps.indexOf('Test build'));
  });

  test('surfaces empty, loading, error, issues, and busy states explicitly', () => {
    assert.match(renderTestingHubHtml(buildTestingHubModel(snapshot([])), nonce), /No testing projects found/);
    const loading = buildTestingHubModel(null, { loading: true });
    assert.match(renderTestingHubHtml(loading, nonce), /aria-busy="true"/);
    assert.match(renderTestingHubHtml(loading, nonce), /Loading testing projects/);
    const failed = renderTestingHubHtml(buildTestingHubModel(null, { error: 'Read failed <profile>' }), nonce);
    assert.match(failed, /role="alert"/);
    assert.match(failed, /Read failed &lt;profile&gt;/);
    assert.doesNotMatch(failed, /Snapshot ready/);
    assert.doesNotMatch(failed, /No testing projects found/);
    const input = snapshot([project({ tests: [testEntry('build', { latest: latest('run-1') })] })], true);
    input.issues = ['Bad <profile>'];
    const busy = buildTestingHubModel(input);
    assert.equal(busy.busy, true);
    assert.ok(busy.projects[0]!.runAutomatedDisabledReason);
    assert.ok(busy.projects[0]!.tests[0]!.runDisabledReason);
    assert.ok(busy.projects[0]!.workflows[0]!.runDisabledReason);
    const html = renderTestingHubHtml(busy, nonce);
    assert.match(html, /Bad &lt;profile&gt;/);
    assert.match(html, /Testing is busy/);
    const runButtons = html.match(/<button\b[^>]*\sdata-run(?=\s|>)[^>]*>/g) ?? [];
    assert.ok(runButtons.length >= 3);
    assert.ok(runButtons.every((tag) => /\sdisabled\b/.test(tag)));
    const resultButtons = html.match(/<button\b[^>]*data-action="showResult"[^>]*>/g) ?? [];
    assert.equal(resultButtons.length, 1);
    assert.ok(resultButtons.every((tag) => /\sdisabled\b/.test(tag)));
    assert.equal(validateTestingHubMessage(runTestMessage(), input), undefined);
    assert.equal(validateTestingHubMessage(resultMessage('run-1'), input), undefined);
    assert.ok(buildTestingHubModel(snapshot(), { actionPending: true }).projects[0]!.tests[0]!.runDisabledReason);
  });

  test('pauses evidence inspection during execution without blocking cancellation or cached refresh', () => {
    const idle = snapshot([project({ tests: [testEntry('build', { latest: latest('run-1') })] })]);
    const busy = { ...idle, busy: true };
    for (const model of [
      buildTestingHubModel(busy),
      buildTestingHubModel(idle, { actionPending: true }),
      buildTestingHubModel(busy, { actionPending: true }),
    ]) {
      assert.match(model.projects[0]!.tests[0]!.result.linkDisabledReason!, /Evidence inspection resumes after execution/);
      const html = renderTestingHubHtml(model, nonce);
      assert.match(html, /<button\b[^>]*data-action="showResult"[^>]*\sdisabled\b/);
      assert.match(html, /Evidence inspection resumes after execution/);
      assert.doesNotMatch(html, /recorded results remain available/);
      const refresh = html.match(/<button\b[^>]*data-action="refresh"[^>]*>/)![0];
      assert.doesNotMatch(refresh, /\sdisabled\b/);
      if (model.canCancel) {
        const cancel = html.match(/<button\b[^>]*data-action="cancel"[^>]*>/)![0];
        assert.doesNotMatch(cancel, /\sdisabled\b/);
      }
    }
    assert.equal(validateTestingHubMessage(resultMessage('run-1'), busy), undefined);
    assert.deepEqual(validateTestingHubMessage({ type: 'cancel' }, busy), { type: 'cancel' });
    assert.deepEqual(validateTestingHubMessage({ type: 'refresh' }, busy), { type: 'refresh' });
    assert.equal(buildTestingHubModel(idle).projects[0]!.tests[0]!.result.linkDisabledReason, undefined);
    assert.deepEqual(validateTestingHubMessage(resultMessage('run-1'), idle), resultMessage('run-1'));
  });

  test('escapes all user-controlled text and attributes with a restricted CSP', () => {
    const hostile = `"><img src=x onerror=alert(1)>&'</script><script>alert(2)</script>`;
    const input = snapshot([project({
      projectId: hostile,
      workspaceId: hostile,
      name: hostile,
      workspaceName: hostile,
      sourceRevision: hostile,
      profileSha256: hostile,
      tests: [testEntry(hostile, {
        label: hostile,
        description: hostile,
        category: hostile,
        blockedReason: hostile,
        latest: { ...latest(hostile), message: hostile },
      })],
      workflows: [{
        workflowId: hostile, label: hostile, description: hostile, mode: 'guided',
        testIds: [hostile], blockedReason: hostile,
      }],
    })]);
    input.issues = [hostile];
    const html = renderTestingHubHtml(buildTestingHubModel(input, { error: hostile }), nonce);
    assert.equal(escapeTestingHubHtml(`&<>"'`), '&amp;&lt;&gt;&quot;&#39;');
    assert.doesNotMatch(html, /<img/);
    assert.doesNotMatch(html, /<script>alert/);
    assert.equal((html.match(/<script\b/g) ?? []).length, 1);
    assert.equal((html.match(/<\/script>/g) ?? []).length, 1);
    assert.ok(html.includes(`data-project-id="${escapeTestingHubHtml(hostile)}"`));
    assert.ok(html.includes(`data-run-id="${escapeTestingHubHtml(hostile)}"`));
    assert.match(html, /default-src 'none'; base-uri 'none'; form-action 'none';/);
    assert.match(html, new RegExp(`style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'`));
    assert.doesNotMatch(html, /unsafe-inline|command:|https?:|<iframe/);
    assert.throws(() => renderTestingHubHtml(buildTestingHubModel(input), hostile), /Invalid Testing Hub nonce/);
  });

  test('offers cancellation only for an authoritative busy snapshot, not a local pending request', () => {
    const busy = buildTestingHubModel(snapshot([], true));
    assert.equal(busy.canCancel, true);
    const html = renderTestingHubHtml(busy, nonce);
    assert.match(html, /data-action="cancel" data-focus-key="cancel">Cancel owned test\/workflow<\/button>/);
    assert.match(html, /VS Code Test Explorer and progress notifications/);
    for (const model of [
      buildTestingHubModel(null),
      buildTestingHubModel(snapshot()),
      buildTestingHubModel(snapshot(), { actionPending: true }),
      buildTestingHubModel(null, { loading: true, actionPending: true }),
      buildTestingHubModel(snapshot([], true), { loading: true }),
    ]) {
      assert.equal(model.canCancel, false);
      assert.doesNotMatch(renderTestingHubHtml(model, nonce), /data-action="cancel"/);
    }
  });

  test('cancel has an exact discriminator-only shape and requires a current busy snapshot', () => {
    const message = { type: 'cancel' };
    const busy = snapshot([], true);
    assert.deepEqual(validateTestingHubMessage(message, busy), message);
    assert.equal(validateTestingHubMessage(message, null), undefined);
    assert.equal(validateTestingHubMessage(message, snapshot()), undefined);
    for (const field of ['pid', 'processId', 'command', 'projectId', 'workspaceId', 'runId']) {
      assert.equal(validateTestingHubMessage({ ...message, [field]: 'untrusted' }, busy), undefined);
    }
    busy.busy = false;
    assert.equal(validateTestingHubMessage(message, busy), undefined);
  });

  test('accepts only bounded, exact, current message shapes and associations', () => {
    const input = snapshot();
    const valid = runTestMessage();
    assert.deepEqual(validateTestingHubMessage(valid, input), valid);
    const invalid: unknown[] = [
      null, undefined, 0, 'refresh', [], { type: 'executeCommand', command: 'launch' },
      { ...valid, command: 'launch' }, { ...valid, filePath: '/private/file' },
      { ...valid, projectId: '' }, { ...valid, workspaceId: ' ' },
      { ...valid, testId: testingHubIdLimit + 1 }, { ...valid, testId: 'x'.repeat(testingHubIdLimit + 1) },
      { ...valid, testId: '\u0000build' }, { ...valid, projectId: 'different' },
      { ...valid, workspaceId: 'different' }, { ...valid, testId: 'different' },
      Object.assign(Object.create({ command: 'launch' }), valid),
      { ...valid, [Symbol('extra')]: true },
      { type: 'refresh', projectId: 'renderer' },
    ];
    for (const value of invalid) {
      assert.equal(validateTestingHubMessage(value, input), undefined);
    }
    assert.equal(validateTestingHubMessage(valid, null), undefined);
    assert.deepEqual(validateTestingHubMessage({ type: 'refresh' }, null), { type: 'refresh' });
    assert.deepEqual(validateTestingHubMessage({ type: 'refresh' }, input), { type: 'refresh' });
  });

  test('bounds every identity without silently trimming, truncating, or joining roots', () => {
    const id = 'x'.repeat(testingHubIdLimit);
    const input = snapshot([project({
      projectId: id,
      workspaceId: id,
      tests: [testEntry(id, { latest: latest(id) })],
      workflows: [{ workflowId: id, label: 'Workflow', mode: 'automated', testIds: [id] }],
    })]);
    for (const request of [
      { type: 'runAutomated', projectId: id, workspaceId: id },
      { type: 'runTest', projectId: id, workspaceId: id, testId: id },
      { type: 'runWorkflow', projectId: id, workspaceId: id, workflowId: id },
      { type: 'showResult', projectId: id, workspaceId: id, testId: id, runId: id },
    ]) {
      assert.deepEqual(validateTestingHubMessage(request, input), request);
      for (const key of Object.keys(request).filter((key) => key !== 'type')) {
        for (const invalid of ['', ' ', id + 'x', null, 42, [], {}]) {
          assert.equal(validateTestingHubMessage({ ...request, [key]: invalid }, input), undefined);
        }
      }
    }
    const roots = snapshot([
      project({ projectId: 'a:b', workspaceId: 'c' }),
      project({ projectId: 'a', workspaceId: 'b:c' }),
    ]);
    const request = { type: 'runTest', projectId: 'a:b', workspaceId: 'c', testId: 'build' };
    assert.deepEqual(validateTestingHubMessage(request, roots), request);
    assert.equal(validateTestingHubMessage({ ...request, projectId: 'a', workspaceId: 'c' }, roots), undefined);
    const crossRootSteps = snapshot([
      project({ workflows: [{ workflowId: 'foreign', label: 'Foreign step', mode: 'automated', testIds: ['other-root'] }] }),
      project({ workspaceId: 'root-b', tests: [testEntry('other-root')] }),
    ]);
    assert.equal(validateTestingHubMessage({
      type: 'runWorkflow', projectId: 'renderer', workspaceId: 'root-a', workflowId: 'foreign',
    }, crossRootSteps), undefined);
  });

  test('never resolves an exact result request to a different or globally newest run', () => {
    const input = snapshot([project({
      tests: [
        testEntry('build', { latest: latest('old-run', 'passed', 'stale') }),
        testEntry('another', { latest: latest('newest-run') }),
      ],
    })]);
    assert.deepEqual(validateTestingHubMessage(resultMessage('old-run'), input), resultMessage('old-run'));
    assert.equal(validateTestingHubMessage(resultMessage('newest-run'), input), undefined);
    assert.equal(validateTestingHubMessage(resultMessage('unknown-run'), input), undefined);
    assert.equal(validateTestingHubMessage(resultMessage(''), input), undefined);
    input.projects[0]!.tests[0]!.latest = latest('replacement-run');
    assert.equal(validateTestingHubMessage(resultMessage('old-run'), input), undefined);
  });

  test('rejects ambiguous project, test, workflow, and recorded-run identities', () => {
    assert.equal(validateTestingHubMessage(runTestMessage(), snapshot([project(), project()])), undefined);
    const duplicateTests = snapshot([project({ tests: [testEntry('build'), testEntry('build')] })]);
    assert.equal(validateTestingHubMessage(runTestMessage(), duplicateTests), undefined);
    const duplicateWorkflow = project().workflows[0]!;
    const duplicateWorkflows = snapshot([project({ workflows: [duplicateWorkflow, duplicateWorkflow] })]);
    assert.equal(validateTestingHubMessage({
      type: 'runWorkflow', projectId: 'renderer', workspaceId: 'root-a', workflowId: 'check',
    }, duplicateWorkflows), undefined);
    const duplicateRuns = snapshot([
      project({ tests: [testEntry('build', { latest: latest('shared-run') })] }),
      project({ workspaceId: 'root-b', tests: [testEntry('build', { latest: latest('shared-run') })] }),
    ]);
    assert.equal(validateTestingHubMessage(resultMessage('shared-run'), duplicateRuns), undefined);
    assert.match(buildTestingHubModel(duplicateRuns).projects[0]!.tests[0]!.result.linkDisabledReason!, /Ambiguous/);
  });

  test('blocks automated requests for guided-only, analysis-only, input-only, or blocked catalogs', () => {
    const message = { type: 'runAutomated', projectId: 'renderer', workspaceId: 'root-a' };
    for (const test of [
      testEntry('guided', { mode: 'guided' }),
      testEntry('analysis', { mode: 'analysis' }),
      testEntry('input', { requiresInputs: true }),
      testEntry('blocked', { blockedReason: 'Blocked by policy' }),
      testEntry('blank-block', { blockedReason: '' }),
    ]) {
      const input = snapshot([project({ tests: [test] })]);
      assert.equal(validateTestingHubMessage(message, input), undefined);
    }
    assert.deepEqual(validateTestingHubMessage(message, snapshot()), message);
    const blocked = snapshot([project({ tests: [testEntry('build', { blockedReason: 'No trust' })] })]);
    assert.equal(validateTestingHubMessage(runTestMessage(), blocked), undefined);
  });

  test('explicit-only aggregates cannot enable bulk runs but retain individual and workflow execution', () => {
    const input = snapshot([project({
      tests: [
        testEntry('aggregate', { includeInRunAll: false }),
        testEntry('full-build', { includeInRunAll: false }),
      ],
      workflows: [{
        workflowId: 'full', label: 'Full validation', mode: 'automated',
        testIds: ['aggregate', 'full-build'],
      }],
    })]);
    const model = buildTestingHubModel(input);
    const entry = model.projects[0]!;
    assert.equal(entry.automatedCount, 0);
    assert.match(entry.runAutomatedDisabledReason!, /bulk-eligible/);
    assert.equal(validateTestingHubMessage({
      type: 'runAutomated', projectId: 'renderer', workspaceId: 'root-a',
    }, input), undefined);
    for (const test of entry.tests) {
      assert.equal(test.blockedReason, undefined);
      assert.equal(test.runDisabledReason, undefined);
      const message = runTestMessage(test.test.testId);
      assert.deepEqual(validateTestingHubMessage(message, input), message);
    }
    assert.equal(entry.workflows[0]!.runDisabledReason, undefined);
    const workflowMessage = {
      type: 'runWorkflow', projectId: 'renderer', workspaceId: 'root-a', workflowId: 'full',
    };
    assert.deepEqual(validateTestingHubMessage(workflowMessage, input), workflowMessage);
    const html = renderTestingHubHtml(model, nonce);
    assert.match(html, /<button\b[^>]*data-action="runAutomated"[^>]*\sdisabled\b/);
    const explicitButtons = html.match(/<button\b[^>]*data-action="(?:runTest|runWorkflow)"[^>]*>/g) ?? [];
    assert.equal(explicitButtons.length, 3);
    assert.ok(explicitButtons.every((button) => !/\sdisabled\b/.test(button)));
    assert.match(html, /<ol class="workflow-steps">[\s\S]*?>Explicit only<\/span>/);
  });

  test('bulk inclusion defaults to true only for otherwise eligible automated entries', () => {
    const input = snapshot([project({
      tests: [
        testEntry('default'),
        testEntry('included', { includeInRunAll: true }),
        testEntry('aggregate', { includeInRunAll: false }),
        testEntry('guided', { mode: 'guided', includeInRunAll: true }),
        testEntry('analysis', { mode: 'analysis', includeInRunAll: true }),
        testEntry('blocked', { blockedReason: 'Unavailable', includeInRunAll: true }),
        testEntry('input', { requiresInputs: true, includeInRunAll: true }),
      ],
      workflows: [],
    })]);
    const entry = buildTestingHubModel(input).projects[0]!;
    assert.equal(entry.automatedCount, 2);
    assert.equal(entry.tests.length, 7);
    assert.equal(entry.runAutomatedDisabledReason, undefined);
    const message = { type: 'runAutomated', projectId: 'renderer', workspaceId: 'root-a' };
    assert.deepEqual(validateTestingHubMessage(message, input), message);
    const otherRoot = project({
      workspaceId: 'root-b', tests: [testEntry('aggregate', { includeInRunAll: false })], workflows: [],
    });
    input.projects.push(otherRoot);
    assert.equal(validateTestingHubMessage({ ...message, workspaceId: 'root-b' }, input), undefined);
    assert.deepEqual(validateTestingHubMessage(message, input), message);
  });

  test('the Explicit only badge applies solely to automated entries excluded from bulk runs', () => {
    const input = snapshot([project({
      tests: [
        testEntry('aggregate', { includeInRunAll: false }),
        testEntry('default'),
        testEntry('included', { includeInRunAll: true }),
        testEntry('guided', { mode: 'guided', includeInRunAll: false }),
        testEntry('analysis', { mode: 'analysis', includeInRunAll: false }),
      ],
      workflows: [],
    })]);
    const html = renderTestingHubHtml(buildTestingHubModel(input), nonce);
    assert.equal((html.match(/>Explicit only<\/span>/g) ?? []).length, 1);
    assert.match(html, /Excluded from Run Automated; run this test or a workflow explicitly/);
  });

  test('does not mutate its snapshot and handles invalid display-only timestamps or durations', () => {
    const input = snapshot([project({
      tests: [testEntry('build', {
        latest: { ...latest('run-1'), finishedAt: '<invalid>', durationMillis: Number.NaN },
      })],
    })]);
    const before = structuredClone(input);
    const html = renderTestingHubHtml(buildTestingHubModel(input), nonce);
    assert.deepEqual(input, before);
    assert.match(html, /Unknown finish time/);
    assert.match(html, /Unknown duration/);
    assert.match(html, /Skip to testing projects/);
    assert.match(html, /aria-labelledby="project-0-title"/);
    assert.match(html, /@media \(max-width: 640px\)/);
  });

  test('the rendered script posts only named actions, exact scope, and the selected run', () => {
    const page = hubPage(buildTestingHubModel(snapshot([project({
      tests: [testEntry('build', { latest: latest('selected-run') })],
    })])));
    const { document, messages } = page;
    const testButton = document.querySelector('button[data-action="runTest"]')!;
    testButton.dataset.command = 'not-forwarded';
    const resultButton = document.querySelector('button[data-action="showResult"]')!;
    const statuses = document.getElementById('hub-status');
    const extraButton = (dataset: Record<string, string>) => {
      return new page.Button('button', Object.fromEntries(Object.entries(dataset)
        .map(([key, value]) => [`data-${key.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase())}`, value])));
    };
    page.click(testButton);
    assert.equal(testButton.disabled, true);
    assert.equal(resultButton.disabled, true);
    assert.match(statuses.textContent, /Request sent to VS Code/);
    assert.deepEqual(JSON.parse(JSON.stringify(messages[0])), runTestMessage());
    page.click(testButton);
    page.click(resultButton);
    page.click(extraButton({ action: 'executeCommand', command: 'arbitrary' }));
    page.click(null);
    assert.equal(messages.length, 1);
    page.click(extraButton({
      action: 'showResult', projectId: 'renderer', workspaceId: 'root-a',
      testId: 'build', runId: 'selected-run', command: 'not-forwarded',
    }));
    assert.deepEqual(JSON.parse(JSON.stringify(messages[1])), resultMessage('selected-run'));
    page.click(extraButton({ action: 'refresh', projectId: 'not-forwarded' }));
    assert.deepEqual(JSON.parse(JSON.stringify(messages[2])), { type: 'refresh' });
    const cancelButton = extraButton({
      action: 'cancel', command: 'not-forwarded', processId: 'not-forwarded', runId: 'not-forwarded',
    });
    page.click(cancelButton);
    assert.deepEqual(JSON.parse(JSON.stringify(messages[3])), { type: 'cancel' });
    assert.equal(cancelButton.disabled, true);
    assert.match(statuses.textContent, /Cancellation requested/);
    page.click(cancelButton);
    assert.equal(messages.length, 4);
  });
});

function searchSnapshot() {
  return snapshot([
    project({
      tests: [
        testEntry('hitch-capture', {
          label: 'Capture frame hitches', description: 'Collect pacing samples',
          category: 'Performance', mode: 'analysis', latest: latest('hitch-run', 'failed', 'stale'),
        }),
        testEntry('build', { label: 'Compile renderer', latest: latest('build-run') }),
        testEntry('visual', {
          label: 'Glass motion', category: 'Visual', mode: 'guided', requiresInputs: true,
          latest: latest('visual-run', 'awaiting-human-verdict'),
        }),
        testEntry('locked', {
          label: 'Probe unavailable', blockedReason: 'Workspace trust required',
          latest: latest('locked-run', 'unsupported', 'unknown'),
        }),
        testEntry('aggregate', { label: 'Full build', includeInRunAll: false }),
      ],
      workflows: [
        {
          workflowId: 'capture-recipe', label: 'Movement study', description: 'Inspect pacing',
          mode: 'guided', testIds: ['build', 'hitch-capture', 'visual'],
        },
        { workflowId: 'disabled-recipe', label: 'Unavailable lane', mode: 'automated', testIds: ['locked'] },
      ],
    }),
    project({
      workspaceId: 'root-b', workspaceName: 'Remote grove',
      tests: [testEntry('hitch-capture', { label: 'Capture remote' })], workflows: [],
    }),
    project({
      projectId: 'recipe-project', name: 'Recipe project', workspaceId: 'root-c', workspaceName: 'Workspace C',
      tests: [], workflows: [{ workflowId: 'orphan-recipe', label: 'Orphan lane', mode: 'automated', testIds: ['missing-step'] }],
    }),
    project({ workspaceId: 'empty-root', workspaceName: 'Empty workspace', tests: [], workflows: [] }),
  ]);
}

suite('Testing Hub local search script', () => {
  const hitch = 'project-0-test-0-0-title';
  const build = 'project-0-test-1-0-title';
  const locked = 'project-0-test-1-1-title';
  const aggregate = 'project-0-test-1-2-title';
  const visual = 'project-0-test-2-0-title';
  const remote = 'project-1-test-0-0-title';
  const captureWorkflow = 'project-0-workflow-0-title';
  const blockedWorkflow = 'project-0-workflow-1-title';
  const orphanWorkflow = 'project-2-workflow-0-title';

  test('matches case-insensitive AND substrings across whitespace without reordering or requests', () => {
    const page = hubPage(buildTestingHubModel(searchSnapshot()));
    const cards = page.document.querySelectorAll('[data-search]');
    assert.equal(page.search.getAttribute('type'), 'search');
    assert.equal(page.document.querySelector('label')!.getAttribute('for'), 'hub-search');
    assert.match(page.html, /\[hidden\]\s*\{\s*display:\s*none\s*!important/);
    assert.match(page.document.getElementById('search-help').textContent, /display-only/);
    page.input(' \tHiTcH   CaP \t ');
    assert.deepEqual(page.visible('test'), [hitch, remote]);
    assert.deepEqual(page.visible('workflow'), [captureWorkflow]);
    assert.equal(page.document.getElementById('search-count').textContent, '2 of 6 tests · 1 of 3 workflows');
    assert.equal(page.document.getElementById('search-count').getAttribute('aria-live'), 'polite');
    assert.equal(page.document.activeElement, page.search);
    assert.deepEqual(page.document.querySelectorAll('[data-search]'), cards);
    page.input('hitch nonexistent');
    assert.deepEqual(page.visible('test'), []);
    assert.deepEqual(page.visible('workflow'), []);
    assert.equal(page.key('Enter'), false);
    assert.deepEqual(page.messages, []);
  });

  test('indexes descriptions, IDs, categories, modes, status labels, roots and workflow steps', () => {
    const page = hubPage(buildTestingHubModel(searchSnapshot()));
    const cases: [string, string[], string[]][] = [
      ['collect sam', [hitch], []],
      ['performance', [hitch], []],
      ['analysis', [hitch], []],
      ['failed stale', [hitch], [captureWorkflow]],
      ['passed current', [build], [captureWorkflow]],
      ['awaiting human verdict', [visual], [captureWorkflow]],
      ['needs input', [visual], [captureWorkflow]],
      ['input / approval', [visual], [captureWorkflow]],
      ['explicit only', [aggregate], []],
      ['not run', [aggregate, remote], []],
      ['unsupported unknown', [locked], [blockedWorkflow]],
      ['blocked trust', [locked], [blockedWorkflow]],
      ['movement study', [], [captureWorkflow]],
      ['capture-recipe', [], [captureWorkflow]],
      ['inspect pacing', [], [captureWorkflow]],
      ['compile renderer', [build], [captureWorkflow]],
      ['missing-step', [], [orphanWorkflow]],
      ['root-a hitch', [hitch], [captureWorkflow]],
      ['renderer root-b', [remote], []],
      ['remote grove', [remote], []],
      ['recipe-project', [], [orphanWorkflow]],
      ['recipe project', [], [orphanWorkflow]],
    ];
    for (const [query, tests, workflows] of cases) {
      page.input(query);
      assert.deepEqual(page.visible('test'), tests, query);
      assert.deepEqual(page.visible('workflow'), workflows, query);
    }
    assert.deepEqual(page.messages, []);
  });

  test('hides empty sections, projects and navigation while preserving workflow steps and blank states', () => {
    const page = hubPage(buildTestingHubModel(searchSnapshot()));
    const { document } = page;
    const originalGroups = document.querySelectorAll('[data-search-group]');
    const originalSteps = document.querySelectorAll('.workflow-steps').map((list) => list.textContent);
    const links = document.querySelectorAll('[data-project-target]');
    const categories = document.querySelectorAll('.category');
    page.input('root-b');
    assert.deepEqual(document.querySelectorAll('.project').map((group) => group.hidden), [true, false, true, true]);
    assert.deepEqual(links.map((link) => link.hidden), [true, false, true, true]);
    assert.ok(categories.slice(0, 3).every((group) => group.hidden));
    assert.equal(document.getElementById('project-1-workflows').parent!.hidden, true);
    assert.equal(document.getElementById('project-1-catalog').parent!.hidden, false);
    page.input('missing-step');
    assert.equal(document.getElementById('project-2-catalog').parent!.hidden, true);
    assert.deepEqual(page.visible('workflow'), [orphanWorkflow]);
    page.input('movement study');
    assert.deepEqual(page.visible('test'), []);
    assert.deepEqual(page.visible('workflow'), [captureWorkflow]);
    assert.equal(document.querySelectorAll('.workflow-steps')[0]!.children.length, 3);
    assert.ok(document.querySelectorAll('.workflow-steps')[0]!.children.every((step) => !step.hidden));
    assert.deepEqual(document.querySelectorAll('.workflow-steps').map((list) => list.textContent), originalSteps);
    page.input('empty-root');
    assert.ok(document.querySelectorAll('.project').every((group) => group.hidden));
    assert.equal(document.querySelector('.project-nav')!.hidden, true);
    assert.equal(document.getElementById('search-empty').hidden, false);
    assert.equal(document.getElementById('search-count').textContent, '0 of 6 tests · 0 of 3 workflows');
    page.input(' \t ');
    assert.ok(originalGroups.every((group) => !group.hidden));
    assert.ok(links.every((link) => !link.hidden));
    assert.equal(document.querySelector('.project-nav')!.hidden, false);
    assert.equal(document.getElementById('search-empty').hidden, true);
    assert.equal(document.getElementById('search-count').textContent, '6 of 6 tests · 3 of 3 workflows');
    assert.deepEqual(page.visible('test'), [hitch, build, locked, aggregate, visual, remote]);
    assert.match(document.getElementById('project-3').textContent, /This project has no catalog entries/);
    assert.match(document.getElementById('project-3').textContent, /No workflows are defined/);
    assert.deepEqual(document.querySelectorAll('[data-search-group]'), originalGroups);
  });

  test('Clear and Escape restore all cards and input focus locally, including the caret', () => {
    const page = hubPage(buildTestingHubModel(searchSnapshot()));
    for (const clear of [
      () => page.click(page.document.getElementById('search-clear')),
      () => assert.equal(page.key('Escape'), true),
    ]) {
      page.input('no matches');
      clear();
      assert.equal(page.search.value, '');
      assert.equal(page.state.query, '');
      assert.equal(page.state.focusKey, 'hub-search');
      assert.equal(page.document.activeElement, page.search);
      assert.equal(page.search.selectionStart, 0);
      assert.equal(page.search.selectionEnd, 0);
      assert.equal(page.visible('test').length, 6);
      assert.equal(page.visible('workflow').length, 3);
      assert.equal(page.document.getElementById('search-empty').hidden, true);
    }
    assert.deepEqual(page.messages, []);
  });

  test('retains query, input focus, caret and scroll through loading, busy and ready renders', () => {
    const model = buildTestingHubModel(searchSnapshot());
    const initial = hubPage(model, { unrelated: 'kept' });
    initial.input('hitch capture');
    initial.search.setSelectionRange(1, 4, 'backward');
    initial.window.scrollY = 480;
    initial.key('ArrowLeft');
    const saved = initial.state;
    assert.equal(saved.focusKey, 'hub-search');
    const loading = hubPage(buildTestingHubModel(null, { loading: true }), saved);
    assert.equal(loading.search.value, 'hitch capture');
    assert.equal(loading.document.activeElement, loading.search);
    assert.equal(loading.document.getElementById('search-empty').hidden, true);
    assert.match(loading.document.getElementById('search-count').textContent, /catalog is ready/);
    assert.equal(loading.window.scrollY, 0);
    assert.equal(loading.state.scrollY, 480);
    const busy = hubPage(buildTestingHubModel(searchSnapshot(), { actionPending: true }), loading.state);
    const ready = hubPage(model, busy.state);
    for (const page of [loading, busy, ready]) {
      assert.equal(page.search.value, 'hitch capture');
      assert.equal(page.document.activeElement, page.search);
      assert.equal(page.search.selectionStart, 1);
      assert.equal(page.search.selectionEnd, 4);
      assert.equal(page.search.selectionDirection, 'backward');
      assert.equal(page.state.unrelated, 'kept');
    }
    assert.equal(ready.window.scrollY, 480);
    assert.deepEqual(ready.visible('test'), [hitch, remote]);
    assert.deepEqual(ready.visible('workflow'), [captureWorkflow]);
    assert.ok(busy.document.querySelectorAll('button[data-run]').every((button) => button.disabled));
  });

  test('action and refresh buttons preserve query and restore their own focus after reload', () => {
    const model = buildTestingHubModel(searchSnapshot());
    for (const action of ['refresh', 'runWorkflow', 'showResult']) {
      const page = hubPage(model);
      page.input('hitch');
      page.window.scrollY = 320;
      const button = page.document.querySelector(`button[data-action="${action}"]`)!;
      page.click(button);
      assert.equal(page.state.query, 'hitch');
      assert.equal(page.state.focusKey, button.dataset.focusKey);
      assert.equal(page.messages.length, 1);
      const expected = action === 'refresh' ? { type: 'refresh' }
        : action === 'runWorkflow'
          ? { type: 'runWorkflow', projectId: 'renderer', workspaceId: 'root-a', workflowId: 'capture-recipe' }
          : resultMessage('hitch-run', 'root-a', 'hitch-capture');
      assert.deepEqual(page.messages, [expected]);
      const pending = hubPage(buildTestingHubModel(searchSnapshot(), { actionPending: true }), page.state);
      assert.equal(pending.state.query, 'hitch');
      assert.equal(pending.state.focusKey, button.dataset.focusKey);
      const loading = hubPage(buildTestingHubModel(null, { loading: true }), pending.state);
      const ready = hubPage(model, loading.state);
      assert.equal(ready.search.value, 'hitch');
      assert.equal(ready.window.scrollY, 320);
      assert.equal(ready.document.activeElement?.dataset.focusKey, button.dataset.focusKey);
      assert.deepEqual(ready.visible('test'), [hitch, remote]);
      assert.deepEqual(ready.messages, []);
    }
  });

  test('filtered multi-root actions retain exact workspace identity and never send a query', () => {
    const page = hubPage(buildTestingHubModel(searchSnapshot()));
    page.input('root-b');
    page.click(page.document.getElementById('project-1').querySelector('button[data-action="runTest"]'));
    assert.deepEqual(page.messages, [runTestMessage('hitch-capture', 'root-b')]);
    assert.equal(page.state.query, 'root-b');
  });

  test('treats HTML-special and regex-like text literally and validates saved query types', () => {
    const literal = `"><img src=x onerror=alert(1)>&'</script>[.*]`;
    const model = buildTestingHubModel(snapshot([project({
      tests: [testEntry('literal', { label: literal })], workflows: [],
    })]));
    const page = hubPage(model);
    const markup = page.html;
    page.input(literal);
    assert.equal(page.visible('test').length, 1);
    assert.equal(page.state.query, literal);
    assert.doesNotMatch(markup, /<img|<script>alert/);
    assert.equal((markup.match(/<script\b/g) ?? []).length, 1);
    assert.equal(page.html, markup);
    const restored = hubPage(model, page.state);
    assert.equal(restored.search.value, literal);
    assert.equal(restored.visible('test').length, 1);
    restored.input('.*does-not-match');
    assert.equal(restored.visible('test').length, 0);
    assert.deepEqual(restored.messages, []);
    for (const query of [42, true, null, {}, [], ['literal']]) {
      const invalid = hubPage(model, { query, focusKey: 'hub-search', selectionStart: -1, selectionEnd: '4' });
      assert.equal(invalid.search.value, '');
      assert.equal(invalid.visible('test').length, 1);
      invalid.key('Enter');
      assert.equal(invalid.state.query, '');
      assert.deepEqual(invalid.messages, []);
    }
    for (const state of [null, 42, 'literal', []]) {
      assert.equal(hubPage(model, state).search.value, '');
    }
  });

  test('never changes gates or bulk scope, re-enables controls, or hides notices and cancellation', () => {
    const input = snapshot([project({
      tests: [testEntry('one'), testEntry('two'), testEntry('blocked', { blockedReason: 'Unavailable' })],
    })]);
    input.issues = ['Catalog issue'];
    const before = structuredClone(input);
    const model = buildTestingHubModel(input);
    const page = hubPage(model);
    page.input('one');
    assert.equal(page.visible('test').length, 1);
    assert.equal(model.projects[0]!.automatedCount, 2);
    const blocked = page.document.querySelector('button[data-test-id="blocked"]')!;
    assert.equal(blocked.disabled, true);
    page.click(page.document.querySelector('button[data-action="runAutomated"]'));
    assert.deepEqual(page.messages, [{ type: 'runAutomated', projectId: 'renderer', workspaceId: 'root-a' }]);
    page.input('');
    assert.ok(page.document.querySelectorAll('button[data-run]').every((button) => button.disabled));
    page.click(blocked);
    assert.equal(page.messages.length, 1);
    assert.deepEqual(input, before);
    const busy = hubPage(buildTestingHubModel({ ...input, busy: true }, { error: 'Request error' }));
    busy.input('no matches');
    assert.ok(busy.document.querySelectorAll('button[data-run]').every((button) => button.disabled));
    assert.ok(busy.document.querySelectorAll('.notice').every((notice) => !notice.closest('[hidden]')));
    assert.match(busy.document.textContent, /Catalog issue/);
    assert.match(busy.document.textContent, /Request error/);
    for (const action of ['refresh', 'cancel']) {
      const control = busy.document.querySelector(`button[data-action="${action}"]`)!;
      assert.equal(control.disabled, false);
      assert.equal(control.closest('[hidden]'), null);
    }
    busy.click(busy.document.querySelector('button[data-action="cancel"]'));
    busy.key('Escape');
    assert.equal(busy.document.querySelector('button[data-action="cancel"]')!.disabled, true);
    assert.deepEqual(busy.messages, [{ type: 'cancel' }]);
    const empty = hubPage(buildTestingHubModel(snapshot([])));
    empty.input('anything');
    assert.equal(empty.document.getElementById('search-empty').hidden, false);
    empty.key('Escape');
    assert.match(empty.document.querySelector('.empty-state')!.textContent, /No testing projects found/);
    assert.equal(empty.document.getElementById('search-empty').hidden, true);
  });
});
