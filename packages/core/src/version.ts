/** A parsed Elide release: `<major>.<minor>.<patch>`, followed by an optional `-rc.N` or `+<build>` suffix. */
export interface ElideVersion {
  major: number;
  minor: number;
  patch: number;
}

/** Oldest Elide release this integration is known to work against. */
export const MIN_ELIDE_VERSION: ElideVersion = { major: 1, minor: 7, patch: 0 };

const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)/;

/** Parse the leading `<major>.<minor>.<patch>` of a version display string; `undefined` when it has none. */
export function parseElideVersion(display: string): ElideVersion | undefined {
  const m = VERSION_PATTERN.exec(display.trim());
  if (!m) return undefined;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

/** Compare two versions component-wise: negative when `a` is older, positive when newer, `0` when equal. */
export function compareElideVersions(a: ElideVersion, b: ElideVersion): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}
