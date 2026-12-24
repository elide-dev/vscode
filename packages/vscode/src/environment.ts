import { existsSync } from "node:fs";
import path from "node:path";
import { classifyElideFailure, ElideCommandFailedError, MANIFEST_NAME, type ElideEnvironmentError } from "@elide/ide-core";
import * as vscode from "vscode";
import type { ElideProject, ElideWorkspace } from "./projects.js";
import { executeElideTask, taskExitCode } from "./tasks.js";

/** `elide <args>` in `project` as a task, then a sync of its folder once the task succeeded. */
async function runThenSync(workspace: ElideWorkspace, project: ElideProject, command: string, args: string[]): Promise<void> {
  const execution = await executeElideTask(workspace, project, command, { args });
  if (execution && (await taskExitCode(execution)) === 0) await workspace.syncFolder(project.folder, "manual");
}

/**
 * Offer the fix for a failure the environment explains, in Elide's own words: install the missing component
 * (`elide setup`) or the pinned release (`elide use`) and sync again, or open the file to fix by hand.
 */
export function showEnvironmentFailure(workspace: ElideWorkspace, project: ElideProject, e: ElideEnvironmentError): void {
  workspace.ui.log(`elide ${e.args.join(" ")}: ${e.detail}`);
  const actions: { label: string; run: () => unknown }[] = [];
  switch (e.kind) {
    case "component": {
      const names = e.components ?? [];
      actions.push({ label: `Install ${names.join(", ")}`, run: () => runThenSync(workspace, project, "setup", [...names, ...(e.force ? ["--force"] : [])]) });
      break;
    }
    case "pin-missing":
      actions.push({ label: `Install Elide ${e.version}`, run: () => runThenSync(workspace, project, "use", [e.version!]) });
      break;
    case "pin-invalid": {
      const pin = path.join(project.root, ".elideversion");
      if (existsSync(pin)) actions.push({ label: "Open .elideversion", run: () => vscode.window.showTextDocument(vscode.Uri.file(pin)) });
      break;
    }
    case "version-rejected":
      actions.push({ label: `Open ${MANIFEST_NAME}`, run: () => vscode.window.showTextDocument(vscode.Uri.file(path.join(project.root, MANIFEST_NAME))) });
      break;
  }
  void vscode.window.showErrorMessage(`Elide: ${e.detail}`, ...actions.map((action) => action.label)).then((pick) => {
    void actions.find((action) => action.label === pick)?.run();
  });
}

/**
 * {@link showEnvironmentFailure} for a task that failed with `stderr`, when the environment explains it; `false`
 * when it does not, and the failure is the caller's to report.
 */
export function reportEnvironmentFailure(
  workspace: ElideWorkspace, project: ElideProject, args: readonly string[], exitCode: number | undefined, stderr: string,
): boolean {
  const classified = classifyElideFailure(new ElideCommandFailedError(args, exitCode ?? null, stderr, project.root));
  if (classified) showEnvironmentFailure(workspace, project, classified);
  return classified !== undefined;
}
