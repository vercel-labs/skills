import { execFileSync } from 'child_process';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import * as tar from 'tar';
import { runCli } from '../utils/test-utils.ts';
import {
  buildUsePrompt,
  materializeUseSkill,
  parseUseOptions,
  runUse,
  launchAgentInteractively,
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
    it('parses owner/repo@skill as the source', () => {
      const result = parseUseOptions(['vercel-labs/agent-skills@web-design-guidelines']);

      expect(result.source).toEqual(['vercel-labs/agent-skills@web-design-guidelines']);
      expect(result.options.skill).toBeUndefined();
      expect(result.errors).toEqual([]);
    });

    it('parses --skill and -s selectors', () => {
      const longFlag = parseUseOptions([
        'vercel-labs/agent-skills',
        '--skill',
        'web-design-guidelines',
      ]);
      const shortFlag = parseUseOptions([
        'vercel-labs/agent-skills',
        '-s',
        'web-design-guidelines',
      ]);

      expect(longFlag.options.skill).toBe('web-design-guidelines');
      expect(shortFlag.options.skill).toBe('web-design-guidelines');
      expect(longFlag.errors).toEqual([]);
      expect(shortFlag.errors).toEqual([]);
    });

    it('rejects repeated skill selectors and unknown flags', () => {
      const result = parseUseOptions([
        'vercel-labs/agent-skills',
        '--skill',
        'one',
        '--skill',
        'two',
        '--wat',
      ]);

      expect(result.errors.map((e) => e.message)).toEqual([
        'Only one --skill value can be provided',
        'Unknown option: --wat',
      ]);
    });

    it('parses OpenClaw sources like other GitHub owners', () => {
      const result = parseUseOptions(['openclaw/skills@demo']);

      expect(result.source).toEqual(['openclaw/skills@demo']);
      expect(result.errors).toEqual([]);
    });

    it('parses --agent and -a values', () => {
      const longFlag = parseUseOptions(['vercel-labs/agent-skills', '--agent', 'claude-code']);
      const shortFlag = parseUseOptions(['vercel-labs/agent-skills', '-a', 'codex']);

      expect(longFlag.options.agent).toEqual(['claude-code']);
      expect(shortFlag.options.agent).toEqual(['codex']);
      expect(longFlag.errors).toEqual([]);
      expect(shortFlag.errors).toEqual([]);
    });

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
  });

  describe('buildUsePrompt', () => {
    it('inlines SKILL.md without support directory when there are no supporting files', () => {
      const prompt = buildUsePrompt({
        skillMd: '# Skill\nDo the thing.',
        hasSupportingFiles: false,
      });

      expect(prompt).toContain('<SKILL.md>\n# Skill\nDo the thing.\n</SKILL.md>');
      expect(prompt).not.toContain('Supporting files for this skill were downloaded to:');
    });

    it('includes support directory when supporting files exist', () => {
      const prompt = buildUsePrompt({
        skillMd: '# Skill',
        supportDir: '/tmp/skills-use-abc/my-skill',
        hasSupportingFiles: true,
      });

      expect(prompt).toContain('/tmp/skills-use-abc/my-skill');
      expect(prompt).toContain('When the SKILL.md references relative paths');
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
    it('starts Claude Code interactively with the prompt argument', async () => {
      const fake = createFakeSpawn({ closeCode: 0 });

      await expect(
        launchAgentInteractively('claude-code', 'prompt body', fake.spawn)
      ).resolves.toBe(0);

      expect(fake.calls).toEqual([
        {
          command: 'claude',
          args: ['prompt body'],
          options: { stdio: 'inherit' },
        },
      ]);
    });

    it('starts Codex interactively with the prompt argument', async () => {
      const fake = createFakeSpawn({ closeCode: 0 });

      await expect(launchAgentInteractively('codex', 'prompt body', fake.spawn)).resolves.toBe(0);

      expect(fake.calls[0]).toMatchObject({
        command: 'codex',
        args: ['prompt body'],
        options: { stdio: 'inherit' },
      });
    });

    it('returns nonzero agent exit codes', async () => {
      const fake = createFakeSpawn({ closeCode: 37 });

      await expect(launchAgentInteractively('codex', 'prompt body', fake.spawn)).resolves.toBe(37);
    });

    it('reports missing agent executables', async () => {
      const error = Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' });
      const fake = createFakeSpawn({ error });

      await expect(
        launchAgentInteractively('claude-code', 'prompt body', fake.spawn)
      ).rejects.toThrow('command not found: claude');
    });

    it('rejects valid but unsupported agents', async () => {
      const fake = createFakeSpawn({ closeCode: 0 });

      await expect(
        launchAgentInteractively('cursor' as any, 'prompt body', fake.spawn)
      ).rejects.toThrow('Running Cursor is not supported yet.');
      expect(fake.calls).toEqual([]);
    });
  });

  describe('CLI behavior', () => {
    it.each(['healthy', 'broken'])(
      'only downloads supporting files for the selected well-known skill: %s',
      async (selector) => {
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
          await runUse([source], { skill: selector });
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

    it('reports a rate-limited skills.sh Pack index without downloading the page', async () => {
      const packUrl = 'https://skills.sh/p/example-pack';
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        if (String(url).startsWith(`${packUrl}/.well-known/`)) {
          return new Response(null, { status: 429 });
        }
        return new Response('not found', { status: 404 });
      });
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(process, 'exit').mockImplementation((() => {
        throw new Error('process.exit called');
      }) as never);

      await expect(runUse([packUrl])).rejects.toThrow('process.exit called');

      expect(process.exit).toHaveBeenCalledWith(1);
      expect(errorSpy.mock.calls.join('\n')).toContain('HTTP 429');
      expect(fetchSpy.mock.calls.map(([url]) => String(url))).not.toContain(packUrl);
    });

    it('prints only the generated prompt for a single local skill', () => {
      writeSkill(join(testDir, 'single'), 'single-skill', 'Single skill body.');

      const result = runCli(['use', testDir], testDir);

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout).toContain('You are being given a Skill');
      expect(result.stdout).toContain('Single skill body.');
      expect(result.stdout).not.toContain('████');
      expect(result.stdout).not.toContain('skills add');
    });

    it('includes a temp directory only when supporting files exist', () => {
      const skillDir = writeSkill(
        join(testDir, 'skills', 'with-files'),
        'with-files',
        'Use script.'
      );
      mkdirSync(join(skillDir, 'scripts'), { recursive: true });
      writeFileSync(join(skillDir, 'scripts', 'run.sh'), 'echo with-files');

      const result = runCli(['use', testDir, '--skill', 'with-files'], testDir);
      const supportDir = extractSupportDir(result.stdout);
      if (supportDir) cleanupDirs.push(join(supportDir, '..'));

      expect(result.exitCode).toBe(0);
      expect(supportDir).toBeTruthy();
      expect(existsSync(join(supportDir!, 'scripts', 'run.sh'))).toBe(true);
    });

    it('omits the temp directory section for a skill with only SKILL.md', () => {
      writeSkill(join(testDir, 'single'), 'single-skill', 'Only instructions.');

      const result = runCli(['use', testDir], testDir);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain('Supporting files for this skill were downloaded to:');
    });

    it('fails with available names when multiple skills have no selector', () => {
      writeSkill(join(testDir, 'skills', 'one'), 'one', 'One.');
      writeSkill(join(testDir, 'skills', 'two'), 'two', 'Two.');

      const result = runCli(['use', testDir], testDir);

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('This source contains multiple skills');
      expect(result.stderr).toContain('one');
      expect(result.stderr).toContain('two');
    });

    it('selects a local skill with --skill', () => {
      writeSkill(join(testDir, 'skills', 'one'), 'one', 'One.');
      writeSkill(join(testDir, 'skills', 'two'), 'two', 'Two.');

      const result = runCli(['use', testDir, '--skill', 'two'], testDir);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Two.');
      expect(result.stdout).not.toContain('One.');
    });

    it('fails for conflicting @skill and --skill selectors before downloading', () => {
      const result = runCli(
        [
          'use',
          'vercel-labs/agent-skills@web-design-guidelines',
          '--skill',
          'react-best-practices',
        ],
        testDir
      );

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('Conflicting skill selectors');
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

    it('does not register prompt as a command alias', () => {
      const result = runCli(['prompt'], testDir);

      expect(result.stdout).toContain('Unknown command: prompt');
    });

    it('does not register run as a command alias', () => {
      const result = runCli(['run', testDir], testDir);

      expect(result.stdout).toContain('Unknown command: run');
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
