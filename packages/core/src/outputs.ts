import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { OUTPUT_DIR } from "./elide.js";

/**
 * Elide 1.7's output store. A tree task writes each execution into `.dev/out/<task-dir>/trees/<tree-id>`, laid out
 * the way `.dev` was before, and names the tree it last used in `latest.tree`; a task writing in place keeps `.dev`.
 * A port of the CLI's own reader (`crates/cli/src/tern/compose/project.rs`, `StorePaths` in Elide).
 */

const SAFE_TASK = /^[A-Za-z0-9._-]{1,96}$/;
const TREE_ID = /^t[0-9a-f]{24}$/;
const STORE_DIR = "out";
const LATEST_TREE = "latest.tree";
const TREES_DIR = "trees";

/** The store directory name of `task`. */
export function taskDirName(task: string): string {
  if (SAFE_TASK.test(task) && task !== "." && task !== "..") return task;
  const mangled = [...task].map((c) => (/[A-Za-z0-9._-]/.test(c) ? c : "_")).slice(0, 64).join("");
  return `${mangled}-${createHash("sha256").update(task, "utf8").digest("hex").slice(0, 12)}`;
}

/** Whether `id` names a tree: `t` and 24 lower-case hex digits. */
export function isTreeId(id: string): boolean {
  return TREE_ID.test(id);
}

/** The tree `task` of the project at `root` last sealed or reused, when it still exists. */
export function latestTree(root: string, task: string): string | undefined {
  const dir = path.join(root, OUTPUT_DIR, STORE_DIR, taskDirName(task));
  let id: string;
  try {
    id = readFileSync(path.join(dir, LATEST_TREE), "utf8").trim();
  } catch {
    return undefined;
  }
  if (!isTreeId(id)) return undefined;
  const tree = path.join(dir, TREES_DIR, id);
  return isDirectory(tree) ? tree : undefined;
}

/** The directory `task` of the project at `root` writes under: its latest tree, else `.dev`. */
export function outputRoot(root: string, task: string): string {
  return latestTree(root, task) ?? path.join(root, OUTPUT_DIR);
}

const TREE_SEGMENT = /\/\.dev\/out\/[^/]+\/trees\/t[0-9a-f]{24}(?=\/|$)/g;

/**
 * `p` (`/`-separated) with every `/.dev/out/<task>/trees/<tree-id>/` read as `/.dev/`: where the file sits for a
 * task writing in place, which is what path-shape rules match.
 */
export function logicalOutputPath(p: string): string {
  return p.replace(TREE_SEGMENT, "/.dev");
}

/**
 * The last place `p` (`/`-separated) holds `/.dev/<marker>`, physically: directly under `.dev`, or under a tree
 * of the store. The range covers the match in `p` itself, so what precedes `start` is the project root.
 */
export function physicalOutputMarker(p: string, marker: string): { start: number; end: number } | undefined {
  const pattern = new RegExp(`/\\.dev/(?:out/[^/]+/trees/t[0-9a-f]{24}/)?${marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "g");
  let last: { start: number; end: number } | undefined;
  for (const m of p.matchAll(pattern)) last = { start: m.index, end: m.index + m[0].length };
  return last;
}

const WATCHED_TASK = /^android-(?:libraries|r-.+)/;
const GENERATING_TASK = /^compile-(?:java|kotlin)-.+/;

/**
 * The `latest.tree` files whose change makes a synced model stale, with the tree each names: those of the tasks
 * whose outputs a model points into (`android-libraries`, `android-r-*`), and of the compile tasks whose latest
 * tree holds generated sources.
 */
export function treeWatchSet(roots: readonly string[]): Map<string, string> {
  const watched = new Map<string, string>();
  for (const root of roots) {
    const store = path.join(root, OUTPUT_DIR, STORE_DIR);
    let dirs: string[];
    try {
      dirs = readdirSync(store, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      continue;
    }
    for (const dir of dirs.sort()) {
      const file = path.join(store, dir, LATEST_TREE);
      let id = "";
      try {
        id = readFileSync(file, "utf8").trim();
      } catch {
        // Not written yet: an Android task's first tree is still a change.
      }
      if (WATCHED_TASK.test(dir) || (GENERATING_TASK.test(dir) && isTreeId(id) && isDirectory(path.join(store, dir, TREES_DIR, id, "jvm", "generated-sources")))) {
        watched.set(file, id);
      }
    }
  }
  return watched;
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}
