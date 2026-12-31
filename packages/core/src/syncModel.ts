import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { explodedAndroidLibrary } from "./android.js";
import { OUTPUT_DIR } from "./elide.js";
import { decodeManifestValue, isObject, type Manifest, type SourceSetPlatform, type SourceSetType } from "./manifest.js";
import { normalizePath } from "./sourceRoots.js";
import { artifactProjectRoot, realpathOrSelf } from "./workspace.js";

/**
 * The project model `elide install` writes to `<project root>/.dev/sync/project.json`: the project resolved once by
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

/** The model file of the project at `projectRoot`, whether or not it exists. */
export function syncModelFile(projectRoot: string): string {
  return path.join(projectRoot, OUTPUT_DIR, "sync", "project.json");
}

/** One sentence saying why the model cannot be used. */
export function describeSyncProblem(problem: SyncModelProblem): string {
  const { file } = problem;
  switch (problem.kind) {
    case "missing":
      return `Elide wrote no project model (${file}).`;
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

/** `elide install` left no project model the extension can use; `problem` says why. */
export class ProjectModelError extends Error {
  constructor(
    readonly problem: SyncModelProblem,
    readonly projectRoot: string,
    readonly elideVersion: string,
  ) {
    super(`${describeSyncProblem(problem)} Run 'elide install' in ${projectRoot} with an Elide that writes the project model (found ${elideVersion}).`);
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

/**
 * The model of the project at `projectRoot`, or the first reason it cannot be used, checked in this order: no model,
 * an unreadable one, another format or version, one copied from another checkout, inputs or classpath entries that
 * changed since it was written, and another Elide than `elideVersion` having written it.
 *
 * A copied model is refused before any other path in it is read: every one of them names the original checkout. A
 * missing workspace build output or exploded Android library is not stale: a build makes it, not an install.
 */
export async function readSyncModel(
  projectRoot: string,
  elideVersion: string,
): Promise<{ model: SyncModel; problem?: undefined } | { model?: undefined; problem: SyncModelProblem }> {
  const file = syncModelFile(projectRoot);
  let content: string;
  try {
    content = await readFile(file, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { problem: { kind: "missing", file } };
    return { problem: { kind: "unreadable", file, detail: e instanceof Error ? e.message : String(e) } };
  }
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
  let model: SyncModel;
  try {
    model = decodeModel(raw);
  } catch (e) {
    if (!(e instanceof InvalidField)) throw e;
    return { problem: { kind: "unreadable", file, detail: e.message } };
  }
  if (normalizePath(realpathOrSelf(model.root)) !== normalizePath(realpathOrSelf(projectRoot))) {
    return { problem: { kind: "foreign", file, root: model.root } };
  }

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
  if (changed.length > 0 || missing.length > 0) return { problem: { kind: "stale", file, changed, missing } };

  if (model.elide !== elideVersion) return { problem: { kind: "version", file, wrote: model.elide, current: elideVersion } };
  return { model };
}

/**
 * The models of the project at `projectRoot` and of the members it declares, or the first reason one of them cannot
 * be used. A member without a model is listed without one: Elide writes none for a project without JVM work. A
 * member opened on its own is read alone.
 */
export async function readSyncedProjects(projectRoot: string, elideVersion: string): Promise<SyncedRead> {
  const read = await readSyncModel(projectRoot, elideVersion);
  if (read.problem) return { problem: read.problem };
  const root = read.model;
  if (root.workspace?.member !== undefined || root.members === undefined) return { synced: { root, members: [] } };
  const rootReal = normalizePath(realpathOrSelf(root.root));
  const members: SyncedProjects["members"] = [];
  for (const member of new Set(root.members)) {
    const memberRead = await readSyncModel(member, elideVersion);
    if (memberRead.problem?.kind === "missing") {
      members.push({ root: member });
      continue;
    }
    if (memberRead.problem) return { problem: memberRead.problem };
    const model = memberRead.model;
    const workspace = model.workspace;
    if (workspace?.member === undefined || normalizePath(realpathOrSelf(workspace.root)) !== rootReal) {
      return { problem: { kind: "foreign", file: syncModelFile(member), root: workspace?.root ?? model.root } };
    }
    members.push({ root: member, model });
  }
  return { synced: { root, members } };
}
