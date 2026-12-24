import { describe, expect, test } from "bun:test";
import { classifyElideFailure, compareElideVersions, decodeCapabilities, ElideCommandFailedError, isSupportedElideVersion, parseElideVersion } from "../src/index.js";

describe("parseElideVersion", () => {
  test("reads the release triple, ignoring a build suffix", () => {
    expect(parseElideVersion("1.5.1+db2bc827b")).toEqual({ major: 1, minor: 5, patch: 1 });
    expect(parseElideVersion("  1.5.3\n")).toEqual({ major: 1, minor: 5, patch: 3 });
  });

  test("a display string without a triple has no version", () => {
    expect(parseElideVersion("garbage")).toBeUndefined();
    expect(parseElideVersion("1.5")).toBeUndefined();
  });
});

describe("compareElideVersions", () => {
  test("orders by major, then minor, then patch", () => {
    const v = (major: number, minor: number, patch: number) => ({ major, minor, patch });
    expect(compareElideVersions(v(1, 5, 0), v(1, 5, 0))).toBe(0);
    expect(compareElideVersions(v(1, 4, 9), v(1, 5, 0))).toBeLessThan(0);
    expect(compareElideVersions(v(2, 0, 0), v(1, 9, 9))).toBeGreaterThan(0);
    expect(compareElideVersions(v(1, 5, 1), v(1, 5, 0))).toBeGreaterThan(0);
  });
});

describe("isSupportedElideVersion", () => {
  test("1.7.0 is the floor, and a pre-release suffix is ignored", () => {
    expect(isSupportedElideVersion("1.7.0")).toBe(true);
    expect(isSupportedElideVersion("1.7.0-rc.3")).toBe(true);
    expect(isSupportedElideVersion("1.8.1+db2bc827b")).toBe(true);
    expect(isSupportedElideVersion("1.6.4")).toBe(false);
  });

  test("an unparsable version is unsupported", () => {
    expect(isSupportedElideVersion("garbage")).toBe(false);
    expect(isSupportedElideVersion("")).toBe(false);
  });
});

describe("decodeCapabilities", () => {
  test("reads the version, components, flags and nested commands", () => {
    const caps = decodeCapabilities(JSON.stringify({
      version: "1.7.0",
      components: { python: { kind: "engine", availability: "installable", requires: [] } },
      globalFlags: [{ names: ["--jfr"], takesValue: true }],
      commands: { toolchain: { flags: [], commands: { list: { flags: [{ names: ["--json"] }] } } }, x: { advanced: true, aliases: ["y"], flags: [] } },
    }));
    expect(caps?.globalFlags).toEqual([{ names: ["--jfr"], takesValue: true }]);
    expect(caps?.commands.toolchain?.commands?.list?.flags).toEqual([{ names: ["--json"] }]);
    expect(caps?.commands.x).toEqual({ advanced: true, aliases: ["y"], flags: [] });
  });

  test("anything but an object with a string version is not an answer", () => {
    expect(decodeCapabilities("[]")).toBeUndefined();
    expect(decodeCapabilities('{"version":1}')).toBeUndefined();
    expect(decodeCapabilities("Usage: elide")).toBeUndefined();
  });
});

describe("classifyElideFailure", () => {
  const failure = (exitCode: number, stderr: string) => new ElideCommandFailedError(["run"], exitCode, stderr);

  test("a missing pinned release names the version `elide use` installs", () => {
    const e = classifyElideFailure(failure(1, "elide: /p/.elideversion pins Elide 1.6.4, which is not installed. Run 'elide use 1.6.4' to install it."));
    expect([e?.kind, e?.version]).toEqual(["pin-missing", "1.6.4"]);
  });

  test("an unreadable pin reports its first line", () => {
    const e = classifyElideFailure(failure(2, "elide: /p/.elideversion: 'garbage' is not an Elide version; expected a release\nmore"));
    expect([e?.kind, e?.detail]).toEqual(["pin-invalid", "elide: /p/.elideversion: 'garbage' is not an Elide version; expected a release"]);
  });

  test("a missing component names what `elide setup` installs", () => {
    const e = classifyElideFailure(failure(2, "Python support is not installed. Run 'elide setup python' to add it."));
    expect([e?.kind, e?.components, e?.force]).toEqual(["component", ["python"], false]);
    const forced = classifyElideFailure(failure(2, "Run 'elide setup jvm hotspot --force' to repair it."));
    expect([forced?.components, forced?.force]).toEqual([["jvm", "hotspot"], true]);
    const retried = classifyElideFailure(failure(2, "Python support is not installed. Run 'elide setup python' to add it.\n  Setup already ran for this command; try `elide setup python --force`."));
    expect([retried?.components, retried?.force]).toEqual([["python"], true]);
  });

  test("a rejected release reports its line; exit codes keep the other kinds apart", () => {
    expect(classifyElideFailure(failure(1, "x\nElide 1.7.0 does not satisfy project requirements (>=1.8)"))?.detail).toBe("Elide 1.7.0 does not satisfy project requirements (>=1.8)");
    expect(classifyElideFailure(failure(2, "Run 'elide use 1.6.4'"))).toBeUndefined();
    expect(classifyElideFailure(failure(1, "Run 'elide setup python'"))).toBeUndefined();
  });
});
