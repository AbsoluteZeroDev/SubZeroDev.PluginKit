// Builds the .NET fixture plugin the invoker tests run (tests/SubZeroDev.PluginKit.FixturePlugin), into
// test/bin/fixture-plugin/, on any OS with the .NET SDK. The tests that need it skip when it is not there.
//
//   npm run build:fixture
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const node = fileURLToPath(new URL('..', import.meta.url));
execFileSync('dotnet', [
  'build', 'tests/SubZeroDev.PluginKit.FixturePlugin/SubZeroDev.PluginKit.FixturePlugin.csproj',
  '-c', 'Release', '-o', join(node, 'test', 'bin', 'fixture-plugin'),
], { cwd: join(node, '..'), stdio: 'inherit' });
