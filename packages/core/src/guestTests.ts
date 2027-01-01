import path from "node:path";

/** Guest discovery follows Elide's file conventions, independently of JVM source roots. */
export const GUEST_TEST_EXCLUDE = "**/{.*,node_modules,vendor,third_party,venv,site-packages,dist-packages,__pycache__,dist,build,target,out,coverage}/**";
const PRUNED = /(?:^|\/)(?:\.[^/]+|node_modules|vendor|third_party|venv|site-packages|dist-packages|__pycache__|dist|build|target|out|coverage)\//;

export function isGuestTestFile(relative: string): boolean {
  const file = relative.split(path.sep).join("/");
  if (PRUNED.test(file) || path.isAbsolute(file)) return false;
  const name = path.basename(file);
  if (name.endsWith(".py")) return name.startsWith("test_") || name.endsWith("_test.py");
  if (!/\.(?:[cm]?[jt]s|[jt]sx)$/.test(name) || /\.d\.[cm]?ts$/.test(name)) return false;
  return /(?:^|\/)(?:tests?|__tests?__)\//.test(file) || /.+[._](?:test|spec)\.[^.]+$/.test(name);
}

export interface GuestTest {
  name: string;
  containers: string[];
  /** Zero-based declaration line. Computed names may only be known from the stream. */
  line?: number;
}

export function guestLabel(test: GuestTest): string {
  return [...test.containers, test.name].join(" > ");
}

/** Static declarations only. Never evaluate an expression or import a test during discovery. */
export function scanGuestTests(text: string, python: boolean): GuestTest[] {
  const tests: GuestTest[] = [];
  if (python) {
    const classes: { indent: number; name: string }[] = [];
    let triple: string | undefined;
    for (const [line, source] of text.split("\n").entries()) {
      const code = source.trimStart();
      if (triple) {
        if (code.includes(triple)) triple = undefined;
        continue;
      }
      if (!code.trim() || code.startsWith("#")) continue;
      const quote = /^[rubf]*("""|''')/i.exec(code);
      if (quote) {
        if (!code.includes(quote[1]!, quote[0].length)) triple = quote[1];
        continue;
      }
      const indent = source.length - code.length;
      while (classes.length && classes.at(-1)!.indent >= indent) classes.pop();
      const cls = /^class\s+(\w+)\b/.exec(code);
      if (cls) classes.push({ indent, name: cls[1]! });
      const method = /^(?:async\s+)?def\s+(test\w*)\s*\(/.exec(code);
      if (method && (!indent || classes.length)) tests.push({ name: method[1]!, containers: classes.map((c) => c.name), line });
    }
    return tests;
  }

  // Skip comments and strings, and scope suites by the closing parenthesis of their registration call.
  const tokens = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|\b(describe|suite|test|it)(?:\.(?:only|skip|todo|concurrent))?\s*\(|[()]|[\w$]+|\S/g;
  const suites: { name: string; depth: number }[] = [];
  let depth = 0;
  let line = 0;
  let offset = 0;
  let call: { suite: boolean; line: number } | undefined;
  for (const token of text.matchAll(tokens)) {
    const value = token[0];
    if (value.startsWith("//") || value.startsWith("/*")) continue;
    if (call && /^["'`]/.test(value) && !(value.startsWith("`") && value.includes("${")) && /^\s*[,)]/.test(text.slice(token.index + value.length))) {
      const name = value.slice(1, -1).replace(/\\(['"`\\])/g, "$1");
      if (call.suite) suites.push({ name, depth });
      else tests.push({ name, containers: suites.map((s) => s.name), line: call.line });
    }
    call = undefined;
    if (token[1]) {
      depth++;
      if (text[token.index - 1] === ".") continue;
      while (offset < token.index) if (text[offset++] === "\n") line++;
      call = { suite: token[1] === "describe" || token[1] === "suite", line };
    } else if (value === "(") depth++;
    else if (value === ")") {
      if (suites.at(-1)?.depth === depth) suites.pop();
      depth--;
    }
  }
  return tests;
}

/** A single file per invocation avoids taking the cross product of selected files and names. */
export function guestTestFilter(file: string, tests: readonly GuestTest[]): Record<string, string> {
  if (file.endsWith(".py")) {
    const alternatives = tests.map((test) => {
      const name = guestLabel(test).replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
      return test.name.endsWith("]") ? name : `${name}(?:\\[.*\\])?`;
    });
    return { "test-name-pattern": `^(?:${alternatives.join("|")})$` };
  }
  // JS -t matches any ancestor as well as the leaf. CEL can select the exact suite path.
  return { where: tests.map(({ name, containers }) => `(name == ${JSON.stringify(name)} && parents == ${JSON.stringify(containers)})`).join(" || ") };
}
