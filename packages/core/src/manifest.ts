import { ManifestParseError } from "./errors.js";

/**
 * Decoded `elide project export` output.
 *
 * The CLI serializes its Pkl-derived project model with kotlinx.serialization (`encodeDefaults=false`,
 * `explicitNulls=false`, discriminator `"@type"`), so absent keys mean schema defaults and unions arrive as objects
 * carrying an `@type`. Only the fields the IDE integration consumes are modelled; unknown keys are ignored.
 */
export interface Manifest {
  name?: string;
  description?: string;
  version?: string;
  entrypoint: string[];
  scripts: Record<string, string>;
  jvm?: JvmSettings;
  kotlin?: KotlinSettings;
  /** The `android` block, when the project declares one; its presence is what makes a project an Android one. */
  android?: AndroidSettings;
  sources: Record<string, SourceSet>;
  /** `dependencyResolution.maven.localRepository`: where Maven dependencies install, relative to the project. */
  dependencies: { localRepository?: string };
  /** Pinned tool versions by tool name (`java`, `node`, …): `toolchain[name]`, or its `version`. */
  toolchain: Record<string, string>;
  /** Whether the project declares an `ios` block. */
  ios: boolean;
  /** An iOS-only project: `ios` without `android` or `jvm`, building only iOS, Kotlin/Native and archive artifacts. */
  iosOnly: boolean;
  /**
   * `dev.types = false` (builds do not keep the editor types in `.dev/types/` current) or `flags { types = false }`
   * (no automatic flag types).
   */
  typesDisabled: boolean;
  /**
   * Directories of the member projects this manifest declares, relative to the directory holding it. A manifest that
   * declares members is the root of a workspace; every other one declares none, members included: Elide workspaces
   * are exactly two layers deep.
   */
  workspaceMembers: string[];
  /**
   * Every `project("name")` reference that puts the other project on a JVM classpath of this one, distinct, in
   * declaration order: the project's `dependencies`, then each source set's.
   */
  projectReferences: ProjectReference[];
  /** JAR artifacts, keyed by the name they are declared under. */
  jars: Record<string, JarArtifact>;
  /** Android application, bundle, library and dynamic-feature artifacts. */
  androidTargets: Record<string, AndroidArtifact>;
  /** Compile tasks must run during sync to expose annotation-processor generated declarations. */
  hasAnnotationProcessors?: boolean;
}

/**
 * A reference from one project of a workspace to an artifact another one builds: `project("core")`, or
 * `project("core").artifact("fat")`.
 */
export interface ProjectReference {
  /** Name of the project declaring the artifact. */
  project: string;
  /** Name of the artifact; absent when the reference leaves the choice to a project declaring exactly one JAR. */
  artifact?: string;
  /** Whether only the tests consume it: a test selection, or a test source set's own `dependencies`. */
  test: boolean;
  /** `deps.compileOnly(…)` outside the tests: on the compile path only. */
  provided: boolean;
  /** The source set whose own `dependencies` declare it; absent for the project's `dependencies`. */
  sourceSet?: string;
}

/** A `Jvm.Jar` entry of the manifest's `artifacts`. */
export interface JarArtifact {
  /** Output name, which overrides the key the artifact is declared under. */
  name?: string;
  /** Source sets packaged into the JAR; empty means the default one. */
  sources: string[];
}

/**
 * The `android` block: which SDK the project builds against, and the virtual device its run targets boot.
 *
 * A manifest declaring this block builds for Android — the pipeline is keyed off its presence, not off the artifact
 * kinds — so a project may declare it and no Android artifact at all, which compiles against the platform.
 */
export interface AndroidSettings {
  /** Declared SDK root, read against the project root; absent falls back to the environment and the conventional location. */
  sdk?: string;
  /** API level the project compiles, links and dexes against. */
  compileSdk: number;
  /** Oldest API level the dex output runs on; absent dexes for {@link compileSdk}. */
  minSdk?: number;
  /** Build-tools release supplying `aapt2`, `d8`, `zipalign` and `apksigner`; absent resolves one from the installation. */
  buildTools?: string;
  hilt?: boolean;
  /** Package name of the generated `R` and `BuildConfig`, and the application id unless one is declared. */
  namespace?: string;
  device: AndroidDeviceSettings;
}

