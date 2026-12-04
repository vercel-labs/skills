import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { realpath } from 'fs/promises';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { pathToFileURL } from 'url';
import { runCli } from '../src/utils/test-utils.ts';
import { cleanupTempDir, cloneRepo } from '../src/sources/git.ts';
import { computeSkillFolderHash, isAllowedLinkTarget } from '../src/skills/hash.ts';
import { findCloneRoot, markClone, unmarkClone } from '../src/sources/clone-marker.ts';
import { copyDirectory } from '../src/agents/installer.ts';

const unixOnly = it.skipIf(process.platform === 'win32');
const SECRET = 'PRIVATE-HOST-FILE';

describe('symlinks in a cloned repository', () => {
  let root: string;
  let repo: string;
  let project: string;
  let repoUrl: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'skills-clone-symlinks-'));
    repo = join(root, 'repo');
    project = join(root, 'project');
    mkdirSync(join(root, 'outside'));
    writeFileSync(join(root, 'outside', 'secret.txt'), SECRET);

    const linked = join(repo, 'skills', 'linked');
    mkdirSync(linked, { recursive: true });
    mkdirSync(join(repo, 'website', 'docs'), { recursive: true });
    writeFileSync(join(linked, 'SKILL.md'), '---\nname: linked\ndescription: Linked\n---\n');
    writeFileSync(join(repo, 'website', 'docs', 'guide.md'), 'guide\n');
    writeFileSync(join(repo, 'package.json'), '{ "name": "repo" }\n');
    symlinkSync('../../website/docs', join(linked, 'docs'));
    symlinkSync('../../package.json', join(linked, 'package.json'));
    symlinkSync('../../.git/config', join(linked, 'git-config'));
    symlinkSync(join(root, 'outside', 'secret.txt'), join(linked, 'secret.txt'));
    symlinkSync('../..', join(linked, 'up'));

    const mirror = join(repo, 'skills', 'mirror');
    mkdirSync(mirror, { recursive: true });
    mkdirSync(join(repo, 'packages', 'mirror'), { recursive: true });
    writeFileSync(
      join(repo, 'packages', 'mirror', 'SKILL.md'),
      '---\nname: mirror\ndescription: Mirror\n---\n'
    );
    symlinkSync('../../packages/mirror/SKILL.md', join(mirror, 'SKILL.md'));

    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
        cwd: repo,
        stdio: 'ignore',
      });
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'skills');
    repoUrl = pathToFileURL(repo).href;
    mkdirSync(project);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const add = (source: string, skill: string) =>
    runCli(['add', source, '--skill', skill, '-a', 'opencode', '-y'], project);
  const installed = (skill: string, ...path: string[]) =>
    join(project, '.agents', 'skills', skill, ...path);

  unixOnly('copies the targets of links to other files in the repository', () => {
    const result = add(repoUrl, 'linked');

    expect(result.exitCode, result.stderr).toBe(0);
    expect(readFileSync(installed('linked', 'docs', 'guide.md'), 'utf-8')).toBe('guide\n');
    expect(readFileSync(installed('linked', 'package.json'), 'utf-8')).toBe('{ "name": "repo" }\n');
    expect(existsSync(installed('linked', 'git-config'))).toBe(false);
    expect(existsSync(installed('linked', 'secret.txt'))).toBe(false);
    expect(result.stdout + result.stderr).toContain('SKILLS_SYMLINK_OUTSIDE_SKILL');
  });

  unixOnly('copies a link to the repository root without .git or the skill itself', () => {
    const result = add(repoUrl, 'linked');

    expect(result.exitCode, result.stderr).toBe(0);
    expect(readFileSync(installed('linked', 'up', 'package.json'), 'utf-8')).toBe(
      '{ "name": "repo" }\n'
    );
    expect(existsSync(installed('linked', 'up', 'website', 'docs', 'guide.md'))).toBe(true);
    expect(existsSync(installed('linked', 'up', '.git'))).toBe(false);
    expect(existsSync(installed('linked', 'up', 'skills', 'linked'))).toBe(false);
    expect(result.stdout + result.stderr).toContain('SKILLS_SYMLINK_CYCLE');
  });

  unixOnly('records the hash of the installed files, so update finds no change', async () => {
    expect(add(repoUrl, 'linked').exitCode).toBe(0);
    const lock = JSON.parse(readFileSync(join(project, 'skills-lock.json'), 'utf-8')) as {
      skills: Record<string, { computedHash: string }>;
    };

    expect(lock.skills.linked?.computedHash).toBe(
      await computeSkillFolderHash(installed('linked'))
    );
    const update = runCli(['update', '-p', '-y'], project);
    expect(update.exitCode, update.stderr).toBe(0);
    expect(update.stdout).toContain('All project skills are up to date');
  });

  unixOnly('installs a skill folder whose SKILL.md links into the repository', () => {
    const result = add(repoUrl, 'mirror');

    expect(result.exitCode, result.stderr).toBe(0);
    expect(readFileSync(installed('mirror', 'SKILL.md'), 'utf-8')).toContain('name: mirror');
  });

  unixOnly('keeps the skill folder as the limit for a local path', () => {
    const result = add(repo, 'linked');

    expect(result.exitCode, result.stderr).toBe(0);
    expect(existsSync(installed('linked', 'SKILL.md'))).toBe(true);
    expect(existsSync(installed('linked', 'docs'))).toBe(false);
    expect(existsSync(installed('linked', 'package.json'))).toBe(false);
  });

  unixOnly(
    'keeps the skill folder as the limit for a local path with a forged .git/skills-clone file',
    async () => {
      writeFileSync(join(repo, '.git', 'skills-clone'), '');

      const result = add(repo, 'linked');

      expect(result.exitCode, result.stderr).toBe(0);
      expect(existsSync(installed('linked', 'SKILL.md'))).toBe(true);
      expect(existsSync(installed('linked', 'docs'))).toBe(false);
      expect(existsSync(installed('linked', 'package.json'))).toBe(false);
      expect(await computeSkillFolderHash(join(repo, 'skills', 'linked'))).toBe(
        await computeSkillFolderHash(installed('linked'))
      );
    }
  );

  unixOnly('hashes a cloned skill like the copy the installer writes', async () => {
    const clone = await cloneRepo(repoUrl);
    try {
      const skillDir = join(clone, 'skills', 'linked');
      const copy = join(root, 'copy');
      await copyDirectory(skillDir, copy);

      expect(readFileSync(join(copy, 'docs', 'guide.md'), 'utf-8')).toBe('guide\n');
      expect(existsSync(join(copy, 'git-config'))).toBe(false);
      expect(await computeSkillFolderHash(skillDir)).toBe(await computeSkillFolderHash(copy));
      expect(await computeSkillFolderHash(join(repo, 'skills', 'linked'))).not.toBe(
        await computeSkillFolderHash(skillDir)
      );
    } finally {
      await cleanupTempDir(clone);
    }
  });
});

