import { existsSync } from "node:fs";
import path from "node:path";
import {
  ANDROID_LIBRARIES_TASK,
  DEFAULT_AVD_NAME,
  androidArtifactFile,
  androidContentDirs,
  androidDeviceTargets,
  androidMappingFile,
  androidRClasses,
  androidRClassesArtifact,
  androidRTask,
  androidSdkRoot,
  explodedAndroidLibrary,
  readAndroidManifest,
  type AndroidDeviceTargets,
} from "./android.js";
import { buildTasksOf, unqualifiedTaskName, type BuildTaskInfo } from "./buildTasks.js";
import { ElideCli, type RunOptions } from "./elide.js";
import { installDependencies } from "./installs.js";
import { resolveJdk, type Jdk, type ResolveJdkOptions } from "./jdk.js";
import { DEFAULT_LIBRARIES_ROOT, libraryFor, type LibraryModel } from "./libraries.js";
import type { AndroidArtifactKind, Manifest, SourceSet, SourceSetType } from "./manifest.js";
import { outputRoot } from "./outputs.js";
import { groupContentRoots, isPathUnder, normalizePath } from "./sourceRoots.js";
import { ProjectModelError, exportSyncedProjects, readSyncedProjects, syncModelFile, type SyncedRead, type SyncModel, type SyncModule } from "./syncModel.js";
import { ArtifactIndex, artifactProjectRoot, packagedSourceSets, projectName } from "./workspace.js";

export type { LibraryModel } from "./libraries.js";

export type SourceRootKind = "source" | "test" | "resource" | "test-resource";
export type DependencyScope = "compile" | "test" | "provided";

export interface ContentRootModel {
  path: string;
  sourceRoots: { path: string; kind: SourceRootKind }[];
  /** Directory names excluded beneath this root (only set when the root is the project root itself). */
  excludedPatterns: string[];
}

export interface ModuleModel {
  /** `${projectName}.${sourceSet}`. */
  name: string;
  sourceSet: string;
  /** Authoritative manifest selectors, relative to the owning project; never inferred content roots. */
  sourcePaths?: string[];
  kind: Exclude<SourceSetType, "other">;
  contentRoots: ContentRootModel[];
  libraries: { name: string; scope: DependencyScope }[];
  moduleDeps: ModuleDependency[];
  /** Exact declared JVM compilation targets, retained for host preview builds. */
  compilationTargets?: string[];
  /** Runtime entries from the CLI, excluding workspace artifacts represented by runtimeModuleDeps. */
  runtimeClassPath?: string[];
  /** Source-set and workspace dependencies actually present at runtime, never provided-only references. */
  runtimeModuleDeps?: ModuleDependency[];
}

/** A dependency of one module on another, possibly one of a sibling project of the same workspace. */
export interface ModuleDependency {
  /** Root of the project declaring the module depended on. */
  project: string;
  /** Name of the module depended on. */
  module: string;
  scope: DependencyScope;
  /** Whether the modules depending on this module see the dependency as well. */
  exported: boolean;
}

export type Entrypoint =
  | { kind: "jvmMain"; value: string }
  | { kind: "script"; value: string }
  | { kind: "generic"; value: string };

export interface ProjectModel {
  root: string;
  name: string;
  description?: string;
  elideVersion: string;
  jdk?: Jdk;
  kotlin: { languageVersion?: string; apiVersion?: string; freeCompilerArgs: string[]; jvmTarget?: string; compose?: boolean };
  modules: ModuleModel[];
  libraries: LibraryModel[];
  entrypoints: Entrypoint[];
  warnings: string[];
  /** Roots of the members this project declares, in declaration order; empty unless it is a workspace root. */
  members: string[];
  /** Manifests and local Pkl modules the model was resolved from (the runtime's `inputs`), editor-spelled; empty without a model. */
  inputs: string[];
  /** Root of the workspace this project is a member of; absent for a workspace root or a standalone project. */
  workspaceRoot?: string;
  /** `dev.types = false` or `flags { types = false }`: editor types are not kept current automatically. */
  typesDisabled?: boolean;
  /** What this project builds for Android; absent unless its manifest declares an `android` block. */
  android?: AndroidProjectModel;
}

/**
 * The Android side of a project: the platform it builds against, the SDK a build would use, and the artifacts the
 * Android pipeline publishes for it.
 */
export interface AndroidProjectModel {
  /** API level the project compiles, links and dexes against. */
  compileSdk: number;
  /** Oldest API level the dex output runs on; the compile level when the manifest declares none. */
  minSdk: number;
  /** Installed SDK the build would resolve, absent when none was found on this machine. */
  sdkRoot?: string;
  /** Virtual device `android-avd`, `android-emulator` and the emulator run targets drive. */
  avd: string;
  targets: AndroidTargetModel[];
}

