import * as assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import {
  chmod,
  mkdir,
  open,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import {
  captureTestingSourceIdentity,
  testingSourceIdentityLimits,
  withholdSourceQualification,
  type TestingSourceIdentity,
} from '../testing-source';
import {
  executeWorkflowSteps,
  qualifyTestResult,
  type TestingSourcePolicy,
} from '../testing-workflow';
import type { TestResultState } from '../test-store';

const executeFile = promisify(execFile);
type AvailableIdentity = Extract<TestingSourceIdentity, { available: true }>;

suite('Bounded testing source content identity', function () {
  this.timeout(30_000);
  let fixture: string;
  let project: string;
  let emptyPath: string;

  setup(async () => {
    fixture = path.resolve(__dirname, '../../artifacts', `testing-source-fixture-${randomUUID()}`);
    project = path.join(fixture, 'project');
    emptyPath = path.join(fixture, 'empty-bin');
    await mkdir(project, { recursive: true });
    await mkdir(emptyPath);
  });

  teardown(async () => {
    await rm(fixture, { recursive: true, force: true });
  });

  function fixtureGitEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(process.env)) {
      if (!name.toUpperCase().startsWith('GIT_')) {
        env[name] = value;
      }
    }
    return {
      ...env,
      HOME: fixture,
      XDG_CONFIG_HOME: path.join(fixture, 'xdg'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
    };
  }

  async function git(args: string[], root = project): Promise<string> {
    assert.ok(root.startsWith(`${fixture}${path.sep}`), 'Git writes must remain inside the isolated fixture.');
    const result = await executeFile('git', [
      '-C', root,
      '-c', 'user.name=Source Identity Fixture',
      '-c', 'user.email=source-identity@example.invalid',
      '-c', 'commit.gpgsign=false',
      '-c', 'core.hooksPath=.git/no-hooks',
      ...args,
    ], { env: fixtureGitEnv(), timeout: 15_000, maxBuffer: 4 * 1024 * 1024 });
    return result.stdout;
  }

  async function file(relativePath: string, content: string | Uint8Array, root = project): Promise<string> {
    const target = path.join(root, ...relativePath.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
    return target;
  }

  async function initializeGit(root = project): Promise<void> {
    await mkdir(root, { recursive: true });
    await git(['init', '--quiet', '--template=', '--initial-branch=fixture'], root);
    await git(['config', 'core.autocrlf', 'false'], root);
  }

  async function commit(root = project): Promise<void> {
    assert.ok((await stat(path.join(root, '.git'))).isDirectory());
    await git(['add', '--all'], root);
    await git(['commit', '--quiet', '-m', 'Isolated source identity fixture'], root);
  }

  async function legacyRevision(root = project): Promise<string | null> {
    return (await git(['status', '--porcelain'], root)).length > 0
      ? null
      : (await git(['rev-parse', 'HEAD'], root)).trim();
  }

  async function capture(policy?: TestingSourcePolicy, root = project): Promise<AvailableIdentity> {
    const result = await captureTestingSourceIdentity(root, policy);
    if (!result.available) {
      assert.fail(result.reason);
    }
    assert.match(result.sha256, /^[a-f0-9]{64}$/u);
    return result;
  }

  async function unavailable(
    operation: Promise<TestingSourceIdentity>,
    reason: RegExp
  ): Promise<Extract<TestingSourceIdentity, { available: false }>> {
    const result = await operation;
    if (result.available) {
      assert.fail('An unverifiable source capture must not return an available identity.');
    }
    assert.match(result.reason, reason);
    return result;
  }

  async function environment<T>(
    values: Record<string, string>,
    action: () => Promise<T>
  ): Promise<T> {
    const previous = new Map(Object.keys(values).map((key) => [key, process.env[key]]));
    try {
      Object.assign(process.env, values);
      return await action();
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  }

  function withoutGit<T>(action: () => Promise<T>): Promise<T> {
    return environment({ PATH: emptyPath }, action);
  }

  async function fakeGit<T>(code: string, action: () => Promise<T>): Promise<T> {
    const directory = path.join(fixture, 'git-tools');
    await mkdir(directory);
    const executable = path.join(directory, 'git');
    await writeFile(executable, `#!/usr/bin/env node\n${code}\n`, { mode: 0o755 });
    return environment({ PATH: `${directory}${path.delimiter}${process.env.PATH ?? ''}` }, action);
  }

  test('hashes a stable dirty baseline and detects a dirty-to-dirty same-size content edit', async () => {
    await initializeGit();
    const target = await file('source.ts', 'export const value = 0;\n');
    await commit();
    const clean = await capture();
    await writeFile(target, 'export const value = 1;\n');
    const originalStat = await stat(target);
    assert.equal(await legacyRevision(), null);
    const before = await capture();
    assert.notEqual(before.sha256, clean.sha256);
    assert.deepEqual(await capture(), before);
    await writeFile(target, 'export const value = 2;\n');
    await utimes(target, originalStat.atime, originalStat.mtime);
    assert.equal(await legacyRevision(), null);
    const after = await capture();
    assert.equal(after.head, before.head);
    assert.equal(after.byteLength, before.byteLength);
    assert.notEqual(after.sha256, before.sha256);
    assert.deepEqual(withholdSourceQualification('passed', before, before), {
      state: 'passed', reason: null,
    });
  });

  test('mtime-only changes do not substitute for source content identity', async () => {
    await initializeGit();
    const target = await file('source.ts', 'unchanged content');
    await commit();
    const before = await capture();
    await utimes(target, new Date('2020-01-01T00:00:00Z'), new Date('2020-01-01T00:00:00Z'));
    assert.deepEqual(await capture(), before);
  });

  test('includes nonignored additions, tracked additions, and stable deletion tombstones', async () => {
    await initializeGit();
    const tracked = await file('tracked.ts', 'tracked contents');
    await commit();
    const baseline = await capture();
    await file('added.ts', 'added contents');
    const untracked = await capture();
    assert.equal(untracked.fileCount, baseline.fileCount + 1);
    assert.notEqual(untracked.sha256, baseline.sha256);
    await git(['add', 'added.ts']);
    const added = await capture();
    assert.equal(added.sha256, untracked.sha256);
    await rm(tracked);
    const deleted = await capture();
    assert.notEqual(deleted.sha256, added.sha256);
    assert.equal(deleted.fileCount, added.fileCount);
    assert.equal(deleted.byteLength, Buffer.byteLength('added contents'));
    assert.deepEqual(await capture(), deleted);
    const scopedDeletion = await capture({ paths: ['tracked.ts'] });
    assert.equal(scopedDeletion.fileCount, 1);
    assert.equal(scopedDeletion.byteLength, 0);
  });

  test('preserves executable bits even when Git ignores filesystem mode changes', async () => {
    await initializeGit();
    const target = await file('check.sh', '#!/bin/sh\nexit 0\n');
    await chmod(target, 0o644);
    await commit();
    await git(['config', 'core.filemode', 'false']);
    const before = await capture();
    await chmod(target, 0o744);
    assert.equal(await legacyRevision(), before.head);
    const executable = await capture();
    assert.notEqual(executable.sha256, before.sha256);
    await chmod(target, 0o764);
    assert.equal((await capture()).sha256, executable.sha256);
  });

  test('includes HEAD independently of identical working-tree content', async () => {
    await initializeGit();
    await file('source.ts', 'same source');
    await commit();
    const before = await capture();
    await git(['commit', '--quiet', '--allow-empty', '-m', 'Isolated metadata-only commit']);
    const after = await capture();
    assert.notEqual(before.head, after.head);
    assert.notEqual(before.sha256, after.sha256);
    assert.equal(before.byteLength, after.byteLength);
  });

  test('supports unborn Git without replacing content identity with a nullable revision', async () => {
    await initializeGit();
    const target = await file('source.ts', 'first source');
    const before = await capture();
    assert.equal(before.head, null);
    await writeFile(target, 'other source');
    const after = await capture();
    assert.equal(after.head, null);
    assert.notEqual(before.sha256, after.sha256);
  });

  test('filters ignored files and intentionally excluded generated tracked artifacts', async () => {
    await initializeGit();
    await file('.gitignore', 'ignored/\n');
    await file('src/source.ts', 'source');
    const generated = await file('build/generated.bin', 'generated one');
    const similarlyNamed = await file('builder/source.ts', 'real source one');
    await commit();
    const policy = { paths: ['.'], exclude: ['build'] };
    const before = await capture(policy);
    await writeFile(generated, 'generated two');
    await file('build/untracked.bin', 'excluded too');
    await file('ignored/trace.log', 'ignored content');
    assert.deepEqual(await capture(policy), before);
    await writeFile(similarlyNamed, 'real source two');
    assert.notEqual((await capture(policy)).sha256, before.sha256);
    const narrowed = await capture({ paths: ['src'] });
    assert.equal(narrowed.fileCount, 1);
    assert.equal(narrowed.byteLength, Buffer.byteLength('source'));
  });

  test('operates inside actual Git subdirectories without hashing sibling project edits', async () => {
    await initializeGit();
    await file('sibling.ts', 'sibling one');
    const target = await file('nested/project/src/source.ts', 'project one');
    await commit();
    const subdirectory = path.join(project, 'nested/project');
    const before = await capture(undefined, subdirectory);
    assert.equal(before.fileCount, 1);
    await file('sibling.ts', 'sibling two');
    assert.deepEqual(await capture(undefined, subdirectory), before);
    await writeFile(target, 'project two');
    assert.notEqual((await capture(undefined, subdirectory)).sha256, before.sha256);
  });

  test('ignores Git environment redirects to a foreign working tree and index', async () => {
    await initializeGit();
    const target = await file('source.ts', 'actual source one');
    await commit();
    const before = await capture();
    const foreign = path.join(fixture, 'foreign');
    await initializeGit(foreign);
    await file('foreign.ts', 'foreign source', foreign);
    await commit(foreign);
    await environment({
      GIT_DIR: path.join(foreign, '.git'),
      GIT_WORK_TREE: foreign,
      GIT_INDEX_FILE: path.join(foreign, '.git/index'),
      GIT_COMMON_DIR: path.join(foreign, '.git'),
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.worktree',
      GIT_CONFIG_VALUE_0: foreign,
      GIT_NAMESPACE: 'foreign',
    }, async () => {
      assert.deepEqual(await capture(), before);
      await writeFile(target, 'actual source two');
      assert.notEqual((await capture()).sha256, before.sha256);
    });
  });

  test('requires declared roots when Git is unavailable, and safely walks them without .git internals', async () => {
    const source = await file('src/source.ts', 'portable source');
    await file('src/generated/output.bin', 'generated');
    await file('.git/private-metadata', 'not source');
    await withoutGit(async () => {
      await unavailable(captureTestingSourceIdentity(project), /declare sourceIdentity.paths/);
      const policy = { paths: ['.'], exclude: ['src/generated'] };
      const before = await capture(policy);
      assert.equal(before.method, 'declared-content-sha256-v1');
      assert.equal(before.head, null);
      assert.equal(before.fileCount, 1);
      assert.equal(before.byteLength, Buffer.byteLength('portable source'));
      await file('.git/private-metadata', 'changed metadata');
      await file('src/generated/output.bin', 'new generated');
      assert.deepEqual(await capture(policy), before);
      await writeFile(source, 'changed source');
      assert.notEqual((await capture(policy)).sha256, before.sha256);
    });
  });

  test('deduplicates overlapping roots and preserves literal Unicode/path names', async () => {
    await file('Source/世界 with spaces.ts', 'unicode source');
    await file('source-other/other.ts', 'other source');
    await withoutGit(async () => {
      const policy = { paths: ['Source/世界 with spaces.ts', '.', 'Source'] };
      const before = await capture(policy);
      assert.equal(before.fileCount, 2);
      assert.deepEqual(await capture({ paths: ['Source', '.', 'Source/世界 with spaces.ts'] }), before);
      await rename(
        path.join(project, 'Source/世界 with spaces.ts'),
        path.join(project, 'Source/renamed.ts')
      );
      assert.notEqual((await capture({ paths: ['.'] })).sha256, before.sha256);
    });
  });

  test('rejects case-aliasing declared roots instead of silently hashing another path', async () => {
    await file('Source/source.ts', 'source');
    await withoutGit(async () => {
      const result = await captureTestingSourceIdentity(project, { paths: ['source'] });
      assert.equal(result.available, false);
    });
  });

  test('a case-only rename cannot retain the original source qualification', async () => {
    await initializeGit();
    const source = await file('Source.ts', 'source');
    await commit();
    const before = await capture();
    await rename(source, path.join(project, 'source.ts'));
    const after = await captureTestingSourceIdentity(project);
    assert.equal(withholdSourceQualification('passed', before, after).state, 'inconclusive');
  });

  test('refuses leaf and ancestor symlinks without following outside-root source paths', async () => {
    await file('src/safe.ts', 'safe source');
    const outside = await file('secret.ts', 'outside-root content must not be captured', fixture);
    await symlink(outside, path.join(project, 'src/link.ts'));
    await symlink(fixture, path.join(project, 'outside'), 'dir');
    await withoutGit(async () => {
      await unavailable(captureTestingSourceIdentity(project, { paths: ['src'] }), /Symbolic links/);
      await unavailable(
        captureTestingSourceIdentity(project, { paths: ['outside/secret.ts'] }),
        /Symbolic links/
      );
      const identity = await capture({ paths: ['.'], exclude: ['src/link.ts', 'outside'] });
      assert.equal(identity.fileCount, 1);
      assert.equal(identity.byteLength, Buffer.byteLength('safe source'));
      assert.ok(!JSON.stringify(identity).includes('outside-root content'));
    });
  });

  test('rejects symlink roots and out-of-root declarations before reading source', async () => {
    await file('source.ts', 'source');
    const linkedRoot = path.join(fixture, 'linked-project');
    await symlink(project, linkedRoot, 'dir');
    await unavailable(captureTestingSourceIdentity(linkedRoot, { paths: ['.'] }), /symbolic link/);
    for (const policy of [
      { paths: ['../outside'] },
      { paths: [project] },
      { paths: ['.git'] },
      { paths: ['src/**'] },
      { paths: ['.'], exclude: ['../outside'] },
    ]) {
      await unavailable(captureTestingSourceIdentity(project, policy), /Invalid source identity policy/);
    }
  });

  test('reports missing roots and special entries as unavailable, never as empty success', async () => {
    await withoutGit(async () => {
      await unavailable(captureTestingSourceIdentity(project, { paths: ['missing'] }), /missing/);
      await unavailable(captureTestingSourceIdentity(project, { paths: ['.'] }), /No source files/);
    });
    await initializeGit();
    const target = await file('source.ts', 'source');
    await commit();
    await unavailable(
      captureTestingSourceIdentity(project, { paths: ['source.ts', 'missing'] }),
      /declared source root is missing/
    );
    await rm(target);
    await mkdir(target);
    await unavailable(captureTestingSourceIdentity(project), /Unsupported source entry/);
  });

  test('fails closed for read errors without exposing source content in the error', async () => {
    const secret = 'source content must not appear in diagnostics';
    const target = await file('source.ts', secret);
    const fsPromises = require('node:fs/promises') as { open: typeof open };
    const original = fsPromises.open;
    fsPromises.open = async (...args) => {
      if (String(args[0]) === target) {
        throw Object.assign(new Error(secret), { code: 'EACCES' });
      }
      return original(...args);
    };
    try {
      const result = await withoutGit(() =>
        unavailable(captureTestingSourceIdentity(project, { paths: ['.'] }), /EACCES/)
      );
      assert.ok(!result.reason.includes(secret));
    } finally {
      fsPromises.open = original;
    }
  });

  test('detects an actual same-size content mutation during a file read', async () => {
    await initializeGit();
    const target = await file('source.ts', 'initial source contents');
    await commit();
    const fsPromises = require('node:fs/promises') as { open: typeof open };
    const original = fsPromises.open;
    let mutated = false;
    fsPromises.open = async (...args) => {
      const handle = await original(...args);
      if (String(args[0]) === target) {
        const createStream = handle.createReadStream.bind(handle);
        handle.createReadStream = (options) => {
          const stream = createStream(options);
          stream.once('data', () => {
            writeFileSync(target, 'changed source contents');
            mutated = true;
          });
          return stream;
        };
      }
      return handle;
    };
    try {
      await unavailable(captureTestingSourceIdentity(project), /changed during.*read|grew while/);
      assert.equal(mutated, true);
    } finally {
      fsPromises.open = original;
    }
  });

  test('enforces per-file and aggregate byte bounds without truncating into success', async () => {
    const oversized = await open(path.join(project, 'oversized.bin'), 'w');
    await oversized.truncate(testingSourceIdentityLimits.maxBytes + 1);
    await oversized.close();
    await withoutGit(() => unavailable(
      captureTestingSourceIdentity(project, { paths: ['.'] }), /byte capture limit/
    ));
    await rm(path.join(project, 'oversized.bin'));
    for (const name of ['a.bin', 'b.bin']) {
      const handle = await open(path.join(project, name), 'w');
      await handle.truncate(testingSourceIdentityLimits.maxBytes / 2 + 1);
      await handle.close();
    }
    await withoutGit(() => unavailable(
      captureTestingSourceIdentity(project, { paths: ['.'] }), /byte capture limit/
    ));
  });

  test('enforces the file-count bound before hashing an oversized tree', async () => {
    for (let offset = 0; offset <= testingSourceIdentityLimits.maxFiles; offset += 64) {
      const count = Math.min(64, testingSourceIdentityLimits.maxFiles + 1 - offset);
      await Promise.all(Array.from({ length: count }, (_, index) =>
        writeFile(path.join(project, `file-${offset + index}.ts`), '')
      ));
    }
    await withoutGit(() => unavailable(
      captureTestingSourceIdentity(project, { paths: ['.'] }), /10000-file capture limit/
    ));
  });

  test('bounds Git output rather than accepting a truncated listing', async () => {
    await fakeGit(
      `process.stdout.write('x'.repeat(${testingSourceIdentityLimits.maxGitOutputBytes + 65536}));`,
      () => unavailable(captureTestingSourceIdentity(project), /output exceeds.*per-stream limit/)
    );
  });

  test('rejects unsafe Git-listed paths before attempting filesystem reads', async () => {
    await fakeGit(`
      const args = process.argv.slice(2);
      if (args.includes('--show-toplevel')) {
        process.stdout.write(${JSON.stringify(project)} + '\\n');
      } else if (args.includes('--verify')) {
        process.stdout.write('a'.repeat(40) + '\\n');
      } else {
        process.stdout.write('../foreign.ts\\0');
      }
    `, () => unavailable(captureTestingSourceIdentity(project), /project-relative source path/));
  });

  test('does not substitute the current working directory for an empty project root', async () => {
    await unavailable(captureTestingSourceIdentity(''), /nonempty directory path/);
  });

  test('bounds Git command duration and terminates the owned child', async () => {
    const started = Date.now();
    await fakeGit(
      'setTimeout(() => {}, 60000);',
      () => unavailable(captureTestingSourceIdentity(project), /Git source command exceeded.*deadline/)
    );
    assert.ok(Date.now() - started < testingSourceIdentityLimits.captureTimeoutMillis);
  });

  const qualifyingCases: Array<[string, () => Promise<TestResultState>]> = [
    ['automated pass', async () => qualifyTestResult('passed', 'automated')],
    ['explicit human-qualified guided pass', async () => qualifyTestResult('passed', 'guided', 'passed')],
    ['final workflow pass', async () => {
      const receipts = await executeWorkflowSteps(['check', 'human-review'], async (testId) => ({
        runId: `fixture-${testId}`,
        state: qualifyTestResult('passed', testId === 'human-review' ? 'guided' : 'automated', 'passed'),
      }));
      assert.equal(receipts.length, 2);
      assert.ok(receipts.every((receipt) => receipt.state === 'passed'));
      return 'passed';
    }],
  ];
  for (const [label, completedState] of qualifyingCases) {
    test(`shared production guard withholds ${label} after real dirty source mutation`, async () => {
      await initializeGit();
      const target = await file('source.ts', 'export const value = 0;\n');
      await commit();
      await writeFile(target, 'export const value = 1;\n');
      assert.equal(await legacyRevision(), null);
      const before = await capture();
      const state = await completedState();
      assert.equal(state, 'passed');
      await writeFile(target, 'export const value = 2;\n');
      assert.equal(await legacyRevision(), null);
      const after = await capture();
      assert.equal(before.head, after.head);
      assert.notEqual(before.sha256, after.sha256);
      const result = withholdSourceQualification(state, before, after);
      assert.equal(result.state, 'inconclusive');
      assert.match(result.reason!, /source content identity changed/i);
    });
  }

  test('preserves failures and cancellation while reporting real content drift', async () => {
    await file('source.ts', 'before');
    await withoutGit(async () => {
      const before = await capture({ paths: ['.'] });
      await file('source.ts', 'after');
      const after = await capture({ paths: ['.'] });
      assert.equal(
        withholdSourceQualification('awaiting-human-verdict', before, after).state,
        'inconclusive'
      );
      for (const state of ['failed', 'blocked', 'unsupported', 'cancelled', 'error', 'inconclusive'] as const) {
        const result = withholdSourceQualification(state, before, after);
        assert.equal(result.state, state);
        assert.match(result.reason!, /source content identity changed/i);
      }
    });
  });

  test('unavailable capture withholds qualifying states and reports the reason for existing failures', async () => {
    await file('source.ts', 'source');
    await withoutGit(async () => {
      const verified = await capture({ paths: ['.'] });
      const unknown = await captureTestingSourceIdentity(project);
      assert.equal(unknown.available, false);
      for (const state of ['passed', 'awaiting-human-verdict'] as const) {
        assert.equal(withholdSourceQualification(state, verified, unknown).state, 'inconclusive');
        assert.equal(withholdSourceQualification(state, unknown, verified).state, 'inconclusive');
      }
      const failed = withholdSourceQualification('failed', unknown, verified);
      assert.equal(failed.state, 'failed');
      assert.match(failed.reason!, /before:.*declare sourceIdentity.paths/);
    });
  });
});
