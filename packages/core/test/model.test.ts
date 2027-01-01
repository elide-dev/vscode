import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ElideCli,
  ProjectModelError,
  buildProjectModels,
  distributionAt,
  splitSharedContentRoots,
  syncModelFile,
  type ModuleModel,
  type ProjectModel,
} from "../src/index.js";
import { ANDROIDX_CORE_CLASSES, materializeSyncFixture } from "./support/syncFixture.js";

function module(name: string, kind: ModuleModel["kind"], roots: ModuleModel["contentRoots"]): ModuleModel {
  return { name, sourceSet: name, kind, contentRoots: roots, libraries: [], moduleDeps: [] };
}

describe("splitSharedContentRoots", () => {
  test("main and test grouping under the same parent get one content root per source folder", () => {
    const main = module("main", "source", [
      { path: "/p/src", sourceRoots: [{ path: "/p/src/main", kind: "source" }, { path: "/p/src/main/gen", kind: "source" }], excludedPatterns: [] },
    ]);
    const test = module("test", "test", [{ path: "/p/src", sourceRoots: [{ path: "/p/src/test", kind: "test" }], excludedPatterns: [] }]);
    splitSharedContentRoots([main, test]);
    expect(main.contentRoots).toEqual([
      { path: "/p/src/main", sourceRoots: [{ path: "/p/src/main", kind: "source" }, { path: "/p/src/main/gen", kind: "source" }], excludedPatterns: [] },
    ]);
    expect(test.contentRoots).toEqual([{ path: "/p/src/test", sourceRoots: [{ path: "/p/src/test", kind: "test" }], excludedPatterns: [] }]);
  });

  test("content roots owned by a single module are left alone", () => {
    const main = module("main", "source", [{ path: "/p/lib", sourceRoots: [{ path: "/p/lib/main", kind: "source" }], excludedPatterns: [] }]);
    const test = module("test", "test", [{ path: "/p/tests", sourceRoots: [{ path: "/p/tests/unit", kind: "test" }], excludedPatterns: [] }]);
    splitSharedContentRoots([main, test]);
    expect(main.contentRoots[0]!.path).toBe("/p/lib");
    expect(test.contentRoots[0]!.path).toBe("/p/tests");
  });
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture(name: "workspace" | "android"): string {
  const { root, dispose } = materializeSyncFixture(name);
  cleanups.push(dispose);
  return root;
}

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A stand-in CLI that returns the fixture bundle independently of the editor cache. */
function standIn(root: string) {
  const home = tempDir("elide-home-");
  const log = path.join(home, "argv.log");
  mkdirSync(path.join(home, "bin"));
  const resolved = path.join(home, "resolved.json");
  writeFileSync(resolved, existsSync(syncModelFile(root)) ? readFileSync(syncModelFile(root)) :
    JSON.stringify({ format: "elide.project.sync", version: 1, projects: [] }));
  const exported = JSON.parse(readFileSync(resolved, "utf8")).projects[0];
  writeFileSync(path.join(home, "export.json"), JSON.stringify(exported?.manifest ?? { name: "plain" }));
  writeFileSync(
    path.join(home, "bin", "elide"),
    `#!/bin/sh
echo "$*" >> "${log}"
case "$*" in
  "info --json") echo '{"version":"1.7.0","components":{},"globalFlags":[],"commands":{}}' ;;
  "project export --resolved"*) cat "${resolved}" ;;
  install*) ;;
  "toolchain list --json") echo '{}' ;;
  "build --list-tasks") ;;
  build*) exit 0 ;;
  "project export"*) cat "${home}/export.json" ;;
  *) echo "elide $1: unknown" >&2; exit 2 ;;
esac
`,
  );
  chmodSync(path.join(home, "bin", "elide"), 0o755);
  return {
    home,
    cli: new ElideCli(distributionAt(home), root),
    argv: (): string[] => readFileSync(log, "utf8").trim().split("\n"),
    resolved,
  };
}

const build = (cli: ElideCli) => buildProjectModels(cli, { jdk: { override: "/nonexistent" } });

const byName = (models: ProjectModel[], project: string, module: string): ModuleModel =>
  models.find((m) => m.name === project)!.modules.find((m) => m.name === module)!;

const libraryNames = (models: ProjectModel[], project: string, module: string) => byName(models, project, module).libraries;

describe("buildProjectModels", () => {
  test("a fresh workspace is imported from its project models without another export", async () => {
    const root = fixture("workspace");
    const { cli, argv } = standIn(root);
    const models = await build(cli);

    expect(argv()).not.toContain("project export --resolved");
    expect(models.map((m) => m.name)).toEqual(["shop", "lib", "app"]);
    const [shop, lib, app] = models as [ProjectModel, ProjectModel, ProjectModel];
    expect(shop.modules).toEqual([]);
    expect(shop.members).toEqual([path.join(root, "lib"), path.join(root, "app")]);
    expect(lib.workspaceRoot).toBe(root);
    expect(app.inputs).toEqual([path.join(root, "app/elide.pkl"), path.join(root, "elide.pkl"), path.join(root, "versions.pkl")]);
    expect(app.entrypoints).toEqual([{ kind: "jvmMain", value: "shop.app.MainKt" }]);

    const main = byName(models, "lib", "lib.main");
    expect(main.contentRoots).toEqual([{
      path: path.join(root, "lib/src/main"),
      sourceRoots: [
        { path: path.join(root, "lib/src/main/java"), kind: "source" },
        { path: path.join(root, "lib/src/main/kotlin"), kind: "source" },
        { path: path.join(root, "lib/src/main/resources"), kind: "resource" },
      ],
      excludedPatterns: [],
    }]);
    const libraries = (scope: string, coordinates: string[]) => coordinates.map((c) => ({ name: `Elide: ${c}`, scope }));
    expect(main.libraries).toEqual(libraries("compile", [
      "com.google.errorprone:error_prone_annotations:2.36.0",
      "com.google.guava:failureaccess:1.0.3",
      "com.google.guava:guava:33.4.8-jre",
      "com.google.guava:listenablefuture:9999.0-empty-to-avoid-conflict-with-guava",
      "com.google.j2objc:j2objc-annotations:3.0.0",
      "dev.elide:elide-api:1.0.0",
      "dev.zacsweers.metro:runtime-jvm:1.6.1",
      "org.jetbrains.kotlin:kotlin-reflect:2.5.0",
      "org.jetbrains.kotlin:kotlin-stdlib:2.5.0",
      "org.jetbrains.kotlinx:atomicfu-jvm:0.33.0",
      "org.jetbrains.kotlinx:kotlinx-coroutines-core-jvm:1.11.0",
      "org.jetbrains.kotlinx:kotlinx-serialization-core-jvm:1.13.0",
      "org.jetbrains.kotlinx:kotlinx-serialization-json-jvm:1.13.0",
      "org.jetbrains:annotations:13.0",
      "org.jspecify:jspecify:1.0.0",
    ]));

    // A test set's compile classpath already holds every entry of `main`'s, so each is a test library of its own.
    const libTest = byName(models, "lib", "lib.test");
    expect(libTest.moduleDeps).toEqual([{ project: path.join(root, "lib"), module: "lib.main", scope: "test", exported: false }]);
    expect(libTest.libraries).toEqual(libraries("test", [
      "com.google.errorprone:error_prone_annotations:2.36.0",
      "com.google.guava:failureaccess:1.0.3",
      "com.google.guava:guava:33.4.8-jre",
      "com.google.guava:listenablefuture:9999.0-empty-to-avoid-conflict-with-guava",
      "com.google.j2objc:j2objc-annotations:3.0.0",
      "dev.elide:elide-api:1.0.0",
      "dev.zacsweers.metro:runtime-jvm:1.6.1",
      "org.apiguardian:apiguardian-api:1.1.2",
      "org.jetbrains.kotlin:kotlin-reflect:2.5.0",
      "org.jetbrains.kotlin:kotlin-stdlib:2.5.0",
      "org.jetbrains.kotlin:kotlin-test-junit5:2.5.0",
      "org.jetbrains.kotlin:kotlin-test:2.5.0",
      "org.jetbrains.kotlinx:atomicfu-jvm:0.33.0",
      "org.jetbrains.kotlinx:kotlinx-coroutines-core-jvm:1.11.0",
      "org.jetbrains.kotlinx:kotlinx-coroutines-test-jvm:1.11.0",
      "org.jetbrains.kotlinx:kotlinx-serialization-core-jvm:1.13.0",
      "org.jetbrains.kotlinx:kotlinx-serialization-json-jvm:1.13.0",
      "org.jetbrains:annotations:13.0",
      "org.jspecify:jspecify:1.0.0",
      "org.junit.jupiter:junit-jupiter-api:6.1.3",
      "org.junit.jupiter:junit-jupiter-params:6.1.3",
      "org.junit.platform:junit-platform-commons:6.1.3",
      "org.opentest4j:opentest4j:1.3.0",
    ]));

    const appMain = byName(models, "app", "app.main");
    expect(appMain.moduleDeps).toEqual([{ project: path.join(root, "lib"), module: "lib.main", scope: "compile", exported: true }]);
    expect(app.libraries.some((l) => l.classes.includes("/.dev/artifacts/"))).toBe(false);
    expect(byName(models, "app", "app.test").moduleDeps).toEqual([
      { project: path.join(root, "app"), module: "app.main", scope: "test", exported: false },
      { project: path.join(root, "lib"), module: "lib.main", scope: "test", exported: true },
    ]);
  });

  test("installs the workspace before exporting its model, and neither again when nothing changed", async () => {
    const root = fixture("workspace");
    const { cli, argv } = standIn(root);
    rmSync(syncModelFile(root));
    await buildProjectModels(cli, { installWith: ["sources"], jdk: { override: "/nonexistent" } });
    const steps = () => argv().filter((args) => args.startsWith("install") || args.startsWith("project export --resolved"));
    const bundle = JSON.parse(readFileSync(syncModelFile(root), "utf8"));
    expect(bundle.projects).toHaveLength(3);
    const first = steps();
    expect(first).toEqual([
      "install --slim --with=sources",
      "install --ecosystems=npm,pypi",
      "install --ecosystems=npm,pypi",
      "project export --resolved",
    ]);
    await buildProjectModels(cli, { installWith: ["sources"], jdk: { override: "/nonexistent" } });
    expect(steps()).toEqual(first);

    // A member's npm package is no reason to export the JVM model again.
    writeFileSync(path.join(root, "app/package.json"), "{}");
    await buildProjectModels(cli, { installWith: ["sources"], jdk: { override: "/nonexistent" } });
    expect(steps().slice(first.length)).toEqual(["install --ecosystems=npm,pypi"]);
  });

  test("a cold sync exports one workspace bundle per flag set", async () => {
    const root = fixture("workspace");
    const { cli, argv } = standIn(root);
    rmSync(syncModelFile(root));
    const flagged = new ElideCli(cli.dist, root, ["ci"]);
    for (const current of [cli, flagged, cli, flagged]) {
      expect((await build(current)).map((project) => project.name)).toEqual(["shop", "lib", "app"]);
    }
    expect(argv().filter((args) => args.startsWith("project export --resolved"))).toEqual([
      "project export --resolved",
      "project export --resolved -f ci",
    ]);
  });

  test("a malformed forced export cannot replace a usable cache", async () => {
    const root = fixture("workspace");
    const { cli, resolved } = standIn(root);
    writeFileSync(resolved, "not JSON");
    await expect(buildProjectModels(cli, { forceExport: true })).rejects.toBeInstanceOf(ProjectModelError);
    expect((await build(cli)).map((project) => project.name)).toEqual(["shop", "lib", "app"]);
  });

  test("a member opened alone imports only the member, independent of the workspace cache", async () => {
    const root = fixture("workspace");
    const member = path.join(root, "app");
    const { cli, resolved } = standIn(member);
    const bundle = JSON.parse(readFileSync(syncModelFile(root), "utf8"));
    bundle.projects = bundle.projects.filter((project: { root: string }) => project.root === member);
    writeFileSync(resolved, JSON.stringify(bundle));
    expect((await build(cli)).map((project) => project.name)).toEqual(["app"]);
  });

  test("a forced export runs even when the model is current", async () => {
    const root = fixture("workspace");
    const { cli, argv } = standIn(root);
    await buildProjectModels(cli, { forceExport: true, jdk: { override: "/nonexistent" } });
    expect(argv().filter((args) => args.startsWith("project export --resolved"))).toHaveLength(1);
  });

  test("a stale model is refreshed, and an export that leaves it stale fails the sync", async () => {
    const root = fixture("workspace");
    const { cli, argv, resolved } = standIn(root);
    const versions = `guava = "33.5.0-jre"\n`;
    writeFileSync(path.join(root, "versions.pkl"), versions);
    const digest = createHash("sha256").update(versions).digest("hex");
    const bundle = JSON.parse(readFileSync(resolved, "utf8"));
    for (const model of bundle.projects) {
      for (const input of model.inputs) if (input.path.endsWith("/versions.pkl")) input.sha256 = digest;
    }
    writeFileSync(resolved, JSON.stringify(bundle));
    await build(cli);
    expect((await build(cli)).map((m) => m.name)).toEqual(["shop", "lib", "app"]);
    expect(argv().filter((args) => args.startsWith("project export --resolved"))).toHaveLength(1);

    const untouched = fixture("workspace");
    writeFileSync(path.join(untouched, "versions.pkl"), versions);
    const error = await build(standIn(untouched).cli).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProjectModelError);
    expect((error as ProjectModelError).problem.kind).toBe("stale");
  });

  test("a copied checkout fails the sync before any of its paths is imported", async () => {
    const root = fixture("workspace");
    const copy = tempDir("elide-sync-copy-");
    cpSync(root, copy, { recursive: true });
    const error = await build(standIn(copy).cli).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProjectModelError);
    expect((error as ProjectModelError).problem).toMatchObject({ kind: "foreign", root });
  });

  test("a project without a resolved model imports no modules; one with JVM work fails the sync", async () => {
    const plain = tempDir("elide-sync-plain-");
    const models = await build(standIn(plain).cli);
    expect(models).toHaveLength(1);
    expect(models[0]!.modules).toEqual([]);
    expect(models[0]!.warnings.some((w) => /no JVM model/.test(w))).toBe(true);

    const android = tempDir("elide-sync-android-");
    const { cli, home } = standIn(android);
    writeFileSync(path.join(home, "export.json"), JSON.stringify({ name: "a", android: { compileSdk: 36 } }));
    const error = await build(cli).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProjectModelError);
    expect((error as ProjectModelError).problem.kind).toBe("missing");
  });

  test("only JVM source sets of a known kind become modules", async () => {
    const root = fixture("workspace");
    const file = syncModelFile(root);
    const bundle = JSON.parse(readFileSync(file, "utf8"));
    const model = bundle.projects[1];
    const set = (sourceSet: string, type: string, platform: string) => ({
      name: `lib.${sourceSet}`,
      sourceSet,
      type,
      test: false,
      platform,
      languages: ["kotlin"],
      paths: [`src/${sourceSet}/kotlin/**/*.kt`],
      resources: [],
      sourceRoots: [path.join(root, "lib/src", sourceSet, "kotlin")],
      resourceRoots: [],
      dependsOn: [],
      moduleDependencies: [],
      classpath: { compile: [], runtime: [] },
    });
    model.modules.push(set("iosMain", "source", "ios"), set("tools", "other", "jvm"));
    writeFileSync(file, JSON.stringify(bundle));
    const models = await build(standIn(root).cli);
    expect(models.find((m) => m.name === "lib")!.modules.map((m) => m.name)).toEqual(["lib.main", "lib.test"]);
  });

  test("an Android project imports the framework and R from its model without building", async () => {
    const root = fixture("android");
    const { cli, argv } = standIn(root);
    const models = await build(cli);
    const names = libraryNames(models, "notes", "notes.main").map((l) => l.name);
    expect(names).toEqual(expect.arrayContaining([
      "Elide: androidx.core:core:1.16.0",
      "Elide: Android API 36 platform",
      "Elide: Android resources of app",
    ]));
    expect(models[0]!.android?.compileSdk).toBe(36);
    expect(models[0]!.android?.targets.map((t) => [t.name, t.kind])).toEqual([["app", "apk"]]);
    expect(argv()).not.toContain("build android-libraries");
    expect(argv()).not.toContain("project export --resolved");
  });

  test("an Android library that is not unpacked, or R that was never generated, is built and the model written again", async () => {
    const unpacked = fixture("android");
    rmSync(path.join(unpacked, ANDROIDX_CORE_CLASSES));
    const libraries = standIn(unpacked);
    await build(libraries.cli);
    const log = libraries.argv();
    expect(log.indexOf("build android-libraries")).toBeGreaterThanOrEqual(0);
    expect(log.lastIndexOf("project export --resolved")).toBeGreaterThan(log.indexOf("build android-libraries"));

    const generated = fixture("android");
    rmSync(path.join(generated, ".dev/out/android-r-app/trees/t8de9e789d61b491bb3b08ce2/android/app/r-classes"), { recursive: true });
    const r = standIn(generated);
    await build(r.cli);
    const rLog = r.argv();
    expect(rLog.indexOf("build android-r-app")).toBeGreaterThanOrEqual(0);
    expect(rLog.lastIndexOf("project export --resolved")).toBeGreaterThan(rLog.indexOf("build android-r-app"));
  });
});