/** One Android artifact of a project. */
export interface AndroidTargetModel {
  /** Manifest artifact key; features build through `android-module-<name>` rather than a bare target. */
  name: string;
  kind: AndroidArtifactKind;
  /** Published archive, or the staged module ZIP for a dynamic feature. */
  output: string;
  /** `AndroidManifest.xml` the artifact is built from. */
  manifestFile: string;
  /** Source sets selected by the artifact, before following their dependsOn edges. */
  sourceSets?: string[];
  /** Obfuscation mapping `elide build <name>` publishes; absent unless the artifact minifies. */
  mapping?: string;
  features?: string[];
  base?: string;
  delivery?: "install-time" | "on-demand";
  featureDependencies?: string[];
  /** What Elide's task listing offers for an APK — Run, Debug, instrumented tests; absent for every other kind. */
  device?: AndroidDeviceTargets;
}

export interface BuildModelOptions {
  /** The steps the workspace takes as a whole: reading the project model, resolving dependencies. */
  onProgress?: (step: string) => void;
  onLine?: (line: string, stderr: boolean) => void;
  onCommand?: RunOptions["onCommand"];
  /**
   * Called as each project starts resolving. The projects of a workspace resolve concurrently once their models are
   * read, so each one's steps and CLI processes report to what this returns rather than to `onProgress` and
   * `onCommand`, which see them only when it is absent.
   */
  onProject?: (name: string) => ProjectProgress;
  signal?: AbortSignal;
  /** Refresh even a current bundle when settings or build outputs change. */
  forceExport?: boolean;
  /**
   * Exact classifier set for `elide install` (`sources`, `docs`). Omitted: the CLI default (sources and javadoc);
   * `[]`: classes only.
   */
  installWith?: readonly string[];
  jdk?: ResolveJdkOptions;
  exists?: (p: string) => boolean;
}

/** Where the resolution of one project reports while the other projects of its workspace resolve alongside it. */
export interface ProjectProgress {
  onProgress?: (step: string) => void;
  onCommand?: RunOptions["onCommand"];
  /**
   * The project is resolved, failed with `error`, or was cancelled: by the caller's signal, or because another
   * project failed.
   */
  end?: (outcome: "succeeded" | "failed" | "cancelled", error?: unknown) => void;
}

const EXCLUDED_AT_ROOT = [".dev", "node_modules", ".git"];

/**
 * One project a model is built for: where it is, the CLI focused on it, its decoded manifest, and the project model
 * Elide exported for it. A project without one (no JVM work) imports no modules.
 */
interface ProjectSpec {
  name: string;
  root: string;
  cli: ElideCli;
  manifest: Manifest;
  sync?: SyncModel;
}

/** What a project needs built before every entry its model's classpaths name exists. */
interface AndroidPreparation {
  /** `android-libraries`: a classpath names a published Android library that is not unpacked yet. */
  libraries: boolean;
  /** The `R` targets of the project's Android artifacts whose identifiers were never generated, or not recorded. */
  rTasks: string[];
}

/** Why each step of a project's {@link AndroidPreparation} failed; absent when it did not. */
interface PreparationFailures {
  libraries?: unknown;
  r?: unknown;
}

/** What the models of one workspace share while they are built. */
interface BuildContext {
  opts: BuildModelOptions;
  run: RunOptions;
  elideVersion: string;
  libraries: LibraryRegistry;
  artifacts: ArtifactIndex;
  previewTasks?: BuildTaskInfo[];
  /** A path of the project model (real) as the editor spells it: below the folder it opened, not the real one. */
  lexical: (p: string) => string;
  /** `elide build` in the directory of `cli`, never while another build of the workspace runs. */
  build: (cli: ElideCli, targets: readonly string[], run: RunOptions) => Promise<void>;
}

/** The source sets of a model the editor imports as modules: JVM ones of a known kind. */
function jvmModules(model: SyncModel): SyncModule[] {
  return model.modules.filter((m) => m.platform === "jvm" && m.type !== "other");
}

/**
 * The manifest of a synced project with the source sets its model resolved, so that what reads `sources` (the source
 * sets an artifact packages) sees conventions applied rather than only what the manifest declares.
 */
function syncedManifest(model: SyncModel): Manifest {
  const sources: Record<string, SourceSet> = {};
  for (const m of model.modules) {
    if (m.platform !== "jvm") continue;
    sources[m.sourceSet] = {
      type: m.type,
      platform: m.platform,
      paths: [...m.paths],
      dependsOn: [...m.dependsOn],
      resources: Object.fromEntries(m.resources.map((r) => [r, r])),
    };
  }
  return { ...model.manifest, sources };
}

/** A project of the workspace that has no project model: only its manifest is known. */
async function manifestOnlySpec(cli: ElideCli, root: string, run: RunOptions): Promise<ProjectSpec> {
  const projectCli = new ElideCli(cli.dist, root, cli.flags);
  const manifest = await projectCli.manifest(run);
  return { name: projectName(manifest, root), root, cli: projectCli, manifest };
}

/**
 * The projects the read models describe, root first, with the function spelling model paths the way the editor
 * does. The models name real paths; the editor keeps the path it opened the folder with, which may run through a
 * symlink, so each project's real root is rewritten to its editor root.
 */
