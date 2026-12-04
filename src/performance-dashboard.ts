import * as vscode from 'vscode';
import {
  buildPerformanceDashboardModel,
  type PerformanceDashboardModel,
  type PerformanceSeries,
  type PerformanceVersion,
  type RecentTestResult,
} from './performance-dashboard-model';
import { CentralTestStore, type TestResultState } from './test-store';

interface DashboardMessage {
  type?: unknown;
  projectId?: unknown;
  workspaceId?: unknown;
  testId?: unknown;
  runId?: unknown;
}

export class PerformanceDashboard implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private renderSequence = 0;

  constructor(
    private readonly store: CentralTestStore,
    private readonly extensionUri: vscode.Uri
  ) {}

  dispose(): void {
    this.panel?.dispose();
    this.panel = undefined;
  }

  open(): void {
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.One);
      this.refresh();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'minecraftProjectDeploy.performanceDashboard',
      'Appletree Performance',
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
      }
    );
    panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'media', 'appletree-icon.png');
    panel.webview.html = loadingHtml(panel.webview);
    panel.onDidDispose(() => {
      if (this.panel === panel) {
        this.panel = undefined;
      }
    });
    panel.webview.onDidReceiveMessage((message: DashboardMessage) => {
      void this.receiveMessage(message);
    });
    this.panel = panel;
    this.refresh();
  }

  refresh(): void {
    const panel = this.panel;
    if (!panel) {
      return;
    }
    const sequence = ++this.renderSequence;
    void this.store
      .queryHistory()
      .then((history) => {
        if (this.panel === panel && sequence === this.renderSequence) {
          panel.webview.html = dashboardHtml(
            panel.webview,
            buildPerformanceDashboardModel(history)
          );
        }
      })
      .catch((error) => {
        if (this.panel === panel && sequence === this.renderSequence) {
          panel.webview.html = errorHtml(panel.webview, messageOf(error));
        }
      });
  }

  private async receiveMessage(message: DashboardMessage): Promise<void> {
    if (message.type === 'refresh') {
      this.refresh();
      return;
    }
    if (
      message.type !== 'openResult' ||
      typeof message.projectId !== 'string' ||
      typeof message.workspaceId !== 'string' ||
      typeof message.testId !== 'string' ||
      typeof message.runId !== 'string'
    ) {
      return;
    }
    const history = await this.store.queryHistory({
      projectId: message.projectId,
      workspaceId: message.workspaceId,
      testId: message.testId,
    });
    const entry = history.runs.find(
      (candidate) => candidate.valid && candidate.result.runId === message.runId
    );
    if (entry?.valid) {
      await vscode.commands.executeCommand(
        'minecraftProjectDeploy.openTestResult',
        entry.result
      );
    }
  }
}

function dashboardHtml(
  webview: vscode.Webview,
  model: PerformanceDashboardModel
): string {
  const nonce = createNonce();
  const primarySeries = model.series[0];
  const latest = primarySeries?.versions.at(-1);
  const previous = primarySeries?.versions.at(-2);
  return documentHtml(
    webview,
    nonce,
    `
      <header class="topbar reveal">
        <div>
          <p class="eyebrow">Performance history</p>
          <h1>${primarySeries ? escapeHtml(primarySeries.projectLabel) : 'Appletree Performance'}</h1>
          <p class="subtitle">${primarySeries ? `${escapeHtml(primarySeries.workspaceLabel)} · ${primarySeries.versions.length} measured ${plural(primarySeries.versions.length, 'version')}` : 'Revision-bound FPS and test evidence'}</p>
        </div>
        <button id="refresh" class="icon-button" type="button" title="Refresh dashboard" aria-label="Refresh dashboard">&#8635;</button>
      </header>
      ${latest ? summaryBand(latest, previous) : emptyPerformanceState()}
      <main class="dashboard-grid reveal reveal-delay">
        <section class="charts" aria-label="FPS progress">
          ${model.series.map((series, index) => seriesSection(series, index)).join('')}
        </section>
        ${recentResultsSection(model.recentResults, model.invalidRunCount)}
      </main>
    `
  );
}

function loadingHtml(webview: vscode.Webview): string {
  const nonce = createNonce();
  return documentHtml(
    webview,
    nonce,
    '<main class="center-state"><p class="eyebrow">Performance history</p><h1>Loading results</h1></main>'
  );
}

