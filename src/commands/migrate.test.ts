import { execFileSync } from 'child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { homedir, tmpdir } from 'os';
import { join, resolve } from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getMigratableLegacySkillsDirs } from '../agents/definitions.ts';
import { computeSkillFolderHash } from '../skills/hash.ts';
import {
  cleanupLegacySkillDirs,
  executeMigrationPlan,
  planLegacyMigration,
  runMigrate,
} from './migrate.ts';
import { removeInstalledSkills } from './remove.ts';
import { updateProjectSkills } from './update/update.ts';

const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';

function writeSkill(baseDir: string, name: string, body = `# ${name}\n`): string {
  const dir = join(baseDir, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${name} skill\n---\n\n${body}`
  );
  return dir;
}

function writeLocalLock(cwd: string, skills: Record<string, { computedHash: string }>): void {
  const entries: Record<string, unknown> = {};
  for (const [name, { computedHash }] of Object.entries(skills)) {
    entries[name] = {
      source: 'acme/skills',
      sourceType: 'github',
      computedHash,
    };
  }
  writeFileSync(join(cwd, 'skills-lock.json'), JSON.stringify({ version: 2, skills: entries }));
}

describe('skills migrate', () => {
  let root: string;
  let project: string;
  let originalCwd: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'skills-migrate-'));
    project = join(root, 'project');
    mkdirSync(project, { recursive: true });
    originalCwd = process.cwd();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('unlinks redundant canonical symlinks while skipping external, dangling, and escaping symlinks', async () => {
    const canonical = join(project, '.agents', 'skills');
    const canonicalSkill = writeSkill(canonical, 'alpha');

    // Redundant canonical symlink in a legacy dir -> should unlink
    const windsurfSkills = join(project, '.windsurf', 'skills');
    mkdirSync(windsurfSkills, { recursive: true });
    const redundantLink = join(windsurfSkills, 'alpha');
    symlinkSync(canonicalSkill, redundantLink, dirLinkType);

    // External and dangling symlinks -> must be skipped, never followed or unlinked
    const outsideSkill = writeSkill(join(root, 'outside'), 'ext-skill');
    const externalLink = join(windsurfSkills, 'ext-skill');
    symlinkSync(outsideSkill, externalLink, dirLinkType);
    const danglingLink = join(windsurfSkills, 'dangling-skill');
    symlinkSync(join(canonical, 'does-not-exist'), danglingLink, dirLinkType);

    // Symlinked legacy `skills/` dir escaping project -> ignored completely
    const escapedLegacy = join(root, 'escaped-legacy');
    const escapedSkill = writeSkill(escapedLegacy, 'alpha');
    mkdirSync(join(project, '.roo'), { recursive: true });
    symlinkSync(escapedLegacy, join(project, '.roo', 'skills'), dirLinkType);

    // Symlinked parent `.junie` -> outside -> ignored completely
    const escapedParent = join(root, 'escaped-parent');
    const escapedParentSkill = writeSkill(join(escapedParent, 'skills'), 'alpha');
    symlinkSync(escapedParent, join(project, '.junie'), dirLinkType);

    // Symlinked legacy dir pointing directly at `.agents/skills` -> never delete canonical!
    mkdirSync(join(project, '.kiro'), { recursive: true });
    symlinkSync(canonical, join(project, '.kiro', 'skills'), dirLinkType);

    const plan = await planLegacyMigration({ global: false, cwd: project, all: true });
    expect(plan.actions).toMatchObject([
      {
        kind: 'unlink-symlink',
        skill: 'alpha',
        from: redundantLink,
        to: canonicalSkill,
      },
    ]);
    expect(plan.actions[0]?.sourceIdentity).toEqual({
      dev: lstatSync(redundantLink).dev,
      ino: lstatSync(redundantLink).ino,
    });
    expect(plan.skipped).toEqual(
      expect.arrayContaining([
        { reason: 'external-symlink', skill: 'ext-skill', from: externalLink },
        { reason: 'external-symlink', skill: 'dangling-skill', from: danglingLink },
      ])
    );

    const result = await executeMigrationPlan(plan);
    expect(result.failed).toEqual([]);
    expect(result.applied).toHaveLength(1);
    expect(lstatSync(redundantLink, { throwIfNoEntry: false })).toBeUndefined();
    expect(existsSync(join(canonicalSkill, 'SKILL.md'))).toBe(true);
    expect(lstatSync(externalLink).isSymbolicLink()).toBe(true);
    expect(lstatSync(danglingLink).isSymbolicLink()).toBe(true);
    expect(existsSync(join(outsideSkill, 'SKILL.md'))).toBe(true);
    expect(existsSync(join(escapedSkill, 'SKILL.md'))).toBe(true);
    expect(existsSync(join(escapedParentSkill, 'SKILL.md'))).toBe(true);
  });

  it('moves locked copies when canonical is missing, dedupes identical copies, and skips conflicts and category dirs', async () => {
    const canonical = join(project, '.agents', 'skills');
    const windsurf = join(project, '.windsurf', 'skills');
    const roo = join(project, '.roo', 'skills');

    // 1. Locked copy with no canonical target (duplicated identically in two legacy dirs)
    const moveSrc = writeSkill(windsurf, 'move-me', '# v1\n');
    const secondCopy = writeSkill(roo, 'move-me', '# v1\n');

    // 2. Locked copy identical to existing canonical -> dedupe
    writeSkill(canonical, 'same-skill', '# identical\n');
    const sameLegacy = writeSkill(windsurf, 'same-skill', '# identical\n');

    // 3. Locked copy differing from existing canonical -> conflict (untouched)
    const diffCanonical = writeSkill(canonical, 'diff-skill', '# canonical version\n');
    const diffLegacy = writeSkill(windsurf, 'diff-skill', '# edited legacy version\n');

    // 4. Category dir containing nested skills -> skipped (untouched)
    const categoryDir = join(project, '.hermes', 'skills', 'research');
    writeSkill(categoryDir, 'arxiv');

    writeLocalLock(project, {
      'move-me': { computedHash: await computeSkillFolderHash(moveSrc) },
      'same-skill': { computedHash: await computeSkillFolderHash(sameLegacy) },
      'diff-skill': { computedHash: await computeSkillFolderHash(diffCanonical) },
      research: { computedHash: 'dummy' },
    });

    const plan = await planLegacyMigration({ global: false, cwd: project });
    expect(plan.actions.map((a) => [a.kind, a.skill])).toEqual([
      ['move', 'move-me'],
      ['remove-duplicate', 'move-me'],
      ['remove-duplicate', 'same-skill'],
    ]);
    expect(plan.skipped).toEqual(
      expect.arrayContaining([
        {
          reason: 'conflict',
          skill: 'diff-skill',
          from: diffLegacy,
          to: diffCanonical,
        },
        {
          reason: 'category-dir',
          skill: 'research',
          from: categoryDir,
        },
      ])
    );

    const result = await executeMigrationPlan(plan);
    expect(result.failed).toEqual([]);
    expect(existsSync(join(canonical, 'move-me', 'SKILL.md'))).toBe(true);
    expect(existsSync(moveSrc)).toBe(false);
    expect(existsSync(secondCopy)).toBe(false);
    expect(existsSync(sameLegacy)).toBe(false);
    expect(existsSync(join(canonical, 'same-skill', 'SKILL.md'))).toBe(true);
    // Conflict & category dir remain intact
    expect(readFileSync(join(diffCanonical, 'SKILL.md'), 'utf8')).toContain('canonical version');
    expect(readFileSync(join(diffLegacy, 'SKILL.md'), 'utf8')).toContain('edited legacy version');
    expect(existsSync(join(categoryDir, 'arxiv', 'SKILL.md'))).toBe(true);
  });

  it('leaves untracked copies untouched by default and migrates them with --all; --dry-run writes nothing', async () => {
    const legacy = join(project, '.augment', 'skills');
    const untracked = writeSkill(legacy, 'handwritten', '# mine\n');

    // Default plan skips untracked
    const defaultPlan = await planLegacyMigration({ global: false, cwd: project });
    expect(defaultPlan.actions).toEqual([]);
    expect(defaultPlan.skipped).toEqual([
      { reason: 'untracked', skill: 'handwritten', from: untracked },
    ]);

    // --dry-run with --all plans the move without modifying disk
    process.chdir(project);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(String(msg)));
    await runMigrate(['--all', '--dry-run', '--json']);

    const payload = JSON.parse(logs.join('\n'));
    expect(payload.dryRun).toBe(true);
    expect(payload.actions).toHaveLength(1);
    expect(payload.applied).toEqual([]);
    expect(existsSync(join(untracked, 'SKILL.md'))).toBe(true);
    expect(existsSync(join(project, '.agents', 'skills', 'handwritten'))).toBe(false);

    // Applying with --all -y --json moves it
    logs.length = 0;
    await runMigrate(['--all', '-y', '--json']);
    const appliedPayload = JSON.parse(logs.join('\n'));
    expect(appliedPayload.applied).toHaveLength(1);
    expect(existsSync(untracked)).toBe(false);
    expect(existsSync(join(project, '.agents', 'skills', 'handwritten', 'SKILL.md'))).toBe(true);
  });

  it('excludes active agent directories from getMigratableLegacySkillsDirs', () => {
    const home = homedir();
    const globalLegacy = getMigratableLegacySkillsDirs(true);
    // Antigravity IDE still uses ~/.gemini/config/skills, so it must NOT be migrated!
    expect(globalLegacy).not.toContain(resolve(join(home, '.gemini', 'config', 'skills')));
    expect(globalLegacy).not.toContain(resolve(join(home, '.claude', 'skills')));
    expect(globalLegacy).not.toContain(resolve(join(home, '.agents', 'skills')));
    expect(globalLegacy).not.toContain(resolve(join(home, '.snowflake', 'cortex', 'skills')));
    // Migrated global dirs ARE included
    expect(globalLegacy).toContain(resolve(join(home, '.cursor', 'skills')));
    expect(globalLegacy).toContain(resolve(join(home, '.codeium', 'windsurf', 'skills')));
    expect(globalLegacy).toContain(resolve(join(home, '.forge', 'skills')));
    expect(globalLegacy).toContain(resolve(join(home, '.factory', 'skills')));

    const projectLegacy = getMigratableLegacySkillsDirs(false, project);
    expect(projectLegacy).not.toContain(resolve(join(project, '.agents', 'skills')));
    expect(projectLegacy).not.toContain(resolve(join(project, '.claude', 'skills')));
    expect(projectLegacy).not.toContain(resolve(join(project, '.forge', 'skills')));
    expect(projectLegacy).not.toContain(resolve(join(project, 'skills')));
    expect(projectLegacy).toContain(resolve(join(project, '.windsurf', 'skills')));
    expect(projectLegacy).toContain(resolve(join(project, '.augment', 'skills')));
    expect(projectLegacy).toContain(resolve(join(project, '.hermes', 'skills')));
  });

  it('cleans up legacy copies and redundant symlinks automatically during remove and update', async () => {
    // 1. Remove cleans redundant symlink + locked legacy copy while preserving unrelated untracked skill
    const canonical = join(project, '.agents', 'skills');
    const canonicalAlpha = writeSkill(canonical, 'alpha', '# v1\n');
    const windsurfSkills = join(project, '.windsurf', 'skills');
    const rooSkills = join(project, '.roo', 'skills');
    mkdirSync(windsurfSkills, { recursive: true });
    const legacyLink = join(windsurfSkills, 'alpha');
    symlinkSync(canonicalAlpha, legacyLink, dirLinkType);
    const legacyCopy = writeSkill(rooSkills, 'alpha', '# v1\n');
    const unrelated = writeSkill(rooSkills, 'keep-me', '# custom\n');
    writeLocalLock(project, {
      alpha: { computedHash: await computeSkillFolderHash(canonicalAlpha) },
    });

    const removed = await removeInstalledSkills(['alpha'], {
      global: false,
      cwd: project,
      targetAgents: ['codex', 'windsurf'],
    });
    expect(removed[0]?.success).toBe(true);
    expect(existsSync(canonicalAlpha)).toBe(false);
    expect(lstatSync(legacyLink, { throwIfNoEntry: false })).toBeUndefined();
    expect(existsSync(legacyCopy)).toBe(false);
    expect(existsSync(join(unrelated, 'SKILL.md'))).toBe(true);

    // 2. Project update cleans redundant symlink and previous-version locked copy, while keeping locally edited legacy copy
    const repo = join(root, 'repo');
    const repoSkill = writeSkill(join(repo, 'skills'), 'beta', '# v1\n');
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
        cwd: repo,
        stdio: 'ignore',
      });
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'v1');
    const v1Hash = await computeSkillFolderHash(repoSkill);

    const canonicalBeta = writeSkill(canonical, 'beta', '# v1\n');
    const betaLink = join(windsurfSkills, 'beta');
    symlinkSync(canonicalBeta, betaLink, dirLinkType);
    const betaOldCopy = writeSkill(rooSkills, 'beta', '# v1\n');
    const betaEditedCopy = writeSkill(
      join(project, '.augment', 'skills'),
      'beta',
      '# local edit\n'
    );
    // Same SKILL.md as v1, plus an extra file excluded from computeSkillFolderHash (`metadata.json`)
    const betaExtraFileCopy = writeSkill(join(project, '.junie', 'skills'), 'beta', '# v1\n');
    writeFileSync(join(betaExtraFileCopy, 'metadata.json'), '{"note":"keep me"}\n');
    writeFileSync(
      join(project, 'skills-lock.json'),
      JSON.stringify({
        version: 2,
        skills: {
          beta: {
            source: 'acme/repo',
            sourceType: 'git',
            sourceUrl: pathToFileURL(repo).href,
            skillPath: 'skills/beta/SKILL.md',
            computedHash: v1Hash,
          },
        },
      })
    );

    // Advance upstream repo to v2
    writeSkill(join(repo, 'skills'), 'beta', '# v2\n');
    git('add', '.');
    git('commit', '-q', '-m', 'v2');

    process.chdir(project);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const updated = await updateProjectSkills({ yes: true, skills: ['beta'] });
    expect(updated.successCount).toBe(1);
    expect(readFileSync(join(canonicalBeta, 'SKILL.md'), 'utf8')).toContain('# v2');
    expect(lstatSync(betaLink, { throwIfNoEntry: false })).toBeUndefined();
    expect(existsSync(betaOldCopy)).toBe(false);
    expect(readFileSync(join(betaEditedCopy, 'SKILL.md'), 'utf8')).toContain('# local edit');
    expect(readFileSync(join(betaExtraFileCopy, 'metadata.json'), 'utf8')).toContain('keep me');

    // Direct helper no-op check
    expect((await cleanupLegacySkillDirs([], { global: false, cwd: project })).applied).toEqual([]);
  });

  it('blocks canonical destination symlink attacks (.agents/skills and .agents -> outside)', async () => {
    for (const symlinkTarget of ['skills-dir', 'agents-dir'] as const) {
      const subProject = join(root, `proj-${symlinkTarget}`);
      const outside = join(root, `outside-${symlinkTarget}`);
      mkdirSync(subProject, { recursive: true });
      mkdirSync(outside, { recursive: true });

      const legacySkill = writeSkill(
        join(subProject, '.windsurf', 'skills'),
        'evil',
        '# payload\n'
      );
      writeLocalLock(subProject, {
        evil: { computedHash: await computeSkillFolderHash(legacySkill) },
      });

      if (symlinkTarget === 'skills-dir') {
        mkdirSync(join(subProject, '.agents'), { recursive: true });
        symlinkSync(outside, join(subProject, '.agents', 'skills'), dirLinkType);
      } else {
        symlinkSync(outside, join(subProject, '.agents'), dirLinkType);
      }

      // 1. Planning fails closed with zero actions
      const plan = await planLegacyMigration({ global: false, cwd: subProject, all: true });
      expect(plan.actions).toEqual([]);
      expect(plan.skipped).toEqual([
        {
          reason: 'unsafe-destination',
          skill: '',
          from: join(subProject, '.agents', 'skills'),
        },
      ]);

      // 2. Direct execution of a crafted plan also fails closed without touching outside or legacy
      const crafted = await executeMigrationPlan({
        scope: 'project',
        boundaryRoot: subProject,
        canonicalDir: join(subProject, '.agents', 'skills'),
        actions: [
          {
            kind: 'move',
            skill: 'evil',
            from: legacySkill,
            to: join(subProject, '.agents', 'skills', 'evil'),
          },
        ],
        skipped: [],
      });
      expect(crafted.applied).toEqual([]);
      expect(crafted.failed).toHaveLength(1);
      expect(existsSync(join(outside, 'evil'))).toBe(false);
      expect(existsSync(join(outside, 'skills', 'evil'))).toBe(false);
      expect(existsSync(join(legacySkill, 'SKILL.md'))).toBe(true);
    }
  });

  it('preserves legacy copies with extra/excluded files, user edits on remove, and duplicates when move fails', async () => {
    const canonical = join(project, '.agents', 'skills');
    const windsurf = join(project, '.windsurf', 'skills');
    const roo = join(project, '.roo', 'skills');
    const augment = join(project, '.augment', 'skills');

    // 1. Canonical and legacy share identical SKILL.md, but legacy has extra dotfile + metadata.json
    const canonicalAlpha = writeSkill(canonical, 'alpha', '# same\n');
    const legacyWithDotfile = writeSkill(windsurf, 'alpha', '# same\n');
    writeFileSync(join(legacyWithDotfile, '.notes'), 'user notes\n');
    const legacyWithMetadata = writeSkill(roo, 'alpha', '# same\n');
    writeFileSync(join(legacyWithMetadata, 'metadata.json'), '{"user":true}\n');
    const legacyEdited = writeSkill(augment, 'alpha', '# user edited\n');
    const legacyExact = writeSkill(join(project, '.junie', 'skills'), 'alpha', '# same\n');

    writeLocalLock(project, {
      alpha: { computedHash: await computeSkillFolderHash(canonicalAlpha) },
    });

    // Migrate: only the exact byte-for-byte duplicate is deduped; all modified/extra-file copies stay as conflicts
    const migratePlan = await planLegacyMigration({ global: false, cwd: project });
    expect(migratePlan.actions).toMatchObject([
      {
        kind: 'remove-duplicate',
        skill: 'alpha',
        from: legacyExact,
        to: canonicalAlpha,
      },
    ]);
    expect(
      migratePlan.skipped
        .filter((s) => s.reason === 'conflict')
        .map((s) => s.from)
        .sort()
    ).toEqual([legacyEdited, legacyWithDotfile, legacyWithMetadata].sort());

    // Remove: removes canonical + exact duplicate, preserves all 3 user-modified/extra-file legacy copies
    const removed = await removeInstalledSkills(['alpha'], {
      global: false,
      cwd: project,
      targetAgents: ['codex', 'windsurf'],
    });
    expect(removed[0]?.success).toBe(true);
    expect(existsSync(canonicalAlpha)).toBe(false);
    expect(existsSync(legacyExact)).toBe(false);
    expect(readFileSync(join(legacyWithDotfile, '.notes'), 'utf8')).toBe('user notes\n');
    expect(readFileSync(join(legacyWithMetadata, 'metadata.json'), 'utf8')).toBe('{"user":true}\n');
    expect(readFileSync(join(legacyEdited, 'SKILL.md'), 'utf8')).toContain('# user edited');

    // 2. If a `move` action fails during executeMigrationPlan, subsequent `remove-duplicate` for that skill is NOT deleted
    const dupSource = writeSkill(roo, 'fail-move', '# v1\n');
    const result = await executeMigrationPlan({
      scope: 'project',
      boundaryRoot: project,
      canonicalDir: canonical,
      actions: [
        {
          kind: 'move',
          skill: 'fail-move',
          from: join(windsurf, 'does-not-exist'),
          to: join(canonical, 'fail-move'),
        },
        {
          kind: 'remove-duplicate',
          skill: 'fail-move',
          from: dupSource,
          to: join(canonical, 'fail-move'),
        },
      ],
      skipped: [],
    });
    expect(result.applied).toEqual([]);
    expect(result.failed).toHaveLength(1);
    expect(result.skipped).toEqual([
      {
        reason: 'conflict',
        skill: 'fail-move',
        from: dupSource,
        to: join(canonical, 'fail-move'),
      },
    ]);
    expect(existsSync(join(dupSource, 'SKILL.md'))).toBe(true);
  });

  it('blocks post-plan legacy parent symlink swaps and post-plan content modifications (TOCTOU)', async () => {
    // 1. Swapping legacy parent dir (`skills/` -> symlink to external dir) between plan and execute
    for (const kind of ['remove-duplicate', 'move', 'unlink-symlink'] as const) {
      const subProject = join(root, `toctou-${kind}`);
      const outside = join(root, `toctou-outside-${kind}`);
      mkdirSync(subProject, { recursive: true });
      mkdirSync(outside, { recursive: true });

      const canonical = join(subProject, '.agents', 'skills');
      const legacyParent = join(subProject, '.windsurf', 'skills');
      mkdirSync(legacyParent, { recursive: true });

      if (kind === 'remove-duplicate') {
        const canonicalSkill = writeSkill(canonical, 'victim', '# same\n');
        writeSkill(legacyParent, 'victim', '# same\n');
        writeLocalLock(subProject, {
          victim: { computedHash: await computeSkillFolderHash(canonicalSkill) },
        });
      } else if (kind === 'move') {
        const legacySkill = writeSkill(legacyParent, 'victim', '# v1\n');
        writeLocalLock(subProject, {
          victim: { computedHash: await computeSkillFolderHash(legacySkill) },
        });
      } else {
        const canonicalSkill = writeSkill(canonical, 'victim', '# v1\n');
        symlinkSync(canonicalSkill, join(legacyParent, 'victim'), dirLinkType);
      }

      const plan = await planLegacyMigration({ global: false, cwd: subProject });
      expect(plan.actions).toHaveLength(1);
      expect(plan.actions[0]?.kind).toBe(kind);

      // Attacker swaps `.windsurf/skills` with a symlink to `outside` containing a same-named victim entry
      rmSync(legacyParent, { recursive: true, force: true });
      const outsideVictim =
        kind === 'unlink-symlink'
          ? (() => {
              const target = writeSkill(join(root, `toctou-target-${kind}`), 'real', '# keep\n');
              const link = join(outside, 'victim');
              symlinkSync(target, link, dirLinkType);
              return link;
            })()
          : writeSkill(outside, 'victim', '# precious outside data\n');
      symlinkSync(outside, legacyParent, dirLinkType);

      const result = await executeMigrationPlan(plan);
      expect(result.applied).toEqual([]);
      expect(result.failed).toHaveLength(1);
      if (kind === 'unlink-symlink') {
        expect(lstatSync(outsideVictim).isSymbolicLink()).toBe(true);
      } else {
        expect(readFileSync(join(outsideVictim, 'SKILL.md'), 'utf8')).toContain(
          'precious outside data'
        );
      }
      if (kind === 'move') {
        expect(existsSync(join(canonical, 'victim'))).toBe(false);
      }
    }

    // 2. Modifying legacy duplicate content in place (same inode) between plan and execute
    const modProject = join(root, 'toctou-modified');
    mkdirSync(modProject, { recursive: true });
    const canonicalSkill = writeSkill(join(modProject, '.agents', 'skills'), 'beta', '# same\n');
    const legacyCopy = writeSkill(join(modProject, '.windsurf', 'skills'), 'beta', '# same\n');
    writeLocalLock(modProject, {
      beta: { computedHash: await computeSkillFolderHash(canonicalSkill) },
    });

    const modPlan = await planLegacyMigration({ global: false, cwd: modProject });
    expect(modPlan.actions).toHaveLength(1);
    expect(modPlan.actions[0]?.kind).toBe('remove-duplicate');

    // User edits the legacy copy after planning (same directory inode)
    writeFileSync(join(legacyCopy, '.notes'), 'do not lose this\n');

    const modResult = await executeMigrationPlan(modPlan);
    expect(modResult.applied).toEqual([]);
    expect(modResult.failed).toHaveLength(1);
    expect(readFileSync(join(legacyCopy, '.notes'), 'utf8')).toBe('do not lose this\n');
  });
});