/** An ABI an emulator system image is built for. */
export type AndroidAbi = "arm64-v8a" | "x86_64" | "armeabi-v7a" | "x86";

/** The `android.device` block: the virtual device `android-avd`, `android-emulator` and `android-run-*` drive. */
export interface AndroidDeviceSettings {
  /** AVD name (`device.name`); absent takes the project's own name. */
  avd?: string;
  /** System image in `sdkmanager` package form; absent derives one from the compile SDK and the host ABI. */
  systemImage?: string;
  /** ABI of the derived system image; ignored when {@link systemImage} is declared. */
  abi?: AndroidAbi;
  /** Hardware profile the AVD is cut from, as `avdmanager list device` names it. */
  deviceProfile: string;
}

/** An installable APK, application bundle, library archive, or bundle feature module. */
export type AndroidArtifactKind = "apk" | "aab" | "aar" | "feature";

/** An Android artifact entry in the manifest. */
export interface AndroidArtifact {
  kind: AndroidArtifactKind;
  /** Output file name, which overrides the `<key>.apk` / `<key>.aab` / `<key>.aar` Elide derives. */
  name?: string;
  /** Source sets packaged into the artifact; empty selects every production source set. */
  sources: string[];
  /** Android manifest of the artifact, relative to the project root. */
  manifestFile: string;
  /** Resource directories `aapt2` compiles; empty means `src/main/res` when it exists. */
  resources: string[];
  /** Directories packaged verbatim under `assets/`; empty means `src/main/assets` when it exists. */
  assets: string[];
  /** Native-library roots laid out as `<abi>/lib<name>.so`; empty means `src/main/jniLibs` when it exists. */
  jniLibs: string[];
  /** `minify`: the artifact is shrunk and obfuscated by R8, which also publishes an obfuscation mapping. */
  minify: boolean;
  /** An APK declaring `instrumentation`: a test APK whose instrumented tests `android-test-<key>` runs. */
  instrumentation?: boolean;
  /** Dynamic feature artifact keys included by an app bundle. */
  features?: string[];
  /** Base app bundle artifact for a dynamic feature. */
  base?: string;
  delivery?: "install-time" | "on-demand";
  featureDependencies?: string[];
}

export interface JvmSettings {
  main?: string;
  target: JvmTarget;
  javaHome?: string;
  java?: { release?: number | string; source?: number | string };
}

export interface KotlinSettings {
  apiLevel: KotlinLevel;
  languageLevel: KotlinLevel;
  /** Enable the language server's matching Compose compiler plugin. */
  compose?: boolean;
  compilerOptions?: { apiVersion: KotlinLevel; languageVersion: KotlinLevel; freeCompilerArgs: string[] };
}

export type SourceSetType = "source" | "test" | "example" | "other";

/** What a source set compiles for; only `jvm` sets are modules of the editor's project model. */
export type SourceSetPlatform = "jvm" | "ios" | "common";

export interface SourceSet {
  type: SourceSetType;
  /** The set's platform; {@link decodeManifest} resolves it for every set it declares ({@link sourceSetPlatform}). */
  platform?: SourceSetPlatform;
  paths: string[];
  dependsOn: string[];
  /** Resource paths, keyed by the path they are read from; only JVM source sets declare them. */
  resources: Record<string, string>;
}

export type JvmTarget = { kind: "auto" | "latest" | "stable" } | { kind: "version"; major: number };
export type KotlinLevel = { kind: "auto" | "latest" | "stable" } | { kind: "version"; value: string };

export const TEST_SOURCE_SET = "test";

/** Default source sets the schema applies when the manifest declares none. */
export const DEFAULT_SOURCES: Record<string, SourceSet> = {
  main: { type: "source", paths: ["src/**.*"], dependsOn: [], resources: {} },
  test: { type: "test", paths: ["test/**.*"], dependsOn: [], resources: {} },
};

/** A set literally named `test` is a test source set regardless of its declared type. */
export function effectiveType(name: string, set: SourceSet): SourceSetType {
  return name === TEST_SOURCE_SET ? "test" : set.type;
}

/**
 * The platform of the source set `name`: its declared `platform`, else `jvm` for a project without `ios`; in one
 * with it, `common…` sets are common, `ios…` sets and every set of an iOS-only project are iOS, the rest JVM.
 */
