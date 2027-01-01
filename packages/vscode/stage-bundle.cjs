// The Elide bundle lives in dist/ at the workspace root. VS Code expects the package's
// main path, and the integration runner needs an explicit .mjs extension.
const fs = require('node:fs');
const path = require('node:path').posix;

const [input, output, pkg] = process.argv.slice(2);
if (!fs.existsSync(input + '.map')) {
  fs.copyFileSync(input, output);
} else {
  const map = JSON.parse(fs.readFileSync(input + '.map', 'utf8'));
  map.file = path.basename(output);
  const dest = path.dirname(path.join(pkg, output));
  map.sources = map.sources.map((source) => path.relative(dest, path.join('dist', source)));
  fs.writeFileSync(output + '.map', JSON.stringify(map));
  const code = fs.readFileSync(input, 'utf8');
  fs.writeFileSync(output, code.replace(/\/\/# sourceMappingURL=.*$/m, '//# sourceMappingURL=' + map.file + '.map'));
}
