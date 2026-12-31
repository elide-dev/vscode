import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describeSyncProblem, readSyncModel, readSyncedProjects, syncModelFile } from "../src/index.js";
import { materializeSyncFixture } from "./support/syncFixture.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture(name: "workspace" | "android"): string {
  const { root, dispose } = materializeSyncFixture(name);
  cleanups.push(dispose);
  return root;
}

/** Rewrite the model of the project at `project` through `edit`. */
function editModel(project: string, edit: (model: Record<string, any>) => void): void {
  const file = syncModelFile(project);
  const model = JSON.parse(readFileSync(file, "utf8"));
  edit(model);
  writeFileSync(file, JSON.stringify(model, null, 2));
}

describe("readSyncedProjects", () => {
  test("a fresh workspace reads the root and every member without running anything", async () => {
    const root = fixture("workspace");
    const read = await readSyncedProjects(root, "1.7.0");
    expect(read.problem).toBeUndefined();
    expect(read.synced!.root.name).toBe("shop");
    expect(read.synced!.members.map((m) => [m.root, m.model?.name])).toEqual([
      [path.join(root, "lib"), "lib"],
      [path.join(root, "app"), "app"],
    ]);
    const lib = read.synced!.members[0]!.model!;
    expect(lib.modules.map((m) => [m.name, m.platform])).toEqual([["lib.main", "jvm"], ["lib.test", "jvm"]]);
    expect(lib.manifest.jars).toEqual({ lib: { sources: ["main"] } });
  });

  test("a project that was never installed has no model", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "elide-sync-cold-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    expect((await readSyncedProjects(root, "1.7.0")).problem).toEqual({ kind: "missing", file: syncModelFile(root) });
  });

  test("an edited manifest, or a Pkl module it imports, makes the model stale; a deleted one is missing", async () => {
    const root = fixture("workspace");
    writeFileSync(path.join(root, "elide.pkl"), `${readFileSync(path.join(root, "elide.pkl"), "utf8")}// edited\n`);
    expect((await readSyncModel(root, "1.7.0")).problem).toMatchObject({ kind: "stale", changed: [path.join(root, "elide.pkl")], missing: [] });

    const imported = fixture("workspace");
    writeFileSync(path.join(imported, "versions.pkl"), `guava = "33.5.0-jre"\n`);
    const stale = { kind: "stale", file: syncModelFile(imported), changed: [path.join(imported, "versions.pkl")], missing: [] };
    expect((await readSyncModel(imported, "1.7.0")).problem).toEqual(stale);
    expect((await readSyncedProjects(imported, "1.7.0")).problem).toEqual(stale);

    const deleted = fixture("workspace");
    rmSync(path.join(deleted, "versions.pkl"));
    expect((await readSyncModel(deleted, "1.7.0")).problem).toMatchObject({ kind: "stale", changed: [], missing: [path.join(deleted, "versions.pkl")] });
  });

  test("an edited member manifest makes the workspace stale although the root's own model is fresh", async () => {
    const root = fixture("workspace");
    const member = path.join(root, "lib", "elide.pkl");
    writeFileSync(member, `${readFileSync(member, "utf8")}// edited\n`);
    expect((await readSyncModel(root, "1.7.0")).problem).toBeUndefined();
    expect((await readSyncedProjects(root, "1.7.0")).problem).toEqual({
      kind: "stale",
      file: syncModelFile(path.join(root, "lib")),
      changed: [member],
      missing: [],
    });
  });

  test("a copied checkout is refused, naming the checkout its model describes", async () => {
    const root = fixture("workspace");
    const copy = realpathSync(mkdtempSync(path.join(tmpdir(), "elide-sync-copy-")));
    cleanups.push(() => rmSync(copy, { recursive: true, force: true }));
    cpSync(root, copy, { recursive: true });
    const read = await readSyncedProjects(copy, "1.7.0");
    expect(read.problem).toEqual({ kind: "foreign", file: syncModelFile(copy), root });
    expect(describeSyncProblem(read.problem!)).toBe(`The project model ${syncModelFile(copy)} describes another checkout (${root}).`);
  });

  test("a member without a model is listed without one; one of another workspace is refused", async () => {
    const root = fixture("workspace");
    rmSync(syncModelFile(path.join(root, "app")));
    const read = await readSyncedProjects(root, "1.7.0");
    expect(read.synced!.members.map((m) => [m.root, m.model?.name])).toEqual([
      [path.join(root, "lib"), "lib"],
      [path.join(root, "app"), undefined],
    ]);

    editModel(path.join(root, "lib"), (model) => {
      model.workspace.root = "/elsewhere";
    });
    expect((await readSyncedProjects(root, "1.7.0")).problem).toEqual({ kind: "foreign", file: syncModelFile(path.join(root, "lib")), root: "/elsewhere" });
  });
});

