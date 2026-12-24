import path from "node:path";
import {
  ElideCli,
  ElideCommandFailedError,
  ElideEnvironmentError,
  decodeSarif,
  elideInvocationArgs,
  hintRunDir,
  newestRun,
  observeCommands,
  parseReportHint,
  readReportIndex,
  resolveElideDistribution,
  type SarifFinding,
} from "@elide/ide-core";
import { readFileSync } from "node:fs";
import * as vscode from "vscode";
import { configuredInvocation, readConfig } from "./config.js";
import { reportEnvironmentFailure, showEnvironmentFailure } from "./environment.js";
import type { ElideProject, ElideWorkspace } from "./projects.js";

/**
 * The one project a command acts on: the only candidate, else the one the user picks. Candidates are the root
 * projects, and with `members` every workspace member as well.
 */
export async function pickProject(workspace: ElideWorkspace, placeHolder: string, members = false): Promise<ElideProject | undefined> {
  const projects = members ? workspace.projects : workspace.projects.filter((project) => !project.workspaceRoot);
  if (projects.length === 0) {
    void vscode.window.showInformationMessage("Elide: no Elide projects found; run 'Elide: Sync Project(s)' first.");
    return undefined;
  }
  if (projects.length === 1) return projects[0];
  const pick = await vscode.window.showQuickPick(projects.map((project) => ({
    label: project.model?.name ?? path.basename(project.root),
    description: path.relative(project.folder.uri.fsPath, project.root) || project.folder.name,
    project,
  })), { placeHolder });
  return pick?.project;
}

const SEVERITY: Record<SarifFinding["level"], vscode.DiagnosticSeverity> = {
  error: vscode.DiagnosticSeverity.Error,
  warning: vscode.DiagnosticSeverity.Warning,
  note: vscode.DiagnosticSeverity.Information,
};

/**
 * `Elide: Check Project` runs `elide check`, whose default reports include SARIF, and shows each finding as a
 * diagnostic; `Elide: Open Latest Report` opens the newest run's report page in the browser.
 */
export function registerCheck(context: vscode.ExtensionContext, workspace: ElideWorkspace): void {
  const diagnostics = vscode.languages.createDiagnosticCollection("elide-check");
  /** The files each project's last check put findings on, cleared by its next one. */
  const published = new Map<string, vscode.Uri[]>();

  const check = async () => {
    const project = await pickProject(workspace, "Project to check");
    if (!project) return;
    const settings = readConfig(project.folder);
    const operation = workspace.ui.activity.start(`Check ${project.model?.name ?? path.basename(project.root)}`);
    let hint: string | undefined;
    let page: string | undefined;
    let stderr = "";
    const onCommand = observeCommands(() => operation, (line) => workspace.ui.log(line));
    let exitCode = 0;
    let environment: ElideEnvironmentError | undefined;
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: "Elide: checking", cancellable: false }, async () => {
      try {
        await new ElideCli(resolveElideDistribution({ explicitHome: settings.home }), project.root).run(
          elideInvocationArgs("check", configuredInvocation(settings, "check")),
          {
            onCommand,
            onLine: (line, isStderr) => {
              workspace.ui.log(line);
              if (!isStderr) return;
              stderr += `${line}\n`;
              const parsed = parseReportHint(line);
              if (parsed) {
                hint = parsed.index;
                page = parsed.page;
              }
            },
          },
        );
      } catch (error) {
        if (!(error instanceof ElideCommandFailedError)) {
          operation.end("failed", error instanceof Error ? error.message : String(error));
          throw error;
        }
        if (error instanceof ElideEnvironmentError) {
          environment = error;
          return;
        }
        exitCode = error.exitCode ?? 2;
      }
    });
    if (environment) {
      operation.end("failed", environment.detail);
      showEnvironmentFailure(workspace, project, environment);
      return;
    }
    // Without a hint only a clean run may read the newest run; a failed one may not have written one.
    const runDir = hint ? hintRunDir({ page: hint, index: hint }, project.root) : exitCode === 0 ? newestRun(project.root) : undefined;
    const sarif = runDir ? readReportIndex(runDir)?.reports.find((entry) => entry.kind === "check" && entry.format === "sarif") : undefined;
    let findings: SarifFinding[] = [];
    if (runDir && sarif) {
      try {
        findings = decodeSarif(readFileSync(path.join(runDir, sarif.path), "utf8"), project.root);
      } catch (error) {
        workspace.ui.log(`could not read ${sarif.path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    for (const uri of published.get(project.root) ?? []) diagnostics.delete(uri);
    const byFile = Map.groupBy(findings, (finding) => finding.file);
    for (const [file, found] of byFile) {
      diagnostics.set(vscode.Uri.file(file), found.map((finding) => {
        const start = new vscode.Position(finding.startLine - 1, finding.startColumn - 1);
        const end = finding.endLine !== undefined ? new vscode.Position(finding.endLine - 1, (finding.endColumn ?? finding.startColumn) - 1) : start;
        const diagnostic = new vscode.Diagnostic(new vscode.Range(start, end), finding.message, SEVERITY[finding.level]);
        diagnostic.source = finding.tool;
        if (finding.ruleId) diagnostic.code = finding.ruleId;
        return diagnostic;
      }));
    }
    published.set(project.root, [...byFile.keys()].map((file) => vscode.Uri.file(file)));
    // Exit 1 is findings; anything else is the command failing, after the engines that ran wrote their reports.
    if (exitCode > 1) {
      operation.end("failed", `exit ${exitCode}`);
      if (!reportEnvironmentFailure(workspace, project, ["check"], exitCode, stderr)) {
        const actions = ["Show Output", ...(page ? ["Open Report"] : [])];
        void vscode.window.showErrorMessage(`Elide: elide check failed (exit ${exitCode}).`, ...actions).then((pick) => {
          if (pick === "Show Output") workspace.ui.output.show(true);
          else if (pick === "Open Report") void vscode.env.openExternal(vscode.Uri.file(path.resolve(project.root, page!)));
        });
      }
      if (findings.length > 0) void vscode.commands.executeCommand("workbench.actions.view.problems");
      return;
    }
    operation.end(exitCode === 0 ? "succeeded" : "failed", `${findings.length} finding${findings.length === 1 ? "" : "s"}`);
    if (findings.length > 0) void vscode.commands.executeCommand("workbench.actions.view.problems");
    else void vscode.window.showInformationMessage("Elide: check found nothing to report.");
  };

  const openReport = async () => {
    const project = await pickProject(workspace, "Project whose report to open", true);
    if (!project) return;
    const runDir = newestRun(project.root);
    if (!runDir) {
      void vscode.window.showInformationMessage("Elide: no report yet; build, test or check the project first.");
      return;
    }
    await vscode.env.openExternal(vscode.Uri.file(path.join(runDir, "index.html")));
  };

  context.subscriptions.push(
    diagnostics,
    vscode.commands.registerCommand("elide.check", check),
    vscode.commands.registerCommand("elide.openReport", openReport),
  );
}
