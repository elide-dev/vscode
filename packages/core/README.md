# @elide/ide-core

Editor-agnostic project model for the [Elide](https://elide.dev) build tool, extracted from the
[VS Code extension](https://github.com/elide-dev/vscode) so other editor integrations can reuse it. No editor API
is referenced anywhere in this package.

## What it does

| Module | Responsibility |
| --- | --- |
| `elide.ts` | Locate an Elide distribution (explicit home, `$ELIDE_HOME`, platform install locations, `PATH`) and run CLI commands (`project export`, `project export --resolved`, `install`, `classpath` / batched `classpath --json`, `build`) with `ELIDE_PROGRESS=json`. |
| `buildOutput.ts` | Read what Elide reports about a build: `ELIDE_PROGRESS=json` records, and the text an older CLI prints. |
| `timeline.ts`, `commandTimeline.ts` | Time an operation as a tree of steps, and follow each CLI process it starts as a step with its build tasks, their progress and a live status line. |
| `manifest.ts` | Decode the exported project JSON into a typed manifest: source sets, Kotlin compiler options, entrypoints, JVM settings. |
| `syncModel.ts` | Validate and cache the bundle returned by `elide project export --resolved` (`.dev/vscode/projects.json`, `elide.project.sync` v1), refusing one that is missing, unreadable, of another version, copied from another checkout, or stale. |
| `sourceRoots.ts`, `libraries.ts` | Group source roots into content roots and resolve classpath entries into libraries with attached `-sources.jar` / `-javadoc.jar`. |
| `jdk.ts` | Discover installed JDKs (SDKMAN, macOS, Linux, Windows locations) and pick one matching the project's `jvm.target`. |
| `model.ts` | The editor's project model built from Elide's: projects, modules, libraries, module edges, SDK. |
| `workspace.ts` | Elide workspaces: members declared by a manifest, and the sibling build outputs on a member's classpath. |
| `pkl.ts` | Read and edit `elide.pkl` as text, for what the exported project model cannot answer (artifact source positions, the workspace above a folder). |
| `kotlinLsp.ts` | Emit the JSON workspace (`workspace.json`) consumed by the JetBrains Kotlin language server. |
| `komodoLsp.ts` | Emit the Komodo project manifest (`project.properties`) that Komodo's language server (`komodo`) analyzes, with the compiler plugins it needs. |
| `android.ts` | Android build targets — which device targets (run, debug, instrumented tests) a task listing offers an APK, and which take `--device` — published and staged artifact paths, SDK resolution (`android.sdk`, `ANDROID_HOME`, the conventional location) and the attached devices `adb` reports. |
| `androidTests.ts` | Per-test results of `android-test-<artifact>` (pass, failure with its stack trace, skip) read from its progress records. |
| `androidWireless.ts` | Android 11+ wireless pairing: mDNS service discovery, validated endpoints, QR credentials, and bounded, cancellable ADB pairing/connection with stdin-only secrets. |
| `androidBinaryXml.ts` | The application ID an APK installs as, read from its compiled manifest (after `--rename-manifest-package` and placeholders). |
| `androidLogcat.ts` | Abortable adb log streams, application UID resolution, priority and literal-text filtering, and explicit stop/restart lifecycle. |
| `androidDatabase.ts` | Scoped, cancellable `adb run-as` sessions for live SQLite discovery, schemas, bounded queries and explicit writes; exact integer/BLOB values and foreground-user checks. Requires the bundled Android inspector dex supplied by the caller. |
| `composeInputs.ts` | Host Compose preview build targets and postbuild JVM/runtime inputs: declared source-set/workspace closure, linked resources and merged-manifest namespace, and the library versions the APK ships (newest across members, as Elide dexes them), without dexing or packaging an app. |
| `mavenVersion.ts` | Maven version ordering (maven-resolver's `GenericVersionScheme`), which picks the shipped version of a library resolved at several. |

## Usage

```ts
import { ElideCli, buildProjectModels, resolveElideDistribution, writeKotlinLspWorkspace } from "@elide/ide-core";

const distribution = resolveElideDistribution();
const cli = new ElideCli(distribution, projectRoot);
// The project first, then the members it declares when it is the root of an Elide workspace. Requires an Elide
// that supports `elide project export --resolved`.
const models = await buildProjectModels(cli);
await writeKotlinLspWorkspace(models, workspaceRoot);
```

For Compose projects, pass `{ composeCompilerPlugin: "/absolute/path/to/the/language-server/compose-plugin.jar" }`
as the third argument to `writeKotlinLspWorkspace`. It must match the language server's compiler, not necessarily
the project's build compiler. The VS Code extension resolves the installed JetBrains extension's bundled plugin.
Models expose `kotlin.compose`; processor/Hilt projects generate and import actual Java/kapt sources during sync.

The package is ESM-only, built with `tsc`, and ships type declarations. It is not published to npm today; it is
consumed through the workspace by `packages/vscode`.

## Development

```bash
bazel build //packages/core        # tsc → bazel-bin/packages/core/dist
bazel test //packages/core:test    # bun test
```

MIT licensed. See [LICENSE](./LICENSE).