async function syncedSpecs(
  cli: ElideCli,
  root: string,
  read: SyncedRead,
  elideVersion: string,
  run: RunOptions,
): Promise<{ projects: ProjectSpec[]; lexical: (p: string) => string }> {
  if (read.problem) {
    if (read.problem.kind !== "missing") throw new ProjectModelError(read.problem, root, elideVersion);
    // Elide exports no model for a project without JVM work, so a manifest-only workspace is one where nothing is
    // imported. A project with an Android block or a JAR has JVM work: an empty export there is invalid.
    const manifest = await cli.manifest(run);
    if (manifest.android !== undefined || Object.keys(manifest.jars).length > 0) throw new ProjectModelError(read.problem, root, elideVersion);
    const members = await Promise.all(manifest.workspaceMembers.map((entry) => manifestOnlySpec(cli, normalizePath(path.resolve(root, entry)), run)));
    return { projects: [{ name: projectName(manifest, root), root, cli, manifest }, ...members], lexical: normalizePath };
  }
  const { synced } = read;
  const rootReal = normalizePath(synced.root.root);
  const pairs = [
    { real: rootReal, lexical: root },
    ...synced.members.map((member) => {
      const real = normalizePath(member.root);
      return { real, lexical: isPathUnder(real, rootReal) ? root + real.slice(rootReal.length) : real };
    }),
  ].sort((a, b) => b.real.length - a.real.length);
  const lexical = (p: string): string => {
    const normalized = normalizePath(p);
    const pair = pairs.find(({ real }) => isPathUnder(normalized, real));
    return pair ? pair.lexical + normalized.slice(pair.real.length) : normalized;
  };
  const members = await Promise.all(synced.members.map(async (member): Promise<ProjectSpec> => {
    const memberRoot = lexical(member.root);
    if (!member.model) return manifestOnlySpec(cli, memberRoot, run);
    return {
      name: member.model.name,
      root: memberRoot,
      cli: new ElideCli(cli.dist, memberRoot, cli.flags),
      manifest: syncedManifest(member.model),
      sync: member.model,
    };
  }));
  const rootSpec: ProjectSpec = { name: synced.root.name, root, cli, manifest: syncedManifest(synced.root), sync: synced.root };
  return { projects: [rootSpec, ...members], lexical };
}

/**
 * Resolve the models of the Elide project the CLI points at and of the workspace members it declares: the project
 * first, then the members in declaration order. A standalone project is a workspace of one.
 *
 * Repair an unusable cache with one resolved export at the root. Android builds can change classpath entries,
 * so export again after preparing them. The projects then resolve generated sources and JDKs concurrently.
 */
