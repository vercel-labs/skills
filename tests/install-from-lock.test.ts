import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { computeSkillFolderHash } from '../src/lock/local.ts';
import { runCli } from '../src/utils/test-utils.ts';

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

  it('restores dependencies added to a previously locked skill', () => {
    const source = join(testDir, 'source');
    writeSkill(join(source, 'alpha'), 'alpha');
    writeSkill(join(source, 'beta'), 'beta');
    writeLock({ alpha: './source' });
    const path = join(source, 'alpha', 'SKILL.md');
    writeFileSync(
      path,
      readFileSync(path, 'utf-8').replace('---\n#', 'metadata:\n  dependencies: "beta"\n---\n#')
    );

    expect(runCli(['experimental_install'], testDir).exitCode).toBe(0);
    expect(installed('alpha')).toBe(true);
    expect(installed('beta')).toBe(true);
    const lock = JSON.parse(readFileSync(join(testDir, 'skills-lock.json'), 'utf-8'));
    expect(lock.skills.beta.source).toBe('./source');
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
  });
});
