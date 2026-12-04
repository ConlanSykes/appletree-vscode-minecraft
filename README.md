# Appletree Minecraft Tools

Build, test, launch, inspect, and locally deploy Minecraft projects from VS Code.

Appletree runs commands owned by each repository. It works with Fabric, Forge, NeoForge, Quilt, vanilla projects, and custom script-based toolchains without replacing Gradle or project scripts.

## Features

- Standard build, test, launch, visual comparison, profiling, and usage workflows
- Persistent development-world selection for `${world}` commands
- Custom project actions and detected VS Code tasks
- Profile-defined Test Explorer suites
- Central cross-project test catalog and immutable run history
- Testing Hub with automated-only Run All, ordered workflows, explicit inputs, and human-qualified game tests
- Performance dashboard with average and median window FPS progress by source version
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

## Central testing workflow

Open **Appletree Minecraft Tools: Open Testing Hub** from the Command Palette or
the beaker button on the Project, Actions, or Test History toolbar. The hub shows
each workspace's declared tests, workflow order, blocked prerequisites, required
inputs, and exact previous run. It uses the existing Test Explorer execution
path and central history store, not a separate runner or editable test catalog.

- **Search tests and workflows** filters cards locally using case-insensitive,
  whitespace-separated terms (all must match). Search names, IDs, descriptions,
  categories, modes, status labels, project/workspace identity, or workflow step
  IDs and names. Counts show visible tests/workflows against the full catalog;
  Clear search or Escape restores everything. The query survives refresh and runs.
  Filtering is display-only: **Run Automated still runs all eligible entries in
  that project**, including hidden entries; workflow step order and approvals
  are unchanged.
- **Run Automated Checks** includes only eligible automated lanes. Aggregate
  builds can opt out of Run All without becoming unavailable individually.
- **Guided workflows** require approval. Each game test shows its observation
  card before launch and asks for a verdict after the process exits. A missing
  verdict remains `awaiting-human-verdict`; wrong visibility or controls should
  be recorded as `inconclusive`, not a renderer failure or a pass.
- **Ordered workflows** stop at the first non-passed step, including blocked,
  unsupported, cancelled, inconclusive, error, and unanswered human review.
  The selected world is fixed for the workflow. A profile/policy change during
  execution withholds qualification and stops progression.
- **Analysis tools** request explicit capture/log inputs. They are excluded from
  Run All and are not promoted into visual or performance approval by exit zero.
- **Cancel Owned Test or Workflow** cancels only the extension-owned execution.
  Host-wide client ownership also excludes another project launch or build.
  Independent builds can still use distinct workspace locks.

`minecraft-project.json` remains the v1 authority for executable/argument
definitions. An optional **`appletree-testing.json`** companion declares policy
and recipes by referencing those test IDs; it contains no duplicate command
bodies. For example, given primary-profile tests named `native-contracts` and
`visual-scene`:

```json
{
  "schemaVersion": 1,
  "projectId": "example-mod",
  "tests": {
    "native-contracts": {
      "category": "Contracts",
      "mode": "automated",
      "timeoutSeconds": 300
    },
    "visual-scene": {
      "category": "Visual review",
      "mode": "guided",
      "instructions": [
        "Use the declared scene and settings.",
        "Observe the intended game window during the entire measured interval.",
        "Do not switch to the editor while capturing; quit cleanly afterward."
      ],
      "expectedResult": "The declared discriminator and nearby regressions pass under the observed controls."
    }
  },
  "workflows": [
    {
      "id": "observed-validation",
      "label": "Contracts then observed visual review",
      "mode": "guided",
      "testIds": ["native-contracts", "visual-scene"]
    }
  ]
}
```

The primary declaration must mark `visual-scene` as `longRunning: true`.
Unannotated legacy long-running tests also default to guided, never automated.
Policy may declare `blockedReason`, `includeInRunAll: false`, and typed `inputs`
(`text`, `choice`, `file`, or `directory`) referenced as `${input.id}` in argument
arrays. `${runId}` is generated per execution; `${world}` uses the selected
development world. Inputs are passed as arguments, never assembled into a shell
command. Unsupported or inconsistent declarations fail explicitly.

Both declaration files bind the stored profile hash. Without a companion, the
legacy primary-only hash is unchanged. Results retain the existing v1 envelope:
process exit/signal are separate from the qualified result state. Bounded,
content-hashed `qualification.json`, `source-identity.json`, and `workflow.json`
records retain the human verdict, source checks, and ordered child-run references; `invocation.json` is retained
only for tests opting into `storeOutput`. A process-only historical pass is not
upgraded to human approval. Dismissing a verdict does not edit an immutable run
later into a pass; a new qualified run is required to advance.

Qualification also compares bounded source-content fingerprints before and after
tests and at workflow boundaries. A dirty Git tree is not treated as one
undifferentiated `null` identity. By default, tracked and untracked nonignored
project inputs participate; optional `sourceIdentity.paths` and
`sourceIdentity.exclude` declare literal project-relative source roots and
generated-artifact exclusions. Projects without Git must declare their source
roots. Missing source identity blocks qualification; detected drift withholds an
otherwise passed or unanswered-human result and stops workflow progression.
Stable dirty content can be tested, while its Git commit label remains unknown.
These checks are sampled provenance guards, not continuous filesystem monitoring
or a replacement for project-owned artifact, scene, and environment validation.

**Show Result** addresses an exact run, not the globally newest log. Stored
text/JSON evidence is checked against its identity, size, and content hash before
opening. Binary captures retain their project-specific viewers. The dashboard
does not poll source files or Git while a test is active; it displays a frozen
catalog until execution finishes. This does not establish observer neutrality
for performance experiments.

The test process receives `APPLETREE_RUN_ID`, `APPLETREE_TEST_ID`,
`APPLETREE_EXECUTION_MODE`, and `APPLETREE_PROFILE_SHA256`. Projects with runtime
tests can require these through their own fail-closed guided wrapper so older
extension versions cannot accidentally enter those tests. These values are
coordination metadata, not a security boundary against trusted operators.
Existing command/task shortcuts remain manual process operations, not human
qualification or automatic feature promotion.

Tests with `storeOutput: true` may publish bounded scalar measurements by writing one line per value in this form:

```text
APPLETREE_METRIC {"id":"fps.average","label":"Average FPS","value":59.8,"unit":"fps","trend":"higher-is-better"}
```

Metric IDs must be unique within a run. Appletree validates and stores these records with the immutable test result, allowing revision-bound performance history without parsing project-specific prose.

Appletree graphs the measurements a project publishes; it does not reinterpret window summaries as pooled raw samples. Projects own repeatable routes, settings, warm-up policy, and benchmark comparability under a stable test ID.

## Safety

Profiles run repository-controlled programs, so execution requires Workspace Trust. Arguments are passed without shell assembly, conflicting operations can share locks, and deployment requires confirmation by default.

## Development

- `npm run compile` validates and bundles the extension.
- `npm test` runs extension-host tests.
- Set `APPLETREE_VSCODE_EXECUTABLE` to a local VS Code executable when the downloaded test host is unavailable or incompatible.
- `npm run vsix` creates an installable package under `artifacts/`.

Released under the [MIT License](LICENSE).
