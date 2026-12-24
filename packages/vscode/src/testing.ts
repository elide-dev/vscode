import type { ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ElideCli,
  ElideCommandFailedError,
  TapParser,
  elideInvocationArgs,
  isPathUnder,
  jvmTestNamePattern,
  loadCoverage,
  loadCoverageArtifact,
  mergeElideInvocationOptions,
  normalizePath,
  parseTapLabel,
  resolveElideDistribution,
  scanJvmTestSource,
  type FileCoverageData,
  type ScannedTestClass,
  type TapDiagnostics,
  type TapEvent,
} from "@elide/ide-core";
import * as vscode from "vscode";
import { configuredInvocation, readConfig } from "./config.js";
import { launchWithJdwp, resolveAttachType } from "./debug.js";
import { isJetBrainsDebugger } from "./jetbrains.js";
import type { ElideUi } from "./output.js";
import type { ElideProject, ElideWorkspace } from "./projects.js";

/** Test sources are scanned with a delay while the user types, so a keystroke does not re-parse the file. */
const RESCAN_DEBOUNCE_MS = 300;
const SOURCE_GLOB = "**/*.{kt,java}";
const JVM_SOURCE = /\.(?:kt|java)$/;
/** A stack frame in a failure's detail block: `at sample.MainTest.failing(MainTest.kt:15)`. */
const DETAIL_LOCATION = /\((\w+\.(?:kt|java)):(\d+)\)/;
/** How much of a failed run's stderr is shown on the test items it never reported a result for. */
const STDERR_TAIL_LINES = 20;

type Outcome = "passed" | "failed" | "skipped" | "errored";

/**
 * Item ids grouped by outcome, filled while a run reports results; a coverage run adds the covered and total
 * statements of every file it published.
 */
export type TestRunSummary = Record<Outcome, string[]> & { coverage?: Record<string, { covered: number; total: number }> };

/** What `activate` exposes for the extension-host integration test. */
export interface ElideTestApi {
  runAll(options?: { coverage?: boolean }): Promise<TestRunSummary>;
}

/** Item ids: `p:<root>` project, `c:<root>:<binaryName>` class, `m:<root>:<binaryName>#<method>` test method. */
const projectItemId = (root: string): string => `p:${root}`;
const methodItemId = (root: string, binaryName: string, method: string): string => `m:${root}:${binaryName}#${method}`;

/** Everything a run does for one project: which tests were asked for, and which leaves they cover. */
interface RunGroup {
  project: ElideProject;
  projectItem: vscode.TestItem;
  /**
   * Project items whose tests the invocation runs: the project's own, plus its members' when it is a workspace root
   * run whole, since `elide test` at a root runs every project of the workspace.
   */
  coveredItems: vscode.TestItem[];
  /** Nothing narrower than the project was selected: run the whole suite instead of a `-t` pattern. */
  wholeProject: boolean;
  targets: { binaryName: string; method?: string }[];
  leaves: vscode.TestItem[];
}

/**
 * Test Explorer for JVM tests of Elide projects.
 *
 * Discovery is static: the test source roots of the project model are scanned for JUnit declarations, so the tree is
 * populated without compiling or running anything. A run shells out to `elide test --reporter=tap` and maps the TAP
 * stream back onto those items; the Debug profile runs the same command under a JDWP agent and attaches, and the
 * Coverage profile adds `--coverage` and publishes run-local coverage, falling back to reports under `.dev`.
 */
export class ElideTestController implements vscode.Disposable {
  private readonly controller = vscode.tests.createTestController("elide", "Elide");
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly rescans = new Map<string, NodeJS.Timeout>();
  /** Discovery is serialized: a refresh triggered while one runs waits for it instead of racing its item updates. */
  private queue: Promise<void> = Promise.resolve();
  /** Statement details of each published file, read back when the editor asks for them. */
  private readonly coverageDetails = new WeakMap<vscode.FileCoverage, vscode.StatementCoverage[]>();
  private readonly coverageProfile: vscode.TestRunProfile;

