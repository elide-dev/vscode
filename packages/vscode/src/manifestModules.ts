import path from "node:path";
import { MANIFEST_NAME, OUTPUT_DIR, importedModules } from "@elide/ide-core";

/** What {@link projectModules} needs to know of a tracked project. */
export interface ModuleReader {
  root: string;
  manifestPath: string;
  workspaceRoot?: string;
  /** The inputs of the project's model, once a sync resolved it: every Pkl file the model was resolved from. */
  inputs?: readonly string[];
}

/**
 * The local Pkl modules the manifests of each project read, keyed by project root. A workspace root reads its
 * members' manifests as well, as its sync does. Manifests are left out, the manifest watcher covers those, and so is
 * anything under `.dev`.
 *
 * The inputs of the project models answer when every project of the group has them; a project no sync has resolved
 * yet has none, and the manifests' text is scanned for the whole group instead.
 */
export async function projectModules(projects: readonly ModuleReader[]): Promise<Map<string, string[]>> {
  const modules = new Map<string, string[]>();
  for (const project of projects) {
    const members = project.workspaceRoot ? [] : projects.filter((p) => p.workspaceRoot === project.root);
    const group = [project, ...members];
    const read = group.every((p) => p.inputs !== undefined && p.inputs.length > 0)
      ? [...new Set(group.flatMap((p) => p.inputs ?? []))]
      : await importedModules(group.map((p) => p.manifestPath));
    modules.set(project.root, read.filter((m) => path.basename(m) !== MANIFEST_NAME && !m.split(path.sep).includes(OUTPUT_DIR)));
  }
  return modules;
}

/** Every module in `projects`' {@link projectModules} result, with the distinct folders of the projects reading it. */
export function moduleReaders<F>(projects: Iterable<{ folder: F; modules?: readonly string[] }>): Map<string, F[]> {
  const readers = new Map<string, F[]>();
  for (const project of projects) {
    for (const module of project.modules ?? []) {
      const folders = readers.get(module);
      if (!folders) readers.set(module, [project.folder]);
      else if (!folders.includes(project.folder)) folders.push(project.folder);
    }
  }
  return readers;
}