export async function buildProjectModels(cli: ElideCli, opts: BuildModelOptions = {}): Promise<ProjectModel[]> {
  const root = normalizePath(path.resolve(cli.projectRoot));
  const failure = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, failure.signal]) : failure.signal;
  const run: RunOptions = { onLine: opts.onLine, onCommand: opts.onCommand, signal };
  const fileExists = opts.exists ?? existsSync;

  opts.onProgress?.("Querying Elide version");
  const elideVersion = await cli.version(run);

  opts.onProgress?.("Reading the project model");
  let read = opts.forceExport ? undefined : await readSyncedProjects(root, elideVersion, cli.flags);
  const synced = read?.synced;
  const members = synced
    ? synced.members.map((member) => path.relative(synced.root.root, member.root))
    : (await cli.manifest(run)).workspaceMembers;
  const installs = await installDependencies(
    [root, ...members.map((member) => normalizePath(path.resolve(root, member)))]
      .map((directory) => ({ root: directory, cli: directory === root ? cli : new ElideCli(cli.dist, directory, cli.flags) })),
    { elideVersion, with: opts.installWith },
    run,
    (project) => opts.onProgress?.(project.root === root ? "Installing dependencies" : `Installing the npm and PyPI packages of ${path.relative(root, project.root)}`),
  );
  // An install can change what the model was resolved from.
  if (installs.installed && synced) read = await readSyncedProjects(root, elideVersion, cli.flags);
  if (!read || read.problem) {
    opts.onProgress?.("Exporting the resolved project model");
    read = await exportSyncedProjects(cli, elideVersion, run);
  }
  const { projects, lexical } = await syncedSpecs(cli, root, read, elideVersion, run);

  let previewTasks: BuildTaskInfo[] | undefined;
  if (projects.some((p) => p.manifest.android)) {
    opts.onProgress?.("Listing build tasks");
    previewTasks = await cli.listTasks(run);
  }

  let builds: Promise<unknown> = Promise.resolve();
  const ctx: BuildContext = {
    opts,
    run,
    elideVersion,
    // Members resolve into the root's repository, so the layout library names are read against is the root's.
    libraries: new LibraryRegistry(
      normalizePath(path.resolve(root, projects[0]!.manifest.dependencies.localRepository ?? DEFAULT_LIBRARIES_ROOT)),
      opts.exists,
    ),
    artifacts: new ArtifactIndex(projects),
    ...(previewTasks ? { previewTasks } : {}),
    lexical,
    build: (projectCli, targets, buildRun) => {
      const turn = builds.then(() => projectCli.build(targets, buildRun));
      builds = turn.catch(() => undefined);
      return turn;
    },
  };

  // A published `.aar` reaches a classpath as the `classes.jar` of the directory `android-libraries` explodes it
  // into, and the Android framework and `R` reach the compile classpath as provided entries; `R` only once the target
  // compiling it has run, since the classpath is read from its recorded output. An export does not build those
  // trees, so they are built once for the whole workspace before any project is read, and the models written again.
  const needs = new Map<ProjectSpec, AndroidPreparation>();
  for (const project of projects) {
    if (!project.sync || !project.manifest.android) continue;
    const modules = jvmModules(project.sync);
    const libraries = modules
      .flatMap((m) => [...m.classpath.compile, ...m.classpath.runtime])
      .some((entry) => explodedAndroidLibrary(entry) !== undefined && !fileExists(entry));
    const listed = new Set(modules.flatMap((m) => m.classpath.compile).map(androidRClassesArtifact));
    const rTasks = Object.keys(project.manifest.androidTargets)
      .filter((artifact) => !listed.has(artifact) || !fileExists(androidRClasses(project.root, artifact)))
      .map(androidRTask);
    if (libraries || rTasks.length > 0) needs.set(project, { libraries, rTasks });
  }
  let failures = new Map<ProjectSpec, PreparationFailures>();
  if (needs.size > 0) {
    const libraries = [...needs.values()].some((need) => need.libraries);
    const r = [...needs.values()].some((need) => need.rTasks.length > 0);
    opts.onProgress?.(libraries && r
      ? "Unpacking Android libraries and generating resource identifiers"
      : libraries ? "Unpacking Android libraries" : "Generating Android resource identifiers");
    failures = await prepareProjects(cli, projects, needs, ctx);
    opts.onProgress?.("Refreshing the project model");
    const refreshed = await exportSyncedProjects(cli, elideVersion, run);
    if (refreshed.problem) throw new ProjectModelError(refreshed.problem, root, elideVersion);
    const models = new Map([refreshed.synced.root, ...refreshed.synced.members.flatMap((m) => (m.model ? [m.model] : []))]
      .map((model) => [normalizePath(model.root), model]));
    for (const project of projects) {
      if (!project.sync) continue;
      const model = models.get(normalizePath(project.sync.root));
      if (!model) throw new ProjectModelError({ kind: "missing", file: syncModelFile(root, cli.flags) }, root, elideVersion);
      project.sync = model;
      project.manifest = syncedManifest(model);
    }
  }

  opts.onProgress?.(projects.length === 1 ? "Resolving the project" : `Resolving ${projects.length} projects`);
  const answers = await Promise.all(projects.map(async (project) => {
    const progress = opts.onProject?.(project.name);
    try {
      const result = await queryProject(project, ctx, progress);
      progress?.end?.("succeeded");
      return result;
    } catch (e) {
      // Already aborted: by the user, or by another project's failure, which is the one to report.
      progress?.end?.(signal.aborted ? "cancelled" : "failed", e);
      failure.abort(e);
      throw e;
    }
  }));
  // In declaration order, whichever project's answers came first: libraries are named as they are first met.
  const resolved = projects.map((project, i) => {
    const warnings = answers[i]!.warnings;
    const failed = failures.get(project);
    if (failed?.libraries !== undefined) {
      warnings.push(
        `Could not unpack the project's published Android libraries (elide build ${ANDROID_LIBRARIES_TASK}): ${failed.libraries instanceof Error ? failed.libraries.message : String(failed.libraries)}. Their classes resolve once the project is built.`,
      );
    }
    if (failed?.r !== undefined) {
      warnings.push(
        `Could not generate the project's Android resource identifiers (elide build ${needs.get(project)!.rTasks.join(" ")}): ${failed.r instanceof Error ? failed.r.message : String(failed.r)}. \`R\` resolves once the project is built.`,
      );
    }
    return assembleProject(project, answers[i]!, ctx);
  });

  if (projects.length > 1) {
    resolved[0]!.model.members = projects.slice(1).map((p) => p.root);
    for (const r of resolved.slice(1)) r.model.workspaceRoot = root;
  }
  wireModuleDependencies(resolved);
  await installs.record();
  return resolved.map((r) => r.model);
}

/**
 * Build what the projects of a workspace need before their classpaths exist, as one `elide build` at the root when the root's task
 * listing names every target. A target that fails fails that build, so it is built again one project and one step at
 * a time: the rest still build, and each failure is the project's own.
 */