  constructor(
    private readonly workspace: ElideWorkspace,
    private readonly ui: ElideUi,
    /** Attach sessions and the Elide process each owns, shared with the debug configuration provider. */
    private readonly sessions: Map<string, ChildProcess>,
  ) {
    this.controller.refreshHandler = () => this.refreshAll();
    const handler = (request: vscode.TestRunRequest, token: vscode.CancellationToken) => void this.run(request, token);
    this.controller.createRunProfile("Run", vscode.TestRunProfileKind.Run, handler, true);
    this.controller.createRunProfile("Debug", vscode.TestRunProfileKind.Debug, handler, true);
    this.coverageProfile = this.controller.createRunProfile("Run with Coverage", vscode.TestRunProfileKind.Coverage, handler, true);
    this.coverageProfile.loadDetailedCoverage = async (_run, file) => this.coverageDetails.get(file) ?? [];

    const watcher = vscode.workspace.createFileSystemWatcher(SOURCE_GLOB);
    this.subscriptions.push(
      watcher,
      watcher.onDidCreate((uri) => this.scheduleRescan(uri)),
      watcher.onDidChange((uri) => this.scheduleRescan(uri)),
      watcher.onDidDelete((uri) => this.forget(uri)),
      // An unsaved edit is what the user sees in the gutter; the watcher only reports the file once it is written.
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.contentChanges.length > 0) this.scheduleRescan(e.document.uri);
      }),
      // A new model can add, move or drop test source roots.
      this.workspace.onDidChange(() => void this.refreshAll()),
    );
  }

  dispose(): void {
    for (const timer of this.rescans.values()) clearTimeout(timer);
    this.rescans.clear();
    for (const d of this.subscriptions) d.dispose();
    this.controller.dispose();
  }

  /** Run every discovered test of every project, reporting the outcome per item id (used by the integration test). */
  async runAll(options: { coverage?: boolean } = {}): Promise<TestRunSummary> {
    await this.refreshAll();
    const include = [...this.controller.items].map(([, item]) => item);
    const summary: TestRunSummary = { passed: [], failed: [], skipped: [], errored: [], ...(options.coverage ? { coverage: {} } : {}) };
    if (include.length === 0) return summary;
    const cancellation = new vscode.CancellationTokenSource();
    try {
      await this.run(new vscode.TestRunRequest(include, undefined, options.coverage ? this.coverageProfile : undefined), cancellation.token, summary);
    } finally {
      cancellation.dispose();
    }
    return summary;
  }

  // --- discovery -------------------------------------------------------------------------------------------------

  refreshAll(): Promise<void> {
    this.queue = this.queue.then(async () => {
      try {
        await this.refreshNow();
      } catch (e) {
        this.ui.log(`test discovery failed: ${describe(e)}`);
      }
    });
    return this.queue;
  }

  private async refreshNow(): Promise<void> {
    const live = new Set<string>();
    for (const project of this.workspace.projects) {
      // Without a model the test source roots are unknown; the project appears once its first sync resolves.
      if (!project.model) continue;
      live.add(projectItemId(project.root));
      await this.refreshProject(project);
    }
    const stale = [...this.controller.items].filter(([id]) => !live.has(id));
    for (const [id] of stale) this.controller.items.delete(id);
  }

  private async refreshProject(project: ElideProject): Promise<void> {
    const item = this.projectItem(project);
    const files = new Set<string>();
    for (const dir of testDirs(project)) {
      const found = await vscode.workspace.findFiles(new vscode.RelativePattern(vscode.Uri.file(dir), SOURCE_GLOB));
      for (const uri of found) files.add(uri.fsPath);
    }
    // Full rebuild: items of files that were deleted or moved out of a test root go with it.
    item.children.replace([]);
    for (const file of [...files].sort()) await this.scan(item, project, vscode.Uri.file(file));
  }

  private async scan(projectItem: vscode.TestItem, project: ElideProject, uri: vscode.Uri): Promise<void> {
    const text = await readSource(uri);
    if (text === undefined) {
      deleteFileItems(projectItem, uri.fsPath);
      return;
    }
    const language = path.extname(uri.fsPath) === ".java" ? "java" : "kotlin";
    this.applyScan(projectItem, project, uri, scanJvmTestSource(text, language).classes);
  }

  private applyScan(projectItem: vscode.TestItem, project: ElideProject, uri: vscode.Uri, classes: readonly ScannedTestClass[]): void {
    deleteFileItems(projectItem, uri.fsPath);
    // Declaration order: an enclosing class is always created before the classes nested in it.
    const created = new Map<string, vscode.TestItem>();
    for (const cls of classes) {
      const nested = cls.binaryName.lastIndexOf("$");
      const parent = (nested > 0 ? created.get(cls.binaryName.slice(0, nested)) : undefined) ?? projectItem;
      const item = this.controller.createTestItem(`c:${project.root}:${cls.binaryName}`, cls.simpleName, uri);
      item.range = new vscode.Range(cls.line, 0, cls.line, 0);
      parent.children.add(item);
      created.set(cls.binaryName, item);
      for (const method of cls.methods) {
        const child = this.controller.createTestItem(methodItemId(project.root, cls.binaryName, method.name), method.name, uri);
        child.range = new vscode.Range(method.line, 0, method.line, 0);
        item.children.add(child);
      }
    }
  }

  private scheduleRescan(uri: vscode.Uri): void {
    if (uri.scheme !== "file" || !JVM_SOURCE.test(uri.fsPath)) return;
    const project = this.testProjectFor(uri);
    if (!project) return;
    const key = uri.fsPath;
    clearTimeout(this.rescans.get(key));
    this.rescans.set(
      key,
      setTimeout(() => {
        this.rescans.delete(key);
        const item = this.controller.items.get(projectItemId(project.root));
        if (item) void this.scan(item, project, uri);
      }, RESCAN_DEBOUNCE_MS),
    );
  }

  private forget(uri: vscode.Uri): void {
    if (!JVM_SOURCE.test(uri.fsPath)) return;
    for (const [, item] of this.controller.items) deleteFileItems(item, uri.fsPath);
  }

  /**
   * The project whose test source roots contain `uri`, if any: the one with the deepest such root, since a workspace
   * root's patterns may reach into the directories of its members.
   */
  private testProjectFor(uri: vscode.Uri): ElideProject | undefined {
    const file = normalizePath(uri.fsPath);
    let best: { project: ElideProject; depth: number } | undefined;
    for (const project of this.workspace.projects) {
      for (const dir of testDirs(project)) {
        if (isPathUnder(file, dir) && (!best || dir.length > best.depth)) best = { project, depth: dir.length };
      }
    }
    return best?.project;
  }

  private projectItem(project: ElideProject): vscode.TestItem {
    const id = projectItemId(project.root);
    const label = project.model?.name ?? path.basename(project.root);
    const existing = this.controller.items.get(id);
    if (existing) {
      if (existing.label !== label) existing.label = label;
      return existing;
    }
    const item = this.controller.createTestItem(id, label);
    item.description = path.basename(project.root);
    this.controller.items.add(item);
    return item;
  }

  // --- running ---------------------------------------------------------------------------------------------------

  private async run(request: vscode.TestRunRequest, token: vscode.CancellationToken, summary?: TestRunSummary): Promise<void> {
    const run = this.controller.createTestRun(request);
    let coverageDirectory: string | undefined;
    try {
      if (request.profile?.kind === vscode.TestRunProfileKind.Coverage) {
        coverageDirectory = await mkdtemp(path.join(tmpdir(), "elide-coverage-"));
      }
      let invocation = 0;
      for (const group of this.groupByProject(request)) {
        if (token.isCancellationRequested) break;
        const coverageFile = coverageDirectory ? path.join(coverageDirectory, `${invocation++}.json`) : undefined;
        await this.runGroup(run, request, group, token, summary, coverageFile);
      }
    } finally {
      run.end();
      if (coverageDirectory) await rm(coverageDirectory, { recursive: true, force: true });
    }
  }

  /** Split the request into one invocation per project; an item selects its project through its ancestors. */
  private groupByProject(request: vscode.TestRunRequest): RunGroup[] {
    const excluded = new Set((request.exclude ?? []).map((i) => i.id));
    const selected = request.include ? [...request.include] : [...this.controller.items].map(([, item]) => item);
    const groups = new Map<string, RunGroup>();
    for (const item of selected) {
      if (excluded.has(item.id)) continue;
      const projectItem = rootItemOf(item);
      const project = this.workspace.projectAt(projectItem.id.slice(2));
      if (!project) continue;
      let group = groups.get(projectItem.id);
      if (!group) {
        group = { project, projectItem, coveredItems: [projectItem], wholeProject: false, targets: [], leaves: [] };
        groups.set(projectItem.id, group);
      }
      if (item === projectItem) group.wholeProject = true;
      const target = targetOf(item);
      if (target) group.targets.push(target);
      collectLeaves(item, excluded, group.leaves);
    }
    // Nothing narrower than a project item resolved to a `-t` target (e.g. only a dynamic label item was selected).
    for (const group of groups.values()) if (group.targets.length === 0) group.wholeProject = true;
    this.absorbMembers(groups, excluded);
    return [...groups.values()];
  }

  /**
   * `elide test` run whole at a workspace root runs the tests of every member as well: a member is then not run on
   * its own a second time, and all of its tests are reported by the root's run. Run with a `-t` pattern, the root's
   * invocation stays its own, since the pattern only names what was selected there.
   *
   * A whole run cannot leave out excluded tests, so a project with any of them in reach runs a pattern of the tests
   * still included instead, and each of its members then runs on its own.
   */
  private absorbMembers(groups: Map<string, RunGroup>, excluded: ReadonlySet<string>): void {
    const pending = [...groups.values()];
    for (let group = pending.shift(); group; group = pending.shift()) {
      if (!group.wholeProject) continue;
      const memberItems = this.workspace
        .membersOf(group.project.root)
        .map((member) => this.controller.items.get(projectItemId(member.root)))
        .filter((item): item is vscode.TestItem => item !== undefined);
      if (excluded.size > 0 && [group.projectItem, ...memberItems].some((item) => reachesExcluded(item, excluded))) {
        group.wholeProject = false;
        group.targets = [];
        includedTargets(group.projectItem, excluded, group.targets);
        if (group.targets.length === 0) groups.delete(group.projectItem.id);
        for (const memberItem of memberItems) {
          if (groups.has(memberItem.id) || excluded.has(memberItem.id)) continue;
          const project = this.workspace.projectAt(memberItem.id.slice(2));
          if (!project) continue;
          const member: RunGroup = { project, projectItem: memberItem, coveredItems: [memberItem], wholeProject: true, targets: [], leaves: [] };
          collectLeaves(memberItem, excluded, member.leaves);
          groups.set(memberItem.id, member);
          pending.push(member);
        }
        continue;
      }
      for (const memberItem of memberItems) {
        groups.delete(memberItem.id);
        group.coveredItems.push(memberItem);
        const leaves = new Set(group.leaves);
        const covered: vscode.TestItem[] = [];
        collectLeaves(memberItem, excluded, covered);
        for (const leaf of covered) if (!leaves.has(leaf)) group.leaves.push(leaf);
      }
    }
  }

  private async runGroup(
    run: vscode.TestRun,
    request: vscode.TestRunRequest,
    group: RunGroup,
    token: vscode.CancellationToken,
    summary?: TestRunSummary,
    coverageFile?: string,
  ): Promise<void> {
    const { project, projectItem, leaves } = group;
    for (const leaf of leaves) run.enqueued(leaf);

    const settings = readConfig(project.folder);
    let dist;
    try {
      dist = resolveElideDistribution({ explicitHome: settings.home });
    } catch (e) {
      const message = new vscode.TestMessage(describe(e));
      for (const leaf of leaves) this.settle(run, summary, "errored", leaf, message);
      return;
    }

    const pattern = group.wholeProject ? undefined : jvmTestNamePattern(group.targets);
    const coverage = request.profile?.kind === vscode.TestRunProfileKind.Coverage;
    // `elide.flags` and `elide.test.options` apply here too, except for the reporter: this run parses TAP. Unless the
    // settings choose reports, the run writes the ones a failure can be replayed from (Elide: Replay Test Failure).
    const configured = configuredInvocation(settings, "test");
    const chosen = configured.options && ("report" in configured.options || "no-report" in configured.options);
    const invocation = mergeElideInvocationOptions(configured, {
      options: { ...(pattern ? { "test-name-pattern": pattern } : {}), reporter: "tap", ...(chosen ? {} : { report: "html,junit,json" }), ...(coverage ? { coverage: true } : {}) },
      ...(coverageFile ? { env: { ELIDE_COVERAGE_REPORT: coverageFile } } : {}),
    });
    const argv = elideInvocationArgs("test", invocation);
    this.ui.log(`test: ${dist.bin} ${argv.join(" ")} (cwd ${project.root})`);

    const index = classIndex(group.coveredItems);
    const selectedIds = new Set(leaves.map((l) => l.id));
    // A pattern can only select a whole method, so an excluded invocation of it still runs: its result is not shown.
    const excluded = new Set((request.exclude ?? []).map((i) => i.id));
    const isExcluded = (item: vscode.TestItem): boolean => {
      for (let current: vscode.TestItem | undefined = item; current; current = current.parent) if (excluded.has(current.id)) return true;
      return false;
    };
    const byNumber = new Map<number, vscode.TestItem>();
    /** Items a start event announced, per label, consumed in settle order by the matching result. */
    const started = new Map<string, vscode.TestItem[]>();
    /** How many invocations of one item this run has seen; a parameterized test reports the same label repeatedly. */
    const invocations = new Map<string, number>();
    const stderrTail: string[] = [];
    let sawResult = false;
    let sawFailure = false;

    const claim = (label: string): vscode.TestItem => {
      const base = this.matchLabel(index, projectItem, project.root, label, selectedIds);
      const seen = (invocations.get(base.id) ?? 0) + 1;
      invocations.set(base.id, seen);
      // A test template's invocations (`MyTest > param(int) > [1] 1`) are each a test under their method.
      const template = base.id.startsWith("m:") ? parseTapLabel(label).invocation : undefined;
      if (seen === 1 && template === undefined) return base;
      const id = `${base.id}[${seen}]`;
      const name = template ?? `${base.label}[${seen}]`;
      const existing = base.children.get(id);
      if (existing) {
        if (existing.label !== name) existing.label = name;
        return existing;
      }
      const invocation = this.controller.createTestItem(id, name, base.uri);
      invocation.range = base.range;
      base.children.add(invocation);
      return invocation;
    };

    const parser = new TapParser((event: TapEvent) => {
      switch (event.kind) {
        case "start": {
          const item = claim(event.label);
          byNumber.set(event.n, item);
          const queue = started.get(event.label);
          if (queue) queue.push(item);
          else started.set(event.label, [item]);
          if (!isExcluded(item)) run.started(item);
          return;
        }
        case "output":
          run.appendOutput(terminalText(event.text), undefined, event.n === undefined ? undefined : byNumber.get(event.n));
          return;
        case "result": {
          sawResult = true;
          const item = started.get(event.label)?.shift() ?? claim(event.label);
          if (isExcluded(item)) return;
          const skip = event.directive?.type === "skip";
          const todo = event.directive?.type === "todo";
          if (skip || (todo && !event.ok)) this.settle(run, summary, "skipped", item);
          else if (event.ok) this.settle(run, summary, "passed", item);
          else {
            sawFailure = true;
            this.settle(run, summary, "failed", item, failureMessage(event.diagnostics, item));
          }
          return;
        }
        case "other":
          // The CLI shares stdout with build progress and anything a test prints outside a test point.
          if (event.line.trim().length > 0) run.appendOutput(terminalText(event.line));
          return;
        default:
          return;
      }
    });

    const onLine = (line: string, stderr: boolean) => {
      if (!stderr) {
        parser.feed(line);
        return;
      }
      this.ui.log(`  ${line}`);
      run.appendOutput(terminalText(line));
      stderrTail.push(line);
      if (stderrTail.length > STDERR_TAIL_LINES) stderrTail.shift();
    };

    const debug = request.profile?.kind === vscode.TestRunProfileKind.Debug;
    // Report mtimes can be truncated to the second; anything older than the run belongs to an earlier one.
    const startedAt = Math.floor(Date.now() / 1000) * 1000;
    let failure: string | undefined;
    if (debug) {
      const attachType = await resolveAttachType(settings, project.folder, this.workspace);
      if (!attachType) {
        run.appendOutput(terminalText("No JVM debugger available; see elide.debug.adapter"));
        return;
      }
      // Bare `--debugger`: on `test` the flag takes no address and JDWP binds 5005, so one debug run at a time.
      const debugArgv = elideInvocationArgs("test", mergeElideInvocationOptions(invocation, { options: { debugger: true } }));
      const session = launchWithJdwp(
        {
          dist: dist.bin,
          argv: debugArgv,
          cwd: project.root,
          ...(invocation.env ? { env: invocation.env } : {}),
          name: "Elide: Test (debug)",
          folder: project.folder,
          attachType,
          onLine,
          ...(isJetBrainsDebugger(attachType) ? { ready: (signal: AbortSignal) => this.workspace.kotlinDebuggerReady(project.root, signal) } : {}),
        },
        this.ui,
        this.sessions,
      );
      const cancel = token.onCancellationRequested(() => session.cancel());
      try {
        const code = await session.exit;
        if (code !== 0 && code !== null) failure = stderrTail.join("\n") || `elide test exited with ${code}`;
      } finally {
        cancel.dispose();
      }
    } else {
      const abort = new AbortController();
      const cancel = token.onCancellationRequested(() => abort.abort(new Error("test run cancelled")));
      try {
        await new ElideCli(dist, project.root).run(argv, { onLine, signal: abort.signal, ...(invocation.env ? { env: { ...invocation.env } } : {}) });
      } catch (e) {
        if (!abort.signal.aborted) {
          failure =
            e instanceof ElideCommandFailedError
              ? e.stderr.trim().split("\n").slice(-STDERR_TAIL_LINES).join("\n") || `elide test exited with ${e.exitCode ?? "signal"}`
              : describe(e);
        }
      } finally {
        cancel.dispose();
      }
    }

    parser.end();
    if (coverage && !token.isCancellationRequested) await this.publishCoverage(run, group, startedAt, summary, coverageFile);
    if (token.isCancellationRequested || failure === undefined) return;
    // Run-level failures (including coverage minimums) must not turn an all-passing TAP stream green.
    if (sawResult) {
      run.appendOutput(terminalText(failure));
      if (!sawFailure) this.settle(run, summary, "errored", projectItem, new vscode.TestMessage(failure));
      return;
    }
    const message = new vscode.TestMessage(failure);
    for (const leaf of leaves) this.settle(run, summary, "errored", leaf, message);
  }

  /** Prefer the invocation's JSON artifact; older CLIs fall back to configured reports under `.dev`. */
  private async publishCoverage(run: vscode.TestRun, group: RunGroup, startedAt: number, summary?: TestRunSummary, coverageFile?: string): Promise<void> {
    const publish = (files: readonly FileCoverageData[]) => {
      for (const file of files) {
        const details = statementsOf(file);
        const coverage = vscode.FileCoverage.fromDetails(vscode.Uri.file(file.path), details);
        this.coverageDetails.set(coverage, details);
        run.addCoverage(coverage);
        if (summary?.coverage) summary.coverage[file.path] = { covered: coverage.statementCoverage.covered, total: coverage.statementCoverage.total };
      }
    };
    const artifact = coverageFile ? await loadCoverageArtifact(coverageFile, group.project.root) : undefined;
    if (artifact) {
      publish(artifact.files);
      if (!artifact.complete) run.appendOutput(terminalText("Coverage collection was incomplete; only collected, unchanged sources are shown."));
      this.ui.log(`coverage: ${artifact.files.length} file(s) published`);
      return;
    }
    let published = 0;
    let reports = 0;
    for (const item of group.coveredItems) {
      const project = this.workspace.projectAt(item.id.slice(2));
      if (!project) continue;
      let loaded;
      try {
        loaded = await loadCoverage(project.root, sourceDirs(project), startedAt);
      } catch (e) {
        this.ui.log(`coverage: failed to read the reports of ${project.root}: ${describe(e)}`);
        continue;
      }
      reports += loaded.reports.lcov.length + loaded.reports.jacocoXml.length + loaded.reports.jacocoExec.length;
      publish(loaded.files);
      published += loaded.files.length;
      if (loaded.reports.jacocoExec.length > 0 && loaded.reports.jacocoXml.length === 0) {
        run.appendOutput(
          terminalText(
            `JVM coverage of ${project.model?.name ?? project.root} was recorded as JaCoCo execution data only; add ` +
              "`Coverage.xmlReport()` to `coverage.jvm.reports` in elide.pkl (`Jvm.xmlReport()` to `testing.coverage.jvm.reports` " +
              "before Elide 1.6) to show it in the editor.",
          ),
        );
      }
    }
    this.ui.log(`coverage: ${published} file(s) published`);
    if (reports === 0) run.appendOutput(terminalText("No coverage report was found under .dev/reports/coverage."));
  }

  private settle(run: vscode.TestRun, summary: TestRunSummary | undefined, outcome: Outcome, item: vscode.TestItem, message?: vscode.TestMessage): void {
    switch (outcome) {
      case "passed":
        run.passed(item);
        break;
      case "skipped":
        run.skipped(item);
        break;
      case "failed":
        run.failed(item, message ?? new vscode.TestMessage("Test failed"));
        break;
      case "errored":
        run.errored(item, message ?? new vscode.TestMessage("Test errored"));
        break;
    }
    summary?.[outcome].push(item.id);
  }

  /**
   * Find the item a TAP label names.
   *
   * The label's container chain spells the class's binary name (`sample.Outer > Inner > works()` →
   * `sample.Outer$Inner`), which is the fast path. When that misses — an engine that qualifies the outer class
   * differently, say — the chain is suffix-matched against the discovered classes, preferring the items the user
   * selected. A label that matches nothing becomes a dynamic item so the result is never dropped.
   */
  private matchLabel(
    index: Map<string, vscode.TestItem>,
    projectItem: vscode.TestItem,
    root: string,
    label: string,
    selected: ReadonlySet<string>,
  ): vscode.TestItem {
    const { containers, name } = parseTapLabel(label);
    const exact = methodOf(index.get(containers.join("$")), name);
    if (exact) return exact;

    const candidates: vscode.TestItem[] = [];
    for (const [binaryName, classItem] of index) {
      if (!chainMatches(binaryName, containers)) continue;
      const method = methodOf(classItem, name);
      if (method) candidates.push(method);
    }
    const preferred = candidates.filter((c) => selected.has(c.id));
    const pool = preferred.length > 0 ? preferred : candidates;
    if (pool.length > 1) this.ui.log(`ambiguous test label: ${label}`);
    const picked = pool[0];
    if (picked) return picked;

    const id = `t:${root}:${label}`;
    const existing = projectItem.children.get(id);
    if (existing) return existing;
    const dynamic = this.controller.createTestItem(id, label);
    projectItem.children.add(dynamic);
    return dynamic;
  }
}

