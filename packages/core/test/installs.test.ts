import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ElideCli, distributionAt } from "../src/elide.js";
import { installDependencies, type InstallRequest } from "../src/installs.js";

/** Logs its directory and arguments, and "installs" one npm, one scoped npm and one PyPI package. */
const FAKE_ELIDE = `#!/bin/sh
echo "$(basename "$PWD"): $*" >> "$(dirname "$0")/log"
[ ! -f fail ] || exit 1
mkdir -p node_modules/is-odd node_modules/@scope/pkg node_modules/.vite .dev/dependencies/pypi/site-packages/six
echo locked > aube-lock.yaml
`;

describe("installDependencies", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  const workspace = (files: Record<string, string> = {}) => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "elide-installs-")));
    dirs.push(dir);
    const at = (name: string) => path.join(dir, "ws", name);
    const write = (name: string, text: string) => {
      mkdirSync(path.dirname(at(name)), { recursive: true });
      writeFileSync(at(name), text);
    };
    mkdirSync(path.join(dir, "bin"));
    writeFileSync(path.join(dir, "bin", "elide"), FAKE_ELIDE);
    chmodSync(path.join(dir, "bin", "elide"), 0o755);
    const all = { "elide.pkl": `import "versions.pkl"\n`, "versions.pkl": "x = 1\n", "app/elide.pkl": "", "app/package.json": "{}", ...files };
    for (const [name, text] of Object.entries(all)) write(name, text);
    const log = path.join(dir, "bin", "log");
    /** Sync once; what it ran, as `directory: arguments`. */
    const sync = async (request: Partial<InstallRequest> = {}, flags: string[] = []) => {
      rmSync(log, { force: true });
      const projects = [at("."), at("app")].map((root) => ({ root: path.resolve(root), cli: new ElideCli(distributionAt(dir), path.resolve(root), flags) }));
      const installs = await installDependencies(projects, { elideVersion: "1.7.0", with: ["sources"], ...request }, {});
      await installs.record();
      return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
    };
    return { at, write, sync };
  };
  const ROOT = "ws: install --slim --with=sources";
  const APP = "app: install --ecosystems=npm,pypi";

  test("installs everything once, each member's npm and PyPI packages in the member", async () => {
    const { sync } = workspace();
    expect(await sync()).toEqual([ROOT, APP]);
    expect(await sync()).toEqual([]);
  });

  test("only the project whose requirements changed installs again", async () => {
    const { write, sync } = workspace({ "requirements.txt": "six\n-r deps/base.txt\n", "deps/base.txt": "idna\n" });
    await sync();
    write("app/package.json", `{"dependencies":{"is-odd":"3.0.1"}}`);
    expect(await sync()).toEqual([APP]);
    write("app/pyproject.toml", "[project]\n");
    expect(await sync()).toEqual([APP]);
    write("deps/base.txt", "idna==3.10\n");
    expect(await sync()).toEqual([ROOT]);
    write("versions.pkl", "x = 2\n");
    expect(await sync()).toEqual([ROOT]);
    // The root resolves the Maven dependencies of its members.
    write("app/elide.pkl", "name = \"app\"\n");
    expect(await sync()).toEqual([ROOT, APP]);
    expect(await sync()).toEqual([]);
  });

  test("packages of an npm workspace count, those npm installed do not", async () => {
    const { write, sync } = workspace({ "package.json": `{"workspaces":["web/*"]}`, "web/ui/package.json": "{}" });
    await sync();
    write("web/ui/package.json", `{"dependencies":{}}`);
    expect(await sync()).toEqual([ROOT]);
    write("node_modules/is-odd/package.json", "{}");
    expect(await sync()).toEqual([]);
  });

  test("a lockfile changed by a pull installs", async () => {
    const { write, sync } = workspace();
    await sync();
    write("app/aube-lock.yaml", "other\n");
    expect(await sync()).toEqual([APP]);
  });

  test("a package that is gone installs, a tool's cache that is gone does not", async () => {
    const { at, sync } = workspace();
    await sync();
    rmSync(at("app/node_modules/.vite"), { recursive: true });
    expect(await sync()).toEqual([]);
    for (const gone of ["app/node_modules", "app/node_modules/@scope/pkg", "app/.dev/dependencies/pypi/site-packages/six"]) {
      rmSync(at(gone), { recursive: true });
      expect(await sync()).toEqual([APP]);
    }
  });

  test("other classifiers, build flags or another Elide install", async () => {
    const { sync } = workspace();
    await sync();
    expect(await sync({ with: ["docs"] })).toEqual(["ws: install --slim --with=docs"]);
    expect(await sync({ with: ["docs"], elideVersion: "1.7.1" })).toHaveLength(2);
    expect(await sync({ with: ["docs"], elideVersion: "1.7.1" }, ["release"])).toHaveLength(2);
  });

  test("a damaged record installs again", async () => {
    const { write, sync } = workspace();
    await sync();
    for (const damaged of ["", "null", "{}", "{\"inputs\":"]) {
      write("app/.dev/ide/vscode-install.json", damaged);
      expect(await sync()).toEqual([APP]);
    }
  });

  test("a failed install is tried again", async () => {
    const { at, write, sync } = workspace();
    write("fail", "");
    await expect(sync()).rejects.toThrow();
    rmSync(at("fail"));
    expect(await sync()).toEqual([ROOT, APP]);
  });
});
