import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { explodedAndroidLibrary } from "./android.js";
import { OUTPUT_DIR, type ElideCli, type RunOptions } from "./elide.js";
import { decodeManifestValue, isObject, type Manifest, type SourceSetPlatform, type SourceSetType } from "./manifest.js";
import { normalizePath } from "./sourceRoots.js";
import { artifactProjectRoot, realpathOrSelf } from "./workspace.js";

/**
 * The bundle `elide project export --resolved` returns: the project resolved once by
 * Elide, which the extension imports instead of deriving source sets, classpaths and module edges itself. The
 * contract is the runtime's `docs/project-sync.md`.
 */

export const PROJECT_SYNC_FORMAT = "elide.project.sync";
export const PROJECT_SYNC_VERSION = 1;

/** One manifest file the model was resolved from, with the SHA-256 of its bytes (lowercase hex). */
export interface SyncInput {
  path: string;
  sha256: string;
}

/** A module a module compiles against: `sourceSet` of the project rooted at `project`. */
export interface SyncModuleDependency {
  project: string;
  sourceSet: string;
  scope: "compile" | "test";
}

/** One source set of a project, as the model describes it; every path in it is absolute and real. */
export interface SyncModule {
  name: string;
  sourceSet: string;
  type: SourceSetType;
  test: boolean;
  platform: SourceSetPlatform;
  languages: string[];
  paths: string[];
  resources: string[];
  sourceRoots: string[];
  resourceRoots: string[];
  dependsOn: string[];
  moduleDependencies: SyncModuleDependency[];
  classpath: { compile: string[]; runtime: string[] };
}

/** A decoded project model; `manifest` is the decoded `elide project export` document it carries. */
export interface SyncModel {
  elide: string;
  name: string;
  root: string;
  workspace?: { root: string; member?: string };
  members?: string[];
  inputs: SyncInput[];
  manifest: Manifest;
  modules: SyncModule[];
}

/** Why a project has no model the extension can use. */
export type SyncModelProblem =
  | { kind: "missing"; file: string }
  | { kind: "unreadable"; file: string; detail: string }
  | { kind: "unsupported"; file: string; format: string; version: string }
  | { kind: "foreign"; file: string; root: string }
  | { kind: "stale"; file: string; changed: string[]; missing: string[] }
  | { kind: "version"; file: string; wrote: string; current: string };

/** The model of a project and of the members it declares; a member without a model has none. */
export interface SyncedProjects {
  root: SyncModel;
  members: { root: string; model?: SyncModel }[];
}

export type SyncedRead = { synced: SyncedProjects; problem?: undefined } | { synced?: undefined; problem: SyncModelProblem };

/** Editor-owned cache. Build flags affect the manifest but are not among the bundle's hashed inputs. */
export function syncModelFile(projectRoot: string, flags: readonly string[] = []): string {
  const suffix = flags.length ? `-${createHash("sha256").update(JSON.stringify(flags)).digest("hex")}` : "";
  return path.join(projectRoot, OUTPUT_DIR, "vscode", `projects${suffix}.json`);
}

/** One sentence saying why the model cannot be used. */
export function describeSyncProblem(problem: SyncModelProblem): string {
  const { file } = problem;
  switch (problem.kind) {
    case "missing":
      return `Elide exported no project model (${file}).`;
    case "unreadable":
      return `The project model ${file} cannot be read: ${problem.detail}.`;
    case "unsupported":
      return `The project model ${file} is ${problem.format} version ${problem.version}; this extension reads ${PROJECT_SYNC_FORMAT} version ${PROJECT_SYNC_VERSION}.`;
    case "foreign":
      return `The project model ${file} describes another checkout (${problem.root}).`;
    case "stale": {
      const reasons = [...problem.changed.map((p) => `${p} changed`), ...problem.missing.map((p) => `${p} is missing`)];
      return `The project model ${file} is out of date: ${reasons.slice(0, 5).join("; ")}.`;
    }
    case "version":
      return `The project model ${file} was written by Elide ${problem.wrote}; Elide ${problem.current} is in use.`;
  }
}

/** The resolved export returned no project model the extension can use; `problem` says why. */
export class ProjectModelError extends Error {
  constructor(
    readonly problem: SyncModelProblem,
    readonly projectRoot: string,
    readonly elideVersion: string,
  ) {
    super(`${describeSyncProblem(problem)} Sync again in ${projectRoot} with an Elide that supports 'project export --resolved' (found ${elideVersion}).`);
    this.name = "ProjectModelError";
  }
}

