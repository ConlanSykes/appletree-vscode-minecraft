import * as assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import {
  combinedTestingProfileHash,
  runTestProcess,
  withholdProfileQualification,
  type TestProcessOptions,
} from '../testing-runner';
import { sha256Bytes } from '../test-store';
import { executeWorkflowSteps } from '../testing-workflow';

class Cancellation {
  isCancellationRequested = false;
  private readonly listeners = new Set<() => void>();

  onCancellationRequested(listener: () => void) {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  cancel(): void {
    this.isCancellationRequested = true;
    for (const listener of this.listeners) {
      listener();
    }
  }
}

function terminate(child: ChildProcess): void {
  child.kill('SIGTERM');
}

function options(
  code: string,
  overrides: Partial<TestProcessOptions> = {}
): TestProcessOptions {
  return {
    executable: process.execPath,
    args: ['-e', code],
    cwd: process.cwd(),
    env: process.versions.electron
      ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
      : process.env,
    cancellation: new Cancellation(),
    onOutput: () => undefined,
    terminate,
    ...overrides,
  };
}

suite('Testing process runner', () => {
  test('preserves v1 profile identity when no workflow companion exists', () => {
    const profile = Buffer.from('{"schemaVersion":1}');
    assert.equal(combinedTestingProfileHash(profile), sha256Bytes(profile));
    assert.notEqual(
      combinedTestingProfileHash(profile, Buffer.from('{}')),
      sha256Bytes(profile)
    );
    assert.notEqual(
      combinedTestingProfileHash(Buffer.from('ab'), Buffer.from('c')),
      combinedTestingProfileHash(Buffer.from('a'), Buffer.from('bc'))
    );
    assert.notEqual(
      combinedTestingProfileHash(profile, Buffer.from('one')),
      combinedTestingProfileHash(profile, Buffer.from('two'))
    );
    assert.equal(
      combinedTestingProfileHash(Buffer.from('profile'), Buffer.from('workflow')),
      '950934abae86721e586e1245486c47c5359067030e1a12c4b5e2982c5dc1b1e3'
    );
  });

  test('returns machine success with exact inert argument boundaries', async () => {
    let output = '';
    const argument = 'world with spaces; $(not-a-command)';
    const result = await runTestProcess(
      options('console.log(process.argv[1])', {
        args: ['-e', 'console.log(process.argv[1])', argument],
        onOutput: (chunk) => { output += chunk.toString('utf8'); },
      })
    );
    assert.equal(result.state, 'passed');
    assert.equal(result.exitCode, 0);
    assert.equal(output.trim(), argument);
  });

  test('retains process failure instead of a success-shaped fallback', async () => {
    const result = await runTestProcess(
      options('console.error("fixture failure"); process.exit(7)')
    );
    assert.equal(result.state, 'failed');
    assert.equal(result.exitCode, 7);
    assert.match(result.message ?? '', /fixture failure/);
  });

  test('records launch errors without waiting for a nonexistent process', async () => {
    const result = await runTestProcess(
      options('', { executable: 'appletree-nonexistent-test-program-7f692' })
    );
    assert.equal(result.state, 'error');
    assert.equal(result.exitCode, null);
    assert.match(result.message ?? '', /ENOENT/);
  });

  test('does not launch an already cancelled request', async () => {
    const cancellation = new Cancellation();
    cancellation.cancel();
    const result = await runTestProcess(
      options('process.exit(9)', { cancellation })
    );
    assert.equal(result.state, 'cancelled');
    assert.equal(result.exitCode, null);
  });

  test('cancels an owned process and waits for its terminal event', async () => {
    const cancellation = new Cancellation();
    const result = await runTestProcess(
      options('console.log("ready"); setInterval(() => {}, 1000)', {
        cancellation,
        onOutput: () => cancellation.cancel(),
      })
    );
    assert.equal(result.state, 'cancelled');
    assert.notEqual(result.signal, null);
  });

  test('a deadline is an error, never an implicit user cancellation', async function () {
    this.timeout(5000);
    const result = await runTestProcess(
      options('setInterval(() => {}, 1000)', { timeoutSeconds: 1 })
    );
    assert.equal(result.state, 'error');
    assert.match(result.message ?? '', /1-second timeout/);
  });

  test('recording failure terminates the owned process and is explicit', async () => {
    const result = await runTestProcess(
      options('console.log("ready"); setInterval(() => {}, 1000)', {
        onOutput: () => { throw new Error('output unavailable'); },
      })
    );
    assert.equal(result.state, 'error');
    assert.match(result.message ?? '', /output unavailable/);
  });

  test('invalid timeout never reaches process execution', async () => {
    await assert.rejects(
      runTestProcess(options('process.exit(0)', { timeoutSeconds: 0 })),
      /timeout must be an integer/
    );
  });

  for (const changedFile of ['primary.json', 'workflow.json']) {
    test(`rechecks ${changedFile} after the final step's own successful check`, async () => {
      const root = await mkdtemp(path.join(tmpdir(), 'appletree-final-profile-'));
      const primary = path.join(root, 'primary.json');
      const workflow = path.join(root, 'workflow.json');
      const currentHash = async () => combinedTestingProfileHash(
        await readFile(primary), await readFile(workflow)
      );
      try {
        await writeFile(primary, '{"schemaVersion":1,"name":"original"}');
        await writeFile(workflow, '{"schemaVersion":1,"workflows":[]}');
        const expected = await currentHash();
        const steps = await executeWorkflowSteps(['last'], async () => {
          assert.equal(await currentHash(), expected);
          return { runId: 'final-step', state: 'passed' };
        });
        assert.equal(steps[0].state, 'passed');
        await writeFile(path.join(root, changedFile), '{"schemaVersion":1,"changed":true}');
        const final = withholdProfileQualification('passed', expected, await currentHash());
        assert.equal(final.state, 'inconclusive');
        assert.match(final.reason ?? '', /declarations changed/);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }

  test('unavailable final declarations withhold success without erasing failures', () => {
    assert.equal(
      withholdProfileQualification('passed', 'a'.repeat(64), null, 'removed').state,
      'inconclusive'
    );
    assert.equal(
      withholdProfileQualification('failed', 'a'.repeat(64), null, 'removed').state,
      'failed'
    );
  });
});
