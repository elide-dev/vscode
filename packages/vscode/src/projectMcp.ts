import * as vscode from "vscode";
import { readConfig } from "./config.js";
import type { ElideWorkspace } from "./projects.js";
import { resolveElideDistribution } from "@elide/ide-core";

const PROVIDER_ID = "elide.project";

/**
 * One `elide mcp` server per synced folder, for VS Code's agents: the project's tools (`project/context` and the
 * rest) over stdio, run by the folder's Elide in the folder.
 */
export function registerProjectMcp(context: vscode.ExtensionContext, workspace: ElideWorkspace): void {
  // Editors without VS Code's MCP API (older builds, some forks) have nothing to register with.
  if (typeof vscode.lm?.registerMcpServerDefinitionProvider !== "function") return;
  const changed = new vscode.EventEmitter<void>();
  context.subscriptions.push(
    changed,
    workspace.onDidChange(() => changed.fire()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("elide.mcp.enabled") || e.affectsConfiguration("elide.home")) changed.fire();
    }),
    vscode.lm.registerMcpServerDefinitionProvider(PROVIDER_ID, {
      onDidChangeMcpServerDefinitions: changed.event,
      provideMcpServerDefinitions: () => (vscode.workspace.workspaceFolders ?? []).flatMap((folder) => {
        const synced = workspace.projectsIn(folder).filter((project) => project.model && !project.workspaceRoot);
        const config = readConfig(folder);
        if (synced.length === 0 || !config.mcpEnabled) return [];
        let bin: string;
        try {
          bin = resolveElideDistribution({ explicitHome: config.home }).bin;
        } catch {
          return [];
        }
        const definition = new vscode.McpStdioServerDefinition(`Elide (${folder.name})`, bin, ["mcp"], {}, synced[0]!.model!.elideVersion);
        definition.cwd = folder.uri;
        return [definition];
      }),
    }),
  );
}
