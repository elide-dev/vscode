import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ElideCli,
  ElideEnvironmentError,
  ElideNotFoundError,
  InvalidElideHomeError,
  distributionAt,
  forgetCapabilities,
  importedModules,
  isLockfileCurrent,
  lockfileDigest,
  lockfilesIn,
  outermostManifests,
  parseClasspath,
  resolveElideDistribution,
  UnsupportedElideVersionError,
} from "../src/index.js";

describe("resolveElideDistribution", () => {
  const files = new Set(["/custom/elide/bin/elide", "/home/u/.local/share/elide/bin/elide", "/usr/local/bin/elide"]);
  const base = { platform: "linux" as const, isFile: (p: string) => files.has(p) };

  test("an explicit home must be valid", () => {
    expect(() => resolveElideDistribution({ ...base, env: {}, explicitHome: "/nonexistent" })).toThrow(InvalidElideHomeError);
    expect(resolveElideDistribution({ ...base, env: {}, explicitHome: "/custom/elide" }).bin).toBe("/custom/elide/bin/elide");
  });

  test("ELIDE_HOME beats platform candidates, which beat PATH", () => {
    expect(resolveElideDistribution({ ...base, env: { HOME: "/home/u", ELIDE_HOME: "/custom/elide" } }).home).toBe("/custom/elide");
    expect(resolveElideDistribution({ ...base, env: { HOME: "/home/u" } }).home).toBe("/home/u/.local/share/elide");
    expect(resolveElideDistribution({ ...base, env: { HOME: "/nobody" }, which: () => "/usr/local/bin/elide" }).home).toBe("/usr/local");
  });

  test("reports every probed location when nothing is found", () => {
    expect(() => resolveElideDistribution({ ...base, env: { HOME: "/nobody" }, which: () => undefined })).toThrow(ElideNotFoundError);
  });
});

describe("parseClasspath", () => {
  test("splits on the delimiter, drops empties, resolves relative entries", () => {
    expect(parseClasspath(" /a/x.jar:rel/y.jar::/b/z.jar \n", "/proj", ":")).toEqual(["/a/x.jar", "/proj/rel/y.jar", "/b/z.jar"]);
    expect(parseClasspath("", "/proj", ":")).toEqual([]);
  });
});

describe("outermostManifests", () => {
  test("drops manifests nested inside another project, keeping discovery order", () => {
    expect(
      outermostManifests([
        "/proj/tools/elide.pkl",
        "/proj/elide.pkl",
        "/proj/samples/ktjvm/elide.pkl",
        "/proj/third_party/vendored/deep/elide.pkl",
      ]),
    ).toEqual(["/proj/elide.pkl"]);
  });

  test("keeps siblings and prefix-sharing roots", () => {
    expect(outermostManifests(["/w/app/elide.pkl", "/w/app-tests/elide.pkl", "/w/lib/elide.pkl"])).toEqual([
      "/w/app/elide.pkl",
      "/w/app-tests/elide.pkl",
      "/w/lib/elide.pkl",
    ]);
  });

  test("an outer manifest discovered last still shadows the inner ones", () => {
    expect(outermostManifests(["/w/a/b/elide.pkl", "/w/a/elide.pkl"])).toEqual(["/w/a/elide.pkl"]);
  });

  test("relative and non-normalized paths resolve before comparison", () => {
    const cwd = process.cwd();
    expect(outermostManifests(["elide.pkl", `${cwd}/sub/./elide.pkl`])).toEqual(["elide.pkl"]);
  });
});

