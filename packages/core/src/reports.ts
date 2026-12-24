import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OUTPUT_DIR } from "./elide.js";
import type { ElideOptionValue } from "./invocation.js";
import { isObject } from "./manifest.js";

/**
 * Run reports: `elide build`, `test` and `check` end with `Report: <page> (<how>)` on stderr and write `reports.json`,
 * the index of every report file of the run, beside the pages.
 */

const REPORT_HINT = /^Report: (.+?) \((?:open it in a browser; (.+?) lists every file|it lists every file this run wrote)\)$/;

/** What a `Report:` line names: the page to open and the index of the run, as printed (relative to the cwd). */
export interface ReportHint {
  page: string;
  index: string;
}

export function parseReportHint(line: string): ReportHint | undefined {
  const m = REPORT_HINT.exec(line.trim());
  return m ? { page: m[1]!, index: m[2] ?? m[1]! } : undefined;
}

export interface ReportEntry {
  kind: string;
  format: string;
  /** Relative to the run directory. */
  path: string;
}

export interface ReportIndex {
  outcome?: string;
  complete: boolean;
  reports: ReportEntry[];
}

/** `reports.json`; `undefined` unless it is schema version 1. */
export function decodeReportIndex(text: string): ReportIndex | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(raw) || raw.schemaVersion !== 1) return undefined;
  const reports = (Array.isArray(raw.reports) ? raw.reports : []).flatMap((entry): ReportEntry[] =>
    isObject(entry) && typeof entry.kind === "string" && typeof entry.format === "string" && typeof entry.path === "string"
      ? [{ kind: entry.kind, format: entry.format, path: entry.path }] : []);
  return { ...(typeof raw.outcome === "string" ? { outcome: raw.outcome } : {}), complete: raw.complete === true, reports };
}

