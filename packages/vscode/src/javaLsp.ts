import { spawn } from "node:child_process";
import { ElideCommandFailedError, classifyElideFailure, lockfileDigest, resolveElideDistribution } from "@elide/ide-core";
import * as vscode from "vscode";
import { CloseAction, ErrorAction, LanguageClient, type DocumentSelector, type ServerOptions } from "vscode-languageclient/node";
import { readConfig } from "./config.js";
import { showEnvironmentFailure } from "./environment.js";
import type { ElideWorkspace } from "./projects.js";

interface Running {
  client: LanguageClient;
  /** Lockfile digests of the folder's root projects when the server started. */
  digest: string;
}

/**
 * Elide's Java language server (`elide lsp`) for each synced folder that asks for it, serving the folder's `.java`
 * files. It restarts after a sync that changed the folder's dependencies, and never on its own after a crash.
 */
export function registerJavaLsp(context: vscode.ExtensionContext, workspace: ElideWorkspace): void {
  const running = new Map<string, Running>();
  /** Lockfile digests of the folders whose server failed to start: not tried again until they or the settings change. */
  const failed = new Map<string, string>();

  const stop = async (key: string) => {
    const current = running.get(key);
    running.delete(key);
    failed.delete(key);
    await current?.client.stop().catch(() => undefined);
  };

  const start = async (folder: vscode.WorkspaceFolder, digest: string) => {
    const key = folder.uri.toString();
    let stderr = "";
    let started = false;
    let exitCode: number | null = null;
    let client: LanguageClient | undefined;
    try {
      const bin = resolveElideDistribution({ explicitHome: readConfig(folder).home }).bin;
      const server: ServerOptions = async () => {
        const child = spawn(bin, ["lsp"], { cwd: folder.uri.fsPath });
        // Kept only to classify a failed start, and bounded: a running server may log for days.
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          if (!started && stderr.length < 64 * 1024) stderr += chunk;
        });
        child.once("exit", (code) => (exitCode = code));
        return child;
      };
      client = new LanguageClient("elide.java", "Elide Java", server, {
        // Typed as LSP's string-pattern filters, but handed to `vscode.languages.match` as it is (see komodoLsp.ts).
        documentSelector: [{ scheme: "file", language: "java", pattern: new vscode.RelativePattern(folder, "**/*.java") }] as unknown as DocumentSelector,
        workspaceFolder: folder,
        errorHandler: { error: () => ({ action: ErrorAction.Shutdown }), closed: () => ({ action: CloseAction.DoNotRestart }) },
      });
      running.set(key, { client, digest });
      await client.start();
      started = true;
      workspace.ui.log(`Elide Java language server started for ${folder.name}`);
    } catch (error) {
      failed.set(key, digest);
      if (client && running.get(key)?.client === client) running.delete(key);
      const project = workspace.projectsIn(folder).find((candidate) => !candidate.workspaceRoot);
      const classified = classifyElideFailure(new ElideCommandFailedError(["lsp"], exitCode, stderr.trim(), folder.uri.fsPath));
      if (classified && project) showEnvironmentFailure(workspace, project, classified);
      else void vscode.window.showErrorMessage(`Elide: the Java language server did not start: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const reconcile = async () => {
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const key = folder.uri.toString();
      const roots = workspace.projectsIn(folder).filter((project) => project.model && !project.workspaceRoot);
      if (readConfig(folder).javaLanguageServer !== "elide" || roots.length === 0) {
        await stop(key);
        continue;
      }
      const digest = (await Promise.all(roots.map((project) => lockfileDigest(project.root)))).join();
      const current = running.get(key);
      if (current?.digest === digest || failed.get(key) === digest) continue;
      await stop(key);
      await start(folder, digest);
    }
    for (const key of [...running.keys()]) {
      if (!(vscode.workspace.workspaceFolders ?? []).some((folder) => folder.uri.toString() === key)) await stop(key);
    }
  };

  let queue: Promise<void> = Promise.resolve();
  const schedule = () => {
    queue = queue.then(reconcile, reconcile);
  };
  context.subscriptions.push(
    workspace.onDidChange(schedule),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration("elide.java.languageServer") && !e.affectsConfiguration("elide.home")) return;
      failed.clear();
      schedule();
    }),
    { dispose: () => void Promise.all([...running.keys()].map(stop)) },
  );
  schedule();
}