/** Absolute test source roots of a synced project. */
function testDirs(project: ElideProject): string[] {
  const dirs = new Set<string>();
  for (const module of project.model?.modules ?? []) {
    if (module.kind !== "test") continue;
    for (const contentRoot of module.contentRoots) {
      for (const sourceRoot of contentRoot.sourceRoots) if (sourceRoot.kind === "test") dirs.add(sourceRoot.path);
    }
  }
  return [...dirs];
}

/** Absolute source and test source roots of a synced project, where JaCoCo's package-relative sources are looked up. */
function sourceDirs(project: ElideProject): string[] {
  const dirs = new Set<string>();
  for (const module of project.model?.modules ?? []) {
    for (const contentRoot of module.contentRoots) {
      for (const sourceRoot of contentRoot.sourceRoots) if (sourceRoot.kind === "source" || sourceRoot.kind === "test") dirs.add(sourceRoot.path);
    }
  }
  return [...dirs];
}

/** One statement per covered line, with its branches; the reports number lines from 1. */
function statementsOf(file: FileCoverageData): vscode.StatementCoverage[] {
  return file.lines.map(
    (l) => new vscode.StatementCoverage(l.hits, new vscode.Position(l.line - 1, 0), l.branches.map((b) => new vscode.BranchCoverage(b.hits))),
  );
}

