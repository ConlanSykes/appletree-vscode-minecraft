import { execFile } from 'node:child_process';
import { createHash, type Hash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import {
  assertTestingSourcePolicy,
  type TestingSourcePolicy,
} from './testing-workflow';
import type { TestResultState } from './test-store';

export type TestingSourceIdentity =
  | {
      available: true;
      sha256: string;
      method: string;
      fileCount: number;
      byteLength: number;
      head: string | null;
    }
  | { available: false; reason: string };

// These are fail-closed limits, not truncation thresholds. Content is streamed,
// never retained in the returned identity. fileCount includes Git tombstones.
export const testingSourceIdentityLimits = Object.freeze({
  maxFiles: 10_000,
  maxBytes: 128 * 1024 * 1024,
  maxGitOutputBytes: 4 * 1024 * 1024,
  maxGitEntries: 50_000,
  maxDirectoryEntries: 50_000,
  maxPathCharacters: 4096,
  maxDepth: 128,
  captureTimeoutMillis: 30_000,
  gitTimeoutMillis: 5_000,
  readTimeoutMillis: 5_000,
});

interface SourceEntry {
  relativePath: string;
  tracked: boolean;
}

interface GitResult {
  exitCode: number;
  stdout: Buffer;
  stderr: Buffer;
  missing: boolean;
}

interface GitState {
  head: string | null;
  entries: SourceEntry[];
}

interface CaptureContext {
  root: string;
  rootStat: BigIntStats;
  policy?: TestingSourcePolicy;
  signal: AbortSignal;
  gitEnv: NodeJS.ProcessEnv;
  directoryEntries: number;
  directories: Map<string, { stat: BigIntStats; names: Set<string> }>;
}

class SourceIdentityError extends Error {}

export async function captureTestingSourceIdentity(
  root: string,
  policy?: TestingSourcePolicy
): Promise<TestingSourceIdentity> {
  let scope: TestingSourcePolicy | undefined;
  if (policy !== undefined) {
    try {
      assertTestingSourcePolicy(policy);
      scope = { paths: [...policy.paths].sort(), exclude: [...(policy.exclude ?? [])].sort() };
    } catch {
      return { available: false, reason: 'Invalid source identity policy: use bounded literal project-relative roots and exclusions.' };
    }
  }
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<TestingSourceIdentity>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ available: false, reason: captureDeadlineReason() });
    }, testingSourceIdentityLimits.captureTimeoutMillis);
  });
  try {
    return await Promise.race([
      capture(root, scope, controller.signal).catch(unavailable),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export function withholdSourceQualification(
  state: TestResultState,
  before: TestingSourceIdentity,
  after: TestingSourceIdentity
): { state: TestResultState; reason: string | null } {
  let reason: string | null = null;
  if (!before.available || !after.available) {
    const details = [
      !before.available ? `before: ${before.reason}` : '',
      !after.available ? `after: ${after.reason}` : '',
    ].filter(Boolean).join('; ');
    reason = `Source content identity is unavailable (${details}).`.slice(0, 2048);
  } else if (
    before.sha256 !== after.sha256 || before.method !== after.method ||
    before.head !== after.head || before.fileCount !== after.fileCount ||
    before.byteLength !== after.byteLength
  ) {
    reason = 'Project source content identity changed during execution or human review.';
  }
  return {
    state: reason && (state === 'passed' || state === 'awaiting-human-verdict')
      ? 'inconclusive'
      : state,
    reason,
  };
}

async function capture(
  root: string,
  policy: TestingSourcePolicy | undefined,
  signal: AbortSignal
): Promise<TestingSourceIdentity> {
  assertActive(signal);
  if (typeof root !== 'string' || root.trim().length === 0 || /[\u0000\r\n]/u.test(root)) {
    throw new SourceIdentityError('Source root must be a nonempty directory path.');
  }
  const requestedRoot = path.resolve(root);
  const requestedStat = await lstat(requestedRoot, { bigint: true });
  if (!requestedStat.isDirectory() || requestedStat.isSymbolicLink()) {
    throw new SourceIdentityError('Source root must be a directory, not a symbolic link or special entry.');
  }
  const canonicalRoot = await realpath(requestedRoot);
  if (canonicalRoot.split(path.sep).some((part) => part.toLowerCase() === '.git')) {
    throw new SourceIdentityError('Source identity must not inspect .git internals.');
  }
  const rootStat = await lstat(canonicalRoot, { bigint: true });
  if (!sameNode(requestedStat, rootStat)) {
    throw new SourceIdentityError('Source root changed while capture was starting.');
  }
  const context: CaptureContext = {
    root: canonicalRoot,
    rootStat,
    policy,
    signal,
    gitEnv: gitEnvironment(),
    directoryEntries: 0,
    directories: new Map(),
  };
  const gitRoot = await probeGit(context);
  if (gitRoot === null && policy === undefined) {
    throw new SourceIdentityError('Git source identity is unavailable; declare sourceIdentity.paths for a non-Git project.');
  }
  const initial = gitRoot === null
    ? { head: null, entries: await walkDeclaredRoots(context) }
    : await gitState(context);
  if (policy !== undefined && initial.entries.length === 0) {
    throw new SourceIdentityError('No source files or tracked deletions match the declared source roots and exclusions.');
  }
  const method = gitRoot === null ? 'declared-content-sha256-v1' : 'git-visible-content-sha256-v1';
  const hash = createHash('sha256');
  hashText(hash, 'appletree-source-content-v1');
  hashText(hash, method);
  hashText(hash, initial.head ?? (gitRoot === null ? 'no-git' : 'unborn-head'));
  hashText(hash, JSON.stringify(policy ?? { paths: ['.'], exclude: [] }));
  const observed = new Map<string, BigIntStats | null>();
  let byteLength = 0;
  for (const entry of initial.entries) {
    assertActive(signal);
    const stat = await inspectPath(context, entry.relativePath);
    if (stat === null) {
      if (!entry.tracked) {
        throw new SourceIdentityError('An untracked source file disappeared during capture.');
      }
      hashEntryHeader(hash, entry.relativePath, 'deleted', '0', 0);
      observed.set(entry.relativePath, null);
      continue;
    }
    if (!stat.isFile()) {
      throw new SourceIdentityError('Unsupported source entry: only regular files and tracked deletions can be qualified.');
    }
    if (stat.size > BigInt(testingSourceIdentityLimits.maxBytes - byteLength)) {
      throw new SourceIdentityError(`Source content exceeds the ${testingSourceIdentityLimits.maxBytes}-byte capture limit.`);
    }
    byteLength += await hashFile(context, entry.relativePath, stat, hash);
    observed.set(entry.relativePath, stat);
  }
  const finalGitRoot = await probeGit(context);
  if (finalGitRoot !== gitRoot) {
    throw new SourceIdentityError('The source Git working tree changed during capture.');
  }
  const final = gitRoot === null
    ? { head: null, entries: await walkDeclaredRoots(context) }
    : await gitState(context);
  if (initial.head !== final.head || !sameEntries(initial.entries, final.entries)) {
    throw new SourceIdentityError('Source paths, tracking, or HEAD changed during capture.');
  }
  for (const [relativePath, original] of observed) {
    const current = await inspectPath(context, relativePath);
    if (
      (original === null) !== (current === null) ||
      (original !== null && current !== null && !sameStat(original, current))
    ) {
      throw new SourceIdentityError('Source content or file identity changed during capture.');
    }
  }
  assertActive(signal);
  return {
    available: true,
    sha256: hash.digest('hex'),
    method,
    fileCount: initial.entries.length,
    byteLength,
    head: initial.head,
  };
}

async function probeGit(context: CaptureContext): Promise<string | null> {
  const result = await git(context, ['rev-parse', '--show-toplevel']);
  if (result.missing || (result.exitCode === 128 && /not a git repository/u.test(result.stderr.toString('utf8')))) {
    return null;
  }
  requireGitSuccess(result);
  const topLevel = decodeUtf8(result.stdout).replace(/\r?\n$/u, '');
  if (!path.isAbsolute(topLevel)) {
    throw new SourceIdentityError('Git returned an invalid working-tree root.');
  }
  const canonicalTopLevel = await realpath(topLevel);
  const relative = path.relative(canonicalTopLevel, context.root);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new SourceIdentityError('Git resolved a foreign working tree outside the project root.');
  }
  return canonicalTopLevel;
}

async function gitState(context: CaptureContext): Promise<GitState> {
  const head = await gitHead(context);
  const visible = await git(context, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.']);
  requireGitSuccess(visible);
  const tracked = await git(context, ['ls-files', '-z', '--cached', '--', '.']);
  requireGitSuccess(tracked);
  const visiblePaths = new Set(gitPaths(visible.stdout));
  const trackedPaths = new Set(gitPaths(tracked.stdout));
  if ([...trackedPaths].some((entry) => !visiblePaths.has(entry))) {
    throw new SourceIdentityError('Git source tracking changed during enumeration.');
  }
  const entries = [...visiblePaths].filter((entry) => selected(context, entry))
    .sort().map((relativePath) => ({ relativePath, tracked: trackedPaths.has(relativePath) }));
  assertFileCount(entries.length);
  for (const root of context.policy?.paths ?? []) {
    if (
      selected(context, root) &&
      !entries.some((entry) => matchesPrefix(entry.relativePath, root)) &&
      await inspectPath(context, root) === null
    ) {
      throw new SourceIdentityError('A declared source root is missing and has no tracked deletion identity.');
    }
  }
  return { head, entries };
}

async function gitHead(context: CaptureContext): Promise<string | null> {
  const result = await git(context, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  if (result.exitCode === 0 && !result.missing) {
    const head = decodeUtf8(result.stdout).replace(/\r?\n$/u, '');
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(head)) {
      throw new SourceIdentityError('Git returned an invalid HEAD identity.');
    }
    return head;
  }
  if (result.exitCode === 1 && result.stderr.length === 0) {
    const symbolic = await git(context, ['symbolic-ref', '--quiet', 'HEAD']);
    requireGitSuccess(symbolic);
    const reference = decodeUtf8(symbolic.stdout).replace(/\r?\n$/u, '');
    if (!reference.startsWith('refs/heads/') || /[\u0000\r\n]/u.test(reference)) {
      throw new SourceIdentityError('Git HEAD is neither a commit nor a valid unborn branch.');
    }
    const existing = await git(context, ['show-ref', '--verify', '--quiet', '--', reference]);
    if (existing.exitCode === 1 && !existing.missing && existing.stderr.length === 0) {
      return null;
    }
  }
  throw new SourceIdentityError('Git HEAD could not be verified; source identity is unavailable.');
}

function gitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.toUpperCase().startsWith('GIT_')) {
      env[name] = value;
    }
  }
  return {
    ...env,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_LITERAL_PATHSPECS: '1',
    LC_ALL: 'C',
    LANG: 'C',
  };
}

