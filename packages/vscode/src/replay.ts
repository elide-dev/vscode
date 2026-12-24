import path from "node:path";
import { newestRun, readReproductions, reproductionOptions, type Reproduction } from "@elide/ide-core";
import * as vscode from "vscode";
import { pickProject } from "./check.js";
import { readConfig } from "./config.js";
import type { ElideWorkspace } from "./projects.js";
import { executeElideTask } from "./tasks.js";

/** How a failed test runs again, and the `elide test` option that asks for it. */
const MODES = [
  { key: "replayId", label: "Replay", detail: "Replay the recorded events and verify the failure signature", option: "replay" },
  { key: "resumeId", label: "Resume", detail: "Run again from the recorded state", option: "resume" },
  { key: "rerunId", label: "Rerun", detail: "Run the test again for real, effects included", option: "rerun" },
] as const satisfies readonly { key: keyof Reproduction; label: string; detail: string; option: string }[];

/** `Elide: Replay Test Failure…`: pick a failed test of the newest run, then how to run it again. */
export function registerReplay(context: vscode.ExtensionContext, workspace: ElideWorkspace): void {
  context.subscriptions.push(vscode.commands.registerCommand("elide.replayTestFailure", async () => {
    const project = await pickProject(workspace, "Project whose test failure to replay", true);
    if (!project) return;
    const runDir = newestRun(project.root, "tests/report.json");
    const cases = runDir ? readReproductions(runDir) : [];
    if (cases.length === 0) {
      void vscode.window.showInformationMessage("Elide: no saved reproductions in the latest test run.");
      return;
    }
    const picked = await vscode.window.showQuickPick(cases.map((reproduction) => ({
      label: [...reproduction.suite, reproduction.name].join(" › "),
      ...(reproduction.file ? { description: reproduction.file } : {}),
      reproduction,
    })), { placeHolder: "Failed test" });
    if (!picked) return;
    const { reproduction } = picked;
    const mode = await vscode.window.showQuickPick(MODES.filter((m) => reproduction[m.key]).map((m) => ({ label: m.label, detail: m.detail, mode: m })), {
      placeHolder: `How to run ${picked.label} again`,
    });
    if (!mode) return;
    const id = reproduction[mode.mode.key]!;
    if (mode.mode.option === "rerun") {
      const confirmed = await vscode.window.showWarningMessage("A fresh rerun can repeat writes and network calls.", { modal: true }, "Rerun");
      if (confirmed !== "Rerun") return;
    }
    const options = reproductionOptions(mode.mode.option, id, readConfig(project.folder).commandOptions.test ?? {});
    workspace.ui.log(`replaying ${picked.label} (${path.relative(project.root, runDir!) || "."}): --${mode.mode.option}=${id}`);
    await executeElideTask(workspace, project, "test", { options });
  }));
}