export function sourceSetPlatform(manifest: Pick<Manifest, "sources" | "ios" | "iosOnly">, name: string): SourceSetPlatform {
  const declared = Object.hasOwn(manifest.sources, name) ? manifest.sources[name]?.platform : undefined;
  if (declared) return declared;
  if (!manifest.ios) return "jvm";
  if (name.startsWith("common")) return "common";
  if (name.startsWith("ios") || manifest.iosOnly) return "ios";
  return "jvm";
}

type Json = Record<string, unknown>;

/** Whether `v` is a JSON object (not an array). */
export function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function typeTag(v: Json): string {
  const t = v["@type"];
  return typeof t === "string" ? t : "";
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((e): e is string => typeof e === "string") : [];
}

function stringMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isObject(v)) return out;
  for (const [k, val] of Object.entries(v)) if (typeof val === "string") out[k] = val;
  return out;
}

/** Group uses whose `project(…)` members reach no JVM classpath of this project. */
const NON_CLASSPATH_USES = new Set(["taskInputs", "kotlinCompilerPlugin", "annotationProcessor", "rewriteRecipe", "javascriptDev", "pythonExtra"]);
/** Group selections no JVM module of this project consumes. */
const NON_JVM_SELECTIONS = new Set(["androidInstrumentedTests", "kotlinNative"]);
const TEST_SELECTIONS = new Set(["jvmHostTests", "tests"]);

const DEPENDENCY_GROUP = "elide.dependencies.DependencyGroup";

function projectArtifact(entry: unknown): { project: string; artifact?: string } | undefined {
  if (!isObject(entry) || !typeTag(entry).endsWith(".OfProjectArtifact") || !isObject(entry.value)) return undefined;
  const { project, artifact } = entry.value;
  return typeof project === "string" ? { project, ...(typeof artifact === "string" ? { artifact } : {}) } : undefined;
}

function kindOf(v: unknown): string | undefined {
  return isObject(v) && typeof v.kind === "string" ? v.kind : undefined;
}

/** Each `project(…)` reference of `entries`, with the `use` and `consumers` kinds of the group holding it. */
function* references(entries: unknown): Generator<{ reference: { project: string; artifact?: string }; use?: string; sel?: string }> {
  if (!Array.isArray(entries)) return;
  for (const entry of entries) {
    if (isObject(entry) && typeTag(entry) === DEPENDENCY_GROUP) {
      const use = kindOf(entry.use);
      const sel = kindOf(entry.consumers);
      for (const member of Array.isArray(entry.requests) ? entry.requests : []) {
        const reference = projectArtifact(member);
        if (reference) yield { reference, ...(use ? { use } : {}), ...(sel ? { sel } : {}) };
      }
      continue;
    }
    const reference = projectArtifact(entry);
    if (reference) yield { reference };
  }
}

/** The JVM-classpath `project(…)` references of the project's and each source set's `dependencies`. */
function decodeProjectReferences(raw: Json): ProjectReference[] {
  const found: ProjectReference[] = [];
  const seen = new Set<string>();
  const lists: [unknown, string | undefined][] = [[raw.dependencies, undefined]];
  if (isObject(raw.sources)) {
    for (const [name, set] of Object.entries(raw.sources)) if (isObject(set)) lists.push([set.dependencies, name]);
  }
  for (const [entries, owner] of lists) {
    // Elide reads a set's type as declared, else inferred from its name (`spec.type ?: inferType(name)`).
    const declared = owner !== undefined && isObject(raw.sources) && isObject(raw.sources[owner]) ? raw.sources[owner].type : undefined;
    const ownerIsTest = owner !== undefined && (typeof declared === "string" ? declared === "test" : ["test", "tests"].includes(owner.toLowerCase()));
    for (const { reference, use, sel } of references(entries)) {
      if (use && NON_CLASSPATH_USES.has(use)) continue;
      if ((sel && NON_JVM_SELECTIONS.has(sel)) || owner === "androidTest") continue;
      const test = (sel !== undefined && TEST_SELECTIONS.has(sel)) || ownerIsTest;
      const decoded: ProjectReference = { ...reference, test, provided: !test && use === "compileOnly", ...(owner ? { sourceSet: owner } : {}) };
      const key = JSON.stringify(decoded);
      if (seen.has(key)) continue;
      seen.add(key);
      found.push(decoded);
    }
  }
  return found;
}

