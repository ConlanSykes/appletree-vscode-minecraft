import { spawn, type ChildProcess } from 'node:child_process';
import { sha256Bytes, type TestResultState } from './test-store';

export interface TestProcessOutcome {
  state: TestResultState;
  exitCode: number | null;
  signal: string | null;
  message: string | null;
}

interface CancellationSignal {
  readonly isCancellationRequested: boolean;
  onCancellationRequested(listener: () => void): { dispose(): void };
}

export interface TestProcessOptions {
  executable: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  cancellation: CancellationSignal;
  timeoutSeconds?: number;
  onOutput(chunk: Buffer, isError: boolean): void;
  terminate(child: ChildProcess): void;
}

export function combinedTestingProfileHash(
  profile: Uint8Array,
  workflow?: Uint8Array
): string {
  if (workflow === undefined) {
    return sha256Bytes(profile);
  }
  return sha256Bytes(
    Buffer.concat([
      Buffer.from(`appletree-testing-v1\0${profile.byteLength}\0`, 'utf8'),
      profile,
      Buffer.from(`\0${workflow.byteLength}\0`, 'utf8'),
      workflow,
    ])
  );
}

export function withholdProfileQualification(
  state: TestResultState,
  expectedHash: string,
  observedHash: string | null,
  unavailableReason?: string
): { state: TestResultState; reason: string | null } {
  if (observedHash === expectedHash) {
    return { state, reason: null };
  }
  const reason = observedHash === null
    ? `Testing declaration identity is unavailable: ${(unavailableReason ?? 'profile could not be read').slice(0, 2048)}`
    : `Testing declarations changed: expected ${expectedHash}, observed ${observedHash}.`;
  return {
    state: state === 'passed' || state === 'awaiting-human-verdict'
      ? 'inconclusive'
      : state,
    reason,
  };
}

export async function runTestProcess(
  options: TestProcessOptions
): Promise<TestProcessOutcome> {
  if (
    options.timeoutSeconds !== undefined &&
    (!Number.isSafeInteger(options.timeoutSeconds) ||
      options.timeoutSeconds < 1 ||
      options.timeoutSeconds > 86400)
  ) {
    throw new Error('Test timeout must be an integer from 1 to 86400 seconds.');
  }
  if (options.cancellation.isCancellationRequested) {
    return {
      state: 'cancelled',
      exitCode: null,
      signal: null,
      message: 'Cancelled before process launch.',
    };
  }
  return new Promise((resolve) => {
    let settled = false;
    let cancelled = false;
    let timedOut = false;
    let observerError: string | undefined;
    let stderr = '';
    let timeout: NodeJS.Timeout | undefined;
    let cancellation: { dispose(): void } | undefined;
    const child = spawn(options.executable, [...options.args], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      detached: process.platform !== 'win32',
    });
    const finish = (outcome: TestProcessOutcome) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timeout) {
        clearTimeout(timeout);
      }
      cancellation?.dispose();
      resolve(outcome);
    };
    const cancel = () => {
      if (!settled && !cancelled) {
        cancelled = true;
        options.terminate(child);
      }
    };
    const append = (chunk: Buffer, isError: boolean) => {
      if (isError) {
        stderr = (stderr + chunk.toString('utf8')).slice(-8000);
      }
      if (observerError !== undefined) {
        return;
      }
      try {
        options.onOutput(chunk, isError);
      } catch (error) {
        observerError = `Unable to record test output: ${
          error instanceof Error ? error.message : String(error)
        }`;
        options.terminate(child);
      }
    };
    child.stdout.on('data', (chunk: Buffer) => append(chunk, false));
    child.stderr.on('data', (chunk: Buffer) => append(chunk, true));
    child.once('error', (error) => {
      if (child.pid) {
        observerError = `Test process error: ${error.message}`;
        options.terminate(child);
      } else {
        finish({
          state: 'error',
          exitCode: null,
          signal: null,
          message: error.message,
        });
      }
    });
    child.once('close', (code, signal) => {
      if (observerError !== undefined) {
        finish({
          state: 'error',
          exitCode: code,
          signal,
          message: observerError,
        });
      } else if (timedOut) {
        finish({
          state: 'error',
          exitCode: code,
          signal,
          message: `Test exceeded its declared ${options.timeoutSeconds}-second timeout.`,
        });
      } else if (cancelled || options.cancellation.isCancellationRequested) {
        finish({
          state: 'cancelled',
          exitCode: code,
          signal,
          message: 'Cancelled by the user.',
        });
      } else if (code === 0 && signal === null) {
        finish({
          state: 'passed',
          exitCode: code,
          signal,
          message: null,
        });
      } else {
        const suffix = signal ? ` (signal ${signal})` : '';
        const summary = `Exited with code ${code ?? 'unknown'}${suffix}.`;
        finish({
          state: 'failed',
          exitCode: code,
          signal,
          message: stderr.trim() ? `${summary}\n\n${stderr.trim()}` : summary,
        });
      }
    });
    cancellation = options.cancellation.onCancellationRequested(cancel);
    if (options.timeoutSeconds !== undefined) {
      timeout = setTimeout(() => {
        if (!settled) {
          timedOut = true;
          options.terminate(child);
        }
      }, options.timeoutSeconds * 1000);
    }
    if (options.cancellation.isCancellationRequested) {
      cancel();
    }
    child.stdin.end();
  });
}
