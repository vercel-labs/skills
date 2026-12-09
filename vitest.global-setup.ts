import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Bundle `src/cli.ts` once per Vitest run and share a V8 compile cache across
 * CLI subprocess tests (`runCli` / `runCliAsync`). Without this, each of the
 * ~400 CLI spawns re-parses and strips TypeScript across 50+ source files.
 *
 * The entry bundle is placed directly in `node_modules/` so
 * `join(__dirname, '..', 'package.json')` inside `src/cli.ts` still resolves
 * to the repository's `package.json`.
 */
export default async function setup() {
  const rootDir = import.meta.dirname;
  const nodeModulesDir = join(rootDir, 'node_modules');
  const entryName = `.skills-test-cli-${process.pid}.mjs`;
  const chunkDirName = `.skills-test-cli-${process.pid}-chunks`;
  const bundlePath = join(nodeModulesDir, entryName);
  const chunkDirPath = join(nodeModulesDir, chunkDirName);
  const compileCacheDir = mkdtempSync(join(tmpdir(), 'skills-test-compile-cache-'));

  const rootRequire = createRequire(join(rootDir, 'package.json'));
  const obuildRequire = createRequire(rootRequire.resolve('obuild'));
  const { rolldown } = (await import(pathToFileURL(obuildRequire.resolve('rolldown')).href)) as {
    rolldown: (options: Record<string, unknown>) => Promise<{
      write: (options: Record<string, unknown>) => Promise<unknown>;
      close: () => Promise<void>;
    }>;
  };

  const bundle = await rolldown({
    input: join(rootDir, 'src', 'cli.ts'),
    platform: 'node',
    external: [/^node:/, 'nostics', 'nostics/formatters/ansi', 'tar', 'yaml'],
    onwarn(warning: { code?: string }, warn: (w: unknown) => void) {
      if (warning.code === 'INEFFECTIVE_DYNAMIC_IMPORT') return;
      warn(warning);
    },
  });
  try {
    await bundle.write({
      dir: nodeModulesDir,
      format: 'esm',
      entryFileNames: entryName,
      chunkFileNames: `${chunkDirName}/[name]-[hash].mjs`,
    });
  } finally {
    await bundle.close();
  }

  process.env.SKILLS_TEST_CLI_PATH = bundlePath;
  process.env.SKILLS_TEST_COMPILE_CACHE = compileCacheDir;

  return () => {
    delete process.env.SKILLS_TEST_CLI_PATH;
    delete process.env.SKILLS_TEST_COMPILE_CACHE;
    rmSync(bundlePath, { force: true });
    rmSync(chunkDirPath, { recursive: true, force: true });
    rmSync(compileCacheDir, { recursive: true, force: true });
  };
}
