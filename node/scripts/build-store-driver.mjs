// Builds the .NET store driver the store-lock tests run (tests/SubZeroDev.PluginKit.StoreDriver), into
// test/bin/store-driver/, on any OS with the .NET SDK. The tests that need it skip when it is not there.
//
//   npm run build:store-driver
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const node = fileURLToPath(new URL('..', import.meta.url));
execFileSync('dotnet', [
  'build', 'tests/SubZeroDev.PluginKit.StoreDriver/SubZeroDev.PluginKit.StoreDriver.csproj',
  '-c', 'Release', '-o', join(node, 'test', 'bin', 'store-driver'),
], { cwd: join(node, '..'), stdio: 'inherit' });