/** A field of the document that is missing or of the wrong type, named by its JSON path. */
class InvalidField extends Error {}

const SOURCE_SET_TYPES: readonly SourceSetType[] = ["source", "test", "example", "other"];
const PLATFORMS: readonly SourceSetPlatform[] = ["jvm", "ios", "common"];
const SCOPES: readonly SyncModuleDependency["scope"][] = ["compile", "test"];

function invalid(at: string): never {
  throw new InvalidField(at);
}

function text(v: unknown, at: string): string {
  return typeof v === "string" ? v : invalid(at);
}

function absolute(v: unknown, at: string): string {
  const p = text(v, at);
  return path.isAbsolute(p) ? p : invalid(at);
}

function list<T>(v: unknown, at: string, each: (e: unknown, at: string) => T): T[] {
  return Array.isArray(v) ? v.map((e, i) => each(e, `${at}[${i}]`)) : invalid(at);
}

function object(v: unknown, at: string): Record<string, unknown> {
  return isObject(v) ? v : invalid(at);
}

function oneOf<T extends string>(v: unknown, at: string, values: readonly T[]): T {
  return values.find((value) => value === v) ?? invalid(at);
}

function decodeModule(v: unknown, at: string): SyncModule {
  const m = object(v, at);
  const classpath = object(m.classpath, `${at}.classpath`);
  return {
    name: text(m.name, `${at}.name`),
    sourceSet: text(m.sourceSet, `${at}.sourceSet`),
    type: oneOf(m.type, `${at}.type`, SOURCE_SET_TYPES),
    test: typeof m.test === "boolean" ? m.test : invalid(`${at}.test`),
    platform: oneOf(m.platform, `${at}.platform`, PLATFORMS),
    languages: list(m.languages, `${at}.languages`, text),
    paths: list(m.paths, `${at}.paths`, text),
    resources: list(m.resources, `${at}.resources`, text),
    sourceRoots: list(m.sourceRoots, `${at}.sourceRoots`, absolute),
    resourceRoots: list(m.resourceRoots, `${at}.resourceRoots`, absolute),
    dependsOn: list(m.dependsOn, `${at}.dependsOn`, text),
    moduleDependencies: list(m.moduleDependencies, `${at}.moduleDependencies`, (e, eat) => {
      const dependency = object(e, eat);
      return {
        project: absolute(dependency.project, `${eat}.project`),
        sourceSet: text(dependency.sourceSet, `${eat}.sourceSet`),
        scope: oneOf(dependency.scope, `${eat}.scope`, SCOPES),
      };
    }),
    classpath: {
      compile: list(classpath.compile, `${at}.classpath.compile`, text),
      runtime: list(classpath.runtime, `${at}.classpath.runtime`, text),
    },
  };
}

/** The model of a document whose format and version are already checked; throws {@link InvalidField}. */
function decodeModel(raw: Record<string, unknown>): SyncModel {
  let workspace: SyncModel["workspace"];
  if (raw.workspace !== undefined) {
    const ws = object(raw.workspace, "workspace");
    workspace = {
      root: absolute(ws.root, "workspace.root"),
      ...(ws.member !== undefined ? { member: text(ws.member, "workspace.member") } : {}),
    };
  }
  const elide = text(raw.elide, "elide");
  const name = text(raw.name, "name");
  const root = absolute(raw.root, "root");
  const members = raw.members === undefined ? undefined : list(raw.members, "members", absolute);
  const inputs = list(raw.inputs, "inputs", (e, at) => {
    const input = object(e, at);
    return { path: absolute(input.path, `${at}.path`), sha256: text(input.sha256, `${at}.sha256`) };
  });
  let manifest: Manifest;
  try {
    manifest = decodeManifestValue(raw.manifest);
  } catch {
    return invalid("manifest");
  }
  const modules = list(raw.modules, "modules", decodeModule);
  return { elide, name, root, ...(workspace ? { workspace } : {}), ...(members ? { members } : {}), inputs, manifest, modules };
}

