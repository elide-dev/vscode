import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";

// Keep VS Code module mocks out of Bun's shared registry for the other extension tests.
test("exclusions and guest selections run only the requested tests, including repeated labels across files", () => {
  const source = new URL("../src/", import.meta.url).pathname;
  const result = spawnSync(process.execPath, ["--eval", `
    import assert from "node:assert/strict";
    import { mock } from "bun:test";
    import * as core from "@elide/ide-core";
    const source = ${JSON.stringify(source)};
    const events = [], runs = [];
    let guest = false, announce = false;
    const files = ["/app/a.test.ts", "/app/b.test.ts"];
    const locations = [], output = [];
    const { promise: ended, resolve: end } = Promise.withResolvers();
    let handler;
    const collection = (owner) => {
      const items = new Map();
      return {
        get size() { return items.size; },
        get: (id) => items.get(id),
        add(item) { item.parent = owner; items.set(item.id, item); },
        delete(id) { items.delete(id); },
        replace(list) { items.clear(); for (const item of list) this.add(item); },
        [Symbol.iterator]: () => items.entries(),
      };
    };
    const item = (id, label, uri) => {
      const created = { id, label, uri, parent: undefined };
      created.children = collection(created);
      return created;
    };
    mock.module("@elide/ide-core", () => ({
      ...core,
      resolveElideDistribution: () => ({ bin: "elide" }),
      scanJvmTestSource: () => ({ classes: [{ binaryName: "X", simpleName: "X", line: 0, methods: [{ name: "a", line: 1 }, { name: "b", line: 2 }, { name: "c", line: 3 }] }] }),
      ElideCli: class {
        async run(argv, options) {
          runs.push(argv);
          if (guest) {
            const emit = line => options.onLine(line, false);
            const point = (number, start, file, ok) => {
              emit("# elide-test: " + JSON.stringify({version: 1, number, start, engine: "js", name: "same", containers: ["cart"], file, status: ok ? "pass" : "fail", filtered: false}));
              emit((ok ? "ok " : "not ok ") + number + " - cart > same");
            };
            if (announce) {
              const identity = (start, name) => emit("# elide-test-start: " + JSON.stringify({version: 1, start, engine: "js", name, containers: ["cart"], file: "a.test.ts", line: 2}));
              identity(2, "other");
              emit("# start 2: cart > other");
              identity(1, "same");
            }
            emit("# start 1: cart > same");
            if (argv.includes(files[0])) {
              point(1, 1, "a.test.ts", true);
              return;
            }
            emit("# start 2: cart > same");
            emit("# out 2: b only");
            point(1, 2, "b.test.ts", false);
            emit("  ---");
            emit("  detail: |");
            emit("    at check (/app/b.test.ts:7:3)");
            emit("  ...");
            point(2, 1, "a.test.ts", true);
            return;
          }
          // Even a result the pattern should have left out is not reported.
          for (const [n, m] of ["a", "b", "c"].entries()) options.onLine("ok " + (n + 1) + " - X > " + m + "()", false);
        }
      },
    }));
    const events$ = { dispose() {} };
    mock.module("vscode", () => ({
      tests: {
        createTestController: () => ({
          items: collection(undefined),
          createTestItem: item,
          createRunProfile: (_label, _kind, run) => { handler ??= run; return {}; },
          createTestRun: () => ({
            enqueued() {}, appendOutput(text, _, item) { output.push([text.trim(), item?.uri?.fsPath]); }, end,
            started: (test) => events.push(["started", test.id]),
            passed: (test) => events.push(["passed", test.id]),
            skipped: (test) => events.push(["skipped", test.id]),
            failed: (test, message) => { events.push(["failed", test.id]); locations.push(message.location); },
            errored: (test) => events.push(["errored", test.id]),
          }),
          dispose() {},
        }),
      },
      TestRunProfileKind: { Run: 1, Debug: 2, Coverage: 3 },
      TestRunRequest: class { constructor(include, exclude, profile) { this.include = include; this.exclude = exclude; this.profile = profile; } },
      TestMessage: class { constructor(message) { this.message = message; } },
      RelativePattern: class { constructor(base, pattern) { this.base = base; this.pattern = pattern; } },
      Range: class { constructor(line) { this.start = { line }; } },
      Location: class { constructor(uri, position) { Object.assign(this, { uri, position }); } },
      Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
      Uri: { file: (fsPath) => ({ fsPath, scheme: "file" }) },
      workspace: {
        textDocuments: [],
        fs: { readFile: async () => new TextEncoder().encode(guest ? 'describe("cart", () => {\\n  it("same", f);\\n})' : "class X") },
        findFiles: async ({base}) => (base.fsPath === "/app" ? (guest ? files : []) : ["/app/src/X.kt"]).map(fsPath => ({ fsPath, scheme: "file" })),
        createFileSystemWatcher: () => ({ onDidCreate: () => events$, onDidChange: () => events$, onDidDelete: () => events$, dispose() {} }),
        onDidChangeTextDocument: () => events$,
      },
    }));
    mock.module(source + "config.js", () => ({ readConfig: () => ({}), configuredInvocation: () => ({}) }));
    mock.module(source + "debug.js", () => ({ launchWithJdwp() {}, resolveAttachType() {} }));
    mock.module(source + "guestDebug.js", () => ({ debugGuestTests() {}, PYTHON_TESTS_UNSUPPORTED: "" }));
    mock.module(source + "jetbrains.js", () => ({ isJetBrainsDebugger: () => false }));
    // Load only after installing the VS Code and Elide CLI module mocks.
    const { ElideTestController } = await import(source + "testing.ts");
    const project = { root: "/app", folder: {}, model: { name: "app", modules: [{ kind: "test", contentRoots: [{ path: "/app", sourceRoots: [{ kind: "test", path: "/app/src" }] }] }] } };
    const controller = new ElideTestController(
      { projects: [project], projectAt: () => project, projectFor: () => project, membersOf: () => [], onDidChange: () => events$ },
      { log() {} },
      new Map(),
    );
    await controller.refreshAll();
    const projectItem = controller.controller.items.get("p:/app");
    const excluded = projectItem.children.get("c:/app:X").children.get("m:/app:X#b");
    assert.ok(excluded);
    handler({ include: [projectItem], exclude: [excluded], profile: { kind: 1 } }, { isCancellationRequested: false, onCancellationRequested: () => events$ });
    await ended;
    const pattern = core.jvmTestNamePattern([{ binaryName: "X", method: "a" }, { binaryName: "X", method: "c" }]);
    assert.equal(runs.length, 1);
    assert.ok(runs[0].includes(pattern) || runs[0].some((arg) => arg.endsWith("=" + pattern)), runs[0].join(" "));
    assert.deepEqual(events, [["passed", "m:/app:X#a"], ["passed", "m:/app:X#c"]]);
    guest = true;
    await controller.refreshAll();
    const items = [...projectItem.children].map(([,i]) => i).filter(i => i.uri?.fsPath.endsWith(".ts"));
    const [a, b] = items.map(file => [...file.children][0][1]);
    assert.equal(a.range.start.line, 1);
    const token = { isCancellationRequested: false, onCancellationRequested: () => events$ };
    const run = async include => {
      const summary = { passed: [], failed: [], skipped: [], errored: [] };
      await controller.run({include, profile: {kind: 1}}, token, summary);
      return summary;
    };
    const all = await run([projectItem]);
    assert.deepEqual(all.failed, [b.id]);
    assert.deepEqual(all.passed, [a.id]);
    assert.deepEqual(output, [["b only", files[1]]]);
    assert.equal(locations[0].uri.fsPath, files[1]);
    assert.equal(locations[0].position.line, 6);
    assert.equal(locations[0].position.character, 2);
    const one = await run([a]);
    assert.deepEqual(one.passed, [a.id]);
    assert.ok(runs.at(-1).includes(files[0]));
    assert.ok(runs.at(-1).includes('--where=(name == "same" && parents == ["cart"])'));
    // The same relative path in two workspace members, and a filtered neighbour that is announced but never settles.
    const member = name => {
      const project = item("p:/app/" + name, name);
      controller.controller.items.add(project);
      return [project, controller.guestItem(project, { fsPath: "/app/" + name + "/x.test.ts", scheme: "file" }, { name: "same", containers: [], line: 0 })];
    };
    const [pa, xa] = member("a"), [pb, xb] = member("b");
    const group = { project, projectItem, coveredItems: [projectItem, pa, pb], wholeProject: true, targets: [], leaves: [xa, xb] };
    const identity = { start: 1, engine: "js", name: "same", containers: [], file: "x.test.ts" };
    assert.equal(controller.guestResult(group, { ...identity, member: "b" }), xb);
    assert.equal(controller.guestResult(group, { ...identity, member: "a" }), xa);
    assert.equal(controller.guestResult(group, identity), undefined);
    assert.equal(controller.guestResult(group, { ...identity, member: "b", file: "../a/x.test.ts" }), undefined);
    // A crashed file is reported under its own name, and is not a test of that name.
    assert.equal(controller.guestResult(group, { ...identity, member: "b", name: "x.test.ts" }), xb.parent);
    assert.equal(xb.parent.children.size, 1);
    announce = true;
    events.length = 0;
    await run([a]);
    assert.deepEqual(events, [["started", a.id], ["passed", a.id]]);
    controller.dispose();
  `], { cwd: new URL("..", import.meta.url).pathname, encoding: "utf8", timeout: 20_000 });
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
});