/** Whether some `dependencies` list holds an `annotationProcessor` group with requests. */
function declaresAnnotationProcessors(raw: Json): boolean {
  const lists = [raw.dependencies, ...(isObject(raw.sources) ? Object.values(raw.sources).map((set) => (isObject(set) ? set.dependencies : undefined)) : [])];
  return lists.some((entries) => Array.isArray(entries) && entries.some((entry) =>
    isObject(entry) && typeTag(entry) === DEPENDENCY_GROUP && kindOf(entry.use) === "annotationProcessor" && Array.isArray(entry.requests) && entry.requests.length > 0));
}

/** `@type` prefixes and tags of the artifacts an iOS-only project may declare. */
const IOS_ARTIFACT_TAGS = new Set(["elide.kotlin.Framework", "elide.kotlin.Klib", "elide.kotlin.NativeExecutable", "elide.artifacts.Archive", "elide.artifacts.Sbom"]);

function buildsOnlyIos(artifacts: unknown): boolean {
  if (!isObject(artifacts)) return true;
  return Object.values(artifacts).every((artifact) => {
    const tag = isObject(artifact) ? typeTag(artifact) : "";
    return tag.startsWith("elide.ios.") || IOS_ARTIFACT_TAGS.has(tag);
  });
}

function decodeJars(v: unknown): Record<string, JarArtifact> {
  const jars: Record<string, JarArtifact> = {};
  if (!isObject(v)) return jars;
  for (const [key, artifact] of Object.entries(v)) {
    if (!isObject(artifact) || typeTag(artifact) !== "elide.jvm.Jar") continue;
    jars[key] = { ...(typeof artifact.name === "string" ? { name: artifact.name } : {}), sources: strings(artifact.sources) };
  }
  return jars;
}

/** `@type` of each Android artifact entry, and the archive each publishes. */
const ANDROID_TAGS: Record<string, AndroidArtifactKind> = {
  "elide.android.AndroidApk": "apk",
  "elide.android.AndroidAab": "aab",
  "elide.android.AndroidAar": "aar",
  "elide.android.AndroidFeature": "feature",
};

/** Android manifest an artifact declaring none is built from, and the hardware profile its AVD is cut from. */
const DEFAULT_ANDROID_MANIFEST = "src/main/AndroidManifest.xml";
const DEFAULT_DEVICE_PROFILE = "pixel_6";

const ANDROID_ABIS: readonly AndroidAbi[] = ["arm64-v8a", "x86_64", "armeabi-v7a", "x86"];

function decodeAndroidTargets(v: unknown): Record<string, AndroidArtifact> {
  const targets: Record<string, AndroidArtifact> = {};
  if (!isObject(v)) return targets;
  for (const [key, artifact] of Object.entries(v)) {
    if (!isObject(artifact)) continue;
    const kind = ANDROID_TAGS[typeTag(artifact)];
    if (!kind) continue;
    targets[key] = {
      kind,
      ...(typeof artifact.name === "string" ? { name: artifact.name } : {}),
      sources: strings(artifact.sources),
      manifestFile: typeof artifact.manifestFile === "string" ? artifact.manifestFile : DEFAULT_ANDROID_MANIFEST,
      resources: strings(artifact.resources),
      assets: strings(artifact.assets),
      jniLibs: strings(artifact.jniLibs),
      minify: artifact.minify === true,
      ...(kind === "apk" && isObject(artifact.instrumentation) ? { instrumentation: true } : {}),
      ...(kind === "aab" ? { features: strings(artifact.features) } : {}),
      ...(kind === "feature" ? {
        ...(typeof artifact.base === "string" ? { base: artifact.base } : {}),
        delivery: artifact.delivery === "install-time" ? "install-time" as const : "on-demand" as const,
        featureDependencies: strings(artifact.featureDependencies),
      } : {}),
    };
  }
  return targets;
}

/**
 * The `android` block. `compileSdk` is the one field the schema requires, so a block without it is not one the CLI
 * would have accepted and is read as no block at all.
 */
