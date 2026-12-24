import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { MANIFEST_NAME, OUTPUT_DIR } from "./elide.js";
import { effectiveType, type AndroidArtifact, type JarArtifact, type Manifest } from "./manifest.js";
import { logicalOutputPath } from "./outputs.js";
import { pklBlock, pklStrings } from "./pkl.js";
import { isPathUnder, normalizePath } from "./sourceRoots.js";

/** Directory under {@link OUTPUT_DIR} that `elide build` writes a project's artifacts to. */
export const ARTIFACTS_DIR = "artifacts";

/** Directory under {@link OUTPUT_DIR} that the Android pipeline stages each artifact's work in. */
export const ANDROID_STAGE_DIR = "android";

/**
 * Directory under {@link ANDROID_STAGE_DIR} holding every published `.aar` the project resolved, exploded under its
 * coordinate (`<group>/<artifact>/<version>/`).
 *
 * It sits beside the per-artifact staging directories without being one: nothing there is a build output of this
 * project, and its `classes.jar` entries are libraries, named by the coordinate they were resolved from.
 */
export const ANDROID_LIBRARIES_DIR = "libraries";

/** Source set Elide packages into a JAR that names none. */
export const DEFAULT_SOURCE_SET = "main";

/** The name Elide knows the project rooted at `root` by: the one its manifest declares, else the directory's own. */
export function projectName(manifest: Manifest, root: string): string {
  return manifest.name ?? path.basename(root);
}

/**
 * The project root whose build wrote `entry`, when that path is an Elide build output — a published artifact under
 * `<root>/.dev/artifacts/…`, or an Android artifact's staged output under `<root>/.dev/android/…`, which is how a
 * sibling consumes an Android library. `undefined` for anything else, an exploded published `.aar` included: that
 * is a dependency the project resolved, not something its build produced. The innermost output directory wins: a
 * workspace root holding a member's checkout has its own `.dev` above the member's. A tree of the output store is
 * read as the `.dev` it stands for.
 */
export function artifactProjectRoot(entry: string): string | undefined {
  const normalized = logicalOutputPath(normalizePath(path.resolve(entry)));
  let deepest = -1;
  for (const dir of [ARTIFACTS_DIR, ANDROID_STAGE_DIR]) {
    const prefix = `/${OUTPUT_DIR}/${dir}/`;
    const at = normalized.lastIndexOf(prefix);
    const exploded = dir === ANDROID_STAGE_DIR && normalized.startsWith(`${prefix}${ANDROID_LIBRARIES_DIR}/`, at);
    if (at > deepest && !exploded) deepest = at;
  }
  return deepest < 0 ? undefined : normalized.slice(0, deepest);
}

/**
 * The members a manifest declares, read from its text: `workspace { members { "model" "cli" } }`.
 *
 * Reading the text answers for a directory no project has been loaded from — the workspace above the folder an
 * editor was pointed at — which the CLI cannot be asked about without loading that project first.
 */
export function parseWorkspaceMembers(text: string): string[] {
  const workspace = pklBlock(text, "workspace");
  if (!workspace) return [];
  const members = pklBlock(text, "members", workspace.start, workspace.end);
  return members ? pklStrings(text, members.start, members.end) : [];
}

/** An Elide workspace declaring a directory as one of its members. */
export interface EnclosingWorkspace {
  /** Root of the workspace: the directory whose manifest declares the member. */
  root: string;
  /** The member entry naming the directory, as the root's manifest spells it. */
  member: string;
}

/**
 * The workspace `dir` is a member of, found by walking up from it until a manifest declares it — `undefined` when
 * none does. Nothing below `dir` is read, and the walk stops at the filesystem root.
 */
