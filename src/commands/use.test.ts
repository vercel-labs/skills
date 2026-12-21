import { execFileSync } from 'child_process';
import { EventEmitter } from 'events';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import * as tar from 'tar';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../utils/test-utils.ts';
import {
  launchAgentInteractively,
  materializeUseSkill,
  parseUseOptions,
  runUse,
  type AgentProcess,
  type AgentSpawn,
  type UseSkill,
} from './use.ts';

describe('use command', () => {
  let testDir: string;
  const cleanupDirs: string[] = [];

  beforeEach(() => {
    testDir = join(
      tmpdir(),
      `skills-use-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of cleanupDirs.splice(0)) {
      if (existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  describe('parseUseOptions', () => {
    it('rejects wildcard, missing, invalid, and multiple agents', () => {
      const wildcard = parseUseOptions(['source', '--agent', '*']);
      const missing = parseUseOptions(['source', '--agent', '--skill', 'web-design-guidelines']);
      const invalid = parseUseOptions(['source', '--agent', 'not-an-agent']);
      const multiple = parseUseOptions(['source', '--agent', 'claude-code', 'codex']);

      expect(wildcard.errors.map((e) => e.message)).toEqual([
        "skills use --agent does not support '*'; specify exactly one agent.",
      ]);
      expect(missing.errors.map((e) => e.message)).toEqual(['--agent requires an agent name']);
      expect(invalid.errors.map((e) => e.message)).toEqual(['Invalid agents: not-an-agent']);
      expect(multiple.errors.map((e) => e.message)).toEqual([
        'skills use --agent accepts exactly one agent.',
      ]);
    });

    it('normalizes valid 40-char --sha and rejects invalid or duplicate values', () => {
      const sha = '0123456789ABCDEF0123456789abcdef01234567';
      const ok = parseUseOptions(['owner/repo@demo', '--sha', sha]);
      expect(ok.errors).toEqual([]);
      expect(ok.options.sha).toBe(sha.toLowerCase());

      const bad = parseUseOptions(['owner/repo@demo', '--sha', 'deadbeef']);
      expect(bad.errors.map((e) => e.message)).toEqual([
        '--sha must be a full 40-character hexadecimal commit SHA',
      ]);

      const dup = parseUseOptions(['owner/repo@demo', '--sha', sha, '--sha', sha]);
      expect(dup.errors.map((e) => e.message)).toEqual(['Only one --sha value can be provided']);
    });
  });

  describe('materializeUseSkill', () => {
    it('writes blob-shaped files to a skills-use temp directory', async () => {
      const skill: UseSkill = {
        kind: 'blob',
        name: 'Blob Skill',
        directoryName: 'Blob Skill',
        rawContent: '# Blob Skill',
        files: [
          { path: 'SKILL.md', contents: '# Blob Skill' },
          { path: 'scripts/run.sh', contents: 'echo hi' },
        ],
      };

      const materialized = await materializeUseSkill(skill);
      cleanupDirs.push(materialized.tempRoot);

      expect(materialized.skillDir).toContain('skills-use-');
      expect(readFileSync(join(materialized.skillDir, 'scripts', 'run.sh'), 'utf-8')).toBe(
        'echo hi'
      );
      expect(materialized.hasSupportingFiles).toBe(true);
    });

    it('writes well-known-shaped files to a skills-use temp directory', async () => {
      const skill: UseSkill = {
        kind: 'well-known',
        name: 'Well Known Skill',
        directoryName: 'well-known-skill',
        rawContent: '# Well Known Skill',
        files: new Map<string, string | Uint8Array>([
          ['SKILL.md', '# Well Known Skill'],
          ['reference.md', 'Reference'],
          ['scripts/run.sh', new TextEncoder().encode('#!/bin/sh')],
        ]),
        executables: new Set(['scripts/run.sh']),
      };

      const materialized = await materializeUseSkill(skill);
      cleanupDirs.push(materialized.tempRoot);
      const mode = (path: string) => statSync(join(materialized.skillDir, path)).mode & 0o777;

      expect(readFileSync(join(materialized.skillDir, 'reference.md'), 'utf-8')).toBe('Reference');
      // Windows has no POSIX executable bit, so only check modes elsewhere.
      if (process.platform !== 'win32') {
        expect(mode('scripts/run.sh')).toBe(0o755 & ~process.umask());
        expect(mode('reference.md') & 0o111).toBe(0);
      }
      expect(materialized.hasSupportingFiles).toBe(true);
    });
  });

  describe('launchAgentInteractively', () => {
    it('reports missing agent executables', async () => {
      const error = Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' });
      const fake = createFakeSpawn({ error });

      await expect(
        launchAgentInteractively('claude-code', 'prompt body', fake.spawn)
      ).rejects.toThrow('command not found: claude');
    });
  });

  describe('CLI behavior', () => {
    it.each([
      ['healthy', ''],
      ['broken', ''],
      ['healthy', '#@he%61lthy'],
    ])(
      'only downloads supporting files for the selected well-known skill: %s%s',
      async (selector, fragment) => {
        const source = 'https://example.com';
        const baseUrl = `${source}/.well-known/agent-skills`;
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
          const href = String(url);
          if (href === `${baseUrl}/index.json`) {
            return Response.json({
              skills: ['healthy', 'broken'].map((name) => ({
                name,
                description: `${name} skill.`,
                files: ['SKILL.md', 'reference.txt'],
              })),
            });
          }
          for (const name of ['healthy', 'broken']) {
            if (href === `${baseUrl}/${name}/SKILL.md`) {
              return new Response(
                `---\nname: ${name}\ndescription: ${name} skill.\n---\n# ${name}`
              );
            }
          }
          if (href === `${baseUrl}/healthy/reference.txt`) {
            return new Response('Healthy reference');
          }
          if (href === `${baseUrl}/broken/reference.txt`) {
            return new Response('rate limited', { status: 429 });
          }
          return new Response('not found', { status: 404 });
        });
        const writes: string[] = [];
        vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
          writes.push(String(chunk));
          return true;
        }) as typeof process.stdout.write);
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(process, 'exit').mockImplementation((() => {
          throw new Error('process.exit called');
        }) as never);

        if (selector === 'healthy') {
          await runUse([source + fragment], fragment ? {} : { skill: selector });
          const stdout = writes.join('');
          const supportDir = extractSupportDir(stdout);
          if (supportDir) cleanupDirs.push(join(supportDir, '..'));
          expect(stdout).toContain('# healthy');
          expect(supportDir).toBeTruthy();
          expect(readFileSync(join(supportDir!, 'reference.txt'), 'utf-8')).toBe(
            'Healthy reference'
          );
          expect(process.exit).not.toHaveBeenCalled();
          expect(
            fetchSpy.mock.calls.some(([url]) => String(url) === `${baseUrl}/broken/reference.txt`)
          ).toBe(false);
        } else {
          await expect(runUse([source], { skill: selector })).rejects.toThrow(
            'process.exit called'
          );
          expect(process.exit).toHaveBeenCalledWith(1);
          expect(errorSpy).toHaveBeenCalledWith(
            expect.stringContaining('reference.txt" for skill "broken" (HTTP 429)')
          );
          expect(writes.join('')).toBe('');
          expect(
            fetchSpy.mock.calls.some(([url]) => String(url) === `${baseUrl}/healthy/reference.txt`)
          ).toBe(false);
        }
        expect(fetchSpy.mock.calls.some(([url]) => String(url) === source)).toBe(false);
      }
    );

    it('uses a direct archive when well-known discovery misses', async () => {
      const archiveRoot = join(testDir, 'direct-archive');
      writeSkill(archiveRoot, 'direct-skill', 'Direct archive body.');
      writeFileSync(join(archiveRoot, 'reference.md'), 'Reference');
      const archivePath = join(testDir, 'direct-skill.tgz');
      await tar.c({ cwd: archiveRoot, gzip: true, file: archivePath }, [
        'SKILL.md',
        'reference.md',
      ]);
      const archive = readFileSync(archivePath);
      const directUrl = 'https://downloads.example.com/direct-skill?signature=secret';

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        if (String(url) === directUrl) {
          return new Response(archive, {
            status: 200,
            headers: { 'content-length': String(archive.length) },
          });
        }
        return new Response('not found', { status: 404 });
      });
      const writes: string[] = [];
      vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
        writes.push(String(chunk));
        return true;
      }) as typeof process.stdout.write);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(process, 'exit').mockImplementation((() => {
        throw new Error('process.exit called');
      }) as never);

      await runUse([directUrl]);

      const stdout = writes.join('');
      const supportDir = extractSupportDir(stdout);
      if (supportDir) cleanupDirs.push(join(supportDir, '..'));
      expect(stdout).toContain('Direct archive body.');
      expect(supportDir).toBeTruthy();
    });

    it('omits the temp directory section for a skill with only SKILL.md', () => {
      writeSkill(join(testDir, 'single'), 'single-skill', 'Only instructions.');

      const result = runCli(['use', testDir], testDir);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain('Supporting files for this skill were downloaded to:');
    });

    it('uses --full-depth to discover nested skills skipped by normal discovery', () => {
      writeSkill(testDir, 'root-skill', 'Root.');
      writeSkill(join(testDir, 'nested', 'target'), 'target', 'Nested target.');

      const shallow = runCli(['use', testDir, '--skill', 'target'], testDir);
      const fullDepth = runCli(['use', testDir, '--skill', 'target', '--full-depth'], testDir);

      expect(shallow.exitCode).toBe(1);
      expect(shallow.stderr).toContain('No matching skill found');
      expect(fullDepth.exitCode).toBe(0);
      expect(fullDepth.stdout).toContain('Nested target.');
    });

    it('uses a local dotted git repository without ./ instead of fetching a remote domain', () => {
      const repoDir = join(testDir, 'example.com');
      writeSkill(join(repoDir, 'local-skill'), 'local-skill', 'Local dotted repo instructions.');
      execFileSync('git', ['init', '-q'], { cwd: repoDir });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
      execFileSync('git', ['add', '.'], { cwd: repoDir });
      execFileSync('git', ['commit', '-q', '-m', 'Add local skill'], { cwd: repoDir });

      const result = runCli(['use', 'example.com'], testDir);

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout).toContain('Local dotted repo instructions.');
    });

    it('loads the pinned commit SHA with --sha and rejects non-git sources', () => {
      const repoDir = join(testDir, 'sha-use-repo');
      const gitConfig = join(testDir, 'sha-use.gitconfig');
      const fakeRemote = 'https://git.example.com/acme/sha-use.git';
      const gitEnv: NodeJS.ProcessEnv = {
        ...process.env,
        GIT_CONFIG_GLOBAL: gitConfig,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'skills-test',
        GIT_AUTHOR_EMAIL: 'skills-test@example.com',
        GIT_COMMITTER_NAME: 'skills-test',
        GIT_COMMITTER_EMAIL: 'skills-test@example.com',
      };
      writeFileSync(
        gitConfig,
        `[url "${pathToFileURL(repoDir).href}"]\n  insteadOf = ${fakeRemote}\n`
      );
      mkdirSync(repoDir, { recursive: true });
      execFileSync('git', ['-C', repoDir, 'init', '-q'], { env: gitEnv });
      writeSkill(join(repoDir, 'skills', 'demo'), 'demo', 'Commit v1 instructions.');
      execFileSync('git', ['-C', repoDir, 'add', '.'], { env: gitEnv });
      execFileSync('git', ['-C', repoDir, 'commit', '-q', '-m', 'v1'], { env: gitEnv });
      const commit1 = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
        env: gitEnv,
      }).trim();

      writeSkill(join(repoDir, 'skills', 'demo'), 'demo', 'Commit v2 instructions.');
      execFileSync('git', ['-C', repoDir, 'add', '.'], { env: gitEnv });
      execFileSync('git', ['-C', repoDir, 'commit', '-q', '-m', 'v2'], { env: gitEnv });

      const env = {
        GIT_CONFIG_GLOBAL: gitConfig,
        GIT_CONFIG_NOSYSTEM: '1',
        DISABLE_TELEMETRY: '1',
      };
      const result = runCli(['use', fakeRemote, '--skill', 'demo', '--sha', commit1], testDir, env);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Commit v1 instructions.');
      expect(result.stdout).not.toContain('Commit v2 instructions.');

      const nonGit = runCli(['use', repoDir, '--skill', 'demo', '--sha', commit1], testDir, env);
      expect(nonGit.exitCode).toBe(1);
      expect(`${nonGit.stdout}${nonGit.stderr}`).toContain('used only with git sources');
    });
  });
});

function writeSkill(skillDir: string, name: string, body: string): string {
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    `---
name: ${name}
description: ${name} description
---

# ${name}

${body}
`
  );
  return skillDir;
}

function extractSupportDir(stdout: string): string | undefined {
  const marker = 'Supporting files for this skill were downloaded to:\n';
  return stdout.split(marker)[1]?.split('\n')[0];
}

function createFakeSpawn({
  closeCode,
  error,
}: {
  closeCode?: number;
  error?: NodeJS.ErrnoException;
}) {
  const calls: Array<{
    command: string;
    args: string[];
    options: { stdio: 'inherit' };
  }> = [];
  const spawn: AgentSpawn = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    setImmediate(() => {
      if (error) {
        child.emit('error', error);
      } else {
        child.emit('close', closeCode ?? 0);
      }
    });
    return child as unknown as AgentProcess;
  };

  return { calls, spawn };
}
