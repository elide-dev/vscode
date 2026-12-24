import type { ChildProcess } from "node:child_process";
import path from "node:path";
import {
  elideInvocationArgs,
  elideStringArrayFrom,
  elideEnvFrom,
  killProcessTree,
  resolveElideDistribution,
} from "@elide/ide-core";
import * as vscode from "vscode";
import { readConfig } from "./config.js";
import { spawnInPseudoterminal } from "./debug.js";
import type { ElideProject, ElideWorkspace } from "./projects.js";
import { executeElideTask } from "./tasks.js";

/** Elide's own debug adapter for JavaScript, TypeScript and Python guests (`elide run --debugger=dap`). */
export const GUEST_DEBUG_TYPE = "elide-guest";
/** Sources the guest debugger runs: the languages it registers breakpoints for. */
export const GUEST_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx", ".py"]);
const GUEST_LANGUAGES = new Set(["javascript", "typescript", "javascriptreact", "typescriptreact", "python"]);
/** The record `ELIDE_DEBUGGER_METADATA=1` makes Elide print on stderr once its debugger listens. */
const METADATA_PREFIX = "\x1eELIDE_DEBUGGER ";
const LISTEN_TIMEOUT_MS = 30_000;
const UNSAVED_FILE = "Elide: save the file inside an Elide project to run or debug it.";

interface GuestLaunchConfig extends vscode.DebugConfiguration {
  program?: string;
  command?: "run" | "test";
  args?: string[];
  elideArgs?: string[];
  cwd?: string;
  env?: Record<string, string>;
  project?: string;
  stopOnEntry?: boolean;
  host?: string;
  port?: number;
}

/** The project a guest file belongs to: the deepest tracked root above it. */
function projectOf(workspace: ElideWorkspace, file: string): ElideProject | undefined {
  return workspace.projects
    .filter((project) => file === project.root || file.startsWith(project.root + path.sep))
    .sort((a, b) => b.root.length - a.root.length)[0];
}

/**
 * An empty configuration (F5 with no launch.json) debugs the active editor's file. Paths are resolved once VS Code
 * has substituted variables such as `${file}` in them.
 */
class GuestDebugConfigurationProvider implements vscode.DebugConfigurationProvider {
  constructor(private readonly workspace: ElideWorkspace) {}

  resolveDebugConfiguration(_folder: vscode.WorkspaceFolder | undefined, config: GuestLaunchConfig): vscode.DebugConfiguration | undefined {
    const synthesized = !config.type && !config.request;
    if (synthesized || (config.request === "launch" && !config.program)) {
      const document = vscode.window.activeTextEditor?.document;
      if (synthesized && (!document || !GUEST_LANGUAGES.has(document.languageId))) {
        void vscode.window.showInformationMessage("Elide: open a JavaScript, TypeScript or Python file to debug it.");
        return undefined;
      }
      if (!document) return undefined;
      if (document.isUntitled) {
        void vscode.window.showInformationMessage(UNSAVED_FILE);
        return undefined;
      }
      if (synthesized) config = { type: GUEST_DEBUG_TYPE, request: "launch", name: `Elide: Debug ${path.basename(document.fileName)}` };
      config.program = document.fileName;
    }
    return config;
  }

  resolveDebugConfigurationWithSubstitutedVariables(folder: vscode.WorkspaceFolder | undefined, config: GuestLaunchConfig): vscode.DebugConfiguration {
    if (config.request !== "launch") return config;
    const program = path.resolve(folder?.uri.fsPath ?? "", config.program!);
    config.program = program;
    if (!config.cwd) {
      const project = config.project && folder ? path.resolve(folder.uri.fsPath, config.project) : projectOf(this.workspace, program)?.root;
      config.cwd = project ?? folder?.uri.fsPath ?? path.dirname(program);
    }
    return config;
  }
}

/** Attach to a listening adapter, or launch Elide with its debugger on a free port and connect once it listens. */
class GuestDebugAdapterFactory implements vscode.DebugAdapterDescriptorFactory {
  constructor(private readonly sessions: Map<string, ChildProcess>) {}

  createDebugAdapterDescriptor(session: vscode.DebugSession): Promise<vscode.DebugAdapterDescriptor> | vscode.DebugAdapterDescriptor {
    const config = session.configuration as GuestLaunchConfig;
    if (config.request === "attach") return new vscode.DebugAdapterServer(config.port ?? 4711, config.host ?? "127.0.0.1");
    return this.launch(session, config);
  }

