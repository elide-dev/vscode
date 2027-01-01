import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { MANIFEST_NAME, OUTPUT_DIR, importedModules, lockfileDigest, type ElideCli, type RunOptions } from "./elide.js";
import { isObject } from "./manifest.js";

/** Files beside a manifest that `elide install` reads npm and PyPI requirements and settings from when they exist. */
export const DEPENDENCY_FILES: readonly string[] = [
  "package.json",
  ".npmrc",
  "pnpm-workspace.yaml",
  "aube-workspace.yaml",
  "pyproject.toml",
  "requirements.txt",
  "uv.toml",
];

/** What the last successful install of a project was run with and left behind. */
const RECORD = path.join(OUTPUT_DIR, "ide", "vscode-install.json");

interface InstallRecord {
  /** Digest of the request and of every file the install reads. */
  inputs: string;
  /** {@link lockfileDigest} once the sync that installed had finished. */
  lockfiles: string;
  /** Installed packages, relative to the project. */
  packages: string[];
}

export interface InstallProject {
  root: string;
  cli: ElideCli;
}

export interface InstallRequest {
  elideVersion: string;
  /** Classifiers for Maven packages, as {@link ElideCli.install} takes them. */
  with?: readonly string[];
}

/**
 * Install the dependencies of a workspace, root first, where they are not in place: an install's inputs or a lockfile
 * changed since the last one, or a package it left is gone. The root's install covers the Maven dependencies of every
 * member, but no member's npm and PyPI packages, which are installed in the member.
 *
 * @returns Records the installs that ran. Call it once the sync has read the classpaths, which may add to the
 *   lockfile; a sync that fails before that installs again.
 */
export async function installDependencies(
  projects: readonly InstallProject[],
  request: InstallRequest,
  run: RunOptions,
  onInstall?: (project: InstallProject) => void,
): Promise<{ installed: boolean; record: () => Promise<void> }> {
  const ran: { root: string; inputs: string }[] = [];
  for (const [index, project] of projects.entries()) {
    const isRoot = index === 0;
    const manifests = (isRoot ? projects : [project]).map((p) => path.join(p.root, MANIFEST_NAME));
    const options = isRoot ? { with: request.with } : { ecosystems: ["npm", "pypi"] };
    const inputs = await inputsDigest(project.root, manifests, JSON.stringify([request.elideVersion, project.cli.flags, options]));
    if (await isInstalled(project.root, inputs)) continue;
    onInstall?.(project);
    await project.cli.install({ ...run, ...options });
    ran.push({ root: project.root, inputs });
  }
  return {
    installed: ran.length > 0,
    record: async () => {
      for (const { root, inputs } of ran) {
        const record: InstallRecord = { inputs, lockfiles: await lockfileDigest(root), packages: await installedPackages(root) };
        await mkdir(path.dirname(path.join(root, RECORD)), { recursive: true });
        await writeFile(path.join(root, RECORD), JSON.stringify(record));
      }
    },
  };
}

/**
 * The files `elide install` reads the npm and PyPI requirements of the project at `root` from: the
 * {@link DEPENDENCY_FILES} it has, the requirements files those include, and the packages of an npm workspace.
 */
export async function dependencyInputs(root: string): Promise<string[]> {
  const found = new Set(DEPENDENCY_FILES.map((name) => path.join(root, name)).filter((file) => existsSync(file)));
  await addIncludedRequirements(path.join(root, "requirements.txt"), found);
  if (await isNpmWorkspace(root)) await addNpmPackages(root, found);
  return [...found];
}

async function isInstalled(root: string, inputs: string): Promise<boolean> {
  const record = await readJson(path.join(root, RECORD));
  return isObject(record)
    && record.inputs === inputs
    && record.lockfiles === await lockfileDigest(root)
    && Array.isArray(record.packages)
    // Follows links: a package linking into a store that is gone is not installed.
    && record.packages.every((name) => typeof name === "string" && existsSync(path.join(root, name)));
}

async function inputsDigest(root: string, manifests: readonly string[], request: string): Promise<string> {
  const hash = createHash("sha256").update(request);
  const files = [...manifests, ...await importedModules(manifests), ...await dependencyInputs(root)];
  for (const file of files.sort()) {
    const text = await readFile(file).catch(() => undefined);
    hash.update(`\0${path.relative(root, file)}\0${text?.length ?? "missing"}\0`);
    if (text) hash.update(text);
  }
  return hash.digest("hex");
}

/** Every installed npm and PyPI package, and what `.dev/dependencies` holds, relative to `root`. */
async function installedPackages(root: string): Promise<string[]> {
  const dependencies = path.join(root, OUTPUT_DIR, "dependencies");
  const npm = (await dependencyInputs(root)).filter((file) => path.basename(file) === "package.json").map((file) => path.dirname(file));
  const directories = [dependencies, path.join(dependencies, "pypi", "site-packages"), ...[root, path.join(dependencies, "npm"), ...npm].map((dir) => path.join(dir, "node_modules"))];
  const found: string[] = [];
  for (const directory of new Set(directories)) {
    for (const name of await names(directory)) {
      if (name.startsWith("@")) found.push(...(await names(path.join(directory, name))).map((scoped) => path.join(directory, name, scoped)));
      else found.push(path.join(directory, name));
    }
  }
  return found.map((file) => path.relative(root, file));
}

/** Entries of `directory` that are packages: tools keep caches of their own (`.vite`, `__pycache__`) beside them. */
async function names(directory: string): Promise<string[]> {
  const entries = await readdir(directory).catch(() => []);
  return entries.filter((name) => !name.startsWith(".") && name !== "__pycache__");
}

/** Add the local files `file` names with `-r` or `-c`, and those they name. */
async function addIncludedRequirements(file: string, found: Set<string>): Promise<void> {
  const text = await readFile(file, "utf8").catch(() => "");
  for (const [, named] of text.matchAll(/^\s*(?:-r|-c|--requirement|--constraint)[=\s]*([^\s#]+)/gm)) {
    if (named!.includes("://")) continue;
    const included = path.resolve(path.dirname(file), named!);
    if (found.has(included) || !existsSync(included)) continue;
    found.add(included);
    await addIncludedRequirements(included, found);
  }
}

async function isNpmWorkspace(root: string): Promise<boolean> {
  if (["pnpm-workspace.yaml", "aube-workspace.yaml"].some((name) => existsSync(path.join(root, name)))) return true;
  const manifest = await readJson(path.join(root, "package.json"));
  return isObject(manifest) && manifest.workspaces !== undefined;
}

/** The value `file` holds; `undefined` when it is missing or not JSON. */
async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** Add every `package.json` below `directory`; one the workspace leaves out costs at most an install with nothing to do. */
async function addNpmPackages(directory: string, found: Set<string>): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && !entry.name.startsWith(".")) await addNpmPackages(path.join(directory, entry.name), found);
    } else if (entry.name === "package.json") found.add(path.join(directory, entry.name));
  }
}