function git(context: CaptureContext, args: readonly string[]): Promise<GitResult> {
  assertActive(context.signal);
  return new Promise((resolve, reject) => {
    execFile('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', context.root, ...args], {
      encoding: 'buffer',
      env: context.gitEnv,
      timeout: testingSourceIdentityLimits.gitTimeoutMillis,
      maxBuffer: testingSourceIdentityLimits.maxGitOutputBytes,
      killSignal: 'SIGKILL',
      signal: context.signal,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (context.signal.aborted) {
        reject(new SourceIdentityError(captureDeadlineReason()));
      } else if (error?.code === 'ENOENT') {
        resolve({ exitCode: 127, stdout, stderr, missing: true });
      } else if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        reject(new SourceIdentityError(`Git source output exceeds the ${testingSourceIdentityLimits.maxGitOutputBytes}-byte per-stream limit.`));
      } else if (error?.killed) {
        reject(new SourceIdentityError(`Git source command exceeded its ${testingSourceIdentityLimits.gitTimeoutMillis}-millisecond deadline.`));
      } else if (error && typeof error.code !== 'number') {
        reject(new SourceIdentityError('Git could not read the project source identity.'));
      } else {
        resolve({ exitCode: error ? error.code as number : 0, stdout, stderr, missing: false });
      }
    });
  });
}

