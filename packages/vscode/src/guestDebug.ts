import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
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
  /** Key of the {@link GuestTestLaunch} the Test Explorer started this session for. */
  testLaunch?: string;
}

/** What a debugged test run hands back to the Test Explorer. */
interface GuestTestLaunch {
  onLine: (line: string, stderr: boolean) => void;
  /** Whether Elide opened its debugger, before which no test runs under it. */
  listening?: boolean;
  /** The process is gone; `null` when it was stopped rather than finished. */
  onClose: (code: number | null) => void;
  cancel?: () => void;
}

const testLaunches = new Map<string, GuestTestLaunch>();
/** Up to 1.7.0-rc.4, Elide runs Python tests without the debugger it was asked for, and says nothing. */
export const PYTHON_TESTS_UNSUPPORTED = "This version of Elide cannot debug Python tests. Update Elide, or run the test instead.";

/**
 * Debug one test file under `elide test --debugger=dap`, passing its output lines on as they arrive. Resolves once the
 * process ends, with the exit code, or `null` when the session was stopped or never started. `debugged` is false when
 * Elide ran without opening its debugger; the results of such a run are not passed on.
 */
export async function debugGuestTests(
  folder: vscode.WorkspaceFolder,
  launch: { file: string; cwd: string; elideArgs: string[]; env: Readonly<Record<string, string>> },
  testRun: vscode.TestRun,
  onLine: GuestTestLaunch["onLine"],
  token: vscode.CancellationToken,
): Promise<{ code: number | null; debugged: boolean }> {
  const id = randomUUID();
  const { promise, resolve } = Promise.withResolvers<number | null>();
  let closed = false;
  const entry: GuestTestLaunch = {
    onLine,
    onClose: (code) => {
      closed = true;
      resolve(code);
    },
  };
  testLaunches.set(id, entry);
  const cancellation = token.onCancellationRequested(() => entry.cancel?.());
  try {
    const started = await vscode.debug.startDebugging(folder, {
      type: GUEST_DEBUG_TYPE, request: "launch", name: `Elide: Test ${path.basename(launch.file)}`, command: "test",
      program: launch.file, cwd: launch.cwd, elideArgs: launch.elideArgs, env: { ...launch.env }, testLaunch: id,
    }, { testRun }).then((value) => value, (e: unknown) => {
      // A process that has ended says why through its exit code and output.
      if (closed) return false;
      throw e;
    });
    // A launch that failed has closed its process already, with the code that says why.
    if (!started) resolve(null);
    return { code: await promise, debugged: entry.listening === true };
  } finally {
    cancellation.dispose();
    testLaunches.delete(id);
  }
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
    const test = config.testLaunch === undefined ? undefined : testLaunches.get(config.testLaunch);
    let listening = false;
    const early: string[] = [];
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
        if (isStderr) {
          if (!line.startsWith(METADATA_PREFIX)) test?.onLine(line, true);
        } else if (listening) test?.onLine(line, false);
        else if (test) early.push(line);
        if (!isStderr || listening) return true;
        if (!line.startsWith(METADATA_PREFIX)) {
          stderr += `${line}\n`;
          return true;
        }
        try {
          const record = JSON.parse(line.slice(METADATA_PREFIX.length)) as { version?: unknown; event?: unknown; mode?: unknown; host?: unknown; port?: unknown };
          if (record.version === 1 && record.event === "listening" && record.mode === "dap" && typeof record.port === "number") {
            listening = true;
            if (test) {
              test.listening = true;
              for (const held of early) test.onLine(held, false);
            }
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
        test?.onClose(null);
        reject(new Error("The debug run was stopped before Elide opened its debugger port."));
      },
      onError: (e) => {
        clearTimeout(timer);
        this.sessions.delete(session.id);
        test?.onClose(null);
        reject(e);
      },
      onClose: (code) => {
        clearTimeout(timer);
        this.sessions.delete(session.id);
        test?.onClose(code);
        if (listening) return;
        // Output of a test run that was never debugged would read as the reason it could not start.
        const unsupported = test && config.program?.endsWith(".py");
        reject(new Error(unsupported ? PYTHON_TESTS_UNSUPPORTED : stderr.trim() || `Elide exited with code ${code ?? "signal"} before its debugger listened.`));
      },
    });
    if (test) test.cancel = run.cancel;
    run.terminal.show(true);
    return promise;
  }
}

/**
 * Ends a debugged test run as soon as the user stops it. Elide reports the file it was made to abandon as failed, which
 * says nothing about the test, so nothing printed after that reaches the Test Explorer.
 */
function trackTestStop(session: vscode.DebugSession): vscode.DebugAdapterTracker | undefined {
  const test = testLaunches.get((session.configuration as GuestLaunchConfig).testLaunch ?? "");
  if (!test) return undefined;
  let finished = false;
  return {
    onDidSendMessage: (message: { event?: string }) => {
      if (message.event === "terminated") finished = true;
    },
    onWillReceiveMessage: (message: { command?: string }) => {
      if (finished || (message.command !== "disconnect" && message.command !== "terminate")) return;
      test.onLine = () => {};
      test.onClose(null);
    },
  };
}

/** Register the guest debugger: its configurations, its adapter, and ending Elide with the session. */
export function registerGuestDebug(context: vscode.ExtensionContext, workspace: ElideWorkspace): void {
  const sessions = new Map<string, ChildProcess>();
  context.subscriptions.push(
    vscode.debug.registerDebugConfigurationProvider(GUEST_DEBUG_TYPE, new GuestDebugConfigurationProvider(workspace)),
    vscode.debug.registerDebugAdapterDescriptorFactory(GUEST_DEBUG_TYPE, new GuestDebugAdapterFactory(sessions)),
    vscode.debug.registerDebugAdapterTrackerFactory(GUEST_DEBUG_TYPE, { createDebugAdapterTracker: trackTestStop }),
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
