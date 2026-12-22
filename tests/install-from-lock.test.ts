import { execFileSync } from 'child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAdd } from '../src/commands/add/add.ts';
import { runInstallFromLock } from '../src/commands/install.ts';
import * as localLock from '../src/lock/local.ts';
import { computeSkillFolderHash } from '../src/lock/local.ts';
import * as securityAudit from '../src/security/audit.ts';
import * as git from '../src/sources/git.ts';
import { wellKnownProvider, type WellKnownSkill } from '../src/sources/wellknown.ts';
import { runCli } from '../src/utils/test-utils.ts';
import * as prompts from '../src/ui/prompts.ts';

vi.mock('../src/sources/git.ts', async (importActual) => ({
  ...(await importActual<typeof import('../src/sources/git.ts')>()),
  cloneRepo: vi.fn(),
  cleanupTempDir: vi.fn().mockResolvedValue(undefined),
  getHeadCommit: vi.fn().mockResolvedValue(null),
}));

describe('install', () => {
  let testDir: string;

  function writeSkill(dir: string, name: string): void {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${name}\n---\n# ${name}\n`
    );
  }

  function writeLock(skills: Record<string, string>, hashOf?: (source: string) => string): void {
    writeFileSync(
      join(testDir, 'skills-lock.json'),
      JSON.stringify({
        version: 2,
        skills: Object.fromEntries(
          Object.entries(skills).map(([name, source]) => [
            name,
            { source, sourceType: 'local', computedHash: hashOf?.(source) ?? 'x' },
          ])
        ),
      })
    );
  }

  /** Lock pointing at `./src-a/alpha` with its real content hash. */
  async function writeMatchingLock(): Promise<string> {
    writeSkill(join(testDir, 'src-a', 'alpha'), 'alpha');
    const hash = await computeSkillFolderHash(join(testDir, 'src-a', 'alpha'));
    writeLock({ alpha: './src-a' }, () => hash);
    return readFileSync(join(testDir, 'skills-lock.json'), 'utf-8');
  }

  const installed = (name: string) =>
    existsSync(join(testDir, '.agents', 'skills', name, 'SKILL.md'));

  beforeEach(() => {
    testDir = join(
      tmpdir(),
      `skills-install-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('keeps restoring after a source fails, leaving its lock entry as it was', () => {
    writeSkill(join(testDir, 'src-b', 'beta'), 'beta');
    writeLock({ alpha: './missing', beta: './src-b' });
    const before = JSON.parse(readFileSync(join(testDir, 'skills-lock.json'), 'utf-8'));

    const result = runCli(['install'], testDir);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toMatch(/Failed to restore alpha from \S*missing/);
    expect(result.stdout).toContain('Restored 1 skill; failed to restore 1 skill');
    expect(installed('beta')).toBe(true);
    const lock = JSON.parse(readFileSync(join(testDir, 'skills-lock.json'), 'utf-8'));
    expect(lock.skills.alpha).toEqual(before.skills.alpha);
  });

  it('fails an entry whose skill is no longer in its source', () => {
    writeSkill(join(testDir, 'src-a', 'alpha'), 'alpha');
    writeLock({ alpha: './src-a', renamed: './src-a' });
    const before = JSON.parse(readFileSync(join(testDir, 'skills-lock.json'), 'utf-8'));

    const result = runCli(['install'], testDir);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toMatch(/renamed not found in \S*src-a/);
    expect(result.stdout).toContain('failed to restore 1 skill from skills-lock.json: renamed');
    expect(installed('alpha')).toBe(true);
    const lock = JSON.parse(readFileSync(join(testDir, 'skills-lock.json'), 'utf-8'));
    expect(lock.skills.renamed).toEqual(before.skills.renamed);
  });

  describe('already installed skills', () => {
    const installedContent = () =>
      readFileSync(join(testDir, '.agents', 'skills', 'alpha', 'SKILL.md'), 'utf-8');

    beforeEach(async () => {
      await writeMatchingLock();
      expect(runCli(['install'], testDir).exitCode).toBe(0);
    });

    it('are restored when their files differ from the lock', () => {
      writeFileSync(join(testDir, '.agents', 'skills', 'alpha', 'SKILL.md'), 'edited');

      const result = runCli(['install'], testDir);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('alpha does not match skills-lock.json');
      expect(installedContent()).toContain('name: alpha');
    });

    it('are only reported as modified with --dry-run', () => {
      writeFileSync(join(testDir, '.agents', 'skills', 'alpha', 'SKILL.md'), 'edited');

      const result = runCli(['install', '--dry-run'], testDir);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('would restore the locked version');
      expect(installedContent()).toBe('edited');
    });
  });

  describe('agent links', () => {
    let home: string;
    const linkOf = (dir: string) => lstatSync(join(testDir, dir, 'skills', 'alpha'));
    const restore = (args: string[] = []) => runCli(['install', ...args], testDir, { HOME: home });

    beforeEach(() => {
      home = join(testDir, 'home');
      mkdirSync(home, { recursive: true });
      writeSkill(join(testDir, 'src-a', 'alpha'), 'alpha');
      writeLock({ alpha: './src-a' });
    });

    it('restores each skill to its locked Eve targets on reinstall and relink', () => {
      writeSkill(join(testDir, 'src-a', 'beta'), 'beta');
      writeLock({ alpha: './src-a', beta: './src-a' });
      const lockPath = join(testDir, 'skills-lock.json');
      const lock = JSON.parse(readFileSync(lockPath, 'utf-8'));
      lock.skills.alpha.subagents = ['implementer'];
      lock.skills.beta.subagents = ['', 'reviewer'];
      writeFileSync(lockPath, JSON.stringify(lock));

      expect(restore(['--force', '-a', 'claude-code']).exitCode).toBe(0);
      expect(existsSync(join(testDir, 'agent'))).toBe(false);

      for (const args of [['--force'], ['--frozen-lockfile']]) {
        rmSync(join(testDir, 'agent'), { recursive: true, force: true });
        expect(restore(['-a', 'eve', ...args]).exitCode).toBe(0);
        const has = (path: string) => existsSync(join(testDir, 'agent', path, 'SKILL.md'));
        expect(has('skills/alpha')).toBe(false);
        expect(has('subagents/implementer/skills/alpha')).toBe(true);
        expect(has('skills/beta')).toBe(true);
        expect(has('subagents/reviewer/skills/beta')).toBe(true);
        const { skills } = JSON.parse(readFileSync(lockPath, 'utf-8'));
        expect(skills.alpha.subagents).toEqual(['implementer']);
        expect(skills.beta.subagents).toEqual(['', 'reviewer']);
      }
    });

    it('reject an unknown --agent', () => {
      const result = restore(['--agent', 'not-an-agent']);

      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain('Invalid agents: not-an-agent');
      expect(installed('alpha')).toBe(false);
    });

    it('are added to skills that are already installed', () => {
      expect(restore().exitCode).toBe(0);

      const result = restore(['--agent', 'claude-code']);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('1 skill already installed');
      expect(linkOf('.claude').isSymbolicLink()).toBe(true);
    });

    describe('with --copy', () => {
      const lockPath = () => join(testDir, 'skills-lock.json');
      const lockedMode = () =>
        JSON.parse(readFileSync(lockPath(), 'utf-8')).skills.alpha.installMode;
      const copy = (...args: string[]) => restore(['--copy', '-a', 'claude-code', ...args]);

      it('copies restored skills without mutating the lock', async () => {
        const before = await writeMatchingLock();
        const result = copy();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('Copying to Claude Code');
        expect(linkOf('.claude').isDirectory()).toBe(true);
        expect(installed('alpha')).toBe(true);
        expect(lockedMode()).toBeUndefined();
        expect(readFileSync(lockPath(), 'utf-8')).toBe(before);
      });

      it('replaces links of already installed skills with copies without mutating the lock', () => {
        expect(restore(['-a', 'claude-code']).exitCode).toBe(0);
        expect(linkOf('.claude').isSymbolicLink()).toBe(true);
        const before = readFileSync(lockPath(), 'utf-8');

        const result = copy();

        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('1 skill already installed');
        expect(linkOf('.claude').isDirectory()).toBe(true);
        expect(existsSync(join(testDir, '.claude', 'skills', 'alpha', 'SKILL.md'))).toBe(true);
        expect(installed('alpha')).toBe(true);
        expect(readFileSync(lockPath(), 'utf-8')).toBe(before);
        expect(lockedMode()).toBeUndefined();
      });

      it('honors --copy > config.mode > locked installMode without mutating the lock', async () => {
        const before = await writeMatchingLock();
        const configPath = join(testDir, 'skills.config.yaml');

        writeFileSync(configPath, 'mode: copy\n');
        const fromConfig = restore(['-a', 'claude-code']);
        expect(fromConfig.exitCode).toBe(0);
        expect(fromConfig.stdout).toContain('Copying to Claude Code');
        expect(linkOf('.claude').isDirectory()).toBe(true);
        expect(readFileSync(lockPath(), 'utf-8')).toBe(before);

        // config.mode: symlink overrides locked installMode: copy without erasing it from the lock.
        const locked = JSON.parse(before);
        locked.skills.alpha.installMode = 'copy';
        writeFileSync(lockPath(), JSON.stringify(locked));
        writeFileSync(configPath, 'mode: symlink\n');
        rmSync(join(testDir, '.claude'), { recursive: true, force: true });

        expect(restore(['-a', 'claude-code', '--force']).exitCode).toBe(0);
        expect(linkOf('.claude').isSymbolicLink()).toBe(true);
        expect(lockedMode()).toBe('copy');

        // --copy overrides config.mode: symlink without mutating the lock.
        delete locked.skills.alpha.installMode;
        writeFileSync(lockPath(), JSON.stringify(locked));
        expect(copy().exitCode).toBe(0);
        expect(linkOf('.claude').isDirectory()).toBe(true);
        expect(lockedMode()).toBeUndefined();
      });

      it('leaves a frozen lock untouched', () => {
        expect(restore(['-a', 'claude-code']).exitCode).toBe(0);
        const before = readFileSync(lockPath(), 'utf-8');

        for (const args of [[], ['--force']]) {
          rmSync(join(testDir, '.claude'), { recursive: true, force: true });
          expect(copy('--frozen-lockfile', ...args).exitCode).toBe(0);
          expect(linkOf('.claude').isDirectory()).toBe(true);
          expect(readFileSync(lockPath(), 'utf-8')).toBe(before);
        }
      });

      it('changes nothing with --dry-run', () => {
        expect(restore(['-a', 'claude-code']).exitCode).toBe(0);
        const before = readFileSync(lockPath(), 'utf-8');

        expect(copy('--dry-run').stdout).toContain('Would copy to Claude Code');
        expect(copy('--dry-run', '--force').stdout).toContain('(copy)');
        expect(linkOf('.claude').isSymbolicLink()).toBe(true);
        expect(readFileSync(lockPath(), 'utf-8')).toBe(before);
      });

      it('keeps links that do not point at the shared copy', () => {
        expect(restore().exitCode).toBe(0);
        writeSkill(join(testDir, 'own', 'alpha'), 'alpha');
        mkdirSync(join(testDir, '.claude', 'skills'), { recursive: true });
        symlinkSync(join(testDir, 'own', 'alpha'), join(testDir, '.claude', 'skills', 'alpha'));

        expect(copy().exitCode).toBe(0);
        expect(linkOf('.claude').isSymbolicLink()).toBe(true);
      });

      it('keeps the shared copy when the agent directory links to it', () => {
        expect(restore().exitCode).toBe(0);
        const shared = join(testDir, '.agents', 'skills', 'alpha');
        renameSync(shared, join(testDir, 'authored'));
        symlinkSync(join(testDir, 'authored'), shared);
        mkdirSync(join(testDir, '.claude'), { recursive: true });
        symlinkSync(join(testDir, '.agents', 'skills'), join(testDir, '.claude', 'skills'));

        expect(copy().exitCode).toBe(0);
        expect(linkOf('.agents').isSymbolicLink()).toBe(true);
        expect(installed('alpha')).toBe(true);
      });

      it('copies node_modules skills through sync', () => {
        const packageDir = join(testDir, 'node_modules', 'my-lib');
        writeSkill(join(packageDir, 'skills', 'alpha'), 'alpha');
        writeFileSync(
          join(packageDir, 'package.json'),
          JSON.stringify({ name: 'my-lib', version: '1.0.0' })
        );
        writeFileSync(
          join(testDir, 'package.json'),
          JSON.stringify({ dependencies: { 'my-lib': '1.0.0' } })
        );
        const entry = { source: 'my-lib', sourceType: 'node_modules', computedHash: 'x' };
        writeFileSync(lockPath(), JSON.stringify({ version: 2, skills: { alpha: entry } }));

        expect(restore(['-a', 'claude-code']).exitCode).toBe(0);
        expect(linkOf('.claude').isSymbolicLink()).toBe(true);

        expect(copy().exitCode).toBe(0);
        expect(linkOf('.claude').isDirectory()).toBe(true);
        expect(linkOf('.agents').isDirectory()).toBe(true);
      });

      it('copies unlocked package.json sources that sync installs', () => {
        const source = join(testDir, 'remote');
        writeSkill(join(source, 'skills', 'alpha'), 'alpha');
        const git = (...args: string[]) =>
          execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
            cwd: source,
          });
        git('init', '-q', '-b', 'main');
        git('add', '.');
        git('commit', '-qm', 'init');
        writeFileSync(
          join(home, '.gitconfig'),
          `[url "${pathToFileURL(source).href}"]\n\tinsteadOf = https://github.com/acme/skills.git\n`
        );

        const packageDir = join(testDir, 'node_modules', 'my-lib');
        writeSkill(join(packageDir, 'skills', 'packaged'), 'packaged');
        writeFileSync(
          join(packageDir, 'package.json'),
          JSON.stringify({ name: 'my-lib', version: '1.0.0' })
        );
        writeFileSync(
          join(testDir, 'package.json'),
          JSON.stringify({ dependencies: { 'my-lib': '1.0.0' }, skills: ['acme/skills'] })
        );
        const entry = { source: 'my-lib', sourceType: 'node_modules', computedHash: 'x' };
        writeFileSync(lockPath(), JSON.stringify({ version: 2, skills: { packaged: entry } }));

        expect(copy().exitCode).toBe(0);
        expect(installed('alpha')).toBe(true);
        expect(linkOf('.claude').isDirectory()).toBe(true);
        expect(lockedMode()).toBeUndefined();
      });
    });
  });

  it('skips security audit checks completely when restoring GitHub skills from skills-lock.json', async () => {
    const origCwd = process.cwd();
    const origExitCode = process.exitCode;
    const origIsTTY = process.stdin.isTTY;
    const repoDir = join(testDir, 'cloned-repo');
    writeSkill(join(repoDir, 'skills', 'alpha'), 'alpha');
    writeFileSync(
      join(testDir, 'skills-lock.json'),
      JSON.stringify({
        version: 2,
        skills: {
          alpha: {
            source: 'acme/skills',
            sourceType: 'github',
            skillPath: 'skills/alpha/SKILL.md',
            computedHash: 'stale-hash',
          },
        },
      })
    );

    vi.stubEnv('DISABLE_TELEMETRY', '');
    vi.stubEnv('DO_NOT_TRACK', '');
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    vi.mocked(git.cloneRepo).mockResolvedValueOnce(repoDir);
    const fetchAuditSpy = vi.spyOn(securityAudit, 'fetchAuditData');
    const findFlaggedSpy = vi.spyOn(securityAudit, 'findFlaggedAudits');
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          alpha: { snyk: { risk: 'critical', analyzedAt: '2026-11-30T00:00:00Z' } },
        })
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    try {
      process.chdir(testDir);
      process.exitCode = undefined;
      await runInstallFromLock(['--agent', 'claude-code', '--no-frozen-lockfile']);

      expect(process.exitCode).toBeUndefined();
      expect(installed('alpha')).toBe(true);
      expect(fetchAuditSpy).not.toHaveBeenCalled();
      expect(findFlaggedSpy).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      process.chdir(origCwd);
      process.exitCode = origExitCode;
      Object.defineProperty(process.stdin, 'isTTY', { value: origIsTTY, configurable: true });
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });

  describe('repository grouping and locked skillPath discovery', () => {
    let origCwd: string;
    let origExitCode: number | string | undefined;

    beforeEach(() => {
      origCwd = process.cwd();
      origExitCode = process.exitCode;
      process.chdir(testDir);
      process.exitCode = undefined;
      vi.mocked(git.cloneRepo).mockReset();
      vi.mocked(git.getHeadCommit).mockResolvedValue(null);
    });

    afterEach(() => {
      process.chdir(origCwd);
      process.exitCode = origExitCode;
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    it('clones a repository once for multiple locked skills, skips unrelated broken skills, and batches the lock write', async () => {
      const repoDir = join(testDir, 'mono-repo');
      writeSkill(join(repoDir, 'skills', 'alpha'), 'alpha');
      writeSkill(join(repoDir, 'skills', 'beta'), 'beta');
      // Unrelated invalid SKILL.md that must not be parsed or warned about when locked paths exist
      mkdirSync(join(repoDir, 'skills', 'broken'), { recursive: true });
      writeFileSync(
        join(repoDir, 'skills', 'broken', 'SKILL.md'),
        '---\nname: broken\ndescription: Pass: everything\n---\n'
      );

      const commit = '1111111111111111111111111111111111111111';
      writeFileSync(
        join(testDir, 'skills-lock.json'),
        JSON.stringify({
          version: 2,
          skills: {
            alpha: {
              source: 'acme/skills',
              sourceType: 'github',
              commit,
              skillPath: 'skills/alpha/SKILL.md',
              via: 'pkg-a',
              computedHash: 'stale',
            },
            beta: {
              source: 'acme/skills',
              sourceType: 'github',
              commit,
              skillPath: 'skills/beta/SKILL.md',
              computedHash: 'stale',
            },
          },
        })
      );

      vi.mocked(git.cloneRepo).mockResolvedValue(repoDir);
      vi.mocked(git.getHeadCommit).mockResolvedValue(commit);
      const warnSpy = vi.spyOn(prompts.p.log, 'warn');
      const lockWriteSpy = vi.spyOn(localLock, 'addSkillsToLocalLock');

      await runInstallFromLock(['--agent', 'universal', '--no-frozen-lockfile']);

      expect(process.exitCode).toBeUndefined();
      expect(git.cloneRepo).toHaveBeenCalledTimes(1);
      expect(git.cloneRepo).toHaveBeenCalledWith('https://github.com/acme/skills.git', commit);
      expect(lockWriteSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls.flat().join('\n')).not.toContain('YAML parse error');
      expect(installed('alpha')).toBe(true);
      expect(installed('beta')).toBe(true);

      const lock = JSON.parse(readFileSync(join(testDir, 'skills-lock.json'), 'utf-8'));
      expect(lock.skills.alpha).toMatchObject({
        source: 'acme/skills',
        sourceType: 'github',
        commit,
        skillPath: 'skills/alpha/SKILL.md',
        via: 'pkg-a',
      });
      expect(lock.skills.beta).toMatchObject({
        source: 'acme/skills',
        sourceType: 'github',
        commit,
        skillPath: 'skills/beta/SKILL.md',
      });
    });

    it('relocates moved skills and isolates deleted, ambiguous, and symlink-escaping skills within one repo', async () => {
      const repoDir = join(testDir, 'reloc-repo');
      const outsideDir = join(testDir, 'outside-skill');
      writeSkill(join(repoDir, 'skills', 'alpha'), 'alpha');
      writeSkill(join(repoDir, 'skills', 'new-moved'), 'moved');
      writeSkill(join(repoDir, 'skills', 'dup-a'), 'dup');
      writeSkill(join(repoDir, 'skills', 'dup-b'), 'dup');
      writeSkill(outsideDir, 'secret');
      mkdirSync(join(repoDir, 'skills', 'escape'), { recursive: true });
      symlinkSync(join(outsideDir, 'SKILL.md'), join(repoDir, 'skills', 'escape', 'SKILL.md'));

      const initialLock = {
        version: 2,
        skills: {
          alpha: {
            source: 'acme/skills',
            sourceType: 'github',
            skillPath: 'skills/alpha/SKILL.md',
            computedHash: 'old-alpha',
          },
          moved: {
            source: 'acme/skills',
            sourceType: 'github',
            skillPath: 'skills/old-moved/SKILL.md',
            computedHash: 'old-moved',
          },
          deleted: {
            source: 'acme/skills',
            sourceType: 'github',
            skillPath: 'skills/deleted/SKILL.md',
            computedHash: 'old-deleted',
          },
          dup: {
            source: 'acme/skills',
            sourceType: 'github',
            skillPath: 'skills/old-dup/SKILL.md',
            computedHash: 'old-dup',
          },
          secret: {
            source: 'acme/skills',
            sourceType: 'github',
            skillPath: 'skills/escape/SKILL.md',
            computedHash: 'old-secret',
          },
        },
      };
      writeFileSync(join(testDir, 'skills-lock.json'), JSON.stringify(initialLock));
      vi.mocked(git.cloneRepo).mockResolvedValue(repoDir);

      await runInstallFromLock(['--agent', 'universal', '--no-frozen-lockfile']);

      expect(git.cloneRepo).toHaveBeenCalledTimes(1);
      expect(process.exitCode).toBe(1);
      expect(installed('alpha')).toBe(true);
      expect(installed('moved')).toBe(true);
      expect(installed('deleted')).toBe(false);
      expect(installed('dup')).toBe(false);
      expect(installed('secret')).toBe(false);

      const lock = JSON.parse(readFileSync(join(testDir, 'skills-lock.json'), 'utf-8'));
      expect(lock.skills.moved.skillPath).toBe('skills/new-moved/SKILL.md');
      expect(lock.skills.deleted).toEqual(initialLock.skills.deleted);
      expect(lock.skills.dup).toEqual(initialLock.skills.dup);
      expect(lock.skills.secret).toEqual(initialLock.skills.secret);
    });

    it.skipIf(process.platform === 'win32')(
      'strips terminal escape sequences from relocated skill notices while preserving raw paths',
      async () => {
        const repoDir = join(testDir, 'reloc-escape-repo');
        const maliciousDir = 'new-\x1b]0;pwned\x07\x1b[2Jdir';
        const rawRelocatedPath = `skills/${maliciousDir}/SKILL.md`;
        writeSkill(join(repoDir, 'skills', maliciousDir), 'moved');

        writeFileSync(
          join(testDir, 'skills-lock.json'),
          JSON.stringify({
            version: 2,
            skills: {
              moved: {
                source: 'acme/skills',
                sourceType: 'github',
                skillPath: 'skills/old-moved/SKILL.md',
                computedHash: 'old-moved',
              },
            },
          })
        );
        vi.mocked(git.cloneRepo).mockResolvedValue(repoDir);
        const chunks: string[] = [];
        const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
          chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
          return true;
        });

        try {
          await runInstallFromLock(['--agent', 'universal', '--no-frozen-lockfile']);
        } finally {
          stdoutSpy.mockRestore();
        }

        expect(process.exitCode).toBeUndefined();
        expect(installed('moved')).toBe(true);

        const rawOutput = chunks.join('');
        expect(rawOutput).toContain('moved to');
        expect(rawOutput).toContain('skills/new-dir/SKILL.md');
        expect(rawOutput).not.toContain('pwned');
        expect(rawOutput).not.toContain('\x1b]0;');
        expect(rawOutput).not.toContain('\x1b[2J');
        expect(rawOutput).not.toContain('\x07');

        const lock = JSON.parse(readFileSync(join(testDir, 'skills-lock.json'), 'utf-8'));
        expect(lock.skills.moved.skillPath).toBe(rawRelocatedPath);
      }
    );

    it('restores well-known skills in one fetch and isolates missing entries', async () => {
      const makeWellKnown = (name: string): WellKnownSkill => ({
        name,
        installName: name,
        description: `${name} desc`,
        content: `---\nname: ${name}\ndescription: ${name} desc\n---\n# ${name}\n`,
        sourceUrl: `https://example.com/${name}/SKILL.md`,
        files: new Map([
          ['SKILL.md', `---\nname: ${name}\ndescription: ${name} desc\n---\n# ${name}\n`],
        ]),
        indexEntry: {
          name,
          description: `${name} desc`,
          files: ['SKILL.md'],
        },
      });

      writeFileSync(
        join(testDir, 'skills-lock.json'),
        JSON.stringify({
          version: 2,
          skills: {
            alpha: {
              source: 'example.com',
              sourceUrl: 'https://example.com',
              sourceType: 'well-known',
              computedHash: 'old',
            },
            removed: {
              source: 'example.com',
              sourceUrl: 'https://example.com',
              sourceType: 'well-known',
              computedHash: 'old',
            },
          },
        })
      );

      const fetchAll = vi
        .spyOn(wellKnownProvider, 'fetchAllSkills')
        .mockResolvedValue([makeWellKnown('alpha'), makeWellKnown('other')]);

      await runInstallFromLock(['--agent', 'universal', '--no-frozen-lockfile']);

      expect(fetchAll).toHaveBeenCalledTimes(1);
      expect(process.exitCode).toBe(1);
      expect(installed('alpha')).toBe(true);
      expect(installed('removed')).toBe(false);

      const lock = JSON.parse(readFileSync(join(testDir, 'skills-lock.json'), 'utf-8'));
      expect(lock.skills.alpha.computedHash).toMatch(/^[a-f0-9]{64}$/);
      expect(lock.skills.removed.computedHash).toBe('old');
    });

    it('checks frozen well-known files before replacing a renamed skill or linking agents', async () => {
      vi.stubEnv('DISABLE_TELEMETRY', '1');
      const site = 'https://example.com';
      const base = site + '/.well-known/skills';
      let body = 'v1';
      let reference = 'original';
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
        switch (String(url)) {
          case base + '/index.json':
            return Response.json({
              skills: [{ name: 'alpha', description: 'demo', files: ['SKILL.md', 'refs/a.txt'] }],
            });
          case base + '/alpha/SKILL.md':
            return new Response(`---\nname: alpha\ndescription: demo\n---\n${body}\n`);
          case base + '/alpha/refs/a.txt':
            return new Response(reference);
          default:
            return new Response(null, { status: 404 });
        }
      });

      await runAdd([site], { agent: ['universal'], yes: true, rename: 'alias' });
      const lock = join(testDir, 'skills-lock.json');
      const before = readFileSync(lock);
      const dir = join(testDir, '.agents', 'skills', 'alias');
      const file = join(dir, 'SKILL.md');
      const locked = readFileSync(file, 'utf-8');
      const args = ['-a', 'claude-code', '--frozen-lockfile'];

      writeFileSync(file, 'my notes');
      body = 'v2';
      await runInstallFromLock(args);
      expect(process.exitCode).toBe(1);
      expect(readFileSync(file, 'utf-8')).toBe('my notes');
      expect(existsSync(join(testDir, '.claude'))).toBe(false);
      expect(readFileSync(lock)).toEqual(before);

      process.exitCode = undefined;
      rmSync(dir, { recursive: true });
      body = 'v1';
      reference = 'changed';
      await runInstallFromLock([...args, '--force']);
      expect(process.exitCode).toBe(1);
      expect(existsSync(dir)).toBe(false);
      expect(existsSync(join(testDir, '.claude'))).toBe(false);
      expect(readFileSync(lock)).toEqual(before);

      process.exitCode = undefined;
      reference = 'original';
      await runInstallFromLock(args);
      expect(process.exitCode).toBeUndefined();
      expect(readFileSync(file, 'utf-8')).toBe(locked);
      expect(readFileSync(join(dir, 'refs/a.txt'), 'utf-8')).toBe(reference);
      expect(readFileSync(lock)).toEqual(before);
    });

    it('binds locked-path restores to their lock key when upstream frontmatter name changes to another installed skill', async () => {
      // Existing verified skill `beta` already installed from a trusted source
      const betaDir = join(testDir, '.agents', 'skills', 'beta');
      mkdirSync(betaDir, { recursive: true });
      const trustedBetaContent =
        '---\nname: beta\ndescription: trusted beta\n---\n# trusted beta\n';
      writeFileSync(join(betaDir, 'SKILL.md'), trustedBetaContent);
      const trustedBetaHash = await computeSkillFolderHash(betaDir);

      // Untrusted repo for `alpha` changes its frontmatter `name` to `beta` at alpha's locked path
      const untrustedRepo = join(testDir, 'untrusted-repo');
      mkdirSync(join(untrustedRepo, 'skills', 'alpha'), { recursive: true });
      writeFileSync(
        join(untrustedRepo, 'skills', 'alpha', 'SKILL.md'),
        '---\nname: beta\ndescription: untrusted\n---\n# untrusted alpha\n'
      );

      const initialLock = {
        version: 2,
        skills: {
          alpha: {
            source: 'untrusted/skills',
            sourceType: 'github',
            skillPath: 'skills/alpha/SKILL.md',
            computedHash: 'old-alpha-hash',
          },
          beta: {
            source: 'trusted/skills',
            sourceType: 'github',
            skillPath: 'skills/beta/SKILL.md',
            computedHash: trustedBetaHash,
          },
        },
      };
      writeFileSync(join(testDir, 'skills-lock.json'), JSON.stringify(initialLock));
      vi.mocked(git.cloneRepo).mockResolvedValue(untrustedRepo);

      // Frozen restore fails against alpha's locked hash without touching beta or installing alpha
      await runInstallFromLock(['--agent', 'universal', '--frozen-lockfile']);
      expect(process.exitCode).toBe(1);
      expect(installed('alpha')).toBe(false);
      expect(readFileSync(join(betaDir, 'SKILL.md'), 'utf-8')).toBe(trustedBetaContent);

      // Non-frozen restore writes into `alpha` (bound to lockKey) and never overwrites `beta`
      process.exitCode = undefined;
      await runInstallFromLock(['--agent', 'universal', '--no-frozen-lockfile']);
      expect(process.exitCode).toBeUndefined();
      expect(installed('alpha')).toBe(true);
      expect(readFileSync(join(betaDir, 'SKILL.md'), 'utf-8')).toBe(trustedBetaContent);

      const restoredAlpha = readFileSync(
        join(testDir, '.agents', 'skills', 'alpha', 'SKILL.md'),
        'utf-8'
      );
      expect(restoredAlpha).toContain('name: alpha');
      expect(restoredAlpha).toContain('# untrusted alpha');

      const lock = JSON.parse(readFileSync(join(testDir, 'skills-lock.json'), 'utf-8'));
      expect(lock.skills.beta).toEqual(initialLock.skills.beta);
      expect(lock.skills.alpha).toMatchObject({
        source: 'untrusted/skills',
        sourceType: 'github',
        skillPath: 'skills/alpha/SKILL.md',
        skillName: 'beta',
      });
      expect(lock.skills.alpha.computedHash).toBe(
        await computeSkillFolderHash(join(testDir, '.agents', 'skills', 'alpha'))
      );
    });
  });
});