describe("readSyncModel", () => {
  test("another format or version is unsupported, never guessed at", async () => {
    const root = fixture("workspace");
    const lib = path.join(root, "lib");
    editModel(lib, (model) => {
      model.version = 2;
    });
    expect((await readSyncModel(lib, "1.7.0")).problem).toEqual({ kind: "unsupported", file: syncModelFile(lib), format: "elide.project.sync", version: "2" });
    editModel(lib, (model) => {
      model.version = 1;
      model.format = "other";
    });
    expect((await readSyncModel(lib, "1.7.0")).problem).toMatchObject({ kind: "unsupported", format: "other", version: "1" });
  });

  test("a missing or mistyped field, a relative path, or a document that is not JSON is unreadable", async () => {
    const root = fixture("workspace");
    const lib = path.join(root, "lib");
    editModel(lib, (model) => {
      delete model.modules[0].platform;
    });
    expect((await readSyncModel(lib, "1.7.0")).problem).toEqual({ kind: "unreadable", file: syncModelFile(lib), detail: "modules[0].platform" });

    const relative = path.join(fixture("workspace"), "lib");
    editModel(relative, (model) => {
      model.modules[0].sourceRoots[0] = "src/main/java";
    });
    expect((await readSyncModel(relative, "1.7.0")).problem).toMatchObject({ kind: "unreadable", detail: "modules[0].sourceRoots[0]" });

    writeFileSync(syncModelFile(lib), "not json");
    expect((await readSyncModel(lib, "1.7.0")).problem?.kind).toBe("unreadable");
  });

  test("a model another Elide wrote is out of date", async () => {
    const root = fixture("workspace");
    const read = await readSyncModel(root, "1.8.0");
    expect(read.problem).toEqual({ kind: "version", file: syncModelFile(root), wrote: "1.7.0", current: "1.8.0" });
    expect(describeSyncProblem(read.problem!)).toBe(`The project model ${syncModelFile(root)} was written by Elide 1.7.0; Elide 1.8.0 is in use.`);
  });

  test("a deleted dependency is stale; a workspace build output or an unpacked Android library is a build's to make", async () => {
    const root = fixture("workspace");
    const guava = path.join(root, ".dev/dependencies/m2/com/google/guava/guava/33.4.8-jre/guava-33.4.8-jre.jar");
    // `app` names `lib/.dev/artifacts/jar/lib/lib.jar`, which no build has made.
    expect((await readSyncModel(path.join(root, "app"), "1.7.0")).problem).toBeUndefined();
    rmSync(guava);
    expect((await readSyncModel(path.join(root, "lib"), "1.7.0")).problem).toMatchObject({ kind: "stale", changed: [], missing: [guava] });

    const android = fixture("android");
    rmSync(path.join(android, ".dev/android/libraries/androidx/core/core/1.16.0/classes.jar"));
    expect((await readSyncModel(android, "1.7.0")).problem).toBeUndefined();
  });
});
