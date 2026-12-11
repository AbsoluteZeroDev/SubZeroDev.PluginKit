// Checks what `npm pack` puts in the tarball: package.json, the licence, an optional README, the built
// JavaScript with its type declarations and the Windows job helper for each architecture, and nothing else.
// Every export the package declares must be there.
// Run it as `npm run check:pack`, which builds first (prepack) and tells the script where npm is. The release
// runs `npm run check:pack -- --require-helpers`: without the helper for both Windows architectures, a host on
// Windows could invoke nothing.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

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

const allowed = /^(package\.json|LICENSE|README\.md|dist\/.+\.(js|d\.ts)|dist\/host\/bin\/win-(x64|arm64)\/subzerodev-plugin-job\.exe)$/;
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
// A helper built into dist/ must not be left out of the tarball, and a release must hold both.
const requireHelpers = process.argv.slice(2).includes('--require-helpers');
const bin = new URL('../dist/host/bin/', import.meta.url);
for (const arch of ['x64', 'arm64']) {
  const helper = `dist/host/bin/win-${arch}/subzerodev-plugin-job.exe`;
  if (requireHelpers || existsSync(new URL(`win-${arch}/subzerodev-plugin-job.exe`, bin))) required.push(helper);
}
for (const path of new Set(required)) {
  if (!files.has(path)) problems.push(`missing file ${path}`);
}

if (problems.length > 0) {
  console.error(`npm pack: ${report.name}@${report.version} is not as expected:\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
console.log(`npm pack: ${report.name}@${report.version}, ${files.size} files, as expected.`);