/** Workspace outputs and unpacked Android libraries are built separately, not resolved dependencies. */
async function freshness(model: SyncModel, file: string, elideVersion: string): Promise<SyncModelProblem | undefined> {
  const changed: string[] = [];
  const missing: string[] = [];
  for (const input of model.inputs) {
    let bytes: Buffer;
    try {
      bytes = await readFile(input.path);
    } catch {
      missing.push(input.path);
      continue;
    }
    if (createHash("sha256").update(bytes).digest("hex") !== input.sha256) changed.push(input.path);
  }
  const entries = new Set(model.modules.flatMap((m) => [...m.classpath.compile, ...m.classpath.runtime]));
  for (const entry of entries) {
    if (!existsSync(entry) && artifactProjectRoot(entry) === undefined && explodedAndroidLibrary(entry) === undefined) missing.push(entry);
  }
  if (changed.length > 0 || missing.length > 0) return { kind: "stale", file, changed, missing };

  if (model.elide !== elideVersion) return { kind: "version", file, wrote: model.elide, current: elideVersion };
}

async function decodeBundle(content: string, file: string, projectRoot: string, elideVersion: string): Promise<SyncedRead> {
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch (e) {
    return { problem: { kind: "unreadable", file, detail: e instanceof Error ? e.message : String(e) } };
  }
  if (!isObject(raw)) return { problem: { kind: "unreadable", file, detail: "not a JSON object" } };
  if (raw.format !== PROJECT_SYNC_FORMAT || raw.version !== PROJECT_SYNC_VERSION) {
    return { problem: { kind: "unsupported", file, format: String(raw.format), version: String(raw.version) } };
  }
  if (!Array.isArray(raw.projects)) return { problem: { kind: "unreadable", file, detail: "projects" } };
  const models: SyncModel[] = [];
  for (const [index, project] of raw.projects.entries()) {
    if (!isObject(project)) return { problem: { kind: "unreadable", file, detail: `projects[${index}]` } };
    if (project.format !== PROJECT_SYNC_FORMAT || project.version !== PROJECT_SYNC_VERSION) {
      return { problem: { kind: "unsupported", file, format: String(project.format), version: String(project.version) } };
    }
    try {
      models.push(decodeModel(project));
    } catch (e) {
      if (!(e instanceof InvalidField)) throw e;
      return { problem: { kind: "unreadable", file, detail: `projects[${index}].${e.message}` } };
    }
  }
  const root = models[0];
  if (!root) return { problem: { kind: "missing", file } };
  const rootReal = normalizePath(realpathOrSelf(projectRoot));
  if (normalizePath(root.root) !== rootReal) return { problem: { kind: "foreign", file, root: root.root } };

  // Validate ownership before reading any input or classpath from a copied bundle.
  const declared = new Set(root.workspace?.member === undefined ? root.members : []);
  const members = new Map<string, SyncModel>();
  for (let i = 1; i < models.length; i++) {
    const model = models[i]!;
    if (!declared.has(model.root) || model.workspace?.member === undefined || normalizePath(model.workspace.root) !== rootReal) {
      return { problem: { kind: "foreign", file, root: model.workspace?.root ?? model.root } };
    }
    if (members.has(model.root)) return { problem: { kind: "unreadable", file, detail: `duplicate project ${model.root}` } };
    members.set(model.root, model);
  }
  for (const model of models) {
    const problem = await freshness(model, file, elideVersion);
    if (problem) return { problem };
  }
  return { synced: { root, members: Array.from(declared, (root) => ({ root, model: members.get(root) })) } };
}

export async function readSyncedProjects(projectRoot: string, elideVersion: string, flags?: readonly string[]): Promise<SyncedRead> {
  const file = syncModelFile(projectRoot, flags);
  let content: string;
  try {
    content = await readFile(file, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { problem: { kind: "missing", file } };
    return { problem: { kind: "unreadable", file, detail: e instanceof Error ? e.message : String(e) } };
  }
  return decodeBundle(content, file, projectRoot, elideVersion);
}

/** Publish only validated output, atomically. An empty export has no inputs to validate on a later sync. */
export async function exportSyncedProjects(cli: ElideCli, elideVersion: string, run: RunOptions): Promise<SyncedRead> {
  const file = syncModelFile(cli.projectRoot, cli.flags);
  const content = await cli.resolvedProjects(run);
  const read = await decodeBundle(content, file, cli.projectRoot, elideVersion);
  if (read.problem) {
    if (read.problem.kind === "missing") await rm(file, { force: true });
    return read;
  }
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}`;
  try {
    await writeFile(temp, content, { signal: run.signal });
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
  return read;
}