describe("lockfileDigest", () => {
  const roots: string[] = [];
  /** A throwaway project root with an empty `.dev`; returns the `.dev` path, which is where lockfiles live. */
  const projectDev = (): string => {
    const root = mkdtempSync(path.join(tmpdir(), "elide-lock-"));
    roots.push(root);
    mkdirSync(path.join(root, ".dev"));
    return path.join(root, ".dev");
  };
  afterAll(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  test("a rewrite with the same content is not a change", async () => {
    const dev = projectDev();
    const root = path.dirname(dev);
    const lock = path.join(dev, "elide.lock.v2.bin");
    writeFileSync(lock, Buffer.from([1, 2, 3]));
    const before = await lockfileDigest(root);
    // What `elide run`/`elide test` do: write the same bytes back, moving only the mtime.
    writeFileSync(lock, Buffer.from([1, 2, 3]));
    const later = new Date(Date.now() + 60_000);
    utimesSync(lock, later, later);
    expect(await lockfileDigest(root)).toBe(before);

    writeFileSync(lock, Buffer.from([1, 2, 4]));
    expect(await lockfileDigest(root)).not.toBe(before);
  });

  test("covers every lockfile and ignores the rest of .dev", async () => {
    const dev = projectDev();
    const root = path.dirname(dev);
    writeFileSync(path.join(dev, "elide.lock.v2.bin"), "a");
    const single = await lockfileDigest(root);
    writeFileSync(path.join(dev, "elide.build.bin"), "irrelevant");
    expect(await lockfileDigest(root)).toBe(single);
    writeFileSync(path.join(dev, "elide.lock.v3.bin"), "b");
    expect(await lockfileDigest(root)).not.toBe(single);
    expect((await lockfilesIn(root)).map((f) => path.basename(f))).toEqual(["elide.lock.v2.bin", "elide.lock.v3.bin"]);
  });

  test("a project without lockfiles digests to a constant", async () => {
    expect(await lockfileDigest(path.dirname(projectDev()))).toBe(await lockfileDigest(path.dirname(projectDev())));
    expect(await lockfilesIn(path.dirname(projectDev()))).toEqual([]);
  });
});

describe("isLockfileCurrent", () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });
  const at = (file: string, secondsFromNow: number) => {
    const when = new Date(Date.now() + secondsFromNow * 1000);
    utimesSync(file, when, when);
  };
  /** A workspace installed a minute ago whose member imports a shared `versions.pkl`, itself importing more. */
  const installed = () => {
    const root = mkdtempSync(path.join(tmpdir(), "elide-current-"));
    roots.push(root);
    const files: Record<string, string> = {
      "elide.pkl": `amends "elide:project.pkl"\n// import "notes.pkl"\nimport "gone.pkl"\n`,
      "packages/ui/elide.pkl": `amends "elide:project.pkl"\n\nimport "elide:Android.pkl" as Android\nimport "../../versions.pkl"\n`,
      "versions.pkl": `import "elide:Android.pkl" as Android\nlocal compose = import("deps/compose.pkl")\n`,
      "deps/compose.pkl": `bom = "androidx.compose:compose-bom:2026.01.00"\n`,
      "notes.pkl": `text = "not imported"\n`,
      ".dev/elide.lock.v2.bin": "lock",
    };
    mkdirSync(path.join(root, ".dev", "dependencies"), { recursive: true });
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      writeFileSync(path.join(root, name), text);
      at(path.join(root, name), name.endsWith(".bin") ? -60 : -120);
    }
    return { root, manifests: [path.join(root, "elide.pkl"), path.join(root, "packages/ui/elide.pkl")] };
  };

  test("a module a manifest imports, directly or through another, counts like the manifest", async () => {
    const { root, manifests } = installed();
    expect(await isLockfileCurrent(root, manifests)).toBe(true);
    at(path.join(root, "deps/compose.pkl"), 0);
    expect(await isLockfileCurrent(root, manifests)).toBe(false);
    at(path.join(root, "deps/compose.pkl"), -120);
    at(path.join(root, "versions.pkl"), 0);
    expect(await isLockfileCurrent(root, manifests)).toBe(false);
  });

  test("a commented-out import does not count, and a missing one is the CLI's to report", async () => {
    const { root, manifests } = installed();
    at(path.join(root, "notes.pkl"), 0);
    expect(await isLockfileCurrent(root, manifests)).toBe(true);
    at(manifests[1]!, 0);
    expect(await isLockfileCurrent(root, manifests)).toBe(false);
  });

  test("importedModules lists every local module read, transitively, and no non-file scheme", async () => {
    const { root, manifests } = installed();
    const found = await importedModules(manifests);
    expect(found.sort()).toEqual(["deps/compose.pkl", "gone.pkl", "versions.pkl"].map((name) => path.join(root, name)));
  });

  test("importedModules skips a reference that names no file instead of failing", async () => {
    const { root, manifests } = installed();
    writeFileSync(manifests[0]!, `amends "elide:project.pkl"\nimport "bad%zz.pkl"\nimport "file://host/x.pkl"\nimport "gone.pkl"\n`);
    expect(await importedModules(manifests)).toContain(path.join(root, "gone.pkl"));
  });
});

