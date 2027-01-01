import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { moduleReaders, projectModules } from "../src/manifestModules.js";

describe("projectModules", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  /** A checkout whose opened folder is `app/`, beside a `shared/` directory outside it. */
  const checkout = (files: Record<string, string>) => {
    const dir = mkdtempSync(path.join(tmpdir(), "elide-modules-"));
    dirs.push(dir);
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      writeFileSync(path.join(dir, name), text);
    }
    return (name: string) => path.join(dir, name);
  };

  test("a project maps to the modules it reads transitively, outside the folder too, but no manifest or .dev file", async () => {
    const at = checkout({
      "app/elide.pkl": `amends "elide:project.pkl"\nimport "versions.pkl"\nimport "../shared/deps.pkl"\nimport ".dev/generated.pkl"\n`,
      "app/versions.pkl": `local compose = import("deps/compose.pkl")\n`,
      "app/deps/compose.pkl": `extends "../../shared/base.pkl"\n`,
      "shared/deps.pkl": `amends "../app/elide.pkl"\n`,
      "shared/base.pkl": `x = 1\n`,
      "app/.dev/generated.pkl": `y = 2\n`,
    });
    const modules = await projectModules([{ root: at("app"), manifestPath: at("app/elide.pkl") }]);
    expect(modules.get(at("app"))?.sort()).toEqual(
      ["app/deps/compose.pkl", "app/versions.pkl", "shared/base.pkl", "shared/deps.pkl"].map(at).sort(),
    );
  });

  test("files npm and PyPI requirements are spread over count, those beside a manifest have a watcher already", async () => {
    const at = checkout({
      "app/elide.pkl": "",
      "app/requirements.txt": "-r deps/base.txt\n",
      "app/deps/base.txt": "six\n",
      "app/package.json": `{"workspaces":["web/*"]}`,
      "app/web/ui/package.json": "{}",
      "app/node_modules/is-odd/package.json": "{}",
      "app/lib/elide.pkl": "",
      "app/lib/package.json": "{}",
    });
    const modules = await projectModules([
      { root: at("app"), manifestPath: at("app/elide.pkl") },
      { root: at("app/lib"), manifestPath: at("app/lib/elide.pkl"), workspaceRoot: at("app") },
    ]);
    expect(modules.get(at("app"))?.sort()).toEqual([at("app/deps/base.txt"), at("app/web/ui/package.json")]);
  });

  test("a module is dropped once the import is removed", async () => {
    const at = checkout({
      "app/elide.pkl": `amends "elide:project.pkl"\nimport "versions.pkl"\n`,
      "app/versions.pkl": `import "../shared/deps.pkl"\n`,
      "shared/deps.pkl": `x = 1\n`,
    });
    const project = { root: at("app"), manifestPath: at("app/elide.pkl") };
    expect((await projectModules([project])).get(at("app"))).toEqual([at("app/versions.pkl"), at("shared/deps.pkl")]);
    writeFileSync(at("app/elide.pkl"), `amends "elide:project.pkl"\n`);
    expect((await projectModules([project])).get(at("app"))).toEqual([]);
  });

  test("a workspace root reads its members' manifests; a member only its own", async () => {
    const at = checkout({
      "elide.pkl": `amends "elide:project.pkl"\n`,
      "ui/elide.pkl": `amends "elide:project.pkl"\nimport "../versions.pkl"\n`,
      "versions.pkl": `x = 1\n`,
    });
    const root = { root: at(""), manifestPath: at("elide.pkl") };
    const member = { root: at("ui"), manifestPath: at("ui/elide.pkl"), workspaceRoot: at("") };
    const modules = await projectModules([root, member]);
    expect(modules.get(at(""))).toEqual([at("versions.pkl")]);
    expect(modules.get(at("ui"))).toEqual([at("versions.pkl")]);
    expect((await projectModules([root])).get(at(""))).toEqual([]);
  });

  test("model inputs replace the text scan", async () => {
    // No file exists: the inputs are what the model was resolved from, and nothing is read.
    const at = (name: string) => path.join("/nowhere", name);
    const root = { root: at(""), manifestPath: at("elide.pkl"), inputs: [at("elide.pkl"), at("versions.pkl"), at(".dev/x.pkl")] };
    const member = { root: at("ui"), manifestPath: at("ui/elide.pkl"), workspaceRoot: at(""), inputs: [at("ui/elide.pkl"), at("ui/deps.pkl"), at("versions.pkl")] };
    const modules = await projectModules([root, member]);
    expect(modules.get(at(""))).toEqual([at("versions.pkl"), at("ui/deps.pkl")]);
    expect(modules.get(at("ui"))).toEqual([at("ui/deps.pkl"), at("versions.pkl")]);
  });

  test("a member without inputs falls back to the scan for the whole group", async () => {
    const at = checkout({
      "elide.pkl": `amends "elide:project.pkl"\nimport "root.pkl"\n`,
      "root.pkl": `x = 1\n`,
      "ui/elide.pkl": `amends "elide:project.pkl"\nimport "../versions.pkl"\n`,
      "versions.pkl": `x = 1\n`,
    });
    const root = { root: at(""), manifestPath: at("elide.pkl"), inputs: [at("elide.pkl"), at("stale.pkl")] };
    const member = { root: at("ui"), manifestPath: at("ui/elide.pkl"), workspaceRoot: at("") };
    expect((await projectModules([root, member])).get(at(""))?.sort()).toEqual([at("root.pkl"), at("versions.pkl")].sort());
  });
});

describe("moduleReaders", () => {
  test("maps each module to the distinct folders reading it", () => {
    const readers = moduleReaders([
      { folder: "a", modules: ["/v.pkl", "/a.pkl"] },
      { folder: "a", modules: ["/v.pkl"] },
      { folder: "b", modules: ["/v.pkl"] },
      { folder: "c" },
    ]);
    expect(Object.fromEntries(readers)).toEqual({ "/v.pkl": ["a", "b"], "/a.pkl": ["a"] });
  });
});