function requireGitSuccess(result: GitResult): void {
  if (result.missing || result.exitCode !== 0) {
    throw new SourceIdentityError('Git could not enumerate or verify project source files.');
  }
}

function gitPaths(output: Buffer): string[] {
  const text = decodeUtf8(output);
  const entries: string[] = [];
  let start = 0;
  while (start < text.length) {
    const end = text.indexOf('\0', start);
    if (end === -1) {
      throw new SourceIdentityError('Git returned an incomplete source-path listing.');
    }
    const entry = text.slice(start, end);
    assertRelativePath(entry);
    entries.push(entry);
    if (entries.length > testingSourceIdentityLimits.maxGitEntries) {
      throw new SourceIdentityError('Git source enumeration exceeds the bounded entry limit.');
    }
    start = end + 1;
  }
  return entries;
}

function selected(context: CaptureContext, relativePath: string): boolean {
  return !isGitInternal(relativePath) &&
    (context.policy?.paths ?? ['.']).some((root) => matchesPrefix(relativePath, root)) &&
    !(context.policy?.exclude ?? []).some((excluded) => matchesPrefix(relativePath, excluded));
}

function matchesPrefix(relativePath: string, prefix: string): boolean {
  return prefix === '.' || relativePath === prefix || relativePath.startsWith(`${prefix}/`);
}