describe("ElideCli capabilities and export", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  /** A CLI that records every argv and answers `info --json` with `info` (or rejects it, as a pre-1.7 release does). */
  const cliAnswering = (info: string | undefined, extra = "") => {
    const home = mkdtempSync(path.join(tmpdir(), "elide-home-"));
    const root = mkdtempSync(path.join(tmpdir(), "elide-proj-"));
    dirs.push(home, root);
    const log = path.join(root, "argv.log");
    mkdirSync(path.join(home, "bin"));
    writeFileSync(
      path.join(home, "bin", "elide"),
      `#!/bin/sh
echo "$*" >> "${log}"
${extra}
case "$*" in
  "info --json") ${info === undefined ? `echo "error: unexpected argument '--json' found" >&2; exit 2` : `echo '${info}'`} ;;
  "project export") echo '{"name":"app"}' ;;
  *) echo "elide $1: unknown" >&2; exit 2 ;;
esac
`,
    );
    chmodSync(path.join(home, "bin", "elide"), 0o755);
    return {
      cli: new ElideCli(distributionAt(home), root),
      argv: (): string[] => readFileSync(log, "utf8").trim().split("\n"),
    };
  };
  const info = (version: string) => JSON.stringify({ version, components: { python: { kind: "engine", availability: "installable" } }, globalFlags: [{ names: ["--debug"] }], commands: { check: { flags: [{ names: ["--fix"] }] } } });

  test("the project is exported by `project export`", async () => {
    const { cli, argv } = cliAnswering(info("1.7.0"));
    expect((await cli.manifest()).name).toBe("app");
    expect(argv()).toEqual(["project export"]);
  });

  test("capabilities are asked once per binary and project root, until a pin there changes", async () => {
    const { cli, argv } = cliAnswering(info("1.7.0-rc.3"));
    expect(await cli.version()).toBe("1.7.0-rc.3");
    const caps = await new ElideCli(cli.dist, cli.projectRoot).capabilities();
    expect(caps.commands.check?.flags).toEqual([{ names: ["--fix"] }]);
    expect(caps.components.python?.kind).toBe("engine");
    expect(argv()).toEqual(["info --json"]);
    forgetCapabilities(path.dirname(cli.projectRoot));
    await cli.capabilities();
    expect(argv()).toEqual(["info --json", "info --json"]);
  });

  test("a CLI that cannot answer `info --json` is an unsupported release", async () => {
    await expect(cliAnswering(undefined).cli.capabilities()).rejects.toBeInstanceOf(UnsupportedElideVersionError);
    await expect(cliAnswering("not json").cli.capabilities()).rejects.toBeInstanceOf(UnsupportedElideVersionError);
  });

  test("a missing pinned release keeps its own error", async () => {
    const { cli } = cliAnswering(info("1.7.0"), `echo "elide: .elideversion pins Elide 1.6.4, which is not installed. Run 'elide use 1.6.4' to install it." >&2; exit 1`);
    const error = await cli.capabilities().then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(ElideEnvironmentError);
    expect((error as ElideEnvironmentError).version).toBe("1.6.4");
  });
});

