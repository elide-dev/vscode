import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { taskDirName, composePreviewAnnotations, composePreviewApplications, composePreviewBuildTargets, composePreviewInputs, decodeManifest, packagedSourceSets, type AndroidTargetModel, type ModuleModel, type ProjectModel } from "../src/index.js";

const directories: string[] = [];
afterAll(() => { for (const directory of directories) rmSync(directory, { recursive: true, force: true }); });

function project(root: string, name: string, sourceSets: string[]): ProjectModel {
  return {
    root, name, elideVersion: "1.6.0", kotlin: { compose: true, freeCompilerArgs: [] },
    modules: sourceSets.map((sourceSet): ModuleModel => ({
      name: `${name}.${sourceSet}`, sourceSet, kind: sourceSet === "test" ? "test" : "source",
      sourcePaths: [`src/${sourceSet}/**.*`],
      contentRoots: [], libraries: [], moduleDeps: [], runtimeModuleDeps: [], runtimeClassPath: [],
      compilationTargets: [`${name}:compile-kotlin-${sourceSet}`],
    })),
    libraries: [], entrypoints: [], warnings: [], members: [], workspaceRoot: path.dirname(root),
  };
}

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "compose-inputs-"));
  directories.push(root);
  const app = project(path.join(root, "app"), "app", ["screen", "shared", "unused", "test"]);
  const library = project(path.join(root, "library"), "library", ["widgets", "test"]);
  const provided = project(path.join(root, "provided"), "provided", ["main"]);
  const [screen, shared, , tests] = app.modules;
  const widgets = library.modules[0]!;
  screen!.runtimeModuleDeps = [
    { project: app.root, module: shared!.name, scope: "compile", exported: false },
    { project: library.root, module: widgets.name, scope: "compile", exported: true },
    { project: app.root, module: tests!.name, scope: "test", exported: false },
  ];
  // Compile/provided relationships must not leak into the executing closure.
  screen!.moduleDeps = [{ project: provided.root, module: provided.modules[0]!.name, scope: "compile", exported: true }];
  widgets.runtimeModuleDeps = [{ project: app.root, module: screen!.name, scope: "compile", exported: true }];
  shared!.compilationTargets = ["app:compile-java-shared"];
  const target: AndroidTargetModel = {
    name: "demo", kind: "apk", sourceSets: ["screen"], output: path.join(app.root, ".dev/artifacts/demo.apk"),
    manifestFile: path.join(app.root, "src/main/AndroidManifest.xml"),
  };
  const stage = path.join(app.root, ".dev/android/demo");
  mkdirSync(path.join(stage, "r-classes"), { recursive: true });
  writeFileSync(path.join(stage, "resources.apk"), "resources fixture");
  writeFileSync(path.join(stage, "AndroidManifest.xml"), `<!-- <manifest package="wrong.comment"/> -->
<manifest xmlns:android="http://schemas.android.com/apk/res/android" other="package='wrong.attribute' >" package='merged.application'><application package="wrong.child"/></manifest>`);
  return { app, library, provided, target, stage, models: [app, library, provided] };
}