/** Text of a file, preferring the editor's buffer so unsaved declarations are discovered too. */
async function readSource(uri: vscode.Uri): Promise<string | undefined> {
  const open = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === uri.fsPath);
  if (open) return open.getText();
  try {
    return new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
  } catch {
    return undefined;
  }
}

/** Drop every item that came from `fsPath`, wherever it sits in the subtree. */
function deleteFileItems(item: vscode.TestItem, fsPath: string): void {
  const doomed: string[] = [];
  for (const [id, child] of item.children) {
    if (child.uri?.fsPath === fsPath) doomed.push(id);
    else deleteFileItems(child, fsPath);
  }
  for (const id of doomed) item.children.delete(id);
}

/** The project item an item belongs to (itself, for a project item). */
function rootItemOf(item: vscode.TestItem): vscode.TestItem {
  let current = item;
  while (current.parent) current = current.parent;
  return current;
}

/** Runnable descendants of a selected item: the leaves are the test methods and their invocations. */
function collectLeaves(item: vscode.TestItem, excluded: ReadonlySet<string>, out: vscode.TestItem[]): void {
  if (excluded.has(item.id)) return;
  if (item.children.size === 0) {
    if (!item.id.startsWith("p:")) out.push(item);
    return;
  }
  for (const [, child] of item.children) collectLeaves(child, excluded, out);
}