function decodeAndroid(v: unknown): AndroidSettings | undefined {
  if (!isObject(v) || typeof v.compileSdk !== "number") return undefined;
  const device = isObject(v.device) ? v.device : {};
  const abi = typeof device.abi === "string" ? ANDROID_ABIS.find((a) => a === device.abi) : undefined;
  return {
    ...(typeof v.sdk === "string" ? { sdk: v.sdk } : {}),
    ...(v.hilt === true ? { hilt: true } : {}),
    ...(typeof v.namespace === "string" ? { namespace: v.namespace } : {}),
    compileSdk: v.compileSdk,
    ...(typeof v.minSdk === "number" ? { minSdk: v.minSdk } : {}),
    ...(typeof v.buildTools === "string" ? { buildTools: v.buildTools } : {}),
    device: {
      ...(typeof device.name === "string" ? { avd: device.name } : {}),
      ...(typeof device.systemImage === "string" ? { systemImage: device.systemImage } : {}),
      ...(abi ? { abi } : {}),
      deviceProfile: typeof device.deviceProfile === "string" ? device.deviceProfile : DEFAULT_DEVICE_PROFILE,
    },
  };
}

function decodeSourceSet(v: unknown): SourceSet | undefined {
  if (typeof v === "string") return { type: "source", paths: [v], dependsOn: [], resources: {} };
  if (!isObject(v)) return undefined;
  if (typeTag(v) === "elide.sources.SourceSet.OfString") {
    return typeof v.value === "string" ? { type: "source", paths: [v.value], dependsOn: [], resources: {} } : undefined;
  }
  const rawType = typeof v.type === "string" ? v.type.toLowerCase() : "source";
  const type: SourceSetType =
    rawType === "test" || rawType === "example" || rawType === "other" ? rawType : "source";
  const platform = v.platform === "jvm" || v.platform === "ios" || v.platform === "common" ? v.platform : undefined;
  return { type, ...(platform ? { platform } : {}), paths: strings(v.paths), dependsOn: strings(v.dependsOn), resources: decodeResources(v.resources) };
}

/** `resources`: a list of paths (`OfString`) and `{ from }` roots, each keyed by itself. */
function decodeResources(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(v)) return out;
  for (const entry of v) {
    const from = typeof entry === "string" ? entry : !isObject(entry) ? undefined : typeof entry.value === "string" ? entry.value : typeof entry.from === "string" ? entry.from : undefined;
    if (from !== undefined) out[from] = from;
  }
  return out;
}

function decodeJvmTarget(v: unknown): JvmTarget {
  if (!isObject(v)) return { kind: "auto" };
  const tag = typeTag(v);
  if (tag.endsWith(".Latest")) return { kind: "latest" };
  if (tag.endsWith(".Stable")) return { kind: "stable" };
  if (tag.endsWith(".OfInt") && typeof v.value === "number") return { kind: "version", major: v.value };
  if (tag.endsWith(".OfFloat") && typeof v.value === "number") {
    // The schema spells Java 8 and 9 as 1.8 / 1.9: the fractional part is the feature version.
    if (v.value < 2) return { kind: "version", major: Math.round((v.value - 1) * 10) };
    return { kind: "version", major: Math.trunc(v.value) };
  }
  return { kind: "auto" };
}

function decodeKotlinLevel(v: unknown): KotlinLevel {
  if (typeof v === "string") return decodeKotlinLevelString(v);
  if (!isObject(v)) return { kind: "auto" };
  const tag = typeTag(v);
  if (tag.endsWith(".VLatest")) return { kind: "latest" };
  if (tag.endsWith(".VStable")) return { kind: "stable" };
  if (tag.endsWith(".VAuto")) return { kind: "auto" };
  const m = /\.V(\d+)_(\d+)$/.exec(tag);
  if (m) return { kind: "version", value: `${m[1]}.${m[2]}` };
  if (tag.endsWith(".OfString") && typeof v.value === "string") return decodeKotlinLevelString(v.value);
  return { kind: "auto" };
}

function decodeKotlinLevelString(s: string): KotlinLevel {
  const lower = s.trim().toLowerCase();
  if (lower === "auto" || lower === "") return { kind: "auto" };
  if (lower === "latest") return { kind: "latest" };
  if (lower === "stable") return { kind: "stable" };
  return { kind: "version", value: s.trim() };
}