describe("ElideCli command observers", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  const cli = (script: string) => {
    const home = mkdtempSync(path.join(tmpdir(), "elide-home-"));
    const root = mkdtempSync(path.join(tmpdir(), "elide-proj-"));
    dirs.push(home, root);
    mkdirSync(path.join(home, "bin"));
    writeFileSync(path.join(home, "bin", "elide"), `#!/bin/sh\n${script}\n`);
    chmodSync(path.join(home, "bin", "elide"), 0o755);
    return new ElideCli(distributionAt(home), root);
  };

  const observe = () => {
    const seen: { argv: readonly string[]; lines: string[]; exitCode?: number | null }[] = [];
    return {
      seen,
      onCommand: (argv: readonly string[]) => {
        const entry: (typeof seen)[number] = { argv, lines: [] };
        seen.push(entry);
        return {
          line: (line: string, stderr: boolean) => entry.lines.push(`${stderr ? "err" : "out"} ${line}`),
          record: (record: { type: string }) => entry.lines.push(`record ${record.type}`),
          end: ({ exitCode }: { exitCode: number | null }) => { entry.exitCode = exitCode; },
        };
      },
    };
  };

  test("a command whose stdout is its result shows the observer only what it printed for a person", async () => {
    const observer = observe();
    const entries = await cli(`echo "/a.jar:/b.jar"; echo "resolving" >&2`).classpath("main", "compile", { onCommand: observer.onCommand });
    expect(entries).toEqual(["/a.jar", "/b.jar"]);
    expect(observer.seen).toEqual([{ argv: ["classpath", "main:compile"], lines: ["err resolving"], exitCode: 0 }]);
  });

  test("a build shows every line, and a failure still ends its observation with the exit code", async () => {
    const observer = observe();
    await expect(cli(`echo "compiled"; echo "✗ Build failed in (1.0s)" >&2; exit 3`).build(["app"], { onCommand: observer.onCommand })).rejects.toThrow();
    // Independent pipes can deliver stdout and stderr in either order.
    expect(observer.seen).toHaveLength(1);
    const { lines, ...command } = observer.seen[0]!;
    expect(command).toEqual({ argv: ["build", "app"], exitCode: 3 });
    expect([...lines].sort()).toEqual(["err ✗ Build failed in (1.0s)", "out compiled"]);
  });

  test("progress records reach the observer as records, and everyone else as the text they stand for", async () => {
    const observer = observe();
    const lines: string[] = [];
    const records = [
      `{"type":"task-started","task":"app:compile-kotlin-main","project":"app","message":"Compiling Kotlin sources","time":1}`,
      `{"type":"message","level":"error","text":"error: kotlinc: Unresolved reference 'x'.\\nIn file: src/Main.kt:3:5","file":"/p/src/Main.kt","line":3,"column":5,"time":2}`,
      `{"type":"build-finished","outcome":"failure","exitCode":1,"durationMs":3000,"message":"Build failed","time":3}`,
    ];
    const failure = cli(`cat >&2 <<'EOF'\n${records.join("\n")}\n{"not":"a record"}\nEOF\nexit 1`)
      .build(["app"], { onCommand: observer.onCommand, onLine: (line) => lines.push(line) });
    const error = await failure.then(() => undefined, (e: unknown) => e as Error);
    const text = ["error: kotlinc: Unresolved reference 'x'.", "In file: /p/src/Main.kt:3:5", "✗ Build failed in 3.0s", `{"not":"a record"}`];
    expect(lines).toEqual(text);
    expect(observer.seen[0]!.lines).toEqual([
      "record task-started",
      "record message", ...text.slice(0, 2).map((line) => `err ${line}`),
      "record build-finished", `err ${text[2]}`,
      `err ${text[3]}`,
    ]);
    expect(error?.message).toEndWith(text.join("\n"));
  });

  test("every process asks for progress records unless the caller picks another mode", async () => {
    const elide = cli(`echo "$ELIDE_PROGRESS"`);
    expect((await elide.run(["build"])).stdout).toBe("json\n");
    expect((await elide.run(["build"], { env: { ELIDE_PROGRESS: "plain" } })).stdout).toBe("plain\n");
  });

  // Real processes and the real termination grace period: the point is how the OS process group is torn down.
  test("a cancelled command settles once its grace period is over, even when a forked process ignores SIGTERM", async () => {
    const elide = cli(`trap "exit 143" TERM\n(trap "" TERM; sleep 60) &\necho ready\nwhile true; do sleep 0.1; done`);
    const abort = new AbortController();
    const started = performance.now();
    await expect(elide.run(["build"], { signal: abort.signal, onLine: () => abort.abort(new Error("cancelled")) })).rejects.toThrow("cancelled");
    expect(performance.now() - started).toBeLessThan(15_000);
  }, 20_000);
});

describe("ElideCli.classpaths", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  const cli = () => {
    const home = mkdtempSync(path.join(tmpdir(), "elide-home-"));
    const root = mkdtempSync(path.join(tmpdir(), "elide-proj-"));
    dirs.push(home, root);
    const log = path.join(root, "argv.log");
    mkdirSync(path.join(home, "bin"));
    writeFileSync(
      path.join(home, "bin", "elide"),
      `#!/bin/sh
echo "$*" >> "${log}"
case "$*" in
  *broken*) echo "no such source set" >&2; exit 1 ;;
  "classpath --json"*) echo '{"main:compile":["/m2/a.jar","lib/b.jar"],"main:runtime":["/m2/a.jar","/m2/r.jar"]}' ;;
esac
`,
    );
    chmodSync(path.join(home, "bin", "elide"), 0o755);
    return {
      cli: new ElideCli(distributionAt(home), root),
      root,
      argv: (): string[] => readFileSync(log, "utf8").trim().split("\n"),
    };
  };

  test("every query is answered from one process", async () => {
    const { cli: elide, root, argv } = cli();
    expect(await elide.classpaths(["main:compile", "main:runtime"])).toEqual(new Map([
      ["main:compile", ["/m2/a.jar", path.join(root, "lib/b.jar")]],
      ["main:runtime", ["/m2/a.jar", "/m2/r.jar"]],
    ]));
    expect(argv()).toEqual(["classpath --json main:compile main:runtime"]);
  });

  test("a query that cannot be resolved fails the call", async () => {
    const { cli: elide } = cli();
    await expect(elide.classpaths(["main:compile", "broken:provided"])).rejects.toThrow(/no such source set/);
  });
});