/** Whether an item or any of its descendants is excluded from the run. */
function reachesExcluded(item: vscode.TestItem, excluded: ReadonlySet<string>): boolean {
  if (excluded.has(item.id)) return true;
  for (const [, child] of item.children) if (reachesExcluded(child, excluded)) return true;
  return false;
}

/**
 * The fewest `-t` targets that select every test under `item` except the excluded ones. An excluded invocation can
 * only be left out with its whole method, which the pattern cannot split, so that method is still selected.
 */
function includedTargets(item: vscode.TestItem, excluded: ReadonlySet<string>, out: { binaryName: string; method?: string }[]): void {
  if (excluded.has(item.id)) return;
  const target = targetOf(item);
  if (target && (target.method !== undefined || !reachesExcluded(item, excluded))) {
    out.push(target);
    return;
  }
  for (const [, child] of item.children) includedTargets(child, excluded, out);
}

/** The `-t` target an item selects, or `undefined` for a project or dynamic label item. */
function targetOf(item: vscode.TestItem): { binaryName: string; method?: string } | undefined {
  // A binary name holds no `:`, so the tail after the last one is the item's own coordinate (Windows roots included).
  const tail = item.id.slice(item.id.lastIndexOf(":") + 1);
  if (item.id.startsWith("c:")) return { binaryName: tail };
  if (!item.id.startsWith("m:")) return undefined;
  const hash = tail.indexOf("#");
  if (hash < 0) return undefined;
  // An invocation item (`…#test[2]`) is one run of its method; the pattern can only select the method.
  return { binaryName: tail.slice(0, hash), method: tail.slice(hash + 1).replace(/\[\d+\]$/, "") };
}