function errorHtml(webview: vscode.Webview, error: string): string {
  const nonce = createNonce();
  return documentHtml(
    webview,
    nonce,
    `<main class="center-state"><p class="eyebrow error-text">Dashboard unavailable</p><h1>Test history could not be read</h1><p>${escapeHtml(error)}</p><button id="refresh" class="command-button" type="button">Try again</button></main>`
  );
}

function documentHtml(
  webview: vscode.Webview,
  nonce: string,
  content: string
): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <title>Appletree Performance</title>
  <style>${dashboardStyles}</style>
</head>
<body>
  ${content}
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    document.querySelector('#refresh')?.addEventListener('click', () => {
      vscode.postMessage({ type: 'refresh' });
    });
    document.querySelectorAll('[data-result]').forEach((element) => {
      element.addEventListener('click', () => {
        vscode.postMessage({
          type: 'openResult',
          projectId: element.dataset.projectId,
          workspaceId: element.dataset.workspaceId,
          testId: element.dataset.testId,
          runId: element.dataset.runId,
        });
      });
    });
  </script>
</body>
</html>`;
}

function summaryBand(
  latest: PerformanceVersion,
  previous: PerformanceVersion | undefined
): string {
  return `
    <section class="summary-band reveal" aria-label="Latest version summary">
      ${summaryCell('Average window FPS', latest.averageFps, fpsDelta(latest.averageFps, previous?.averageFps), 'average')}
      ${summaryCell('Median window FPS', latest.medianFps, fpsDelta(latest.medianFps, previous?.medianFps), 'median')}
      <div class="summary-cell">
        <span class="summary-label">Latest tests</span>
        <strong class="summary-value tests-value">${latest.passedTests}<span> / ${latest.totalTests}</span></strong>
        <span class="summary-detail">passing at this revision</span>
      </div>
      <div class="summary-cell version-cell">
        <span class="summary-label">Measured version</span>
        <strong class="version-value">${escapeHtml(latest.label)}</strong>
        <span class="summary-detail">${latest.sampleCount} ${plural(latest.sampleCount, 'profile run')} · ${formatDate(latest.finishedAt)}</span>
      </div>
    </section>`;
}

function summaryCell(
  label: string,
  value: number | null,
  delta: { label: string; className: string },
  tone: 'average' | 'median'
): string {
  return `
    <div class="summary-cell ${tone}">
      <span class="summary-label">${label}</span>
      <strong class="summary-value">${formatFps(value)}<span> FPS</span></strong>
      <span class="summary-detail ${delta.className}">${escapeHtml(delta.label)}</span>
    </div>`;
}

function emptyPerformanceState(): string {
  return `
    <section class="empty-performance reveal">
      <p class="empty-kicker">No measured versions</p>
      <h2>FPS history starts with a profile result</h2>
      <p>Run a project test that publishes <code>fps.average</code> and <code>fps.median</code> metrics.</p>
    </section>`;
}

function seriesSection(series: PerformanceSeries, index: number): string {
  return `
    <section class="series-section">
      <div class="section-heading">
        <div>
          <p class="eyebrow">${escapeHtml(series.workspaceLabel)} · ${escapeHtml(series.benchmarkLabel)}</p>
          <h2>${escapeHtml(series.projectLabel)}</h2>
        </div>
        <div class="legend" aria-label="Chart legend">
          <span><i class="legend-line average-line"></i>Window average</span>
          <span><i class="legend-line median-line"></i>Window median</span>
        </div>
      </div>
      ${fpsChart(series.versions, index)}
      ${versionTable(series.versions)}
    </section>`;
}

function fpsChart(versions: readonly PerformanceVersion[], index: number): string {
  const points = versions.slice(-12);
  const values = points.flatMap((version) =>
    [version.averageFps, version.medianFps].filter(
      (value): value is number => value !== null
    )
  );
  if (!values.length) {
    return '<p class="muted">No FPS values are available for this series.</p>';
  }
  const width = 820;
  const height = 286;
  const left = 50;
  const right = 18;
  const top = 18;
  const bottom = 58;
  const rawMin = Math.min(...values);
  const rawMax = Math.max(...values);
  const padding = Math.max((rawMax - rawMin) * 0.12, 1);
  const minimum = Math.max(0, rawMin - padding);
  const maximum = rawMax + padding;
  const x = (pointIndex: number): number =>
    points.length === 1
      ? (left + width - right) / 2
      : left + (pointIndex * (width - left - right)) / (points.length - 1);
  const y = (value: number): number =>
    top + ((maximum - value) * (height - top - bottom)) / (maximum - minimum);
  const ticks = Array.from({ length: 5 }, (_, tick) => {
    const value = minimum + ((maximum - minimum) * tick) / 4;
    const position = y(value);
    return `<line class="grid-line" x1="${left}" y1="${position}" x2="${width - right}" y2="${position}"></line><text class="axis-label" x="${left - 10}" y="${position + 4}" text-anchor="end">${formatFps(value)}</text>`;
  }).join('');
  const averagePath = chartPath(points.map((point) => point.averageFps), x, y);
  const medianPath = chartPath(points.map((point) => point.medianFps), x, y);
  const labels = points
    .map((point, pointIndex) => {
      if (points.length > 7 && pointIndex % 2 !== 0 && pointIndex !== points.length - 1) {
        return '';
      }
      return `<text class="axis-label revision-label" x="${x(pointIndex)}" y="${height - 20}" text-anchor="middle">${escapeHtml(shortVersionLabel(point))}</text>`;
    })
    .join('');
  return `
    <div class="chart-wrap">
      <svg viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="chart-title-${index} chart-desc-${index}">
        <title id="chart-title-${index}">Average and median window FPS by version</title>
        <desc id="chart-desc-${index}">${points.length} measured ${plural(points.length, 'version')}</desc>
        ${ticks}
        ${labels}
        <path class="series-line average-stroke" d="${averagePath}"></path>
        <path class="series-line median-stroke" d="${medianPath}"></path>
        ${chartDots(points, 'averageFps', 'average-dot', x, y)}
        ${chartDots(points, 'medianFps', 'median-dot', x, y)}
      </svg>
    </div>`;
}

function chartPath(
  values: readonly (number | null)[],
  x: (index: number) => number,
  y: (value: number) => number
): string {
  let drawing = false;
  return values
    .map((value, index) => {
      if (value === null) {
        drawing = false;
        return '';
      }
      const command = drawing ? 'L' : 'M';
      drawing = true;
      return `${command}${x(index).toFixed(2)},${y(value).toFixed(2)}`;
    })
    .join(' ');
}

function chartDots(
  versions: readonly PerformanceVersion[],
  field: 'averageFps' | 'medianFps',
  className: string,
  x: (index: number) => number,
  y: (value: number) => number
): string {
  return versions
    .map((version, index) => {
      const value = version[field];
      if (value === null) {
        return '';
      }
      return `<circle class="chart-dot ${className}" cx="${x(index)}" cy="${y(value)}" r="4"><title>${escapeHtml(version.label)}: ${formatFps(value)} FPS</title></circle>`;
    })
    .join('');
}

function versionTable(versions: readonly PerformanceVersion[]): string {
  return `
    <div class="version-table" role="table" aria-label="Version measurements">
      <div class="version-row version-header" role="row">
        <span role="columnheader">Version</span><span role="columnheader">Average</span><span role="columnheader">Median</span><span role="columnheader">Tests</span>
      </div>
      ${versions
        .slice(-8)
        .reverse()
        .map(
          (version) => `
            <div class="version-row" role="row">
              <span role="cell"><strong>${escapeHtml(version.label)}</strong><small>${version.sampleCount} ${plural(version.sampleCount, 'run')}</small></span>
              <span role="cell">${formatFps(version.averageFps)}</span>
              <span role="cell">${formatFps(version.medianFps)}</span>
              <span role="cell">${version.passedTests}/${version.totalTests}</span>
            </div>`
        )
        .join('')}
    </div>`;
}

function recentResultsSection(
  results: readonly RecentTestResult[],
  invalidRunCount: number
): string {
  return `
    <aside class="results-section" aria-label="Recent test results">
      <div class="section-heading results-heading">
        <div><p class="eyebrow">Validation</p><h2>Recent tests</h2></div>
        ${invalidRunCount ? `<span class="invalid-count" title="Invalid stored run records">${invalidRunCount} invalid</span>` : ''}
      </div>
      <div class="result-list">
        ${
          results.length
            ? results.map(resultRow).join('')
            : '<p class="muted">No test results have been recorded.</p>'
        }
      </div>
    </aside>`;
}

function resultRow(result: RecentTestResult): string {
  return `
    <button class="result-row" type="button" data-result data-project-id="${escapeAttribute(result.projectId)}" data-workspace-id="${escapeAttribute(result.workspaceId)}" data-test-id="${escapeAttribute(result.testId)}" data-run-id="${escapeAttribute(result.runId)}" title="Open stored result">
      <span class="status-dot ${stateClass(result.state)}" aria-hidden="true"></span>
      <span class="result-copy">
        <strong>${escapeHtml(result.testLabel)}</strong>
        <small>${escapeHtml(result.projectLabel)} · ${escapeHtml(result.versionLabel)}</small>
      </span>
      <span class="result-meta"><strong>${escapeHtml(stateLabel(result.state))}</strong><small>${formatDate(result.finishedAt)}</small></span>
      <span class="open-mark" aria-hidden="true">&#8250;</span>
    </button>`;
}

function fpsDelta(
  current: number | null,
  previous: number | null | undefined
): { label: string; className: string } {
  if (current === null) {
    return { label: 'not measured', className: 'muted' };
  }
  if (previous === null || previous === undefined) {
    return { label: 'first measured version', className: 'muted' };
  }
  const delta = current - previous;
  if (Math.abs(delta) < 0.05) {
    return { label: 'no change vs prior', className: 'neutral-delta' };
  }
  return {
    label: `${delta > 0 ? '+' : ''}${delta.toFixed(1)} FPS vs prior`,
    className: delta > 0 ? 'positive-delta' : 'negative-delta',
  };
}

function stateClass(state: TestResultState): string {
  switch (state) {
    case 'passed':
      return 'passed';
    case 'failed':
    case 'error':
      return 'failed';
    case 'blocked':
    case 'unsupported':
      return 'blocked';
    case 'cancelled':
    case 'inconclusive':
    case 'awaiting-human-verdict':
      return 'pending';
  }
}

function stateLabel(state: TestResultState): string {
  return state.replaceAll('-', ' ');
}

function formatFps(value: number | null): string {
  return value === null ? '—' : value.toFixed(1);
}

function formatDate(value: string): string {
  return new Date(value).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function shortVersionLabel(version: PerformanceVersion): string {
  const revision = version.sourceRevision.slice(0, 7);
  return version.sourceVersion ? `${version.sourceVersion} · ${revision}` : revision;
}

function plural(count: number, word: string): string {
  return count === 1 ? word : `${word}s`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function escapeAttribute(value: string): string {
  return escapeHtml(value);
}

function createNonce(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from({ length: 32 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('');
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const dashboardStyles = String.raw`
  :root {
    color-scheme: light dark;
    --average: #4fa56a;
    --median: #d6a438;
    --danger: #d6655a;
    --quiet-blue: #5d91c7;
    --line: color-mix(in srgb, var(--vscode-foreground) 18%, transparent);
    --soft-line: color-mix(in srgb, var(--vscode-foreground) 9%, transparent);
    --muted: var(--vscode-descriptionForeground);
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-width: 280px;
    color: var(--vscode-foreground);
    background-color: var(--vscode-editor-background);
    background-image:
      linear-gradient(var(--soft-line) 1px, transparent 1px),
      linear-gradient(90deg, var(--soft-line) 1px, transparent 1px);
    background-size: 32px 32px;
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
    letter-spacing: 0;
  }
  button { font: inherit; letter-spacing: 0; }
  .topbar {
    min-height: 112px;
    padding: 24px clamp(20px, 4vw, 52px) 20px;
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 24px;
    background: color-mix(in srgb, var(--vscode-editor-background) 94%, transparent);
    border-bottom: 1px solid var(--soft-line);
  }
  h1, h2, p { margin: 0; }
  h1 { margin-top: 3px; font-size: 24px; line-height: 1.2; font-weight: 650; }
  h2 { margin-top: 3px; font-size: 16px; line-height: 1.3; font-weight: 650; }
  .eyebrow {
    color: var(--muted);
    font-size: 11px;
    line-height: 1.3;
    text-transform: uppercase;
    font-weight: 700;
    letter-spacing: 0;
  }
  .subtitle { margin-top: 7px; color: var(--muted); font-size: 12px; }
  .icon-button {
    width: 32px;
    height: 32px;
    flex: 0 0 32px;
    border: 1px solid var(--line);
    border-radius: 6px;
    color: var(--vscode-foreground);
    background: var(--vscode-button-secondaryBackground);
    cursor: pointer;
    font-size: 19px;
    line-height: 1;
  }
  .icon-button:hover { background: var(--vscode-button-secondaryHoverBackground); }
  .icon-button:focus-visible, .result-row:focus-visible, .command-button:focus-visible {
    outline: 2px solid var(--vscode-focusBorder);
    outline-offset: 2px;
  }
  .summary-band {
    display: grid;
    grid-template-columns: repeat(3, minmax(148px, 1fr)) minmax(230px, 1.35fr);
    padding: 0 clamp(20px, 4vw, 52px);
    background: color-mix(in srgb, var(--vscode-sideBar-background) 78%, transparent);
    border-bottom: 1px solid var(--line);
  }
  .summary-cell {
    min-height: 116px;
    padding: 20px 22px;
    display: flex;
    flex-direction: column;
    justify-content: center;
    border-right: 1px solid var(--line);
  }
  .summary-cell:first-child { padding-left: 0; }
  .summary-cell:last-child { border-right: 0; }
  .summary-label { color: var(--muted); font-size: 11px; font-weight: 650; text-transform: uppercase; }
  .summary-value { margin-top: 5px; font-size: clamp(27px, 3vw, 38px); line-height: 1; font-variant-numeric: tabular-nums; }
  .summary-value span { color: var(--muted); font-size: 12px; font-weight: 600; }
  .average .summary-value { color: var(--average); }
  .median .summary-value { color: var(--median); }
  .tests-value { color: var(--quiet-blue); }
  .summary-detail { margin-top: 8px; min-height: 15px; color: var(--muted); font-size: 11px; }
  .version-value { margin-top: 9px; overflow-wrap: anywhere; font-family: var(--vscode-editor-font-family); font-size: 15px; }
  .positive-delta { color: var(--average); }
  .negative-delta, .error-text { color: var(--danger); }
  .neutral-delta { color: var(--median); }
  .dashboard-grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(280px, 360px);
    min-height: calc(100vh - 228px);
    background: color-mix(in srgb, var(--vscode-editor-background) 96%, transparent);
  }
  .charts { min-width: 0; padding: 30px clamp(20px, 4vw, 52px) 48px; }
  .results-section {
    padding: 30px 24px 48px;
    border-left: 1px solid var(--line);
    background: color-mix(in srgb, var(--vscode-sideBar-background) 70%, transparent);
  }
  .series-section + .series-section { margin-top: 40px; padding-top: 32px; border-top: 1px solid var(--line); }
  .section-heading { display: flex; align-items: flex-end; justify-content: space-between; gap: 18px; }
  .legend { display: flex; flex-wrap: wrap; gap: 14px; color: var(--muted); font-size: 11px; }
  .legend span { display: inline-flex; align-items: center; gap: 6px; }
  .legend-line { width: 18px; height: 3px; display: inline-block; border-radius: 2px; }
  .average-line { background: var(--average); }
  .median-line { background: var(--median); }
  .chart-wrap { width: 100%; aspect-ratio: 820 / 286; min-height: 210px; margin-top: 18px; }
  .chart-wrap svg { width: 100%; height: 100%; overflow: visible; }
  .grid-line { stroke: var(--soft-line); stroke-width: 1; vector-effect: non-scaling-stroke; }
  .axis-label { fill: var(--muted); font-family: var(--vscode-font-family); font-size: 10px; }
  .revision-label { font-family: var(--vscode-editor-font-family); }
  .series-line { fill: none; stroke-width: 3; stroke-linecap: round; stroke-linejoin: round; vector-effect: non-scaling-stroke; }
  .average-stroke { stroke: var(--average); }
  .median-stroke { stroke: var(--median); }
  .chart-dot { stroke: var(--vscode-editor-background); stroke-width: 2; vector-effect: non-scaling-stroke; }
  .average-dot { fill: var(--average); }
  .median-dot { fill: var(--median); }
  .version-table { margin-top: 10px; border-top: 1px solid var(--line); }
  .version-row {
    min-height: 42px;
    display: grid;
    grid-template-columns: minmax(155px, 1.4fr) repeat(3, minmax(68px, .55fr));
    align-items: center;
    gap: 12px;
    border-bottom: 1px solid var(--soft-line);
    font-variant-numeric: tabular-nums;
  }
  .version-row span { min-width: 0; overflow-wrap: anywhere; }
  .version-row small { display: block; margin-top: 2px; color: var(--muted); font-size: 10px; }
  .version-header { min-height: 31px; color: var(--muted); font-size: 10px; font-weight: 700; text-transform: uppercase; }
  .results-heading { margin-bottom: 15px; }
  .invalid-count { color: var(--danger); font-size: 11px; }
  .result-list { border-top: 1px solid var(--line); }
  .result-row {
    width: 100%;
    min-height: 62px;
    padding: 11px 4px;
    display: grid;
    grid-template-columns: 10px minmax(0, 1fr) auto 12px;
    align-items: center;
    gap: 10px;
    color: var(--vscode-foreground);
    background: transparent;
    border: 0;
    border-bottom: 1px solid var(--soft-line);
    text-align: left;
    cursor: pointer;
  }
  .result-row:hover { background: var(--vscode-list-hoverBackground); }
  .status-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted); }
  .status-dot.passed { background: var(--average); }
  .status-dot.failed { background: var(--danger); }
  .status-dot.blocked { background: var(--median); }
  .status-dot.pending { background: var(--quiet-blue); }
  .result-copy, .result-meta { min-width: 0; display: flex; flex-direction: column; gap: 3px; }
  .result-copy strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
  .result-copy small, .result-meta small { color: var(--muted); font-size: 10px; }
  .result-meta { align-items: flex-end; text-align: right; }
  .result-meta strong { font-size: 10px; font-weight: 650; text-transform: capitalize; }
  .open-mark { color: var(--muted); font-size: 18px; }
  .empty-performance {
    min-height: 150px;
    padding: 28px clamp(20px, 4vw, 52px);
    border-bottom: 1px solid var(--line);
    background: color-mix(in srgb, var(--vscode-sideBar-background) 78%, transparent);
  }
  .empty-performance h2 { margin-top: 4px; font-size: 18px; }
  .empty-performance p:last-child { margin-top: 10px; color: var(--muted); }
  .empty-kicker { color: var(--median); font-size: 11px; font-weight: 700; text-transform: uppercase; }
  code { font-family: var(--vscode-editor-font-family); color: var(--quiet-blue); }
  .muted { color: var(--muted); }
  .center-state { min-height: 100vh; padding: 40px; display: grid; align-content: center; justify-items: start; gap: 8px; }
  .center-state p:last-of-type { max-width: 680px; color: var(--muted); }
  .command-button {
    min-height: 30px;
    margin-top: 8px;
    padding: 5px 12px;
    color: var(--vscode-button-foreground);
    background: var(--vscode-button-background);
    border: 0;
    border-radius: 4px;
    cursor: pointer;
  }
  .command-button:hover { background: var(--vscode-button-hoverBackground); }
  .reveal { animation: reveal 180ms ease-out both; }
  .reveal-delay { animation-delay: 45ms; }
  @keyframes reveal { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: translateY(0); } }
  @media (max-width: 860px) {
    .summary-band { grid-template-columns: repeat(2, minmax(140px, 1fr)); }
    .summary-cell:nth-child(2) { border-right: 0; }
    .summary-cell:nth-child(-n + 2) { border-bottom: 1px solid var(--line); }
    .summary-cell:nth-child(3) { padding-left: 0; }
    .dashboard-grid { grid-template-columns: minmax(0, 1fr); }
    .results-section { border-left: 0; border-top: 1px solid var(--line); }
  }
  @media (max-width: 540px) {
    .topbar { min-height: 96px; padding: 18px 16px; }
    h1 { font-size: 20px; }
    .summary-band { padding: 0 16px; }
    .summary-cell { min-height: 98px; padding: 16px 14px; }
    .summary-cell:first-child, .summary-cell:nth-child(3) { padding-left: 0; }
    .summary-value { font-size: 27px; }
    .charts, .results-section { padding: 24px 16px 36px; }
    .section-heading { align-items: flex-start; flex-direction: column; }
    .chart-wrap { min-height: 170px; overflow-x: auto; }
    .chart-wrap svg { min-width: 600px; }
    .version-row { grid-template-columns: minmax(120px, 1.25fr) repeat(3, minmax(52px, .5fr)); gap: 8px; font-size: 11px; }
    .result-row { grid-template-columns: 10px minmax(0, 1fr) 12px; }
    .result-meta { display: none; }
  }
  @media (prefers-reduced-motion: reduce) { .reveal { animation: none; } }
`;