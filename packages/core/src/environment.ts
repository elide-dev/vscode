import { ElideEnvironmentError, type ElideCommandFailedError } from "./errors.js";

const PIN_MISSING = /\belide use (\d[0-9A-Za-z.+-]*)/;
const COMPONENT = /\belide setup ((?:[a-z][a-z0-9-]*)(?: [a-z][a-z0-9-]*)*)( --force)?/;
const PIN_INVALID = "is not an Elide version";
const VERSION_REJECTED = "does not satisfy project requirements";

/**
 * Recognise a failure the environment causes and a command fixes. Messages are localised, so only the command
 * literals the CLI quotes and its exit codes are matched; `undefined` for every other failure.
 */
export function classifyElideFailure(e: ElideCommandFailedError): ElideEnvironmentError | undefined {
  if (e instanceof ElideEnvironmentError) return e;
  const lines = e.stderr.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
  const lineOf = (test: (line: string) => boolean) => lines.find(test) ?? lines[0] ?? "";
  if (e.exitCode === 1) {
    const line = lines.find((l) => PIN_MISSING.test(l));
    if (line) return new ElideEnvironmentError(e, "pin-missing", line, undefined, undefined, PIN_MISSING.exec(line)![1]);
  }
  if (e.exitCode === 2) {
    if (e.stderr.includes(PIN_INVALID)) return new ElideEnvironmentError(e, "pin-invalid", lines[0] ?? "");
    const matching = lines.filter((l) => COMPONENT.test(l));
    const line = matching.find((l) => COMPONENT.exec(l)![2] !== undefined) ?? matching[0];
    if (line) {
      const m = COMPONENT.exec(line)!;
      return new ElideEnvironmentError(e, "component", line, m[1]!.split(" "), m[2] !== undefined);
    }
  }
  if (e.stderr.includes(VERSION_REJECTED)) return new ElideEnvironmentError(e, "version-rejected", lineOf((l) => l.includes(VERSION_REJECTED)));
  return undefined;
}