/** Class items by binary name, across the project items one invocation reports on. */
function classIndex(projectItems: readonly vscode.TestItem[]): Map<string, vscode.TestItem> {
  const index = new Map<string, vscode.TestItem>();
  const visit = (collection: vscode.TestItemCollection) => {
    for (const [id, item] of collection) {
      if (id.startsWith("c:")) index.set(id.slice(id.lastIndexOf(":") + 1), item);
      visit(item.children);
    }
  };
  for (const projectItem of projectItems) visit(projectItem.children);
  return index;
}

/** The item of method `name` of a class item, which is keyed by the root of the project declaring the class. */
function methodOf(classItem: vscode.TestItem | undefined, name: string): vscode.TestItem | undefined {
  if (!classItem) return undefined;
  // `c:<root>:<binaryName>`: a binary name holds no `:`, so the root is everything between the prefix and the last one.
  const separator = classItem.id.lastIndexOf(":");
  return classItem.children.get(methodItemId(classItem.id.slice(2, separator), classItem.id.slice(separator + 1), name));
}

/**
 * Whether a class's simple-name chain ends with the label's container chain.
 *
 * The package qualifier is stripped from both outermost names, so `sample.Outer$Inner` matches `Outer > Inner` as
 * well as `sample.Outer > Inner`.
 */
