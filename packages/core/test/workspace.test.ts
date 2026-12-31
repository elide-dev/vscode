import { describe, expect, test } from "bun:test";
import path from "node:path";
import {
  ArtifactIndex,
  artifactProjectRoot,
  findEnclosingWorkspace,
  normalizePath,
  parseWorkspaceMembers,
  workspaceMemberSplice,
} from "../src/index.js";

describe("ArtifactIndex", () => {
  const index = new ArtifactIndex(
    [
      { name: "logstat", root: "/ws" },
      { name: "model", root: "/ws/model" },
      { name: "parser", root: "/ws/parser" },
    ],
    (p) => p.replace(/^\/ws/, "/private/ws"),
  );

  test("a sibling JAR, spelled relative to the consumer as the CLI prints it, names its project and artifact", () => {
    expect(index.resolve("/ws/cli/../model/.dev/artifacts/jar/model/model.jar")).toEqual({ project: "model", name: "model" });
    expect(index.resolve("/ws/parser/.dev/artifacts/jar/parser-fat/parser-fat.jar")).toEqual({ project: "parser", name: "parser-fat" });
  });

  test("the real spelling of a root matches too", () => {
    expect(index.resolve("/private/ws/model/.dev/artifacts/jar/model/model.jar")).toEqual({ project: "model", name: "model" });
  });

  test("the root's own artifacts are the root's, not a member's", () => {
    expect(index.resolve("/ws/.dev/artifacts/jar/app/app.jar")).toEqual({ project: "logstat", name: "app" });
  });

  test("libraries in the shared repository, and an artifact directory holding no named output, are told apart", () => {
    expect(index.resolve("/ws/cli/../.dev/dependencies/m2/com/google/guava/guava/33.4.8-jre/guava-33.4.8-jre.jar")).toBeUndefined();
    expect(index.resolve("/ws/model/.dev/artifacts/jar")).toEqual({ project: "model" });
    expect(index.resolve("/elsewhere/model/.dev/artifacts/jar/model/model.jar")).toBeUndefined();
  });

  test("an Android library reaches a sibling as the classes.jar it stages, keyed by the artifact's own name", () => {
    expect(index.resolve("/ws/app/../model/.dev/android/ui/classes.jar")).toEqual({ project: "model", name: "ui", staged: true });
    expect(index.resolve("/private/ws/model/.dev/android/ui/classes.jar")).toEqual({ project: "model", name: "ui", staged: true });
  });

  test("a published .aar exploded into the same directory is a dependency, not an artifact the project builds", () => {
    expect(index.resolve("/ws/model/.dev/android/libraries/androidx/core/core/1.13.0/classes.jar")).toBeUndefined();
    expect(artifactProjectRoot("/ws/model/.dev/android/libraries/androidx/core/core/1.13.0/classes.jar")).toBeUndefined();
    expect(artifactProjectRoot("/ws/model/.dev/android/ui/classes.jar")).toBe("/ws/model");
  });

  test("an output of a task tree is read as the `.dev` path it stands for", () => {
    const staged = "/ws/app/../model/.dev/out/android-classes-ui/trees/t0123456789abcdef01234567/android/ui/classes.jar";
    expect(index.resolve(staged)).toEqual({ project: "model", name: "ui", staged: true });
    expect(artifactProjectRoot(staged)).toBe("/ws/model");
    const exploded = "/ws/model/.dev/out/android-libraries/trees/t0123456789abcdef01234567/android/libraries/androidx/core/core/1.13.0/classes.jar";
    expect(index.resolve(exploded)).toBeUndefined();
    expect(artifactProjectRoot(exploded)).toBeUndefined();
  });
});

/** A root manifest as the workspace sample writes it: the members listed one per line, with a comment among them. */
const ROOT_MANIFEST = `amends "elide:project.pkl"

name = "logstat"

// The root declares its members explicitly.
workspace {
  members {
    "model"
    // "retired" was dropped
    "cli"
  }
}

dependencies {
  "maven:com.google.guava:guava:33.4.8-jre"
}
`;