async function prepareProjects(
  cli: ElideCli,
  projects: readonly ProjectSpec[],
  needs: ReadonlyMap<ProjectSpec, AndroidPreparation>,
  ctx: BuildContext,
): Promise<Map<ProjectSpec, PreparationFailures>> {
  const failures = new Map<ProjectSpec, PreparationFailures>();
  const wanted = projects
    .filter((project) => needs.has(project))
    .map((project): [ProjectSpec, AndroidPreparation] => [project, needs.get(project)!]);
  if (wanted.length === 0) return failures;
  const aborted = (e: unknown) => {
    if (ctx.run.signal?.aborted) throw e;
    return e;
  };
  const qualified = wanted.flatMap(([project, need]) => {
    const tasks = buildTasksOf(ctx.previewTasks ?? [], project.name);
    return [...(need.libraries ? [ANDROID_LIBRARIES_TASK] : []), ...need.rTasks]
      .map((target) => tasks.find((task) => unqualifiedTaskName(task) === target)?.name);
  });
  if (qualified.every((target) => target !== undefined)) {
    try {
      await ctx.build(cli, qualified, ctx.run);
      return failures;
    } catch (e) {
      aborted(e);
    }
  }
  for (const [project, need] of wanted) {
    const failed: PreparationFailures = {};
    if (need.libraries) await ctx.build(project.cli, [ANDROID_LIBRARIES_TASK], ctx.run).catch((e: unknown) => (failed.libraries = aborted(e)));
    if (need.rTasks.length > 0) await ctx.build(project.cli, need.rTasks, ctx.run).catch((e: unknown) => (failed.r = aborted(e)));
    failures.set(project, failed);
  }
  return failures;
}

/** A project's model, with the model entry behind each of its modules. */
interface ResolvedProject {
  spec: ProjectSpec;
  model: ProjectModel;
  modules: { sync: SyncModule; module: ModuleModel }[];
}

/** What only the machine can say about one project: the JDK it builds with. */
interface ProjectAnswers {
  jdk: Jdk | undefined;
  warnings: string[];
}

/**
 * What about `project` takes a process: generating annotation-processor sources, and finding its JDK. A project
 * importing no module needs neither.
 */
async function queryProject(project: ProjectSpec, ctx: BuildContext, progress?: ProjectProgress): Promise<ProjectAnswers> {
  const { cli, manifest, name } = project;
  const { opts } = ctx;
  const run: RunOptions = progress?.onCommand ? { ...ctx.run, onCommand: progress.onCommand } : ctx.run;
  const step = progress ? progress.onProgress : opts.onProgress;
  const warnings: string[] = [];
  const sets = project.sync ? jvmModules(project.sync).map((m) => m.sourceSet) : [];
  if (sets.length === 0) return { jdk: undefined, warnings };

  if (manifest.hasAnnotationProcessors || manifest.android?.hilt) {
    step?.(`Generating annotation processor sources: ${name}`);
    try {
      // Empty source sets have no compile task; requesting one prevents every target in the build from running.
      const wanted = new Set(sets.map((setName) => `compile-java-${setName}`));
      const targets = buildTasksOf(await cli.listTasks(run), name)
        .filter((task) => wanted.has(unqualifiedTaskName(task)))
        .map((task) => task.name);
      if (targets.length > 0) await ctx.build(cli, targets, run);
    } catch (e) {
      if (run.signal?.aborted) throw e;
      warnings.push(`Could not generate annotation processor sources: ${e instanceof Error ? e.message : String(e)}. Build the project and sync again to resolve generated Dagger/Hilt declarations.`);
    }
  }

  step?.(`Resolving JDK: ${name}`);
  // The toolchain's JDK, when it reports a runnable one; a CLI that cannot say is no reason to fail the sync.
  const toolchain = opts.jdk?.override ? undefined : await cli.toolchainJdk(run).catch((e: unknown) => {
    if (run.signal?.aborted) throw e;
    return undefined;
  });
  const jdk = await resolveJdk(manifest, cli.dist, { ...opts.jdk, ...(toolchain?.runnable ? { toolchain: toolchain.home } : {}) });
  return { jdk, warnings };
}

