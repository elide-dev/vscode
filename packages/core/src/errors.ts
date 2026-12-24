/** The configured Elide home does not contain a CLI binary. */
export class InvalidElideHomeError extends Error {
  constructor(readonly home: string) {
    super(`Not an Elide distribution: ${home} (missing bin/elide)`);
    this.name = "InvalidElideHomeError";
  }
}

/** No Elide distribution could be located. */
export class ElideNotFoundError extends Error {
  constructor(readonly candidates: readonly string[]) {
    super(`Elide CLI not found. Looked in: ${candidates.join(", ")}`);
    this.name = "ElideNotFoundError";
  }
}

/** The Elide CLI exited with a non-zero status. */
export class ElideCommandFailedError extends Error {
  constructor(
    readonly args: readonly string[],
    readonly exitCode: number | null,
    readonly stderr: string,
    /** Directory the command ran in: the project whose manifest it evaluated. */
    readonly cwd?: string,
  ) {
    super(`elide ${args.join(" ")} failed (exit ${exitCode ?? "signal"})${stderr ? `:\n${stderr}` : ""}`);
    this.name = "ElideCommandFailedError";
  }
}

/** The CLI printed a project model the decoder does not understand. */
export class ManifestParseError extends Error {
  constructor(message: string, override readonly cause?: unknown) {
    super(`Failed to parse Elide project manifest: ${message}`);
    this.name = "ManifestParseError";
  }
}

/** The effective Elide (the installed one, or the version the project pins) predates 1.7.0. */
export class UnsupportedElideVersionError extends Error {
  constructor(readonly found?: string) {
    super(`Elide 1.7.0 or newer is required (found ${found ?? "an older release"}).`);
    this.name = "UnsupportedElideVersionError";
  }
}

/**
 * What an Elide command needs from the environment and lacks: a component (`elide setup`), the pinned release
 * (`elide use`), a readable pin, or a release the project accepts.
 */
export type ElideEnvironmentKind = "pin-missing" | "pin-invalid" | "component" | "version-rejected";

/** An Elide command failed because of the environment, in a way a command can fix; see `classifyElideFailure`. */
export class ElideEnvironmentError extends ElideCommandFailedError {
  constructor(
    failure: ElideCommandFailedError,
    readonly kind: ElideEnvironmentKind,
    /** The stderr line naming the problem, in the CLI's own (localised) words. */
    readonly detail: string,
    /** `component`: the components `elide setup` installs. */
    readonly components?: readonly string[],
    /** `component`: whether the CLI asked for `--force`. */
    readonly force?: boolean,
    /** `pin-missing`: the pinned release `elide use` installs. */
    readonly version?: string,
  ) {
    super(failure.args, failure.exitCode, failure.stderr, failure.cwd);
    this.name = "ElideEnvironmentError";
  }
}