/** The index of the run in `runDir`, read from disk. */
export function readReportIndex(runDir: string): ReportIndex | undefined {
  try {
    return decodeReportIndex(readFileSync(path.join(runDir, "reports.json"), "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * The directory of the newest run of the project at `root` that holds the file `holding` (relative; any run when
 * absent): the greatest such one under `.dev/reports/runs/`, else `.dev/reports` itself when it holds a run's index
 * (Elide 1.7 writes one run there) and `holding`.
 */
export function newestRun(root: string, holding?: string): string | undefined {
  const reports = path.join(root, OUTPUT_DIR, "reports");
  const holds = (dir: string) => holding === undefined || isFile(path.join(dir, holding));
  let runs: string[] = [];
  try {
    runs = readdirSync(path.join(reports, "runs"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  } catch {
    // No run directories.
  }
  for (const run of runs.reverse()) {
    const dir = path.join(reports, "runs", run);
    if (holds(dir)) return dir;
  }
  return existsSync(path.join(reports, "reports.json")) && holds(reports) ? reports : undefined;
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * `elide test` options that reproduce one saved case: the id under `mode`, and `--no-report`, so the run neither
 * overwrites nor removes the report holding the ids. Elide accepts only report options beside an id, so every other
 * configured option is turned off (`false` drops it from argv).
 */
export function reproductionOptions(
  mode: "replay" | "resume" | "rerun",
  id: string,
  configured: Readonly<Record<string, ElideOptionValue>> = {},
): Record<string, ElideOptionValue> {
  const options: Record<string, ElideOptionValue> = {};
  for (const key of Object.keys(configured)) if (key !== "reporter" && key !== "reporter-outfile") options[key] = false;
  return { ...options, [mode]: id, "no-report": true, ...(mode === "rerun" ? { "allow-test-effects": true } : {}) };
}

/** The run directory a `Report:` hint names, resolved against the directory the command ran in. */
export function hintRunDir(hint: ReportHint, cwd: string): string {
  return path.dirname(path.resolve(cwd, hint.index));
}

export interface SarifFinding {
  tool: string;
  ruleId?: string;
  level: "error" | "warning" | "note";
  message: string;
  /** Absolute path. */
  file: string;
  /** 1-based; the end is absent when the tool gave none. */
  startLine: number;
  startColumn: number;
  endLine?: number;
  endColumn?: number;
}

/** SARIF 2.1.0 results; locations are read against `%SRCROOT%` when the run declares it, else `projectRoot`. */
export function decodeSarif(text: string, projectRoot: string): SarifFinding[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  if (!isObject(raw) || !Array.isArray(raw.runs)) return [];
  const findings: SarifFinding[] = [];
  for (const run of raw.runs) {
    if (!isObject(run)) continue;
    const driver = isObject(run.tool) && isObject(run.tool.driver) ? run.tool.driver : {};
    const tool = typeof driver.name === "string" ? driver.name : "elide";
    const bases = isObject(run.originalUriBaseIds) ? run.originalUriBaseIds : {};
    const srcroot = isObject(bases["%SRCROOT%"]) && typeof bases["%SRCROOT%"].uri === "string" ? bases["%SRCROOT%"].uri : undefined;
    const base = srcroot ? (srcroot.startsWith("file:") ? fileUrlPath(srcroot) ?? projectRoot : path.resolve(projectRoot, srcroot)) : projectRoot;
    for (const result of Array.isArray(run.results) ? run.results : []) {
      if (!isObject(result)) continue;
      const location = Array.isArray(result.locations) && isObject(result.locations[0]) ? result.locations[0] : undefined;
      const physical = location && isObject(location.physicalLocation) ? location.physicalLocation : undefined;
      const artifact = physical && isObject(physical.artifactLocation) ? physical.artifactLocation : undefined;
      if (typeof artifact?.uri !== "string") continue;
      const file = artifact.uri.startsWith("file:") ? fileUrlPath(artifact.uri) : path.resolve(base, decodeURIComponent(artifact.uri));
      if (file === undefined) continue;
      const region = physical && isObject(physical.region) ? physical.region : {};
      const num = (v: unknown) => (typeof v === "number" ? v : undefined);
      const level = result.level === "warning" || result.level === "note" ? result.level : "error";
      findings.push({
        tool,
        ...(typeof result.ruleId === "string" ? { ruleId: result.ruleId } : {}),
        level,
        message: isObject(result.message) && typeof result.message.text === "string" ? result.message.text : "",
        file,
        startLine: num(region.startLine) ?? 1,
        startColumn: num(region.startColumn) ?? 1,
        ...(num(region.endLine) !== undefined ? { endLine: num(region.endLine) } : {}),
        ...(num(region.endColumn) !== undefined ? { endColumn: num(region.endColumn) } : {}),
      });
    }
  }
  return findings;
}

/** A failed test a later run can reproduce: `--replay`, `--resume` or `--rerun` with the id the report gave it. */
export interface Reproduction {
  id: string;
  name: string;
  file?: string;
  suite: string[];
  replayId?: string;
  resumeId?: string;
  rerunId?: string;
}

/** The cases of `tests/report.json` with at least one reproduction id; a `null` id is none. */
export function decodeReproductions(text: string): Reproduction[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  const tests = isObject(raw) && isObject(raw.tests) && Array.isArray(raw.tests.tests) ? raw.tests.tests
    : isObject(raw) && Array.isArray(raw.cases) ? raw.cases : [];
  return tests.flatMap((test): Reproduction[] => {
    if (!isObject(test) || typeof test.name !== "string") return [];
    const ids = Object.fromEntries((["replayId", "resumeId", "rerunId"] as const).flatMap((key) => (typeof test[key] === "string" ? [[key, test[key]]] : [])));
    if (Object.keys(ids).length === 0) return [];
    const suite = isObject(test.suite) && Array.isArray(test.suite.items) ? test.suite.items.filter((s): s is string => typeof s === "string") : [];
    return [{ id: typeof test.id === "string" ? test.id : test.name, name: test.name, ...(typeof test.file === "string" ? { file: test.file } : {}), suite, ...ids }];
  });
}

/** The reproductions of the run in `runDir`: its `tests/report.json`, else its `tests/replays.json`. */
export function readReproductions(runDir: string): Reproduction[] {
  for (const file of ["report.json", "replays.json"]) {
    try {
      const found = decodeReproductions(readFileSync(path.join(runDir, "tests", file), "utf8"));
      if (found.length > 0) return found;
    } catch {
      // Not written by this run.
    }
  }
  return [];
}


/** The path a `file:` URI names; `undefined` for one that names no local path. */
function fileUrlPath(uri: string): string | undefined {
  try {
    return fileURLToPath(uri);
  } catch {
    return undefined;
  }
}