/** The model of `project` from its project model; libraries are named in the registry as they are met. */
function assembleProject(project: ProjectSpec, answers: ProjectAnswers, ctx: BuildContext): ResolvedProject {
  const { root, manifest, name, sync } = project;
  const { opts } = ctx;
  const { jdk, warnings } = answers;
  const fileExists = opts.exists ?? existsSync;
  if (!sync) {
    warnings.push(`This project has no JVM model. No modules are imported.`);
  }

  // `res/` and `assets/` are the artifact's, not a source set's: the manifest declares them per Android artifact,
  // so each one contributes its directories to the source sets it packages, as resource roots of those modules.
  const androidContent = new Map<string, string[]>();
  for (const target of Object.values(manifest.androidTargets)) {
    const dirs = androidContentDirs(root, target, opts.exists);
    if (dirs.length === 0) continue;
    for (const setName of packagedSourceSets(manifest, target)) {
      androidContent.set(setName, [...(androidContent.get(setName) ?? []), ...dirs]);
    }
  }

  const syncModules = sync ? jvmModules(sync) : [];
  const modules: { sync: SyncModule; module: ModuleModel }[] = [];
  const used = new Set<string>();
  for (const m of syncModules) {
    const kind = m.type as Exclude<SourceSetType, "other">;
    const names: string[] = [];
    for (const entry of m.classpath.compile) {
      // `R` sits under the artifact's stage directory, which would otherwise read as a build output.
      if (androidRClassesArtifact(entry) === undefined) {
        // A workspace build output stands for the sibling modules the model names as module dependencies.
        if (ctx.artifacts.resolve(entry)) continue;
        // An entry below some project's `.dev/artifacts` is a build output, not a library: one of a project this
        // model does not cover, which happens when a member of a workspace is resolved without its root. The jar
        // may not even exist, and the sources behind it are what an editor would need.
        const foreign = artifactProjectRoot(entry);
        if (foreign !== undefined) {
          const warning = `Classpath names an artifact built by ${foreign}, which is not part of this project's workspace; its sources cannot be resolved.`;
          if (!warnings.includes(warning)) warnings.push(warning);
          continue;
        }
      }
      const libName = ctx.libraries.nameFor(entry);
      if (!names.includes(libName)) names.push(libName);
      used.add(libName);
    }

    const sourceKind: SourceRootKind = kind === "test" ? "test" : "source";
    const resourceKind: SourceRootKind = kind === "test" ? "test-resource" : "resource";
    const contentRoots: ContentRootModel[] = [];
    for (const [crPath, folders] of groupContentRoots(root, m.sourceRoots.map(ctx.lexical))) {
      contentRoots.push({
        path: crPath,
        sourceRoots: folders.map((f) => ({ path: f, kind: sourceKind })),
        excludedPatterns: crPath === root ? [...EXCLUDED_AT_ROOT] : [],
      });
    }
    // Processor outputs are source roots, but kapt stubs are not: importing stubs duplicates user declarations. javac
    // writes the first under `compile-java-<set>`'s tree, kapt the second under `compile-kotlin-<set>`'s.
    for (const [generator, compiler] of [["java", "java"], ["kapt", "kotlin"]] as const) {
      const generated = normalizePath(path.join(outputRoot(root, `compile-${compiler}-${m.sourceSet}`), "jvm", "generated-sources", m.sourceSet, generator));
      if (fileExists(generated)) contentRoots.push({
        path: generated,
        sourceRoots: [{ path: generated, kind: sourceKind }],
        excludedPatterns: [],
      });
    }
    const resourceFolders = [...m.resourceRoots.map(ctx.lexical), ...(androidContent.get(m.sourceSet) ?? [])];
    for (const [resRoot, folders] of groupContentRoots(root, resourceFolders)) {
      // resources may live outside every source content root, in which case they get one of their own
      let owner: ContentRootModel | undefined;
      for (const cr of contentRoots) {
        if (isPathUnder(resRoot, cr.path) && (owner === undefined || cr.path.length > owner.path.length)) owner = cr;
      }
      if (!owner) {
        owner = { path: resRoot, sourceRoots: [], excludedPatterns: resRoot === root ? [...EXCLUDED_AT_ROOT] : [] };
        contentRoots.push(owner);
      }
      for (const f of folders) owner.sourceRoots.push({ path: f, kind: resourceKind });
    }

    modules.push({
      sync: m,
      module: {
        name: m.name,
        sourceSet: m.sourceSet,
        sourcePaths: [...m.paths],
        kind,
        contentRoots,
        libraries: names.map((n) => ({ name: n, scope: kind === "test" ? "test" : "compile" })),
        moduleDeps: [],
        ...(ctx.previewTasks ? {
          compilationTargets: buildTasksOf(ctx.previewTasks, name)
            .filter((task) => ["java", "kotlin"].some((language) => unqualifiedTaskName(task) === `compile-${language}-${m.sourceSet}`))
            .map((task) => task.name),
          // Preview builds run production code: a test set's runtime classpath is never asked for.
          runtimeClassPath: kind === "test" ? [] : m.classpath.runtime.filter((entry) => !ctx.artifacts.resolve(entry)),
          runtimeModuleDeps: [],
        } : {}),
      },
    });
  }

  splitSharedContentRoots(modules.map((m) => m.module));

  const libraries = ctx.libraries.models(used);
  // Only a project compiling Kotlin needs the Kotlin standard library; a Java one never has it.
  if (syncModules.some((m) => m.languages.includes("kotlin")) && !libraries.some((l) => /kotlin-stdlib/.test(l.classes))) {
    warnings.push("Compile classpath contains no kotlin-stdlib jar; Kotlin symbol resolution may be incomplete.");
  }

  const ko = manifest.kotlin?.compilerOptions;
  const lang = ko?.languageVersion ?? manifest.kotlin?.languageLevel;
  const api = ko?.apiVersion ?? manifest.kotlin?.apiLevel;
  const target = manifest.jvm?.target;
  const kotlin: ProjectModel["kotlin"] = {
    languageVersion: lang?.kind === "version" ? lang.value : undefined,
    apiVersion: api?.kind === "version" ? api.value : undefined,
    ...(manifest.kotlin?.compose ? { compose: true } : {}),
    freeCompilerArgs: ko?.freeCompilerArgs ?? [],
    jvmTarget: target?.kind === "version" ? (target.major === 8 ? "1.8" : String(target.major)) : undefined,
  };

  const entrypoints: Entrypoint[] = manifest.entrypoint.map((value) => ({ kind: "generic", value }));
  if (entrypoints.length === 0 && manifest.jvm?.main) entrypoints.push({ kind: "jvmMain", value: manifest.jvm.main });
  for (const script of Object.keys(manifest.scripts)) entrypoints.push({ kind: "script", value: script });

  if (!jdk && modules.length > 0) warnings.push("No JDK found for symbol resolution; set `elide.jdk.home` or `JAVA_HOME`.");
  let android: AndroidProjectModel | undefined;
  if (manifest.android) {
    const settings = manifest.android;
    const sdkRoot = androidSdkRoot({ declared: settings.sdk, projectRoot: root });
    if (!sdkRoot) {
      warnings.push(
        "No Android SDK found; set `android.sdk` in elide.pkl, or `ANDROID_HOME`. Build targets still run and report what is missing.",
      );
    }
    android = {
      compileSdk: settings.compileSdk,
      minSdk: settings.minSdk ?? settings.compileSdk,
      ...(sdkRoot ? { sdkRoot } : {}),
      // The build names the AVD after the manifest's declared name, not the directory's: a project that declares
      // neither a name nor an AVD boots `elide-android`, and a row offering to boot something else would lie.
      avd: settings.device.avd ?? manifest.name ?? DEFAULT_AVD_NAME,
      targets: Object.entries(manifest.androidTargets).map(([key, declared]) => ({
        name: key,
        kind: declared.kind,
        output: androidArtifactFile(root, key, declared.kind, declared.name),
        manifestFile: normalizePath(path.resolve(root, declared.manifestFile)),
        sourceSets: packagedSourceSets(manifest, declared),
        ...(declared.minify ? { mapping: androidMappingFile(root, key, declared.name) } : {}),
        ...(declared.features ? { features: declared.features } : {}),
        ...(declared.base ? { base: declared.base } : {}),
        ...(declared.delivery ? { delivery: declared.delivery } : {}),
        ...(declared.featureDependencies ? { featureDependencies: declared.featureDependencies } : {}),
        ...(declared.kind === "apk" ? { device: apkDeviceTargets(buildTasksOf(ctx.previewTasks ?? [], name), key, declared.instrumentation, path.resolve(root, declared.manifestFile)) } : {}),
      })),
    };
  }

  return {
    spec: project,
    model: {
      root,
      name,
      ...(manifest.description !== undefined ? { description: manifest.description } : {}),
      elideVersion: ctx.elideVersion,
      jdk,
      kotlin,
      modules: modules.map((m) => m.module),
      libraries,
      entrypoints,
      warnings,
      members: [],
      inputs: (sync?.inputs ?? []).map((input) => ctx.lexical(input.path)),
      ...(manifest.typesDisabled ? { typesDisabled: true } : {}),
      ...(android ? { android } : {}),
    },
    modules,
  };
}