function isGitInternal(relativePath: string): boolean {
  return relativePath.split('/').some((part) => part.toLowerCase() === '.git');
}

async function walkDeclaredRoots(context: CaptureContext): Promise<SourceEntry[]> {
  const entries = new Set<string>();
  const visited = new Set<string>();
  const visit = async (relativePath: string): Promise<void> => {
    assertActive(context.signal);
    if (visited.has(relativePath) || !selected(context, relativePath)) {
      return;
    }
    visited.add(relativePath);
    const stat = await inspectPath(context, relativePath);
    if (stat === null) {
      throw new SourceIdentityError('A declared source path is missing or disappeared during capture.');
    }
    if (stat.isFile()) {
      entries.add(relativePath);
      assertFileCount(entries.size);
      return;
    }
    if (!stat.isDirectory()) {
      throw new SourceIdentityError('Unsupported source entry: source roots must contain only regular files and directories.');
    }
    for (const name of await directoryNames(context, relativePath, stat)) {
      const child = relativePath === '.' ? name : `${relativePath}/${name}`;
      assertRelativePath(child);
      await visit(child);
    }
  };
  for (const root of context.policy!.paths) {
    await visit(root);
  }
  return [...entries].sort().map((relativePath) => ({ relativePath, tracked: false }));
}

async function inspectPath(
  context: CaptureContext,
  relativePath: string
): Promise<BigIntStats | null> {
  assertActive(context.signal);
  assertRelativePath(relativePath, true);
  let current = await lstat(context.root, { bigint: true });
  if (!current.isDirectory() || current.isSymbolicLink() || !sameNode(context.rootStat, current)) {
    throw new SourceIdentityError('Source root was replaced during capture.');
  }
  if (relativePath === '.') {
    return current;
  }
  const components = relativePath.split('/');
  let parent = '.';
  for (let index = 0; index < components.length; index++) {
    assertActive(context.signal);
    const component = components[index];
    const child = parent === '.' ? component : `${parent}/${component}`;
    let stat: BigIntStats;
    try {
      stat = await lstat(projectPath(context, child), { bigint: true });
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        return null;
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new SourceIdentityError('Symbolic links are unsupported source entries; exclude them or use regular source files.');
    }
    if (!(await directoryNames(context, parent, current)).has(component)) {
      throw new SourceIdentityError('Source path casing or directory contents differ from the declared or Git-visible path.');
    }
    if (index < components.length - 1 && !stat.isDirectory()) {
      throw new SourceIdentityError('A source path traverses a non-directory entry.');
    }
    parent = child;
    current = stat;
  }
  return current;
}

async function directoryNames(
  context: CaptureContext,
  relativePath: string,
  stat: BigIntStats
): Promise<Set<string>> {
  const cached = context.directories.get(relativePath);
  if (cached && sameStat(stat, cached.stat)) {
    return cached.names;
  }
  assertActive(context.signal);
  const directory = await opendir(projectPath(context, relativePath));
  const names = new Set<string>();
  for await (const entry of directory) {
    assertActive(context.signal);
    if (++context.directoryEntries > testingSourceIdentityLimits.maxDirectoryEntries) {
      throw new SourceIdentityError('Source directory enumeration exceeds the bounded entry limit.');
    }
    if (entry.name.includes('\uFFFD')) {
      throw new SourceIdentityError('A source path cannot be represented without a potentially lossy filename conversion.');
    }
    names.add(entry.name);
  }
  const after = await lstat(projectPath(context, relativePath), { bigint: true });
  if (!after.isDirectory() || after.isSymbolicLink() || !sameStat(stat, after)) {
    throw new SourceIdentityError('Source directory changed during enumeration.');
  }
  context.directories.set(relativePath, { stat: after, names });
  return names;
}

