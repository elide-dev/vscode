import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { ManifestParseError, decodeManifest, effectiveType, sourceSetPlatform } from "../src/index.js";

const whiplash = readFileSync(path.join(import.meta.dir, "fixtures", "manifest-whiplash.json"), "utf8");
/** `elide project export` of a project of the workspace sample, printed by Elide 1.7.0-rc.3. */
const workspaceManifest = (project: string) => readFileSync(path.join(import.meta.dir, "fixtures", "workspace", `${project}.json`), "utf8");

describe("decodeManifest", () => {
  test("decodes the CLI's @type-discriminated unions", () => {
    const m = decodeManifest(whiplash);
    expect(m.name).toBe("elide");
    expect(m.kotlin?.compilerOptions?.languageVersion).toEqual({ kind: "version", value: "2.4" });
    expect(m.kotlin?.apiLevel).toEqual({ kind: "auto" });
    expect(m.kotlin?.compilerOptions?.freeCompilerArgs).toEqual(["-Xcontext-parameters"]);
    expect(m.toolchain).toEqual({ bun: "1.4.0", java: "25.0.3+9" });
    expect(m.dependencies.localRepository).toBe(".dev/m2");
    expect(decodeManifest(JSON.stringify({ toolchain: { rust: { version: "nightly-2026-10-09" } } })).toolchain).toEqual({ rust: "nightly-2026-10-09" });
    expect(decodeManifest("{}").dependencies.localRepository).toBeUndefined();
  });

  test("source sets: spec, bare glob, spec with resources, other", () => {
    const m = decodeManifest(whiplash);
    expect(m.sources.main).toEqual({
      type: "source",
      platform: "jvm",
      paths: ["packages/base/main/**/*.kt", "packages/generated/main/**/*.java", ".dev/codegen/jvm/sources/**/*.java"],
      dependsOn: [],
      resources: {},
    });
    expect(m.sources.test).toEqual({ type: "source", platform: "jvm", paths: ["packages/base/test/**/*.kt"], dependsOn: [], resources: {} });
    expect(effectiveType("test", m.sources.test!)).toBe("test");
    expect(m.sources.examples?.type).toBe("example");
    expect(m.sources.examples?.resources).toEqual({ "examples/res": "examples/res" });
    expect(m.sources.docs?.type).toBe("other");
  });

  test("schema defaults apply when sources are absent", () => {
    const m = decodeManifest("{}");
    expect(Object.keys(m.sources)).toEqual(["main", "test"]);
    expect(m.sources.main?.paths).toEqual(["src/**.*"]);
    expect(m.sources.test?.type).toBe("test");
    expect(m.entrypoint).toEqual([]);
    expect(m.scripts).toEqual({});
  });

  test("jvm target variants", () => {
    const of = (target: unknown) => decodeManifest(JSON.stringify({ jvm: { target } })).jvm?.target;
    expect(of({ "@type": "elide.jvm.JvmTargetLevel.OfInt", value: 21 })).toEqual({ kind: "version", major: 21 });
    expect(of({ "@type": "elide.jvm.JvmTargetLevel.OfFloat", value: 1.8 })).toEqual({ kind: "version", major: 8 });
    expect(of({ "@type": "elide.jvm.JvmTargetLevel.OfFloat", value: 17.0 })).toEqual({ kind: "version", major: 17 });
    expect(of({ "@type": "elide.jvm.JvmTargetLevel.Latest" })).toEqual({ kind: "latest" });
    expect(of(undefined)).toEqual({ kind: "auto" });
  });

  test("entrypoints and scripts", () => {
    const m = decodeManifest(JSON.stringify({ entrypoint: ["src/main.kt"], scripts: { dev: "elide serve" }, jvm: { main: "app.MainKt" } }));
    expect(m.entrypoint).toEqual(["src/main.kt"]);
    expect(m.scripts).toEqual({ dev: "elide serve" });
    expect(m.jvm?.main).toBe("app.MainKt");
  });

  test("a workspace root declares its members, and nothing else of a member", () => {
    const root = decodeManifest(workspaceManifest("root"));
    expect(root.workspaceMembers).toEqual(["model", "parser", "report", "cli"]);
    expect(root.projectReferences).toEqual([]);
    expect(root.jars).toEqual({});
    const member = decodeManifest(workspaceManifest("cli"));
    expect(member.workspaceMembers).toEqual([]);
    expect(decodeManifest("{}").workspaceMembers).toEqual([]);
  });

  test("project references, with or without an artifact, and the JARs a member declares", () => {
    const cli = decodeManifest(workspaceManifest("cli"));
    expect(cli.projectReferences).toEqual([
      { project: "parser", test: false, provided: false },
      { project: "report", artifact: "report", test: false, provided: false },
    ]);
    expect(cli.jars).toEqual({ cli: { sources: ["main"] } });
    // Coordinates are not references; the root pins the version this one omits.
    expect(decodeManifest(workspaceManifest("report")).projectReferences).toEqual([{ project: "model", test: false, provided: false }]);
  });

  const ref = (project: string, artifact?: string) => ({
    "@type": "elide.dependencies.DependencyEntry.OfProjectArtifact",
    value: { project, ...(artifact ? { artifact } : {}) },
  });
  const member = (project: string) => ({ "@type": "elide.dependencies.DependencyRequest.OfProjectArtifact", value: { project } });
  const group = (use: string | undefined, consumers: string | undefined, ...projects: string[]) => ({
    "@type": "elide.dependencies.DependencyGroup",
    ...(use ? { use: { kind: use } } : {}),
    ...(consumers ? { consumers: { kind: consumers } } : {}),
    requests: projects.map(member),
  });

  test("a reference's group and owning source set decide whether it is a test or compile-only one", () => {
    const m = decodeManifest(JSON.stringify({
      dependencies: [
        ref("api"),
        { "@type": "elide.dependencies.DependencyEntry.OfString", value: "maven:g:a:1" },
        group("compileOnly", undefined, "annotations"),
        group("annotationProcessor", undefined, "processor"),
        group("kotlinCompilerPlugin", undefined, "plugin"),
        group(undefined, "jvmHostTests", "fixtures"),
        group("compileOnly", "tests", "test-only"),
        group(undefined, "androidInstrumentedTests", "device"),
        group(undefined, "kotlinNative", "native"),
      ],
      sources: {
        main: { "@type": "elide.sources.SourceSetSpec", paths: ["src/main/**"] },
        test: { "@type": "elide.sources.SourceSetSpec", paths: ["src/test/**"], dependencies: [ref("api"), ref("helpers", "jar")] },
        androidTest: { "@type": "elide.sources.SourceSetSpec", paths: ["src/androidTest/**"], dependencies: [ref("device")] },
      },
    }));
    expect(m.projectReferences).toEqual([
      { project: "api", test: false, provided: false },
      { project: "annotations", test: false, provided: true },
      { project: "fixtures", test: true, provided: false },
      { project: "test-only", test: true, provided: false },
      { project: "api", test: true, provided: false, sourceSet: "test" },
      { project: "helpers", artifact: "jar", test: true, provided: false, sourceSet: "test" },
    ]);
  });

  test("references of a set named tests are test references unless its declared type says otherwise", () => {
    const decode = (type?: string) => decodeManifest(JSON.stringify({
      sources: { tests: { "@type": "elide.sources.SourceSetSpec", ...(type ? { type } : {}), dependencies: [ref("api")] } },
    })).projectReferences;
    expect(decode()).toEqual([{ project: "api", test: true, provided: false, sourceSet: "tests" }]);
    expect(decode("source")).toEqual([{ project: "api", test: false, provided: false, sourceSet: "tests" }]);
  });

  test("an annotation processor group with requests is what makes a project generate sources", () => {
    expect(decodeManifest(JSON.stringify({ dependencies: [group("annotationProcessor", undefined, "processor")] })).hasAnnotationProcessors).toBe(true);
    expect(decodeManifest(JSON.stringify({ dependencies: [group("annotationProcessor", undefined)] })).hasAnnotationProcessors).toBeUndefined();
  });

  test("source-set platforms: declared, else by name in a project declaring ios", () => {
    const sources = { main: { paths: [] }, commonMain: { paths: [] }, iosMain: { paths: [] }, shared: { paths: [], platform: "common" } };
    const jvm = decodeManifest(JSON.stringify({ sources }));
    expect(Object.values(jvm.sources).map((set) => set.platform)).toEqual(["jvm", "jvm", "jvm", "common"]);
    const mixed = decodeManifest(JSON.stringify({ ios: {}, jvm: {}, sources }));
    expect(Object.values(mixed.sources).map((set) => set.platform)).toEqual(["jvm", "common", "ios", "common"]);
    expect(sourceSetPlatform(mixed, "iosTest")).toBe("ios");
    const iosOnly = decodeManifest(JSON.stringify({ ios: {}, sources, artifacts: { app: { "@type": "elide.ios.IosApp" }, fw: { "@type": "elide.kotlin.Framework" } } }));
    expect(iosOnly.iosOnly).toBe(true);
    expect(iosOnly.sources.main?.platform).toBe("ios");
    expect(decodeManifest(JSON.stringify({ ios: {}, artifacts: { jar: { "@type": "elide.jvm.Jar" } } })).iosOnly).toBe(false);
  });

  test("editor types are kept current unless `dev.types` or `flags.types` is off", () => {
    expect(decodeManifest("{}").typesDisabled).toBe(false);
    expect(decodeManifest(JSON.stringify({ dev: { types: false } })).typesDisabled).toBe(true);
    expect(decodeManifest(JSON.stringify({ flags: { types: false } })).typesDisabled).toBe(true);
  });

  test("rejects malformed JSON", () => {
    expect(() => decodeManifest("not json")).toThrow(ManifestParseError);
    expect(() => decodeManifest("[]")).toThrow(ManifestParseError);
  });
});
