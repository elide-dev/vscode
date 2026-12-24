import path from "node:path";
import { ElideCli, resolveElideDistribution } from "@elide/ide-core";
import * as vscode from "vscode";
import { pickProject } from "./check.js";
import { readConfig } from "./config.js";
import type { ElideWorkspace } from "./projects.js";
import { executeElideTask } from "./tasks.js";

const FLAGS_DEBOUNCE_MS = 1_000;

/**
 * Feature flags and editor types: list and set flags (`elide flags`), sync the types (`elide types sync`), and keep
 * the types current when `.config/flags.pcf` or `flags.local.pcf` changes, unless the project turned that off
 * (`dev.types = false` or `flags { types = false }`).
 */
export function registerFlags(context: vscode.ExtensionContext, workspace: ElideWorkspace): void {
  const run = async (args: string[], placeHolder: string) => {
    const project = await pickProject(workspace, placeHolder, true);
    if (project) await executeElideTask(workspace, project, args[0]!, { args: args.slice(1) });
  };

  const set = async () => {
    const project = await pickProject(workspace, "Project whose flag to set", true);
    if (!project) return;
    const key = await vscode.window.showInputBox({ title: "Elide: Set Feature Flag", prompt: "Flag key", placeHolder: "checkout.newFlow" });
    if (!key) return;
    const value = await vscode.window.showInputBox({ title: `Elide: Set ${key}`, prompt: "Value", placeHolder: "true" });
    if (value === undefined) return;
    const scope = await vscode.window.showQuickPick([
      { label: "Project", description: ".config/flags.pcf", local: false },
      { label: "Local override", description: ".config/flags.local.pcf", local: true },
    ], { placeHolder: "Where to set it" });
    if (!scope) return;
    await executeElideTask(workspace, project, "flags", { args: ["set", key, value, ...(scope.local ? ["--local"] : [])] });
  };

  const timers = new Map<string, NodeJS.Timeout>();
  const onFlags = (uri: vscode.Uri) => {
    const located = workspace.locate(uri);
    if (!located) return;
    const root = path.dirname(path.dirname(located.fsPath));
    const project = workspace.projectAt(root);
    if (!project) return;
    clearTimeout(timers.get(root));
    timers.set(root, setTimeout(() => {
      timers.delete(root);
      // The manifest decides; a project not synced yet keeps its types current as Elide does by default.
      if (project.model?.typesDisabled) return;
      const cli = new ElideCli(resolveElideDistribution({ explicitHome: readConfig(project.folder).home }), project.root);
      cli.run(["types", "sync"]).then(
        () => workspace.ui.log(`types synced: ${project.root}`),
        (e: unknown) => workspace.ui.log(`elide types sync failed in ${project.root}: ${e instanceof Error ? e.message : String(e)}`),
      );
    }, FLAGS_DEBOUNCE_MS));
  };
  const watcher = vscode.workspace.createFileSystemWatcher("**/.config/flags{,.local}.pcf");
  watcher.onDidChange(onFlags);
  watcher.onDidCreate(onFlags);
  watcher.onDidDelete(onFlags);

  context.subscriptions.push(
    watcher,
    { dispose: () => timers.forEach((timer) => clearTimeout(timer)) },
    vscode.commands.registerCommand("elide.flagsList", () => run(["flags", "list"], "Project whose flags to list")),
    vscode.commands.registerCommand("elide.flagsSet", set),
    vscode.commands.registerCommand("elide.typesSync", () => run(["types", "sync"], "Project whose types to sync")),
  );
}