/** A `toolchain` entry: a version string, `OfString`, or settings with a `version`. */
function decodeTool(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (isObject(v) && typeof v.value === "string") return v.value;
  if (isObject(v) && typeof v.version === "string") return v.version;
  return undefined;
}

/** Decode the JSON the CLI exports for a project. Throws {@link ManifestParseError} on malformed input. */
export function decodeManifest(text: string): Manifest {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new ManifestParseError(e instanceof Error ? e.message : String(e), e);
  }
  if (!isObject(raw)) throw new ManifestParseError("top-level value is not an object");

  const sources: Record<string, SourceSet> = {};
  if (isObject(raw.sources)) {
    for (const [name, v] of Object.entries(raw.sources)) {
      const set = decodeSourceSet(v);
      if (set) sources[name] = set;
    }
  } else {
    Object.assign(sources, structuredClone(DEFAULT_SOURCES));
  }

  let jvm: JvmSettings | undefined;
  if (isObject(raw.jvm)) {
    const java = isObject(raw.jvm.java) ? raw.jvm.java : undefined;
    jvm = {
      main: typeof raw.jvm.main === "string" ? raw.jvm.main : undefined,
      target: decodeJvmTarget(raw.jvm.target),
      javaHome: typeof raw.jvm.javaHome === "string" ? raw.jvm.javaHome : undefined,
      java: java
        ? {
            release: typeof java.release === "number" || typeof java.release === "string" ? java.release : undefined,
            source: typeof java.source === "number" || typeof java.source === "string" ? java.source : undefined,
          }
        : undefined,
    };
  }

  let kotlin: KotlinSettings | undefined;
  if (isObject(raw.kotlin)) {
    const co = isObject(raw.kotlin.compilerOptions) ? raw.kotlin.compilerOptions : undefined;
    kotlin = {
      apiLevel: decodeKotlinLevel(raw.kotlin.apiLevel),
      languageLevel: decodeKotlinLevel(raw.kotlin.languageLevel),
      ...(isObject(raw.kotlin.features) && raw.kotlin.features.compose === true ? { compose: true } : {}),
      compilerOptions: co
        ? {
            apiVersion: decodeKotlinLevel(co.apiVersion),
            languageVersion: decodeKotlinLevel(co.languageVersion),
            freeCompilerArgs: strings(co.freeCompilerArgs),
          }
        : undefined,
    };
  }

  const toolchain: Record<string, string> = {};
  if (isObject(raw.toolchain)) {
    for (const [k, v] of Object.entries(raw.toolchain)) {
      const version = decodeTool(v);
      if (version !== undefined) toolchain[k] = version;
    }
  }

  const resolution = isObject(raw.dependencyResolution) ? raw.dependencyResolution : undefined;
  const maven = isObject(resolution?.maven) ? resolution.maven : undefined;
  const ios = isObject(raw.ios);
  const iosOnly = ios && !isObject(raw.android) && !isObject(raw.jvm) && buildsOnlyIos(raw.artifacts);
  for (const [name, set] of Object.entries(sources)) set.platform = sourceSetPlatform({ sources, ios, iosOnly }, name);

  return {
    name: typeof raw.name === "string" ? raw.name : undefined,
    description: typeof raw.description === "string" ? raw.description : undefined,
    version: typeof raw.version === "string" ? raw.version : undefined,
    entrypoint: strings(raw.entrypoint),
    scripts: stringMap(raw.scripts),
    jvm,
    kotlin,
    android: decodeAndroid(raw.android),
    sources,
    dependencies: typeof maven?.localRepository === "string" ? { localRepository: maven.localRepository } : {},
    toolchain,
    ios,
    iosOnly,
    typesDisabled: (isObject(raw.dev) && raw.dev.types === false) || (isObject(raw.flags) && raw.flags.types === false),
    workspaceMembers: isObject(raw.workspace) ? strings(raw.workspace.members) : [],
    projectReferences: decodeProjectReferences(raw),
    jars: decodeJars(raw.artifacts),
    androidTargets: decodeAndroidTargets(raw.artifacts),
    ...(declaresAnnotationProcessors(raw) ? { hasAnnotationProcessors: true } : {}),
  };
}