describe("host Compose preview inputs", () => {
  test("builds declared source-set and workspace runtime closure, not tests, provided modules or full artifacts", () => {
    const { app, target, models } = fixture();
    expect(composePreviewBuildTargets(app, target, models)).toEqual([
      "app:android-r-demo", "app:compile-kotlin-screen", "app:compile-java-shared", "library:compile-kotlin-widgets",
    ]);
  });

  test("previews use the nearest application compiling the file, without asking", () => {
    const { app, library, provided, target, models } = fixture();
    // A shell application declared first, reaching the library only through the app's screen.
    const shell = project(path.join(path.dirname(app.root), "shell"), "shell", ["main"]);
    shell.modules[0]!.runtimeModuleDeps = [{ project: app.root, module: app.modules[0]!.name, scope: "compile", exported: false }];
    const shellTarget: AndroidTargetModel = { ...target, name: "shell", sourceSets: ["main"] };
    shell.android = { targets: [shellTarget] } as ProjectModel["android"];
    app.android = { targets: [{ ...target, name: "library-only", kind: "aar" }, target, { ...target, name: "second" }] } as ProjectModel["android"];
    const all = [shell, ...models];
    const chosen = (file: string) => composePreviewApplications(file, all).map(({ model, target }) => `${model.name}:${target.name}`);
    expect(chosen(path.join(library.root, "src/widgets/Card.kt"))).toEqual(["app:demo", "app:second", "shell:shell"]);
    expect(chosen(path.join(app.root, "src/shared/Theme.kt"))).toEqual(["app:demo", "app:second", "shell:shell"]);
    expect(chosen(path.join(shell.root, "src/main/Shell.kt"))).toEqual(["shell:shell"]);
    // Tests, unpackaged sets and compile-only libraries are never rendered by an application.
    for (const file of [path.join(app.root, "src/test/T.kt"), path.join(app.root, "src/unused/U.kt"), path.join(provided.root, "src/main/P.kt")]) {
      expect(chosen(file)).toEqual([]);
    }
  });

  test("counts preview annotations, qualified and multipreview, but not preview-named functions or imports alone", () => {
    for (const text of [
      "@Preview\n@Composable\nfun Card() {}",
      "@Preview(showBackground = true, device = Devices.PIXEL_7) @Composable fun Card() {}",
      "@androidx.compose.ui.tooling.preview.Preview\n@Composable fun Card() {}",
      "@PreviewLightDark\n@Composable fun Card() {}",
      "@DevicePreviews\n@Composable fun Card() {}",
    ]) expect(composePreviewAnnotations(text)).toBe(1);
    expect(composePreviewAnnotations("@Preview @Composable fun A() {}\n@Preview(name = \"dark\")\n@Composable fun B() {}")).toBe(2);
    // Delimiters inside the other construct: a URL's `//` in a string, a quote in a comment, a quoted `"`.
    expect(composePreviewAnnotations("val url = \"https://example.com\"\n// it's \"quoted\"\nval quote = '\"'\n@Preview @Composable fun A() {}")).toBe(1);
    for (const text of [
      "package sample\nclass MainActivity : ComponentActivity()",
      "@Composable\nfun CardPreview() {}",
      "import androidx.compose.ui.tooling.preview.Preview\n@Composable fun Card() {}",
      "@Composable fun Card(device: String = androidx.compose.ui.tooling.preview.Devices.PIXEL) {}",
      "// @Preview\n@Composable fun Card() {}",
      "/* @Preview\n@Composable */ fun Card() {}",
      "/** Annotate with @Preview to render. */\n@Composable fun Card() {}",
      "val hint = \"Add @Preview\"\nval doc = \"\"\"\n  @Preview\n\"\"\"",
    ]) expect(composePreviewAnnotations(text)).toBe(0);
  });

  test("reads merged namespace and fresh original classes, excludes stubs and stale AAR versions", async () => {
    const { app, library, target, stage, models } = fixture();
    const kotlin = path.join(app.root, ".dev/jvm/classes/screen/kotlin");
    const java = path.join(app.root, ".dev/jvm/classes/shared/java");
    const libraryClasses = path.join(library.root, ".dev/jvm/classes/widgets/kotlin");
    // This directory is left over from an undeclared language task, not a current output.
    const staleJava = path.join(app.root, ".dev/jvm/classes/screen/java");
    for (const directory of [kotlin, java, libraryClasses, staleJava]) mkdirSync(directory, { recursive: true });
    const aar = path.join(app.root, ".dev/android/libraries/androidx.compose.ui/ui-tooling-android/2.0/classes.jar");
    const staleAar = path.join(library.root, ".dev/android/libraries/androidx.compose.ui/ui-tooling-android/1.0/classes.jar");
    const runtimeJar = path.join(app.root, ".dev/dependencies/m2/example/runtime/1/runtime-1.jar");
    const embedded = path.join(path.dirname(aar), "libs/embedded.jar");
    for (const file of [aar, runtimeJar, embedded]) { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, "jar fixture"); }
    app.modules[0]!.runtimeClassPath = [staleAar, aar, runtimeJar, "/sdk/platforms/android-36/android.jar"];
    library.modules[0]!.runtimeClassPath = [
      staleAar, path.join(path.dirname(staleAar), "libs/embedded.jar"), path.join(path.dirname(staleAar), "libs/removed.jar"),
    ];
    const inputs = await composePreviewInputs(app, target, models);
    expect(inputs.namespace).toBe("merged.application");
    expect(inputs.resourceApkPath).toBe(path.join(stage, "resources.apk"));
    expect(inputs.projectClassPath).toEqual([kotlin, java, libraryClasses]);
    expect(inputs.sourceSelections).toEqual({
      [kotlin]: ["src/screen/**.*"], [java]: ["src/shared/**.*"], [libraryClasses]: ["src/widgets/**.*"],
    });
    expect(inputs.classPath).toEqual([path.join(stage, "r-classes"), kotlin, java, libraryClasses, aar, runtimeJar, embedded]);
    // Resolving again after a compile sees the newly created language output, not a prebuild snapshot.
    app.modules[0]!.compilationTargets!.push("app:compile-java-screen");
    expect((await composePreviewInputs(app, target, models)).projectClassPath).toContain(staleJava);
  });

  test("each stage and class directory is read from its task's latest tree", async () => {
    const { app, target, models } = fixture();
    const tree = (task: string, id: string) => {
      const dir = path.join(app.root, ".dev/out", taskDirName(task));
      mkdirSync(path.join(dir, "trees", id), { recursive: true });
      writeFileSync(path.join(dir, "latest.tree"), `${id}\n`);
      return path.join(dir, "trees", id);
    };
    const manifest = path.join(tree("android-manifest-demo", "t000000000000000000000001"), "android/demo/AndroidManifest.xml");
    const linked = path.join(tree("android-link-demo", "t000000000000000000000002"), "android/demo/resources.apk");
    const rClasses = path.join(tree("android-r-demo", "t000000000000000000000003"), "android/demo/r-classes");
    const kotlin = path.join(tree("compile-kotlin-screen", "t000000000000000000000004"), "jvm/classes/screen/kotlin");
    for (const directory of [path.dirname(manifest), path.dirname(linked), rClasses, kotlin]) mkdirSync(directory, { recursive: true });
    writeFileSync(manifest, '<manifest package="tree.application"/>');
    writeFileSync(linked, "resources fixture");
    const inputs = await composePreviewInputs(app, target, models);
    expect([inputs.namespace, inputs.resourceApkPath, inputs.projectClassPath]).toEqual(["tree.application", linked, [kotlin]]);
    expect(inputs.classPath[0]).toBe(rClasses);
  });

  test("absent optional language outputs are not advertised", async () => {
    const { app, target, models } = fixture();
    expect((await composePreviewInputs(app, target, models)).projectClassPath).toEqual([]);
  });

  test("does not substitute the source manifest when the merged manifest lacks a namespace", async () => {
    const { app, target, stage, models } = fixture();
    mkdirSync(path.dirname(target.manifestFile), { recursive: true });
    writeFileSync(target.manifestFile, '<manifest package="source.package"/>');
    writeFileSync(path.join(stage, "AndroidManifest.xml"), '<manifest><application package="not.the.namespace"/></manifest>');
    await expect(composePreviewInputs(app, target, models)).rejects.toThrow("Merged Android manifest has no package");
  });

  test("renders the library versions that ship: the newest any member resolved, not the consumer's older copy", async () => {
    const { app, library, target, stage, models } = fixture();
    const repository = path.join(path.dirname(app.root), ".dev/dependencies/m2");
    const file = (...parts: string[]) => {
      const entry = path.join(...parts);
      mkdirSync(path.dirname(entry), { recursive: true });
      writeFileSync(entry, "jar fixture");
      return entry;
    };
    // The consumer reached material3 transitively at an older version than the library compiled against.
    const ownOld = file(app.root, ".dev/android/libraries/androidx.compose.material3/material3-android/1.3.1/classes.jar");
    const siblingNew = file(library.root, ".dev/android/libraries/androidx.compose.material3/material3-android/1.5.0-alpha22/classes.jar");
    const ownTie = file(app.root, ".dev/android/libraries/androidx.compose.ui/ui-android/1.12.1/classes.jar");
    const siblingTie = file(library.root, ".dev/android/libraries/androidx.compose.ui/ui-android/1.12.1/classes.jar");
    const coroutinesOld = file(repository, "org/jetbrains/kotlinx/kotlinx-coroutines-core-jvm/1.9.0/kotlinx-coroutines-core-jvm-1.9.0.jar");
    const coroutinesNew = file(repository, "org/jetbrains/kotlinx/kotlinx-coroutines-core-jvm/1.11.0/kotlinx-coroutines-core-jvm-1.11.0.jar");
    const futures = file(repository, "com/google/guava/listenablefuture/1.0/listenablefuture-1.0.jar");
    const emptyFutures = file(repository, "com/google/guava/listenablefuture/9999.0-empty-to-avoid-conflict-with-guava/listenablefuture-9999.0-empty-to-avoid-conflict-with-guava.jar");
    const sources = file(repository, "org/jetbrains/kotlinx/kotlinx-coroutines-core-jvm/1.9.0/kotlinx-coroutines-core-jvm-1.9.0-sources.jar");
    app.modules[0]!.runtimeClassPath = [ownOld, siblingTie, ownTie, coroutinesOld, futures, sources];
    library.modules[0]!.runtimeClassPath = [siblingNew, coroutinesNew, emptyFutures];
    const rClasses = path.join(stage, "r-classes");
    // Without Guava the empty stand-in would remove ListenableFuture: the real 1.0 ships instead.
    expect((await composePreviewInputs(app, target, models)).classPath).toEqual([rClasses, siblingNew, ownTie, coroutinesNew, futures, sources]);
    const guava = file(repository, "com/google/guava/guava/33.4.8-android/guava-33.4.8-android.jar");
    library.modules[0]!.runtimeClassPath.push(guava);
    expect((await composePreviewInputs(app, target, models)).classPath).toEqual([rClasses, siblingNew, ownTie, coroutinesNew, emptyFutures, sources, guava]);
  });

  test("Android's empty source selection uses all non-test production sets, not hardcoded main", () => {
    const manifest = decodeManifest(JSON.stringify({
      sources: { screen: { type: "source", paths: ["screen/**"] }, widgets: { type: "source", paths: ["widgets/**"] }, test: { paths: ["test/**"] } },
      android: { compileSdk: 36 }, artifacts: { app: { "@type": "elide.android.AndroidApk", sources: [] } },
    }));
    expect(packagedSourceSets(manifest, manifest.androidTargets.app!)).toEqual(["screen", "widgets"]);
    manifest.androidTargets.app!.sources = ["widgets", "missing"];
    expect(packagedSourceSets(manifest, manifest.androidTargets.app!)).toEqual(["widgets"]);
  });
});