  private launch(session: vscode.DebugSession, config: GuestLaunchConfig): Promise<vscode.DebugAdapterDescriptor> {
    const cwd = config.cwd ?? session.workspaceFolder?.uri.fsPath ?? process.cwd();
    const folder = session.workspaceFolder ?? vscode.workspace.getWorkspaceFolder(vscode.Uri.file(cwd));
    const bin = resolveElideDistribution({ explicitHome: readConfig(folder).home }).bin;
    const argv = elideInvocationArgs(config.command === "test" ? "test" : "run", {
      args: [...elideStringArrayFrom(config.elideArgs), config.program!],
      options: { debugger: "dap", "debugger-port": 0 },
      programArgs: elideStringArrayFrom(config.args),
    });
    const { promise, resolve, reject } = Promise.withResolvers<vscode.DebugAdapterDescriptor>();
    let listening = false;
    let stderr = "";
    let timer: NodeJS.Timeout | undefined;
    const run = spawnInPseudoterminal({
      name: session.name,
      bin,
      argv,
      cwd,
      env: { ...elideEnvFrom(config.env), ELIDE_DEBUGGER_METADATA: "1" },
      onSpawn: (child) => {
        this.sessions.set(session.id, child);
        timer = setTimeout(() => {
          reject(new Error("Elide did not open its debugger port."));
          run.cancel();
        }, LISTEN_TIMEOUT_MS);
      },
      onLine: (line, isStderr) => {
        if (!isStderr || listening) return true;
        if (!line.startsWith(METADATA_PREFIX)) {
          stderr += `${line}\n`;
          return true;
        }
        try {
          const record = JSON.parse(line.slice(METADATA_PREFIX.length)) as { version?: unknown; event?: unknown; mode?: unknown; host?: unknown; port?: unknown };
          if (record.version === 1 && record.event === "listening" && record.mode === "dap" && typeof record.port === "number") {
            listening = true;
            clearTimeout(timer);
            resolve(new vscode.DebugAdapterServer(record.port, typeof record.host === "string" ? record.host : "127.0.0.1"));
          }
        } catch {
          // Not a record this version knows.
        }
        return false;
      },
      onCancel: () => {
        clearTimeout(timer);
        reject(new Error("The debug run was stopped before Elide opened its debugger port."));
      },
      onError: (e) => {
        clearTimeout(timer);
        this.sessions.delete(session.id);
        reject(e);
      },
      onClose: (code) => {
        clearTimeout(timer);
        this.sessions.delete(session.id);
        if (!listening) reject(new Error(stderr.trim() || `Elide exited with code ${code ?? "signal"} before its debugger listened.`));
      },
    });
    run.terminal.show(true);
    return promise;
  }
}

/** Register the guest debugger: its configurations, its adapter, and ending Elide with the session. */
export function registerGuestDebug(context: vscode.ExtensionContext, workspace: ElideWorkspace): void {
  const sessions = new Map<string, ChildProcess>();
  context.subscriptions.push(
    vscode.debug.registerDebugConfigurationProvider(GUEST_DEBUG_TYPE, new GuestDebugConfigurationProvider(workspace)),
    vscode.debug.registerDebugAdapterDescriptorFactory(GUEST_DEBUG_TYPE, new GuestDebugAdapterFactory(sessions)),
    vscode.debug.onDidTerminateDebugSession((session) => {
      const child = sessions.get(session.id);
      if (child?.pid !== undefined) killProcessTree(child.pid, "SIGTERM");
      sessions.delete(session.id);
    }),
    { dispose: () => sessions.forEach((child) => child.pid !== undefined && killProcessTree(child.pid, "SIGTERM")) },
    vscode.commands.registerCommand("elide.runFile", async (uri?: vscode.Uri) => {
      const target = uri ?? vscode.window.activeTextEditor?.document.uri;
      const project = target?.scheme === "file" ? projectOf(workspace, target.fsPath) : undefined;
      if (!target || !project) {
        void vscode.window.showInformationMessage(UNSAVED_FILE);
        return;
      }
      await executeElideTask(workspace, project, "run", { args: [path.relative(project.root, target.fsPath)] });
    }),
    vscode.commands.registerCommand("elide.debugFile", (uri?: vscode.Uri) => {
      const target = uri ?? vscode.window.activeTextEditor?.document.uri;
      if (target?.scheme !== "file") {
        void vscode.window.showInformationMessage(UNSAVED_FILE);
        return;
      }
      const file = target.fsPath;
      const project = projectOf(workspace, file);
      return vscode.debug.startDebugging(project?.folder ?? vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file)), {
        type: GUEST_DEBUG_TYPE, request: "launch", name: `Elide: Debug ${path.basename(file)}`, program: file, ...(project ? { cwd: project.root } : {}),
      });
    }),
  );
}