/**
 * Device targets of an APK, from the targets Elide lists and what its source manifest declares: an `<instrumentation>`
 * element makes it a test APK as Pkl `instrumentation` does, and `android:debuggable="false"` withdraws Debug.
 */
function apkDeviceTargets(tasks: readonly BuildTaskInfo[], artifact: string, instrumentation: boolean | undefined, manifestFile: string): AndroidDeviceTargets {
  const facts = readAndroidManifest(manifestFile);
  return androidDeviceTargets(tasks, artifact, {
    instrumentation: instrumentation === true || facts?.instrumentation !== undefined,
    ...(facts?.debuggable !== undefined ? { debuggable: facts.debuggable } : {}),
  });
}

/**
 * Relate the modules of a workspace as the project models do, once every project is assembled.
 *
 * A model names the modules each module compiles against directly: its own `dependsOn` and the production sets of
 * the siblings it declares. A sibling's module is exported, as the sibling's JAR carries what it compiles against,
 * so a module also sees every module reachable from its dependencies through exported edges, at the scope of the
 * edge it reached them through. A test module also gets the libraries of the own modules it tests, which its
 * classpath leaves out.
 */
function wireModuleDependencies(projects: readonly ResolvedProject[]): void {
  const byRoot = new Map(projects.flatMap((p) => (p.spec.sync ? [[normalizePath(p.spec.sync.root), p] as const] : [])));
  const key = (project: string, module: string) => `${project}\0${module}`;
  const modules = new Map(projects.flatMap((p) => p.modules.map(({ module }) => [key(p.model.root, module.name), module] as const)));

  for (const project of projects) {
    for (const { sync, module } of project.modules) {
      for (const dependency of sync.moduleDependencies) {
        const target = byRoot.get(normalizePath(dependency.project));
        if (!target) {
          const warning = `Project model names a module of ${dependency.project}, which is not part of this workspace.`;
          if (!project.model.warnings.includes(warning)) project.model.warnings.push(warning);
          continue;
        }
        // A set the editor does not import (another platform, or of no known kind) has no module to depend on.
        const targetModule = target.modules.find((m) => m.sync.sourceSet === dependency.sourceSet)?.module;
        if (!targetModule || targetModule === module) continue;
        if (module.moduleDeps.some((d) => d.project === target.model.root && d.module === targetModule.name)) continue;
        module.moduleDeps.push({ project: target.model.root, module: targetModule.name, scope: dependency.scope, exported: target !== project });
        if (module.kind === "test" && target === project && targetModule.kind !== "test") {
          for (const library of targetModule.libraries) {
            if (!module.libraries.some((l) => l.name === library.name)) module.libraries.push({ name: library.name, scope: "compile" });
          }
        }
      }
    }
  }

  const direct = new Map([...modules].map(([k, module]) => [k, [...module.moduleDeps]]));
  for (const [self, module] of modules) {
    for (const edge of direct.get(self) ?? []) {
      const visited = new Set([key(edge.project, edge.module)]);
      const pending = [edge];
      for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
        for (const next of direct.get(key(current.project, current.module)) ?? []) {
          const nextKey = key(next.project, next.module);
          if (!next.exported || visited.has(nextKey)) continue;
          visited.add(nextKey);
          pending.push(next);
          if (nextKey === self || module.moduleDeps.some((d) => key(d.project, d.module) === nextKey)) continue;
          module.moduleDeps.push({ project: next.project, module: next.module, scope: edge.scope, exported: true });
        }
      }
    }
  }

  for (const module of modules.values()) {
    if (module.runtimeModuleDeps) module.runtimeModuleDeps = module.moduleDeps.filter((d) => modules.get(key(d.project, d.module))?.kind !== "test");
  }
}

