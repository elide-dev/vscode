// The project model fixtures are the runtime's `packages/base/test-resources/fixtures/project-sync`, copied
// byte-identically: authored from the producer source (`ProjectSyncModel.kt`), not captured from `elide install`.
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const FIXTURES = path.join(import.meta.dir, "..", "fixtures", "project-sync");

/**
 * A fresh copy of the fixture `name` in a temporary directory (its real path), with each model written to its
 * project's `.dev/sync/project.json` and `${ROOT}` replaced by that directory. Every classpath entry exists, except
 * workspace build outputs (`.dev/artifacts`), which a build makes; `r-classes` entries are directories.
 */
export function materializeSyncFixture(name: "workspace" | "android"): { root: string; dispose(): void } {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), `elide-sync-${name}-`)));
  const source = path.join(FIXTURES, name);
  copyTree(source, root, "models");
  for (const file of readdirSync(path.join(source, "models"))) {
    const text = readFileSync(path.join(source, "models", file), "utf8").replaceAll("${ROOT}", root);
    const project = file === "root.json" ? root : path.join(root, path.basename(file, ".json"));
    mkdirSync(path.join(project, ".dev", "sync"), { recursive: true });
    writeFileSync(path.join(project, ".dev", "sync", "project.json"), text);
    const model = JSON.parse(text) as { modules: { classpath: { compile: string[]; runtime: string[] } }[] };
    for (const entry of model.modules.flatMap((m) => [...m.classpath.compile, ...m.classpath.runtime])) {
      if (entry.includes("/.dev/artifacts/")) continue;
      if (entry.endsWith("/r-classes")) {
        mkdirSync(entry, { recursive: true });
        continue;
      }
      mkdirSync(path.dirname(entry), { recursive: true });
      writeFileSync(entry, "");
    }
  }
  return { root, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

/** Copies `from` into `to` as new regular files: Bazel's output-tree copies are read-only and `cpSync` keeps modes. */
function copyTree(from: string, to: string, skip?: string): void {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (entry.name === skip) continue;
    const source = path.join(from, entry.name);
    if (statSync(source).isDirectory()) copyTree(source, path.join(to, entry.name));
    else writeFileSync(path.join(to, entry.name), readFileSync(source));
  }
}
