import { isObject } from "./manifest.js";
import { compareElideVersions, MIN_ELIDE_VERSION, parseElideVersion } from "./version.js";

/** One option of a command, as `elide info --json` reports it. */
export interface ElideFlagInfo {
  names: string[];
  takesValue?: boolean;
  choices?: string[];
}

/** One command of the CLI, with its subcommands. */
export interface ElideCommandInfo {
  aliases?: string[];
  advanced?: boolean;
  flags: ElideFlagInfo[];
  commands?: Record<string, ElideCommandInfo>;
}

/** An installable component of the distribution; `availability` says what can be installed, not what is. */
export interface ElideComponentInfo {
  kind?: string;
  availability?: string;
  requires?: string[];
}

/** What the effective Elide (the pinned one, when the project pins one) reports about itself. */
export interface ElideCapabilities {
  version: string;
  components: Record<string, ElideComponentInfo>;
  globalFlags: ElideFlagInfo[];
  commands: Record<string, ElideCommandInfo>;
}


function decodeFlags(raw: unknown): ElideFlagInfo[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((flag): ElideFlagInfo[] => {
    if (!isObject(flag) || !Array.isArray(flag.names)) return [];
    const names = flag.names.filter((n): n is string => typeof n === "string");
    if (names.length === 0) return [];
    const choices = Array.isArray(flag.choices) ? flag.choices.filter((c): c is string => typeof c === "string") : undefined;
    return [{ names, ...(flag.takesValue === true ? { takesValue: true } : {}), ...(choices ? { choices } : {}) }];
  });
}

function decodeCommands(raw: unknown): Record<string, ElideCommandInfo> {
  const commands: Record<string, ElideCommandInfo> = {};
  if (!isObject(raw)) return commands;
  for (const [name, entry] of Object.entries(raw)) {
    if (!isObject(entry)) continue;
    const aliases = Array.isArray(entry.aliases) ? entry.aliases.filter((a): a is string => typeof a === "string") : undefined;
    commands[name] = {
      ...(aliases && aliases.length > 0 ? { aliases } : {}),
      ...(entry.advanced === true ? { advanced: true } : {}),
      flags: decodeFlags(entry.flags),
      ...(isObject(entry.commands) ? { commands: decodeCommands(entry.commands) } : {}),
    };
  }
  return commands;
}

/** Decode the stdout of `elide info --json`; `undefined` unless it is a JSON object with a string `version`. */
export function decodeCapabilities(text: string): ElideCapabilities | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(raw) || typeof raw.version !== "string") return undefined;
  const components: Record<string, ElideComponentInfo> = {};
  if (isObject(raw.components)) {
    for (const [name, c] of Object.entries(raw.components)) {
      if (!isObject(c)) continue;
      components[name] = {
        ...(typeof c.kind === "string" ? { kind: c.kind } : {}),
        ...(typeof c.availability === "string" ? { availability: c.availability } : {}),
        ...(Array.isArray(c.requires) ? { requires: c.requires.filter((r): r is string => typeof r === "string") } : {}),
      };
    }
  }
  return { version: raw.version, components, globalFlags: decodeFlags(raw.globalFlags), commands: decodeCommands(raw.commands) };
}

/** Whether `version` names Elide {@link MIN_ELIDE_VERSION} or newer; a pre-release suffix is ignored. */
export function isSupportedElideVersion(version: string): boolean {
  const parsed = parseElideVersion(version);
  return parsed !== undefined && compareElideVersions(parsed, MIN_ELIDE_VERSION) >= 0;
}
