// Reads the shared PluginContract corpora (the pinned submodule) and this repository's shared vectors,
// the same files the .NET tests read.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseStrictJson } from '../dist/index.js';

export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const contractPath = (...parts) => join(repoRoot, 'contract', ...parts);
export const readContract = (...parts) => parseStrictJson(readFileSync(contractPath(...parts)));
export const readVectors = (name) => parseStrictJson(readFileSync(join(repoRoot, 'tests', 'vectors', name)));
