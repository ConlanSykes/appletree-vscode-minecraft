# Appletree Minecraft Tools

Build, test, launch, inspect, and locally deploy Minecraft projects from VS Code.

Appletree runs commands owned by each repository. It works with Fabric, Forge, NeoForge, Quilt, vanilla projects, and custom script-based toolchains without replacing Gradle or project scripts.

## Features

- Standard build, test, launch, visual comparison, profiling, and usage workflows
- Persistent development-world selection for `${world}` commands
- Custom project actions and detected VS Code tasks
- Profile-defined Test Explorer suites
- Central cross-project test catalog and immutable run history
- Multi-root workspace support
- Logs, crash reports, and screenshot shortcuts
- Local mod artifact deployment with confirmation
- Workspace Trust, operation locks, and process-tree cancellation

## Built-in workflows

Profiles opt into standard actions with conventional command IDs: `environment`, `buildNative`, `build`, `test`, `launch`, `visualPrimary`, `visualBaseline`, `profile`, `profileSummary`, and `usage`. These receive Command Palette entries and familiar icons; project labels and executables remain fully configurable.

Adding `worlds` enables **Select Development World...** and persists one choice per workspace. Commands containing `${world}` receive that selection. The `tests`, `evidence`, and `deployTargets` sections similarly enable Test Explorer, runtime shortcuts, and confirmed local deployment. Any other command ID appears as a custom action.

## Project setup

Add `minecraft-project.json` to a project root. Every command ID and label is project-defined:

```json
{
  "$schema": "https://schemas.appletree.tools/minecraft-project/v1/schema.json",
  "schemaVersion": 1,
  "projectId": "example-mod",
  "name": "Example Mod",
  "adapter": "script",
  "metadata": {
    "loader": "fabric",
    "artifactGlob": "build/libs/*.jar"
  },
  "commands": {
    "build": {
      "label": "Build mod",
      "executable": "./gradlew",
      "args": ["--no-daemon", "build"],
      "locks": ["workspace-build"]
    },
    "launch": {
      "label": "Launch client",
      "icon": "play",
      "executable": "./gradlew",
      "args": [
        "--no-daemon",
        "runClient",
        "--args=--quickPlaySingleplayer ${world}"
      ],
      "longRunning": true,
      "locks": ["workspace-build", "minecraft-client"]
    }
  },
  "worlds": {
    "directory": "run/saves",
    "default": "DevelopmentWorld"
  }
}
```

Profiles may also declare host constraints, tests, worlds, runtime evidence, artifact rules, and local deployment targets. The bundled schema provides completion and validation.

## Appletree v1 foundation

Appletree v1 defines versioned project, catalog, result, and history-export schemas with runtime validators and conformance fixtures. The extension generates a central catalog from each project's checked-in manifest and retains immutable result envelopes in extension-managed host storage. Tests may opt into bounded, content-hashed output retention with `storeOutput`; it is off by default so arbitrary process output is not silently persisted.

Projects remain the source of truth for test commands, assertions, and fixtures. The **Test History** view is a cross-project index, not a place to edit or replace project tests. Use **Export Test History...** for a portable v1 snapshot; other extensions can use the read-only API returned by activation. Projects never depend on this store for builds, tests, CI, or runtime behavior.

## Safety

Profiles run repository-controlled programs, so execution requires Workspace Trust. Arguments are passed without shell assembly, conflicting operations can share locks, and deployment requires confirmation by default.

## Development

- `npm run compile` validates and bundles the extension.
- `npm test` runs extension-host tests.
- Set `APPLETREE_VSCODE_EXECUTABLE` to a local VS Code executable when the downloaded test host is unavailable or incompatible.
- `npm run vsix` creates an installable package under `artifacts/`.

Released under the [MIT License](LICENSE).
