// Checks what `npm pack` puts in the tarball: package.json, the licence, an optional README and the built
// JavaScript with its type declarations, and nothing else. Every export the package declares must be there.
// Run it as `npm run check:pack`, which builds first (prepack) and tells the script where npm is.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const npm = process.env.npm_execpath;
if (!npm) {
  console.error('Run this as npm run check:pack.');
  process.exit(1);
}

const output = execFileSync(process.execPath, [npm, 'pack', '--dry-run', '--json'], {
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'inherit'],
});
// The report is the JSON array from a line holding only "[" to a line holding only "]"; anything a lifecycle
// script prints around it is skipped.
const json = output.match(/^\[\s*$[\s\S]*^\]\s*$/m);
if (!json) {
  console.error(`npm pack --dry-run --json printed no JSON report:\n${output}`);
  process.exit(1);
}
const [report] = JSON.parse(json[0]);
const files = new Set(report.files.map((file) => file.path));

const allowed = /^(package\.json|LICENSE|README\.md|dist\/.+\.(js|d\.ts))$/;
const problems = [...files].filter((path) => !allowed.test(path)).map((path) => `unexpected file ${path}`);

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const targets = [];
const collect = (value) => {
  if (typeof value === 'string') targets.push(value.replace(/^\.\//, ''));
  else if (value && typeof value === 'object') Object.values(value).forEach(collect);
};
collect(manifest.exports);
const required = ['package.json', 'LICENSE', ...targets];
for (const path of files) {
  if (path.startsWith('dist/') && path.endsWith('.js')) required.push(path.replace(/\.js$/, '.d.ts'));
}
for (const path of new Set(required)) {
  if (!files.has(path)) problems.push(`missing file ${path}`);
}

if (problems.length > 0) {
  console.error(`npm pack: ${report.name}@${report.version} is not as expected:\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
console.log(`npm pack: ${report.name}@${report.version}, ${files.size} files, as expected.`);