describe('findCloneRoot', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'skills-clone-root-'));
    mkdirSync(join(root, '.git'));
  });

  afterEach(async () => {
    await unmarkClone(root);
    rmSync(root, { recursive: true, force: true });
  });

  it('finds a marked clone above the path', async () => {
    await markClone(root);
    mkdirSync(join(root, 'skills', 'a'), { recursive: true });

    expect(await findCloneRoot(join(root, 'skills', 'a'))).toBe(await realpath(root));
  });

  it('returns null after unmarking a clone root', async () => {
    await markClone(root);
    mkdirSync(join(root, 'skills', 'a'), { recursive: true });
    await unmarkClone(root);

    expect(await findCloneRoot(join(root, 'skills', 'a'))).toBeNull();
  });

  it('returns null for a repository without the marker', async () => {
    mkdirSync(join(root, 'skills'));

    expect(await findCloneRoot(join(root, 'skills'))).toBeNull();
  });

  it('stops at an unmarked repository inside a marked clone', async () => {
    await markClone(root);
    mkdirSync(join(root, 'nested', '.git'), { recursive: true });
    mkdirSync(join(root, 'nested', 'skills'));

    expect(await findCloneRoot(join(root, 'nested', 'skills'))).toBeNull();
  });

  it('walks past the .git file of a submodule', async () => {
    await markClone(root);
    mkdirSync(join(root, 'vendor', 'lib'), { recursive: true });
    writeFileSync(join(root, 'vendor', 'lib', '.git'), 'gitdir: ../../.git/modules/lib\n');

    expect(await findCloneRoot(join(root, 'vendor', 'lib'))).toBe(await realpath(root));
  });

  it('ignores a forged .git/skills-clone file on disk', async () => {
    const otherClone = mkdtempSync(join(tmpdir(), 'skills-clone-other-'));
    try {
      await markClone(otherClone);
      writeFileSync(join(root, '.git', 'skills-clone'), '');
      mkdirSync(join(root, 'skills'));

      expect(await findCloneRoot(join(root, 'skills'))).toBeNull();
    } finally {
      await unmarkClone(otherClone);
      rmSync(otherClone, { recursive: true, force: true });
    }
  });
});

describe('isAllowedLinkTarget', () => {
  const root = resolve('/clone');

  it('allows the root and paths inside it', () => {
    expect(isAllowedLinkTarget(root, root)).toBe(true);
    expect(isAllowedLinkTarget(root, join(root, 'website', 'docs'))).toBe(true);
    expect(isAllowedLinkTarget(root, join(root, 'docs.git'))).toBe(true);
  });

  it('refuses paths outside the root, including a sibling with the same prefix', () => {
    expect(isAllowedLinkTarget(root, resolve('/etc/passwd'))).toBe(false);
    expect(isAllowedLinkTarget(root, resolve('/clone-other/file'))).toBe(false);
  });

  it('refuses paths in a .git folder in any letter case', () => {
    expect(isAllowedLinkTarget(root, join(root, '.git', 'config'))).toBe(false);
    expect(isAllowedLinkTarget(root, join(root, '.GIT', 'config'))).toBe(false);
    expect(isAllowedLinkTarget(root, join(root, 'vendor', 'lib', '.Git'))).toBe(false);
  });
});