describe("workspace members declared in manifest text", () => {
  test("the members a root declares, without what comments or other blocks hold", () => {
    expect(parseWorkspaceMembers(ROOT_MANIFEST)).toEqual(["model", "cli"]);
    expect(parseWorkspaceMembers(`workspace { members { "a" "b" } }\n`)).toEqual(["a", "b"]);
    expect(parseWorkspaceMembers(`name = "app"\nsources { ["main"] = new Sources.SourceSetSpec { paths { "src/**" } } }\n`)).toEqual([]);
    expect(parseWorkspaceMembers(`workspace {\n  strict = true\n}\n`)).toEqual([]);
    expect(parseWorkspaceMembers(`workspace {\n  members = new Listing {\n    "a"\n  }\n}\n`)).toEqual(["a"]);
    expect(parseWorkspaceMembers(`/*\nworkspace {\n  members { "old" }\n}\n*/\nname = "app"\n`)).toEqual([]);
    expect(parseWorkspaceMembers(`workspace {\n  /* members { "x" } */\n  members {\n    "a" /* "b" */\n  }\n}\n`)).toEqual(["a"]);
  });

  /** The manifest with `member` declared, by the splice that declares it. */
  const withMember = (text: string, member: string) => {
    const splice = workspaceMemberSplice(text, member);
    return splice ? `${text.slice(0, splice.start)}${splice.text}${text.slice(splice.end)}` : text;
  };

  test("a new member joins the block, indented like the ones already there, touching nothing else", () => {
    const splice = workspaceMemberSplice(ROOT_MANIFEST, "parser")!;
    expect(ROOT_MANIFEST.slice(0, splice.start)).toEndWith(`    "cli"\n`);
    expect(splice).toMatchObject({ end: splice.start, text: `    "parser"\n` });
    const updated = withMember(ROOT_MANIFEST, "parser");
    expect(parseWorkspaceMembers(updated)).toEqual(["model", "cli", "parser"]);
    expect(workspaceMemberSplice(updated, "parser")).toBeUndefined();
  });

  test("a manifest declaring no workspace gets one; a one-line block keeps its shape", () => {
    const standalone = `amends "elide:project.pkl"\n\nname = "app"\n`;
    const rooted = withMember(standalone, "core");
    expect(rooted).toBe(`${standalone}\nworkspace {\n  members {\n    "core"\n  }\n}\n`);
    expect(parseWorkspaceMembers(rooted)).toEqual(["core"]);
    expect(withMember(`workspace { members { "a" } }\n`, "b")).toBe(`workspace { members { "a" "b" } }\n`);
    expect(withMember(`workspace {\n  strict = true\n}\n`, "core")).toBe(`workspace {\n  members {\n    "core"\n  }\n  strict = true\n}\n`);
    expect(withMember(`workspace { strict = true }\n`, "core")).toBe(`workspace {\n  members {\n    "core"\n  }\n  strict = true }\n`);
  });
});

describe("findEnclosingWorkspace", () => {
  const manifests: Record<string, string> = {
    "/ws/elide.pkl": ROOT_MANIFEST,
    "/ws/cli/elide.pkl": `name = "cli"\n`,
    "/ws/cli/vendored/elide.pkl": `name = "vendored"\n`,
  };
  const read = (file: string): string | undefined => manifests[normalizePath(file)];

  test("the root declaring the directory, however far up it is", () => {
    expect(findEnclosingWorkspace("/ws/cli", read)).toEqual({ root: "/ws", member: "cli" });
  });

  test("a directory no manifest above it declares belongs to no workspace", () => {
    expect(findEnclosingWorkspace("/ws/cli/vendored", read)).toBeUndefined();
    expect(findEnclosingWorkspace("/ws", read)).toBeUndefined();
  });
});
