// The host subpath's public surface (slice S13): every name 20-contract.md declares under "Public surface" is
// exported from `host`, and no other; values at run time, everything in the declarations. The package root
// imports no host module, so plugin authors never load host code.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { repoRoot } from './corpus.mjs';

const nodePackage = join(repoRoot, 'node');
const dist = join(nodePackage, 'dist');

// The declarations in the contract's TypeScript blocks, from "## Public surface" up to the job helper, which is
// a process protocol, not a JavaScript surface.
function contractSurface() {
  const text = readFileSync(join(repoRoot, 'design', '20-contract.md'), 'utf8').replaceAll('\r\n', '\n');
  const start = text.indexOf('\n## Public surface');
  const end = text.indexOf('\n### The job helper');
  assert.ok(start >= 0 && end > start, 'the contract has a Public surface section');
  const values = new Set();
  const all = new Set();
  for (const block of text.slice(start, end).matchAll(/```ts\n([\s\S]*?)```/g)) {
    for (const [, kind, name] of block[1].matchAll(/^(?:export\s+)?(interface|const|class|type|function)\s+(\w+)/gm)) {
      all.add(name);
      if (kind === 'const' || kind === 'class' || kind === 'function') values.add(name);
    }
  }
  return { values, all };
}

// The names `dist/host/index.d.ts` exports, from its `export { … } from` and `export type { … } from` lists.
function declaredExports() {
  const text = readFileSync(join(dist, 'host', 'index.d.ts'), 'utf8');
  const names = new Set();
  for (const [, list] of text.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}/g)) {
    for (const item of list.split(',')) {
      const name = item.trim().replace(/^type\s+/, '').split(/\s+as\s+/).pop();
      if (name) names.add(name);
    }
  }
  assert.doesNotMatch(text, /export\s+\*/, 'the host index re-exports names one by one');
  return names;
}

const sorted = (set) => [...set].sort();

test('the host subpath exports every value the contract names, and no other', async () => {
  const { values } = contractSurface();
  const runtime = await import('../dist/host/index.js');
  assert.deepEqual(sorted(new Set(Object.keys(runtime))), sorted(values));
});

test('the host declarations export every name the contract names, and no other', () => {
  const { all } = contractSurface();
  assert.deepEqual(sorted(declaredExports()), sorted(all));
});

test('package.json exports the host subpath', () => {
  const manifest = JSON.parse(readFileSync(join(nodePackage, 'package.json'), 'utf8'));
  assert.deepEqual(manifest.exports['./host'], { types: './dist/host/index.d.ts', default: './dist/host/index.js' });
});

test('the package root imports no host module', () => {
  const hostDirectory = join(dist, 'host');
  const seen = new Set();
  const pending = [join(dist, 'index.js')];
  while (pending.length > 0) {
    const file = pending.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    assert.ok(!file.startsWith(hostDirectory), `${file} is a host module reached from the package root`);
    const text = readFileSync(file, 'utf8');
    for (const [, specifier] of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"](\.{1,2}\/[^'"]+)['"]/g)) {
      pending.push(resolve(dirname(file), specifier));
    }
  }
  assert.ok(seen.size > 1, 'the walk followed the root imports');
});
