import { defineConfig } from '@vscode/test-cli';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const vscodeExecutablePath = process.env.APPLETREE_VSCODE_EXECUTABLE;

export default defineConfig({
	files: 'out/test/**/*.test.js',
	workspaceFolder: join(
		import.meta.dirname,
		'src',
		'test',
		'fixtures',
		'multi-root.code-workspace',
	),
	useInstallation: vscodeExecutablePath
		? { fromPath: vscodeExecutablePath }
		: undefined,
	launchArgs: [
		`--user-data-dir=${mkdtempSync(join(tmpdir(), 'appletree-vscode-test-'))}`,
	],
});
