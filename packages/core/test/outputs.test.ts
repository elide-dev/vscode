import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isTreeId, latestTree, logicalOutputPath, outputRoot, physicalOutputMarker, taskDirName, treeWatchSet } from "../src/index.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const ID = "t0123456789abcdef01234567";

function store(): { root: string; tree: (task: string, id: string, ...made: string[]) => string } {
  const root = mkdtempSync(path.join(tmpdir(), "elide-out-"));
  dirs.push(root);
  return {
    root,
    tree: (task, id, ...made) => {
      const dir = path.join(root, ".dev", "out", taskDirName(task));
      const tree = path.join(dir, "trees", id);
      mkdirSync(tree, { recursive: true });
      for (const sub of made) mkdirSync(path.join(tree, sub), { recursive: true });
      writeFileSync(path.join(dir, "latest.tree"), `${id}\n`);
      return tree;
    },
  };
}

describe("output store", () => {
  test("unsafe task names ones get a mangled, hashed directory", () => {
    expect(taskDirName("app:compile-kotlin-main")).toBe("app_compile-kotlin-main-95cbc3062fb8");
    expect(taskDirName("android-libraries")).toBe("android-libraries");
    expect(taskDirName("..")).toMatch(/^\.\.-[0-9a-f]{12}$/);
    expect(taskDirName("x".repeat(97))).toBe(`${"x".repeat(64)}-${taskDirName("x".repeat(97)).slice(-12)}`);
    expect(isTreeId(ID)).toBe(true);
    expect(isTreeId("tnothex")).toBe(false);
  });

  test("the latest tree of a task, else `.dev`", () => {
    const { root, tree } = store();
    expect(outputRoot(root, "android-r-app")).toBe(path.join(root, ".dev"));
    const made = tree("android-r-app", ID);
    expect(latestTree(root, "android-r-app")).toBe(made);
    expect(outputRoot(root, "android-r-app")).toBe(made);
    tree("broken", "tnothex");
    expect(latestTree(root, "broken")).toBeUndefined();
  });

  test("logical paths drop the tree, and only a real tree", () => {
    expect(logicalOutputPath(`/p/.dev/out/x/trees/${ID}/android/a`)).toBe("/p/.dev/android/a");
    expect(logicalOutputPath("/p/.dev/out/x/trees/tnothex/a")).toBe("/p/.dev/out/x/trees/tnothex/a");
    expect(logicalOutputPath("/p/.dev/android/x")).toBe("/p/.dev/android/x");
  });

  test("the physical marker is the last match, in or out of a tree", () => {
    const entry = `/p/.dev/out/android-libraries/trees/${ID}/android/libraries/g/a/1/classes.jar`;
    const at = physicalOutputMarker(entry, "android/libraries/");
    expect(entry.slice(0, at!.start)).toBe("/p");
    expect(entry.slice(at!.end)).toBe("g/a/1/classes.jar");
    expect(physicalOutputMarker("/p/.dev/android/libraries/g/a/1/c.jar", "android/libraries/")?.start).toBe(2);
    expect(physicalOutputMarker("/p/.dev/android/r-classes", "android/libraries/")).toBeUndefined();
  });

  test("the watch set holds Android trees, and compile trees only once they generate sources", () => {
    const { root, tree } = store();
    tree("android-libraries", ID);
    tree("android-r-app", "t00000000000000000000000a");
    tree("compile-java-main", "t00000000000000000000000b", "jvm/generated-sources");
    tree("compile-kotlin-main", "t00000000000000000000000c", "jvm/classes");
    tree("android-link-app", "t00000000000000000000000d");
    const out = path.join(root, ".dev", "out");
    expect(treeWatchSet([root])).toEqual(new Map([
      [path.join(out, "android-libraries", "latest.tree"), ID],
      [path.join(out, "android-r-app", "latest.tree"), "t00000000000000000000000a"],
      [path.join(out, "compile-java-main", "latest.tree"), "t00000000000000000000000b"],
    ]));
  });
});
