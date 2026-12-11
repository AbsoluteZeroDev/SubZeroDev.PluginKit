// Publishes the Windows job helper with NativeAOT and copies the executable alone into
// dist/host/bin/<rid>/, where host/job looks for it. Needs the .NET SDK and, for NativeAOT, the MSVC linker.
//
//   npm run build:helper                         win-<this machine's arch>
//   npm run build:helper -- --rid win-arm64      another architecture (a cross-compile)
//   npm run build:helper -- --jit                a self-contained single file instead of NativeAOT, for a
//                                                machine without the MSVC linker; never shipped
//   npm run build:helper -- --argv-echo          also the argv echo fixture the job tests run, into test/bin/
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const node = fileURLToPath(new URL('..', import.meta.url));
const repo = join(node, '..');
const args = process.argv.slice(2);
const rids = args.flatMap((arg, index) => (arg === '--rid' ? [args[index + 1]] : []));
if (rids.length === 0) rids.push(`win-${process.arch}`);
const jit = args.includes('--jit');

const dotnet = (...command) => execFileSync('dotnet', command, { cwd: repo, stdio: 'inherit' });

for (const rid of rids) {
  if (!/^win-(x64|arm64)$/.test(rid ?? '')) {
    console.error(`build-helper: unsupported runtime identifier ${rid}`);
    process.exit(1);
  }
  const out = mkdtempSync(join(tmpdir(), 'pluginkit-helper-'));
  try {
    dotnet('publish', 'src/SubZeroDev.PluginKit.JobHelper/SubZeroDev.PluginKit.JobHelper.csproj',
      '-c', 'Release', '-r', rid, '-o', out,
      ...(jit ? ['-p:PublishAot=false', '-p:PublishSingleFile=true', '--self-contained', 'true'] : []));
    const target = join(node, 'dist', 'host', 'bin', rid);
    mkdirSync(target, { recursive: true });
    copyFileSync(join(out, 'subzerodev-plugin-job.exe'), join(target, 'subzerodev-plugin-job.exe'));
    console.log(`build-helper: ${rid}${jit ? ' (jit, not for shipping)' : ''} -> ${target}`);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

if (args.includes('--argv-echo')) {
  dotnet('build', 'tests/SubZeroDev.PluginKit.ArgvEcho/SubZeroDev.PluginKit.ArgvEcho.csproj',
    '-c', 'Release', '-o', join(node, 'test', 'bin', 'argv-echo'));
}