/**
 * The libraries of every project of a workspace, named once: two projects resolving the same JAR name the same
 * library, and two different JARs never share a name.
 *
 * A coordinate is the identity when the entry's path carries one. A published `.aar` is exploded into the build
 * directory of each project that consumes it, so one archive reaches a workspace as several paths; naming them
 * apart would list the same dependency twice and give the language server two copies of it.
 */
class LibraryRegistry {
  private readonly byPath = new Map<string, LibraryModel>();
  private readonly byName = new Map<string, LibraryModel>();
  private readonly byCoordinate = new Map<string, LibraryModel>();

  constructor(
    /** Maven repository the entries resolve from, absolute: where the sources of an exploded `.aar` are. */
    private readonly librariesRoot: string,
    private readonly exists?: (p: string) => boolean,
  ) {}

  /** Name of the library for the classpath entry at the absolute path `entry`, registering it on first sight. */
  nameFor(entry: string): string {
    const abs = normalizePath(path.resolve(entry));
    const existing = this.byPath.get(abs);
    if (existing) return existing.name;
    const lib = libraryFor(abs, this.librariesRoot, this.exists);
    const sameCoordinate = lib.coordinate !== undefined ? this.byCoordinate.get(lib.coordinate) : undefined;
    if (sameCoordinate) {
      this.byPath.set(abs, sameCoordinate);
      return sameCoordinate.name;
    }
    let candidate = lib.name;
    for (let i = 2; this.byName.has(candidate); i++) candidate = `${lib.name} (${i})`;
    lib.name = candidate;
    this.byPath.set(abs, lib);
    this.byName.set(candidate, lib);
    if (lib.coordinate !== undefined) this.byCoordinate.set(lib.coordinate, lib);
    return candidate;
  }

  /** The libraries named `names`, in registration order. */
  models(names: ReadonlySet<string>): LibraryModel[] {
    return [...this.byName.values()].filter((lib) => names.has(lib.name));
  }
}

/**
 * A directory can be the content root of only one module. When the parent-directory grouping gives two modules the
 * same content root (e.g. `src/main/**` and `src/test/**` both grouping under `src`), each such module instead gets
 * one content root per source folder, with folders nested under another of the module's folders kept inside it.
 */
export function splitSharedContentRoots(modules: ModuleModel[]): void {
  const owners = new Map<string, number>();
  for (const m of modules) for (const cr of m.contentRoots) owners.set(cr.path, (owners.get(cr.path) ?? 0) + 1);
  for (const m of modules) {
    const shared = m.contentRoots.filter((cr) => (owners.get(cr.path) ?? 0) > 1);
    if (shared.length === 0) continue;
    const kept = m.contentRoots.filter((cr) => (owners.get(cr.path) ?? 0) <= 1);
    for (const cr of shared) {
      const folders = [...new Set(cr.sourceRoots.map((sr) => sr.path))];
      const outer = folders.filter((f) => !folders.some((o) => o !== f && isPathUnder(f, o)));
      for (const root of outer) {
        kept.push({
          path: root,
          sourceRoots: cr.sourceRoots.filter((sr) => isPathUnder(sr.path, root)),
          excludedPatterns: [],
        });
      }
    }
    m.contentRoots = kept;
  }
}
