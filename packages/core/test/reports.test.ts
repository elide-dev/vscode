import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { decodeReportIndex, decodeReproductions, decodeSarif, elideInvocationArgs, hintRunDir, newestRun, parseReportHint, reproductionOptions } from "../src/index.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("run reports", () => {
  test("the Report line names the page and the index of the run", () => {
    const hint = parseReportHint("Report: .dev/reports/check/index.html (open it in a browser; .dev/reports/reports.json lists every file)");
    expect(hint).toEqual({ page: ".dev/reports/check/index.html", index: ".dev/reports/reports.json" });
    expect(hintRunDir(hint!, "/p")).toBe("/p/.dev/reports");
    expect(parseReportHint("Report: /r/runs/1/reports.json (it lists every file this run wrote)")).toEqual({ page: "/r/runs/1/reports.json", index: "/r/runs/1/reports.json" });
    expect(parseReportHint("Reports: x")).toBeUndefined();
  });

  test("the index lists each report by kind and format; another schema is not read", () => {
    const index = decodeReportIndex(JSON.stringify({ schemaVersion: 1, outcome: "failed", complete: true, reports: [{ kind: "check", format: "sarif", path: "check/check.sarif" }, { kind: 1 }] }));
    expect(index).toEqual({ outcome: "failed", complete: true, reports: [{ kind: "check", format: "sarif", path: "check/check.sarif" }] });
    expect(decodeReportIndex(JSON.stringify({ schemaVersion: 2, reports: [] }))).toBeUndefined();
  });

  test("the newest run is the greatest run directory, else the reports directory holding an index", () => {
    const root = mkdtempSync(path.join(tmpdir(), "elide-reports-"));
    dirs.push(root);
    expect(newestRun(root)).toBeUndefined();
    mkdirSync(path.join(root, ".dev/reports"), { recursive: true });
    writeFileSync(path.join(root, ".dev/reports/reports.json"), "{}");
    expect(newestRun(root)).toBe(path.join(root, ".dev/reports"));
    for (const run of ["20261224T100000", "20261224T090000"]) mkdirSync(path.join(root, ".dev/reports/runs", run), { recursive: true });
    expect(newestRun(root)).toBe(path.join(root, ".dev/reports/runs/20261224T100000"));
  });

  test("the newest run holding a test report is found past a later run without one", () => {
    const root = mkdtempSync(path.join(tmpdir(), "elide-reports-"));
    dirs.push(root);
    const runs = path.join(root, ".dev/reports/runs");
    mkdirSync(path.join(runs, "0aaaaaaaaaa/tests"), { recursive: true });
    writeFileSync(path.join(runs, "0aaaaaaaaaa/tests/report.json"), JSON.stringify({ tests: { tests: [{ name: "t", replayId: "r" }] } }));
    mkdirSync(path.join(runs, "0bbbbbbbbbb"), { recursive: true });
    writeFileSync(path.join(runs, "0bbbbbbbbbb/reports.json"), "{}");
    expect(newestRun(root, "tests/report.json")).toBe(path.join(runs, "0aaaaaaaaaa"));
    expect(newestRun(root)).toBe(path.join(runs, "0bbbbbbbbbb"));

    const flat = mkdtempSync(path.join(tmpdir(), "elide-reports-"));
    dirs.push(flat);
    mkdirSync(path.join(flat, ".dev/reports"), { recursive: true });
    writeFileSync(path.join(flat, ".dev/reports/reports.json"), "{}");
    expect(newestRun(flat, "tests/report.json")).toBeUndefined();
  });

  test("a reproduction writes no report and drops every configured option but the reporter", () => {
    expect(reproductionOptions("rerun", "ab", { bail: 2, report: "html", reporter: "console" }))
      .toEqual({ bail: false, report: false, rerun: "ab", "no-report": true, "allow-test-effects": true });
    expect(elideInvocationArgs("test", { options: reproductionOptions("replay", "ab", { bail: 2 }) })).toEqual(["test", "--replay=ab", "--no-report"]);
  });

  test("a file URI in SARIF is decoded to its path", () => {
    const sarif = { runs: [{ results: [{ message: { text: "m" }, locations: [{ physicalLocation: { artifactLocation: { uri: pathToFileURL("/tmp/a b/A.java").href } } }] }] }] };
    expect(decodeSarif(JSON.stringify(sarif), "/p")[0]?.file).toBe("/tmp/a b/A.java");
  });

  test("SARIF findings from `elide check` (Elide 1.7.0-rc.3) resolve against the project", () => {
    const findings = decodeSarif(readFileSync(path.join(import.meta.dir, "fixtures", "check.sarif"), "utf8"), "/p");
    expect(findings[0]).toEqual({
      tool: "google-java-format", ruleId: "format", level: "error", message: "File is not formatted",
      file: "/p/src/test/com/example/HelloTest.java", startLine: 2, startColumn: 1, endLine: 2, endColumn: 23,
    });
    expect(new Set(findings.map((f) => f.tool))).toContain("javac");
    const based = decodeSarif(JSON.stringify({ runs: [{ tool: { driver: { name: "ruff" } }, originalUriBaseIds: { "%SRCROOT%": { uri: "file:///src/" } },
      results: [{ ruleId: "F401", level: "note", message: { text: "unused" }, locations: [{ physicalLocation: { artifactLocation: { uri: "a.py" }, region: { startLine: 3, startColumn: 2 } } }] }] }] }), "/p");
    expect(based).toEqual([{ tool: "ruff", ruleId: "F401", level: "note", message: "unused", file: "/src/a.py", startLine: 3, startColumn: 2 }]);
  });

  test("only cases with a reproduction id are listed; a null id is none", () => {
    const id = "4b8522e9be1c622abaf1e28d00802786af6a6233a8764802128172d808dbbefd";
    const cases = decodeReproductions(JSON.stringify({ tests: { tests: [
      { id: "math.test.ts␟adds", name: "adds", file: "math.test.ts", suite: { items: ["math"] }, replayId: id, resumeId: id, rerunId: null },
      { id: "math.test.ts␟ok", name: "ok", file: "math.test.ts", suite: { items: [] }, replayId: null, resumeId: null, rerunId: null },
    ] } }));
    expect(cases).toEqual([{ id: "math.test.ts␟adds", name: "adds", file: "math.test.ts", suite: ["math"], replayId: id, resumeId: id }]);
  });
});