function chainMatches(binaryName: string, containers: readonly string[]): boolean {
  if (containers.length === 0) return true;
  const chain = binaryName.split("$");
  const outer = chain[0] ?? "";
  chain[0] = outer.slice(outer.lastIndexOf(".") + 1);
  const wanted = containers.map((c, i) => (i === 0 ? c.slice(c.lastIndexOf(".") + 1) : c));
  if (wanted.length > chain.length) return false;
  const offset = chain.length - wanted.length;
  return wanted.every((segment, i) => chain[offset + i] === segment);
}

function failureMessage(diagnostics: TapDiagnostics | undefined, item: vscode.TestItem): vscode.TestMessage {
  const headline = diagnostics?.message ?? "Test failed";
  const detail = diagnostics?.detail ?? [];
  const message = new vscode.TestMessage(detail.length > 0 ? `${headline}\n\n${detail.join("\n")}` : headline);
  const uri = item.uri;
  if (!uri) return message;
  // The first frame naming this item's own file is where the assertion failed.
  const base = path.basename(uri.fsPath);
  for (const line of detail) {
    const frame = DETAIL_LOCATION.exec(line);
    if (frame?.[1] !== base) continue;
    message.location = new vscode.Location(uri, new vscode.Position(Math.max(0, Number(frame[2]) - 1), 0));
    break;
  }
  return message;
}

/** Test-run output is written to a terminal: every newline needs a carriage return. */
function terminalText(text: string): string {
  return `${text.replace(/\r?\n/g, "\r\n")}\r\n`;
}

function describe(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
