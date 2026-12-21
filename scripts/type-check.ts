#!/usr/bin/env node
/**
 * Run TypeScript type-checking for the main project and e2e suite in parallel,
 * with incremental build info cached under node_modules/.cache.
 */

import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const tscBin = require.resolve('typescript/bin/tsc');
const cacheDir = join(process.cwd(), 'node_modules', '.cache');
mkdirSync(cacheDir, { recursive: true });

function runTsc(args: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [tscBin, ...args], { stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

const codes = await Promise.all([
  runTsc([
    '--noEmit',
    '--incremental',
    '--tsBuildInfoFile',
    join(cacheDir, 'tsconfig.tsbuildinfo'),
  ]),
  runTsc([
    '--noEmit',
    '-p',
    'e2e',
    '--incremental',
    '--tsBuildInfoFile',
    join(cacheDir, 'tsconfig.e2e.tsbuildinfo'),
  ]),
  runTsc([
    '--noEmit',
    '-p',
    'cli-preview',
    '--incremental',
    '--tsBuildInfoFile',
    join(cacheDir, 'tsconfig.cli-preview.tsbuildinfo'),
  ]),
]);

if (codes.some((code) => code !== 0)) {
  process.exit(1);
}