async function hashFile(
  context: CaptureContext,
  relativePath: string,
  before: BigIntStats,
  hash: Hash
): Promise<number> {
  assertActive(context.signal);
  if (typeof constants.O_NOFOLLOW !== 'number') {
    throw new SourceIdentityError('This platform cannot open source files without following symbolic links.');
  }
  const file = await open(
    projectPath(context, relativePath),
    constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0)
  );
  try {
    const opened = await file.stat({ bigint: true });
    const current = await inspectPath(context, relativePath);
    if (!opened.isFile() || !sameStat(before, opened) || current === null || !sameStat(before, current)) {
      throw new SourceIdentityError('Source file identity changed before its content could be read.');
    }
    const length = Number(before.size);
    hashEntryHeader(hash, relativePath, 'file', (before.mode & 0o111n).toString(8), length);
    assertActive(context.signal);
    const controller = new AbortController();
    const stream = file.createReadStream({
      autoClose: false,
      highWaterMark: 64 * 1024,
      signal: controller.signal,
    });
    const abort = () => controller.abort();
    context.signal.addEventListener('abort', abort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, testingSourceIdentityLimits.readTimeoutMillis);
    let bytes = 0;
    try {
      for await (const chunk of stream) {
        assertActive(context.signal);
        bytes += chunk.length;
        if (bytes > length) {
          throw new SourceIdentityError('Source file grew while its content was being read.');
        }
        hash.update(chunk);
      }
    } catch (error) {
      if (timedOut) {
        throw new SourceIdentityError(`Source file read exceeded its ${testingSourceIdentityLimits.readTimeoutMillis}-millisecond deadline.`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      context.signal.removeEventListener('abort', abort);
      if (!stream.readableEnded) {
        stream.destroy();
      }
    }
    const after = await file.stat({ bigint: true });
    const pathAfter = await inspectPath(context, relativePath);
    if (bytes !== length || !sameStat(before, after) || pathAfter === null || !sameStat(before, pathAfter)) {
      throw new SourceIdentityError('Source file content or identity changed during its read.');
    }
    return bytes;
  } finally {
    await file.close();
  }
}

function hashEntryHeader(hash: Hash, relativePath: string, type: string, mode: string, length: number): void {
  for (const field of [relativePath, type, mode, String(length)]) {
    hashText(hash, field);
  }
}

function hashText(hash: Hash, text: string): void {
  const data = Buffer.from(text, 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.byteLength);
  hash.update(length).update(data);
}

function sameEntries(left: readonly SourceEntry[], right: readonly SourceEntry[]): boolean {
  return left.length === right.length && left.every((entry, index) =>
    entry.relativePath === right[index].relativePath && entry.tracked === right[index].tracked
  );
}

function sameNode(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode;
}

function sameStat(left: BigIntStats, right: BigIntStats): boolean {
  return sameNode(left, right) && left.size === right.size &&
    left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function projectPath(context: CaptureContext, relativePath: string): string {
  return relativePath === '.' ? context.root : path.join(context.root, ...relativePath.split('/'));
}

function assertRelativePath(relativePath: string, rootAllowed = false): void {
  if (rootAllowed && relativePath === '.') {
    return;
  }
  const components = relativePath.split('/');
  if (
    relativePath.length === 0 ||
    Array.from(relativePath).length > testingSourceIdentityLimits.maxPathCharacters ||
    components.length > testingSourceIdentityLimits.maxDepth ||
    /[\\:\u0000\r\n]/u.test(relativePath) ||
    components.some((component) => component === '' || component === '.' || component === '..')
  ) {
    throw new SourceIdentityError('Unsupported or out-of-bounds project-relative source path.');
  }
}

function assertFileCount(count: number): void {
  if (count > testingSourceIdentityLimits.maxFiles) {
    throw new SourceIdentityError(`Source identity exceeds the ${testingSourceIdentityLimits.maxFiles}-file capture limit.`);
  }
}

function assertActive(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new SourceIdentityError(captureDeadlineReason());
  }
}

function captureDeadlineReason(): string {
  return `Source identity capture exceeded its ${testingSourceIdentityLimits.captureTimeoutMillis}-millisecond deadline.`;
}

function decodeUtf8(data: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    throw new SourceIdentityError('Git returned source paths that cannot be represented losslessly as UTF-8.');
  }
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return undefined;
}

function unavailable(error: unknown): TestingSourceIdentity {
  if (error instanceof SourceIdentityError) {
    return { available: false, reason: error.message.slice(0, 1024) };
  }
  const code = errorCode(error);
  return {
    available: false,
    reason: code && /^E[A-Z0-9_]+$/u.test(code)
      ? `Source identity could not be read (${code}); no source-qualified result is available.`
      : 'Source identity could not be read; no source-qualified result is available.',
  };
}