export function findEnclosingWorkspace(dir: string, readManifest: (file: string) => string | undefined = readManifestOrNothing): EnclosingWorkspace | undefined {
  const target = normalizePath(path.resolve(dir));
  for (let current = path.dirname(path.resolve(dir)); ; ) {
    const text = readManifest(path.join(current, MANIFEST_NAME));
    const member = text === undefined ? undefined : parseWorkspaceMembers(text).find((m) => normalizePath(path.resolve(current, m)) === target);
    if (member !== undefined) return { root: current, member };
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** A change to a text: what stands between `start` and `end` replaced with `text`. */
export interface TextSplice {
  start: number;
  end: number;
  text: string;
}

/**
 * The change declaring `member` as a workspace member of the manifest `text`, in the block the manifest already has:
 * added to `workspace.members`, or written whole when the manifest declares no workspace, which turns a standalone
 * project into the root of one. `undefined` when the member is already declared.
 *
 * A change rather than the new text, so that it applies to the manifest as it stands when it is applied — an editor
 * buffer holding edits of its own — and touches nothing but the members.
 */
export function workspaceMemberSplice(text: string, member: string): TextSplice | undefined {
  if (parseWorkspaceMembers(text).includes(member)) return undefined;
  const entry = `"${member}"`;
  const workspace = pklBlock(text, "workspace");
  if (!workspace) {
    const separator = text.length === 0 || text.endsWith("\n\n") ? "" : text.endsWith("\n") ? "\n" : "\n\n";
    return { start: text.length, end: text.length, text: `${separator}workspace {\n  members {\n    ${entry}\n  }\n}\n` };
  }
  const members = pklBlock(text, "members", workspace.start, workspace.end);
  if (!members) {
    const indent = indentOfLineAt(text, workspace.start);
    const block = `\n${indent}  members {\n${indent}    ${entry}\n${indent}  }`;
    // Whatever the workspace block already held keeps a line of its own, wherever it stood before.
    if (text.startsWith("\n", workspace.start)) return { start: workspace.start, end: workspace.start, text: block };
    const rest = text.slice(workspace.start);
    return { start: workspace.start, end: workspace.start + rest.length - rest.trimStart().length, text: `${block}\n${indent}  ` };
  }
  const closeIndent = indentBefore(text, members.end);
  // A block written on one line (`members { "a" "b" }`) keeps its shape; one spread over lines gets another row.
  if (closeIndent === undefined) {
    return { start: text.slice(0, members.end).trimEnd().length, end: members.end, text: ` ${entry} ` };
  }
  const body = text.slice(members.start, members.end);
  const entryIndent = /\n([ \t]*)"/.exec(body)?.[1] ?? `${closeIndent}  `;
  const closeLine = text.lastIndexOf("\n", members.end) + 1;
  return { start: closeLine, end: closeLine, text: `${entryIndent}${entry}\n` };
}

/** Indentation of the line holding `offset`. */
function indentOfLineAt(text: string, offset: number): string {
  const start = text.lastIndexOf("\n", offset) + 1;
  return /^[ \t]*/.exec(text.slice(start, offset))?.[0] ?? "";
}

/** Whitespace between `offset` and the start of its line, or `undefined` when something else stands there. */
function indentBefore(text: string, offset: number): string | undefined {
  const start = text.lastIndexOf("\n", offset) + 1;
  const prefix = text.slice(start, offset);
  return /^[ \t]*$/.test(prefix) ? prefix : undefined;
}

function readManifestOrNothing(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** An artifact a project of a workspace builds, as a classpath entry names it. */
export interface ArtifactOutput {
  /** Name of the project writing the artifact. */
  project: string;
  /** Name the artifact is written under; absent when the entry names no artifact directory of its own. */
  name?: string;
  /**
   * Whether the entry named an Android artifact's staged output rather than a published one. The two are keyed
   * differently: a published JAR carries its declared output name, a staged Android artifact its manifest key.
   */
  staged?: boolean;
}

/**
 * Relates classpath entries to the artifacts the projects of a workspace build.
 *
 * The CLI puts a sibling's JAR on a member's classpath as the path that sibling's build writes, spelled relative to
 * the consumer (`<ws>/cli/../parser/.dev/artifacts/jar/parser/parser.jar`). Such an entry is a build output rather
 * than a library — it may not even exist yet — and the IDE can only act on the sources behind it. Both the lexical
 * and the real form of every project root are indexed, because the CLI resolves symlinks on its way (`/tmp` is
 * `/private/tmp` on macOS) while the IDE holds the path the folder was opened with.
 *
 * An Android library reaches a sibling as the `classes.jar` it stages (`…/.dev/android/<artifact>/classes.jar`)
 * rather than as its published `.aar`, so that staging directory is indexed as well. A published `.aar` the project
 * resolved is exploded below the same directory, under {@link ANDROID_LIBRARIES_DIR}, and is a library instead.
 */
export class ArtifactIndex {
  private readonly dirs: { dir: string; project: string; staged: boolean }[];

  constructor(projects: readonly { name: string; root: string }[], realpath: (p: string) => string = realpathOrSelf) {
    this.dirs = projects.flatMap(({ name, root }) => {
      const lexical = normalizePath(path.resolve(root));
      return [...new Set([lexical, normalizePath(realpath(lexical))])].flatMap((r) => [
        { dir: `${r}/${OUTPUT_DIR}/${ARTIFACTS_DIR}`, project: name, staged: false },
        { dir: `${r}/${OUTPUT_DIR}/${ANDROID_STAGE_DIR}`, project: name, staged: true },
      ]);
    });
  }

  /**
   * The artifact `entry` names, or `undefined` when it names a library. Elide publishes an artifact to
   * `<kind>/<name>/` below the project's artifact directory and stages an Android one directly under its own key,
   * which is all either entry carries about it.
   */
  resolve(entry: string): ArtifactOutput | undefined {
    const normalized = logicalOutputPath(normalizePath(path.resolve(entry)));
    const match = this.dirs.find(({ dir }) => isPathUnder(normalized, dir));
    if (!match) return undefined;
    const parts = normalized.slice(match.dir.length + 1).split("/");
    // An exploded published `.aar` is a dependency, not an artifact of the project whose directory holds it.
    if (match.staged && parts[0] === ANDROID_LIBRARIES_DIR) return undefined;
    const name = match.staged ? parts[0] : parts[1];
    return { project: match.project, ...(name ? { name } : {}), ...(match.staged ? { staged: true } : {}) };
  }
}

/**
 * Artifacts of `manifest` a dependency block can consume, keyed as they are declared: a JAR, or an Android library
 * archive, whose classes reach a classpath the same way. An APK is not one — nothing compiles against it.
 */
function consumableArtifacts(manifest: Manifest): Record<string, JarArtifact | AndroidArtifact> {
  const consumable: Record<string, JarArtifact | AndroidArtifact> = { ...manifest.jars };
  for (const [key, target] of Object.entries(manifest.androidTargets)) if (target.kind === "aar") consumable[key] = target;
  return consumable;
}

/**
 * The source sets of `manifest` backing the artifact a `project(…)` reference names, or `[]` when it resolves to
 * none the manifest declares. A reference naming no artifact resolves against a project declaring exactly one
 * consumable artifact, the way the CLI resolves it; one declaring several is a manifest error the CLI reports.
 */
export function referencedSourceSets(manifest: Manifest, artifact: string | undefined): string[] {
  const consumable = consumableArtifacts(manifest);
  const declared = Object.values(consumable);
  const target = artifact === undefined ? (declared.length === 1 ? declared[0] : undefined) : consumable[artifact];
  return target ? packagedSourceSets(manifest, target) : [];
}

/**
 * The source sets of `manifest` backing the artifact a classpath entry named, or `[]` when the manifest declares no
 * such artifact. A JAR is published under its declared `name`, falling back to its key; an Android artifact stages
 * under its key outright. An entry that carries no name resolves the way an unnamed reference does.
 */
export function sourceSetsForArtifactOutput(manifest: Manifest, output: ArtifactOutput | undefined): string[] {
  if (output?.name === undefined) return referencedSourceSets(manifest, undefined);
  if (output.staged) {
    const target = manifest.androidTargets[output.name];
    return target ? packagedSourceSets(manifest, target) : [];
  }
  const jar = Object.entries(manifest.jars).find(([key, j]) => (j.name ?? key) === output.name)?.[1];
  return jar ? packagedSourceSets(manifest, jar) : [];
}

/** Source sets the artifact selects, matching Android's production-set fallback and JAR's main default. */
export function packagedSourceSets(manifest: Manifest, artifact: JarArtifact | AndroidArtifact): string[] {
  const declared = artifact.sources.filter((s) => s in manifest.sources);
  if (declared.length > 0) return declared;
  return "kind" in artifact
    ? Object.entries(manifest.sources).filter(([name, set]) => effectiveType(name, set) !== "test").map(([name]) => name)
    : [DEFAULT_SOURCE_SET];
}

function realpathOrSelf(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}
