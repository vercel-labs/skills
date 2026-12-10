import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import {
  parseUpdateOptions,
  updateProjectSkills,
  updateGlobalSkills,
  runUpdate,
  promptDeletions,
} from '../src/commands/update/update.ts';
import * as add from '../src/commands/add/pipeline.ts';
import * as addTargets from '../src/commands/add/targets.ts';
import * as securityAudit from '../src/security/audit.ts';
import * as git from '../src/sources/git.ts';
import * as skills from '../src/skills/discovery.ts';
import * as blob from '../src/sources/blob.ts';
import * as localLock from '../src/lock/local.ts';
import * as skillLock from '../src/lock/global.ts';
import * as remove from '../src/commands/remove.ts';
import * as installer from '../src/agents/installer.ts';
import * as p from '@clack/prompts';
import { existsSync, readFileSync } from 'fs';
import { stripAnsi } from '../src/utils/test-utils.ts';
import { join, resolve } from 'path';
import { diagnostics } from '../src/diagnostics.ts';
import type { Skill } from '../src/types.ts';

const { filterSkills } = await vi.importActual<typeof import('../src/skills/discovery.ts')>(
  '../src/skills/discovery.ts'
);

/** Audits that flag the named skills, for findFlaggedAudits. */
function flagSkills(...names: string[]) {
  vi.mocked(securityAudit.findFlaggedAudits).mockImplementation(async (sources) => {
    const flagged = sources
      .flatMap((source) => source.skills)
      .filter((s) => names.includes(s.name));
    return new Map(
      flagged.map((skill: Skill) => {
        const url = `https://skills.sh/owner/repo/${skill.name}`;
        const reviewUrl = `${url}/security/snyk`;
        return [
          skill,
          {
            skill,
            source: 'owner/repo',
            slug: skill.name,
            url,
            findings: [
              {
                providerKey: 'snyk' as const,
                provider: 'Snyk',
                shortSummary: 'Snyk: high risk',
                label: 'FAIL · HIGH',
                status: 'fail',
                severity: 'high',
                summary: 'Untrusted shell command execution.',
                categories: ['COMMAND_EXECUTION'],
                reviewUrl,
              },
            ],
            diagnostic: diagnostics.SKILLS_AUDIT_FLAGGED({
              skill: skill.name,
              flagged: ['Snyk: high risk'],
              url,
            }),
          },
        ];
      })
    );
  });
}

// Mock dependencies
vi.mock('../src/sources/git.ts');
vi.mock('../src/skills/discovery.ts');
vi.mock('../src/sources/blob.ts');
vi.mock('../src/lock/local.ts');
vi.mock('../src/lock/global.ts');
vi.mock('../src/commands/remove.ts');
vi.mock('../src/agents/installer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/agents/installer.ts')>()),
  listInstalledSkills: vi.fn(),
}));
vi.mock('@clack/prompts');

// Stub the network and disk seams of the add pipeline; keep its pure helpers real.
vi.mock('../src/commands/add/targets.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/commands/add/targets.ts')>()),
  nonInteractiveTargetAgents: vi.fn(),
}));
vi.mock('../src/commands/add/pipeline.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/commands/add/pipeline.ts')>();
  return {
    ...actual,
    fetchSources: vi.fn(),
    installFetched: vi.fn(),
    installToTargets: vi.fn(),
    releaseSource: vi.fn(),
    recordProjectLock: vi.fn(),
    recordGlobalWellKnownLock: vi.fn(),
  };
});
vi.mock('../src/security/audit.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/security/audit.ts')>()),
  findFlaggedAudits: vi.fn(),
}));

// Mock fs to prevent actual file checks during test
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    existsSync: vi.fn().mockReturnValue(true),
    // Resolve like the real call, so containment checks see native paths on Windows
    realpathSync: vi.fn((path: string) => resolve(path)),
    readFileSync: vi.fn().mockImplementation((path, encoding) => {
      if (typeof path === 'string' && path.endsWith('.skill-lock.json')) {
        return JSON.stringify({
          version: 3,
          skills: {
            'skill-a': {
              source: 'owner/repo',
              skillPath: 'skills/skill-a/SKILL.md',
              sourceType: 'github',
              skillFolderHash: 'abc',
              installedAt: '',
              updatedAt: '',
            },
            'skill-b': {
              source: 'owner/repo',
              skillPath: 'skills/skill-b/SKILL.md',
              sourceType: 'github',
              skillFolderHash: 'def',
              installedAt: '',
              updatedAt: '',
            },
          },
        });
      }
      // Fall back to actual readFileSync for other files (like package.json if needed)
      try {
        return actual.readFileSync(path, encoding);
      } catch {
        return '';
      }
    }),
  };
});

/** Every target accepts every skill unless a test says otherwise. */
function acceptAll(): void {
  vi.mocked(add.installToTargets).mockImplementation(async (_resolved, skills, placement) =>
    skills.flatMap((skill) =>
      placement.targets.map((target) => ({
        skill: skill.name,
        agent: target.agent,
        success: true,
        path: `/installed/${skill.name}`,
        mode: placement.mode,
      }))
    )
  );
  vi.mocked(add.installFetched).mockImplementation(async (_fetched, { skills }) => ({
    installed: skills.map((name) => ({ skill: { name, description: '', path: '' }, hash: 'h' })),
    failed: [],
  }));
}

/** The parsed sources `fetchSources` was asked for, in order. */
function fetchedParsed() {
  return vi.mocked(add.fetchSources).mock.calls.flatMap(([requests]) => requests);
}

/** No folder of `skill-a` is left on disk, so update places it like `add -y`. */
function skillFoldersGone(): void {
  vi.mocked(existsSync).mockImplementation((path) => !String(path).match(/[\\/]skill-a$/));
}

describe('Update Cleanup Unit Tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(skills.filterSkills).mockImplementation(filterSkills);
    vi.mocked(securityAudit.findFlaggedAudits).mockResolvedValue(new Map());
    vi.mocked(existsSync).mockReturnValue(true);
    process.exitCode = undefined;
    process.env.DISABLE_TELEMETRY = '1';
    vi.mocked(addTargets.nonInteractiveTargetAgents).mockResolvedValue(['cursor']);
    vi.mocked(add.fetchSources).mockImplementation(async (requests) =>
      requests.map(({ parsed }) => ({
        parsed,
        resolved: { skills: [], tempDir: null, blobResult: null },
      }))
    );
    acceptAll();
    // Every locked skill is on disk unless a test says otherwise.
    vi.mocked(installer.listInstalledSkills).mockImplementation(async ({ global } = {}) => {
      const lock = global ? await skillLock.readSkillLock() : await localLock.readLocalLock();
      return Object.keys(lock.skills).map((name) => ({
        name,
        description: '',
        path: '',
        canonicalPath: '',
        scope: global ? 'global' : 'project',
        agents: [],
      }));
    });
    // Default mock for isTTY
    Object.defineProperty(process.stdin, 'isTTY', {
      value: true,
      configurable: true,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('updateProjectSkills', () => {
    it('keeps global deleted skills when --prune cannot verify installed contents', async () => {
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await promptDeletions('owner/repo', ['skill-a'], true, { prune: true, yes: true });
      expect(remove.removeCommand).not.toHaveBeenCalled();
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('global lock'));
      warning.mockRestore();
    });

    it('should prompt to remove deleted skill on update', async () => {
      // Mock local lock with 2 skills from same source
      vi.mocked(localLock.readLocalLock).mockResolvedValue({
        version: 2,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            skillPath: 'skills/skill-a/SKILL.md',
            sourceType: 'github',
            computedHash: 'abc',
          },
          'skill-b': {
            source: 'owner/repo',
            skillPath: 'skills/skill-b/SKILL.md',
            sourceType: 'github',
            computedHash: 'def',
          },
        },
      });

      // Mock git clone
      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');

      // Mock discoverSkills to return only skill-a
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        { name: 'skill-a', path: '/tmp/repo/skills/skill-a', description: 'A', rawContent: '' },
      ]);

      // Mock confirm to say yes
      vi.mocked(p.confirm).mockResolvedValue(true);

      // Run update
      await updateProjectSkills();

      // Verify prompt was shown
      expect(p.confirm).toHaveBeenCalled();

      // Verify removeCommand was called for skill-b
      expect(remove.removeCommand).toHaveBeenCalledWith(
        ['skill-b'],
        expect.objectContaining({ yes: true, global: false })
      );
    });

    it('should skip deletion in non-interactive mode', async () => {
      vi.mocked(localLock.readLocalLock).mockResolvedValue({
        version: 2,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            skillPath: 'skills/skill-a/SKILL.md',
            sourceType: 'github',
            computedHash: 'abc',
          },
          'skill-b': {
            source: 'owner/repo',
            skillPath: 'skills/skill-b/SKILL.md',
            sourceType: 'github',
            computedHash: 'def',
          },
        },
      });

      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        { name: 'skill-a', path: '/tmp/repo/skills/skill-a', description: 'A', rawContent: '' },
      ]);

      // Run update with yes: true (non-interactive)
      await updateProjectSkills({ yes: true });

      // Verify prompt was NOT shown
      expect(p.confirm).not.toHaveBeenCalled();

      // Verify removeCommand was NOT called
      expect(remove.removeCommand).not.toHaveBeenCalled();
    });

    it('should skip deletion when isTTY is false', async () => {
      Object.defineProperty(process.stdin, 'isTTY', {
        value: false,
        configurable: true,
      });

      vi.mocked(localLock.readLocalLock).mockResolvedValue({
        version: 2,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            skillPath: 'skills/skill-a/SKILL.md',
            sourceType: 'github',
            computedHash: 'abc',
          },
          'skill-b': {
            source: 'owner/repo',
            skillPath: 'skills/skill-b/SKILL.md',
            sourceType: 'github',
            computedHash: 'def',
          },
        },
      });

      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        { name: 'skill-a', path: '/tmp/repo/skills/skill-a', description: 'A', rawContent: '' },
      ]);

      await updateProjectSkills();

      expect(p.confirm).not.toHaveBeenCalled();
      expect(remove.removeCommand).not.toHaveBeenCalled();
    });

    it('uses full-depth discovery for project deletion checks', async () => {
      vi.mocked(localLock.readLocalLock).mockResolvedValue({
        version: 2,
        skills: {
          'help-me-read': {
            source: 'owner/repo',
            sourceType: 'github',
            skillPath: 'plugins/help-me-read/skills/help-me-read/SKILL.md',
            computedHash: 'old-hash',
          },
        },
      });
      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockImplementation(async (_path, _subpath, options) =>
        options?.fullDepth
          ? [
              {
                name: 'help-me-read',
                path: '/tmp/repo/plugins/help-me-read/skills/help-me-read',
                description: 'Deep skill',
                rawContent: '',
              },
            ]
          : []
      );

      await updateProjectSkills();

      expect(skills.discoverSkills).toHaveBeenCalledWith('/tmp/repo', undefined, {
        fullDepth: true,
        includeDuplicateNames: true,
        knownSkillDirs: ['plugins/help-me-read/skills/help-me-read'],
      });
      expect(p.confirm).not.toHaveBeenCalled();
      expect(remove.removeCommand).not.toHaveBeenCalled();
    });

    it('updates a relocated project skill from its canonical path', async () => {
      vi.mocked(localLock.readLocalLock).mockResolvedValue({
        version: 2,
        skills: {
          'swiftui-expert-skill': {
            source: 'owner/repo',
            sourceType: 'github',
            skillPath: 'swiftui-expert-skill/SKILL.md',
            computedHash: 'same-hash',
          },
        },
      });
      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        {
          name: 'swiftui-expert-skill',
          path: '/tmp/repo/skills/swiftui-expert-skill',
          description: 'SwiftUI guidance',
          rawContent: '',
        },
      ]);
      // Content is unchanged; the relocation alone must trigger the reinstall.
      vi.mocked(localLock.computeSkillFolderHash).mockResolvedValue('same-hash');

      await updateProjectSkills({ yes: true });

      expect(p.confirm).not.toHaveBeenCalled();
      expect(remove.removeCommand).not.toHaveBeenCalled();
      expect(add.installToTargets).toHaveBeenCalledWith(
        expect.objectContaining({ tempDir: '/tmp/repo' }),
        [expect.objectContaining({ path: '/tmp/repo/skills/swiftui-expert-skill' })],
        expect.anything()
      );
      expect(localLock.addSkillToLocalLock).toHaveBeenCalledWith(
        'swiftui-expert-skill',
        expect.objectContaining({
          skillPath: 'skills/swiftui-expert-skill/SKILL.md',
          computedHash: 'same-hash',
        })
      );
    });

    it('does not reinstall a project skill whose content hash is unchanged', async () => {
      vi.mocked(localLock.readLocalLock).mockResolvedValue({
        version: 2,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            sourceType: 'github',
            skillPath: 'skills/skill-a/SKILL.md',
            computedHash: 'same-hash',
          },
        },
      });
      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        { name: 'skill-a', path: '/tmp/repo/skills/skill-a', description: 'A', rawContent: '' },
      ]);
      vi.mocked(localLock.computeSkillFolderHash).mockResolvedValue('same-hash');
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      const result = await updateProjectSkills({ yes: true });

      expect(localLock.computeSkillFolderHash).toHaveBeenCalledWith('/tmp/repo/skills/skill-a');
      expect(add.installToTargets).not.toHaveBeenCalled();
      expect(result).toEqual({ successCount: 0, failCount: 0, foundCount: 1 });
      expect(logSpy.mock.calls.flat().join('\n')).toContain('All project skills are up to date');
      logSpy.mockRestore();
    });

    it('reinstalls only the project skills whose content hash changed', async () => {
      vi.mocked(localLock.readLocalLock).mockResolvedValue({
        version: 2,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            sourceType: 'github',
            skillPath: 'skills/skill-a/SKILL.md',
            computedHash: 'hash-a',
          },
          'skill-b': {
            source: 'owner/repo',
            sourceType: 'github',
            skillPath: 'skills/skill-b/SKILL.md',
            computedHash: 'hash-b-old',
          },
        },
      });
      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        { name: 'skill-a', path: '/tmp/repo/skills/skill-a', description: 'A', rawContent: '' },
        { name: 'skill-b', path: '/tmp/repo/skills/skill-b', description: 'B', rawContent: '' },
      ]);
      vi.mocked(localLock.computeSkillFolderHash).mockImplementation(async (dir) =>
        dir.endsWith('skill-a') ? 'hash-a' : 'hash-b-new'
      );

      const result = await updateProjectSkills({ yes: true });

      expect(add.installToTargets).toHaveBeenCalledTimes(1);
      expect(add.installToTargets).toHaveBeenCalledWith(
        expect.anything(),
        [expect.objectContaining({ name: 'skill-b' })],
        expect.anything()
      );
      expect(localLock.addSkillToLocalLock).toHaveBeenCalledWith(
        'skill-b',
        expect.objectContaining({ computedHash: 'hash-b-new' })
      );
      expect(result.successCount).toBe(1);
      // Only the changed skill is checked against the security audits, before it is installed
      expect(securityAudit.findFlaggedAudits).toHaveBeenCalledWith([
        {
          parsed: expect.objectContaining({
            type: 'github',
            url: 'https://github.com/owner/repo.git',
          }),
          skills: [expect.objectContaining({ name: 'skill-b' })],
        },
      ]);
      expect(vi.mocked(securityAudit.findFlaggedAudits).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(add.installToTargets).mock.invocationCallOrder[0]!
      );
    });

    describe('when the security audits flag an update', () => {
      beforeEach(() => {
        vi.mocked(localLock.readLocalLock).mockResolvedValue({
          version: 2,
          skills: {
            'skill-b': {
              source: 'owner/repo',
              sourceType: 'github',
              skillPath: 'skills/skill-b/SKILL.md',
              computedHash: 'hash-b-old',
            },
          },
        });
        vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
        vi.mocked(skills.discoverSkills).mockResolvedValue([
          { name: 'skill-b', path: '/tmp/repo/skills/skill-b', description: 'B', rawContent: '' },
        ]);
        vi.mocked(localLock.computeSkillFolderHash).mockResolvedValue('hash-b-new');
        flagSkills('skill-b');
      });

      it('shows the findings and skips the update when the user declines', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.mocked(p.confirm).mockResolvedValue(false);

        const result = await updateProjectSkills();

        const warnText = stripAnsi(warn.mock.calls.flat().join('\n'));
        expect(warnText).toContain('SKILLS_AUDIT_FLAGGED');
        expect(warnText).toContain('Untrusted shell command execution.');
        expect(warnText).toContain('https://skills.sh/owner/repo/skill-b/security/snyk');
        expect(p.confirm).toHaveBeenCalledWith(
          expect.objectContaining({
            message: 'Install the update for skill-b anyway?',
            initialValue: false,
          })
        );
        expect(add.installToTargets).not.toHaveBeenCalled();
        expect(localLock.addSkillToLocalLock).not.toHaveBeenCalled();
        expect(result).toMatchObject({ successCount: 0, failCount: 0 });
      });

      it('installs the update when the user agrees', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.mocked(p.confirm).mockResolvedValue(true);

        const result = await updateProjectSkills();

        expect(add.installToTargets).toHaveBeenCalledWith(
          expect.anything(),
          [expect.objectContaining({ name: 'skill-b' })],
          expect.anything()
        );
        expect(result.successCount).toBe(1);
      });

      it('installs the update with a warning and no prompt under --yes', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        const result = await updateProjectSkills({ yes: true });

        expect(p.confirm).not.toHaveBeenCalled();
        expect(warn.mock.calls.flat().join(' ')).toContain('SKILLS_AUDIT_FLAGGED');
        expect(add.installToTargets).toHaveBeenCalledTimes(1);
        expect(result.successCount).toBe(1);
      });

      it('installs the update with a warning and no prompt without a terminal', async () => {
        Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        const result = await updateProjectSkills();

        expect(p.confirm).not.toHaveBeenCalled();
        expect(warn.mock.calls.flat().join(' ')).toContain('SKILLS_AUDIT_FLAGGED');
        expect(add.installToTargets).toHaveBeenCalledTimes(1);
        expect(result.successCount).toBe(1);
      });

      it('skips security audit checks under --bypass-audit', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        const result = await updateProjectSkills({ bypassAudit: true });

        expect(securityAudit.findFlaggedAudits).not.toHaveBeenCalled();
        expect(p.confirm).not.toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalled();
        expect(add.installToTargets).toHaveBeenCalledTimes(1);
        expect(result.successCount).toBe(1);
      });
    });

    it('skips an ambiguous relocated project skill without deleting it', async () => {
      vi.mocked(localLock.readLocalLock).mockResolvedValue({
        version: 2,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            sourceType: 'github',
            skillPath: 'old/skill-a/SKILL.md',
            computedHash: 'old-hash',
          },
        },
      });
      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        {
          name: 'skill-a',
          path: '/tmp/repo/skills/skill-a',
          description: 'First',
          rawContent: '',
        },
        {
          name: 'skill-a',
          path: '/tmp/repo/plugins/example/skill-a',
          description: 'Second',
          rawContent: '',
        },
      ]);

      await updateProjectSkills({ yes: true });

      expect(p.confirm).not.toHaveBeenCalled();
      expect(remove.removeCommand).not.toHaveBeenCalled();
      expect(add.installToTargets).not.toHaveBeenCalled();
    });

    it('updates a GitHub skill from its locked path when a same-name mirror exists', async () => {
      vi.mocked(localLock.readLocalLock).mockResolvedValue({
        version: 2,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            sourceType: 'github',
            skillPath: 'skills/skill-a/SKILL.md',
            computedHash: 'old-hash',
          },
        },
      });
      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        {
          name: 'skill-a',
          path: '/tmp/repo/skills/skill-a',
          description: 'Locked location',
          rawContent: '',
        },
        {
          name: 'skill-a',
          path: '/tmp/repo/.openclaw/skills/skill-a',
          description: 'Mirror',
          rawContent: '',
        },
      ]);

      await updateProjectSkills({ yes: true });

      expect(add.installToTargets).toHaveBeenCalledTimes(1);
      expect(add.installToTargets).toHaveBeenCalledWith(
        expect.anything(),
        [expect.objectContaining({ path: '/tmp/repo/skills/skill-a' })],
        expect.anything()
      );
    });

    it('updates a generic Git skill from its locked path when a same-name mirror exists', async () => {
      vi.mocked(localLock.readLocalLock).mockResolvedValue({
        version: 2,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            sourceUrl: 'git@example.com:owner/repo.git',
            sourceType: 'git',
            skillPath: 'skills/skill-a/SKILL.md',
            computedHash: 'old-hash',
          },
        },
      });
      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        {
          name: 'skill-a',
          path: '/tmp/repo/skills/skill-a',
          description: 'Locked location',
          rawContent: '',
        },
        {
          name: 'skill-a',
          path: '/tmp/repo/plugins/example/skill-a',
          description: 'Conflicting location',
          rawContent: '',
        },
      ]);

      await updateProjectSkills({ yes: true });

      expect(p.confirm).not.toHaveBeenCalled();
      expect(remove.removeCommand).not.toHaveBeenCalled();
      expect(add.installToTargets).toHaveBeenCalledTimes(1);
      expect(add.installToTargets).toHaveBeenCalledWith(
        expect.anything(),
        [expect.objectContaining({ path: '/tmp/repo/skills/skill-a' })],
        expect.anything()
      );
    });

    it('does not reinstall project skills when source discovery fails', async () => {
      vi.mocked(localLock.readLocalLock).mockResolvedValue({
        version: 2,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            sourceUrl: 'git@example.com:owner/repo.git',
            sourceType: 'git',
            skillPath: 'skills/skill-a/SKILL.md',
            computedHash: 'old-hash',
          },
        },
      });
      vi.mocked(git.cloneRepo).mockRejectedValue(new Error('clone failed'));

      const result = await updateProjectSkills({ yes: true });

      expect(result.failCount).toBe(1);
      expect(add.installToTargets).not.toHaveBeenCalled();
    });

    it('uses sourceUrl for self-hosted GitLab project updates', async () => {
      vi.mocked(localLock.readLocalLock).mockResolvedValue({
        version: 2,
        skills: {
          'skill-a': {
            source: 'acme/skills',
            sourceUrl: 'https://gitlab.example.com/acme/skills.git',
            skillPath: 'plugins/example/skills/skill-a/SKILL.md',
            sourceType: 'git',
            computedHash: 'abc',
          },
        },
      });

      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        {
          name: 'skill-a',
          path: '/tmp/repo/plugins/example/skills/skill-a',
          description: 'Deep skill',
          rawContent: '',
        },
      ]);

      await updateProjectSkills({ yes: true });

      expect(git.cloneRepo).toHaveBeenCalledWith(
        'https://gitlab.example.com/acme/skills.git',
        undefined
      );
      expect(add.installToTargets).toHaveBeenCalledWith(
        expect.objectContaining({ tempDir: '/tmp/repo' }),
        [expect.objectContaining({ path: '/tmp/repo/plugins/example/skills/skill-a' })],
        expect.anything()
      );
    });

    it('normalizes GitHub shorthand for deletion checks and keeps updates path-targeted', async () => {
      vi.mocked(localLock.readLocalLock).mockResolvedValue({
        version: 2,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            sourceType: 'github',
            skillPath: 'plugins/example/skills/skill-a/SKILL.md',
            computedHash: 'abc',
          },
        },
      });
      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        {
          name: 'skill-a',
          path: '/tmp/repo/plugins/example/skills/skill-a',
          description: 'Deep skill',
          rawContent: '',
        },
      ]);

      await updateProjectSkills({ yes: true });

      expect(git.cloneRepo).toHaveBeenCalledWith('https://github.com/owner/repo.git', undefined);
      expect(add.installToTargets).toHaveBeenCalledWith(
        expect.anything(),
        [expect.objectContaining({ path: '/tmp/repo/plugins/example/skills/skill-a' })],
        expect.anything()
      );
    });

    it('reinstalls into the Eve subagents recorded at install time', async () => {
      skillFoldersGone();
      vi.mocked(localLock.readLocalLock).mockResolvedValue({
        version: 2,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            sourceType: 'github',
            skillPath: 'skills/skill-a/SKILL.md',
            computedHash: 'old-hash',
            subagents: ['', 'research'],
          },
        },
      });
      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        { name: 'skill-a', path: '/tmp/repo/skills/skill-a', description: 'A', rawContent: '' },
      ]);
      vi.mocked(localLock.computeSkillFolderHash).mockResolvedValue('new-hash');

      await updateProjectSkills({ yes: true });

      expect(add.installToTargets).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          global: false,
          targets: [
            { agent: 'cursor' },
            { agent: 'eve', subagent: undefined },
            { agent: 'eve', subagent: 'research' },
          ],
        })
      );
      expect(localLock.addSkillToLocalLock).toHaveBeenCalledWith(
        'skill-a',
        expect.objectContaining({ subagents: ['', 'research'], computedHash: 'new-hash' })
      );
    });

    it('counts a skill no target accepted as failed and prints why', async () => {
      vi.mocked(localLock.readLocalLock).mockResolvedValue({
        version: 2,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            sourceType: 'github',
            skillPath: 'skills/skill-a/SKILL.md',
            computedHash: 'old-hash',
          },
        },
      });
      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        { name: 'skill-a', path: '/tmp/repo/skills/skill-a', description: 'A', rawContent: '' },
      ]);
      vi.mocked(add.installToTargets).mockResolvedValue([
        {
          skill: 'skill-a',
          agent: 'cursor',
          success: false,
          path: '',
          mode: 'copy',
          error: 'EACCES',
        },
      ]);
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      const result = await updateProjectSkills({ yes: true });

      expect(result.failCount).toBe(1);
      expect(localLock.addSkillToLocalLock).not.toHaveBeenCalled();
      expect(logSpy.mock.calls.flat().join('\n')).toContain('cursor: EACCES');
      logSpy.mockRestore();
    });

    it('compares root blob installs using only the installed skill file', async () => {
      vi.mocked(localLock.readLocalLock).mockResolvedValue({
        version: 2,
        skills: {
          'root-skill': {
            source: 'owner/repo',
            sourceType: 'github',
            skillPath: 'SKILL.md',
            computedHash: 'same-hash',
            computedHashScope: 'skill-file',
          },
        },
      });
      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        { name: 'root-skill', path: '/tmp/repo', description: 'Root', rawContent: '' },
      ]);
      vi.mocked(localLock.computeSkillFileHash).mockResolvedValue('same-hash');

      const result = await updateProjectSkills({ yes: true });

      expect(localLock.computeSkillFileHash).toHaveBeenCalledWith('/tmp/repo', 'SKILL.md');
      expect(localLock.computeSkillFolderHash).not.toHaveBeenCalled();
      expect(add.installToTargets).not.toHaveBeenCalled();
      expect(result).toEqual({ successCount: 0, failCount: 0, foundCount: 1 });
    });

    it('records a folder hash without a scope after reinstalling a root blob skill', async () => {
      vi.mocked(localLock.readLocalLock).mockResolvedValue({
        version: 2,
        skills: {
          'root-skill': {
            source: 'owner/repo',
            sourceType: 'github',
            skillPath: 'SKILL.md',
            computedHash: 'old-file-hash',
            computedHashScope: 'skill-file',
          },
        },
      });
      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        { name: 'root-skill', path: '/tmp/repo', description: 'Root', rawContent: '' },
      ]);
      vi.mocked(localLock.computeSkillFileHash).mockResolvedValue('new-file-hash');
      vi.mocked(localLock.computeSkillFolderHash).mockResolvedValue('folder-hash');

      const result = await updateProjectSkills({ yes: true });

      expect(add.installToTargets).toHaveBeenCalledTimes(1);
      const [name, entry] = vi.mocked(localLock.addSkillToLocalLock).mock.calls[0]!;
      expect(name).toBe('root-skill');
      expect(entry.computedHash).toBe('folder-hash');
      expect(entry).not.toHaveProperty('computedHashScope');
      expect(result.successCount).toBe(1);
    });

    it('pins public GitHub project updates to github.com when GH_HOST points elsewhere', async () => {
      vi.stubEnv('GH_HOST', 'github.example.com');
      vi.mocked(localLock.readLocalLock).mockResolvedValue({
        version: 2,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            skillPath: 'skills/skill-a/SKILL.md',
            sourceType: 'github',
            computedHash: 'abc',
          },
        },
      });

      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        { name: 'skill-a', path: '/tmp/repo/skills/skill-a', description: 'A', rawContent: '' },
      ]);

      await updateProjectSkills({ yes: true });

      expect(git.cloneRepo).toHaveBeenCalledWith('https://github.com/owner/repo.git', undefined);
      expect(add.installToTargets).toHaveBeenCalledTimes(1);
    });

    it('does not reinterpret generic git shorthands as GitHub during project update', async () => {
      vi.mocked(localLock.readLocalLock).mockResolvedValue({
        version: 2,
        skills: {
          'skill-a': {
            source: 'acme/skills',
            skillPath: 'skills/skill-a/SKILL.md',
            sourceType: 'git',
            computedHash: 'abc',
          },
        },
      });

      const result = await updateProjectSkills({ yes: true });

      expect(result.failCount).toBe(1);
      expect(git.cloneRepo).not.toHaveBeenCalled();
      expect(add.installToTargets).not.toHaveBeenCalled();
    });
  });

  describe('updateGlobalSkills', () => {
    it('should prompt to remove deleted skill on global update', async () => {
      // Mock readSkillLock
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            skillPath: 'skills/skill-a/SKILL.md',
            sourceType: 'github',
            skillFolderHash: 'abc',
            installedAt: '',
            updatedAt: '',
          },
          'skill-b': {
            source: 'owner/repo',
            skillPath: 'skills/skill-b/SKILL.md',
            sourceType: 'github',
            skillFolderHash: 'def',
            installedAt: '',
            updatedAt: '',
          },
        },
      });

      vi.mocked(blob.fetchRepoTree).mockResolvedValue({
        sha: 'rootsha',
        branch: 'main',
        tree: [
          { path: 'skills/skill-a/SKILL.md', type: 'blob', sha: 'sha1' },
          { path: 'skills/skill-a', type: 'tree', sha: 'abc' },
        ],
      });
      vi.mocked(blob.findSkillMdPaths).mockReturnValue(['skills/skill-a/SKILL.md']);
      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        { name: 'skill-a', path: '/tmp/repo/skills/skill-a', description: 'A', rawContent: '' },
      ]);

      vi.mocked(p.confirm).mockResolvedValue(true);

      await updateGlobalSkills();

      expect(p.confirm).toHaveBeenCalled();
      expect(remove.removeCommand).toHaveBeenCalledWith(
        ['skill-b'],
        expect.objectContaining({ yes: true, global: true })
      );
    });

    it('updates an exact-path global GitHub skill when fallback discovery finds a mirror', async () => {
      const oldHash = 'a'.repeat(40);
      const newHash = 'b'.repeat(40);
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            sourceType: 'github',
            sourceUrl: 'https://github.com/owner/repo',
            skillPath: 'skills/skill-a/SKILL.md',
            skillFolderHash: oldHash,
            installedAt: '',
            updatedAt: '',
          },
        },
      });
      vi.mocked(blob.fetchRepoTree).mockResolvedValue(null);
      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        {
          name: 'skill-a',
          path: '/tmp/repo/skills/skill-a',
          description: 'Locked location',
          rawContent: '',
        },
        {
          name: 'skill-a',
          path: '/tmp/repo/.openclaw/skills/skill-a',
          description: 'Mirror',
          rawContent: '',
        },
      ]);
      vi.mocked(git.getGitTreeHash).mockResolvedValue(newHash);

      await updateGlobalSkills({ yes: true });

      expect(git.getGitTreeHash).toHaveBeenCalledWith('/tmp/repo', 'skills/skill-a/SKILL.md');
      expect(fetchedParsed()).toEqual([
        expect.objectContaining({
          parsed: expect.objectContaining({ subpath: 'skills/skill-a' }),
          skills: ['skill-a'],
        }),
      ]);
      expect(skillLock.addSkillToLock).toHaveBeenCalledWith(
        'skill-a',
        expect.objectContaining({ skillFolderHash: newHash })
      );
    });

    it('reinstalls a relocated global skill even when its content hash is unchanged', async () => {
      const treeHash = 'a'.repeat(40);
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          'swiftui-expert-skill': {
            source: 'owner/repo',
            sourceType: 'github',
            skillPath: 'swiftui-expert-skill/SKILL.md',
            skillFolderHash: treeHash,
            installedAt: '',
            updatedAt: '',
          },
        },
      });
      vi.mocked(blob.fetchRepoTree).mockResolvedValue({
        sha: 'rootsha',
        branch: 'main',
        tree: [
          {
            path: 'skills/swiftui-expert-skill/SKILL.md',
            type: 'blob',
            sha: 'blobsha',
          },
          {
            path: 'skills/swiftui-expert-skill',
            type: 'tree',
            sha: treeHash,
          },
        ],
      });
      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        {
          name: 'swiftui-expert-skill',
          path: '/tmp/repo/skills/swiftui-expert-skill',
          description: 'SwiftUI guidance',
          rawContent: '',
        },
      ]);
      vi.mocked(git.getGitTreeHash).mockResolvedValue(treeHash);

      await updateGlobalSkills({ yes: true });

      expect(p.confirm).not.toHaveBeenCalled();
      expect(remove.removeCommand).not.toHaveBeenCalled();
      expect(git.getGitTreeHash).toHaveBeenCalledWith(
        '/tmp/repo',
        'skills/swiftui-expert-skill/SKILL.md'
      );
      expect(fetchedParsed()).toEqual([
        expect.objectContaining({
          parsed: expect.objectContaining({ subpath: 'skills/swiftui-expert-skill' }),
        }),
      ]);
      expect(skillLock.addSkillToLock).toHaveBeenCalledWith(
        'swiftui-expert-skill',
        expect.objectContaining({ skillPath: 'skills/swiftui-expert-skill/SKILL.md' })
      );
    });

    it('does not report a locked plugin skill as deleted when it exists in the GitHub tree', async () => {
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          'help-me-read': {
            source: 'owner/repo',
            sourceUrl: 'https://github.com/owner/repo.git',
            sourceType: 'github',
            skillPath: 'plugins/help-me-read/skills/help-me-read/SKILL.md',
            skillFolderHash: 'deep-tree-sha',
            installedAt: '',
            updatedAt: '',
          },
        },
      });
      vi.mocked(blob.fetchRepoTree).mockResolvedValue({
        sha: 'rootsha',
        branch: 'main',
        tree: [
          { path: '.claude/skills/shallow/SKILL.md', type: 'blob', sha: 'shallow-blob' },
          {
            path: 'plugins/help-me-read/skills/help-me-read/SKILL.md',
            type: 'blob',
            sha: 'deep-blob',
          },
          {
            path: 'plugins/help-me-read/skills/help-me-read',
            type: 'tree',
            sha: 'deep-tree-sha',
          },
        ],
      });
      vi.mocked(blob.findSkillMdPaths).mockReturnValue(['.claude/skills/shallow/SKILL.md']);
      vi.mocked(p.confirm).mockResolvedValue(false);

      await updateGlobalSkills();

      expect(p.confirm).not.toHaveBeenCalled();
      expect(remove.removeCommand).not.toHaveBeenCalled();
    });

    it('does not delete a skill from the same repo pinned to a different ref', async () => {
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            ref: 'v1',
            skillPath: 'skills/skill-a/SKILL.md',
            sourceType: 'github',
            skillFolderHash: 'abc',
            installedAt: '',
            updatedAt: '',
          },
          'skill-b': {
            source: 'owner/repo',
            ref: 'v2',
            skillPath: 'skills/skill-b/SKILL.md',
            sourceType: 'github',
            skillFolderHash: 'def',
            installedAt: '',
            updatedAt: '',
          },
        },
      });

      // Each ref exposes only its own skill.
      vi.mocked(blob.fetchRepoTree).mockImplementation(async (_source, ref) => {
        const isV2 = ref === 'v2';
        const dir = isV2 ? 'skills/skill-b' : 'skills/skill-a';
        return {
          sha: 'rootsha',
          branch: 'main',
          tree: [
            { path: `${dir}/SKILL.md`, type: 'blob', sha: 'blobsha' },
            { path: dir, type: 'tree', sha: isV2 ? 'def' : 'abc' },
          ],
        };
      });
      vi.mocked(p.confirm).mockResolvedValue(true);

      await updateGlobalSkills();

      // Before the fix, skill-b was grouped with skill-a by source alone and
      // checked against v1's tree, then reported deleted upstream and removed.
      expect(p.confirm).not.toHaveBeenCalled();
      expect(remove.removeCommand).not.toHaveBeenCalled();
    });

    it('checks a private GitHub update by cloning when authenticated API access is unavailable', async () => {
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          'skill-a': {
            source: 'owner/private-repo',
            sourceUrl: 'https://github.com/owner/private-repo.git',
            sourceType: 'github',
            skillPath: 'skills/skill-a/SKILL.md',
            skillFolderHash: 'old-content-hash',
            installedAt: '',
            updatedAt: '',
          },
        },
      });
      vi.mocked(blob.fetchRepoTree).mockResolvedValue(null);
      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/private-repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        {
          name: 'skill-a',
          path: '/tmp/private-repo/skills/skill-a',
          description: 'Private skill',
          rawContent: '',
        },
      ]);
      vi.mocked(localLock.computeSkillFolderHash).mockResolvedValue('new-content-hash');

      await updateGlobalSkills({ yes: true });

      expect(git.cloneRepo).toHaveBeenCalledWith(
        'https://github.com/owner/private-repo.git',
        undefined
      );
      expect(localLock.computeSkillFolderHash).toHaveBeenCalledWith(
        join('/tmp/private-repo', 'skills/skill-a')
      );
      expect(add.installFetched).toHaveBeenCalledTimes(1);
      expect(skillLock.addSkillToLock).toHaveBeenCalledWith(
        'skill-a',
        expect.objectContaining({ skillFolderHash: 'new-content-hash' })
      );
    });

    it.each([
      ['does not report an unchanged Git tree SHA as updated after an API fallback', true, 0],
      ['reinstalls an unchanged missing skill after an API fallback', false, 1],
    ])('%s', async (_title, onDisk, installs) => {
      const treeHash = 'a'.repeat(40);
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          'skill-a': {
            source: 'owner/private-repo',
            sourceUrl: 'git@github.com:owner/private-repo.git',
            sourceType: 'github',
            skillPath: 'skills/skill-a/SKILL.md',
            skillFolderHash: treeHash,
            installedAt: '',
            updatedAt: '',
          },
        },
      });
      vi.mocked(blob.fetchRepoTree).mockResolvedValue(null);
      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/private-repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        {
          name: 'skill-a',
          path: '/tmp/private-repo/skills/skill-a',
          description: 'Private skill',
          rawContent: '',
        },
      ]);
      vi.mocked(git.getGitTreeHash).mockResolvedValue(treeHash);
      vi.mocked(localLock.computeSkillFolderHash).mockResolvedValue('b'.repeat(64));
      if (!onDisk) vi.mocked(installer.listInstalledSkills).mockResolvedValue([]);

      await updateGlobalSkills({ yes: true });

      expect(git.getGitTreeHash).toHaveBeenCalledWith(
        '/tmp/private-repo',
        'skills/skill-a/SKILL.md'
      );
      expect(add.installFetched).toHaveBeenCalledTimes(installs);
    });

    it('uses full-depth discovery for non-GitHub global deletion checks', async () => {
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          'deep-skill': {
            source: 'git@gitea.example.com:owner/repo.git',
            sourceUrl: 'git@gitea.example.com:owner/repo.git',
            sourceType: 'git',
            skillPath: 'plugins/example/skills/deep-skill/SKILL.md',
            skillFolderHash: 'same-hash',
            installedAt: '',
            updatedAt: '',
          },
        },
      });
      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockImplementation(async (_path, _subpath, options) =>
        options?.fullDepth
          ? [
              {
                name: 'deep-skill',
                path: '/tmp/repo/plugins/example/skills/deep-skill',
                description: 'Deep skill',
                rawContent: '',
              },
            ]
          : []
      );
      vi.mocked(localLock.computeSkillFolderHash).mockResolvedValue('same-hash');

      await updateGlobalSkills();

      expect(skills.discoverSkills).toHaveBeenCalledWith('/tmp/repo', undefined, {
        fullDepth: true,
        includeDuplicateNames: true,
        knownSkillDirs: ['plugins/example/skills/deep-skill'],
      });
      expect(p.confirm).not.toHaveBeenCalled();
      expect(remove.removeCommand).not.toHaveBeenCalled();
    });

    it('should check global non-GitHub git sources by cloning', async () => {
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          'skill-a': {
            source: 'ssh://git@github.com/owner/repo',
            sourceUrl: 'ssh://git@github.com/owner/repo',
            skillPath: 'plugins/example/skills/skill-a/SKILL.md',
            sourceType: 'git',
            skillFolderHash: 'old-hash',
            installedAt: '',
            updatedAt: '',
          },
        },
      });

      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        {
          name: 'skill-a',
          path: '/tmp/repo/plugins/example/skills/skill-a',
          description: 'Deep skill',
          rawContent: '',
        },
      ]);
      vi.mocked(localLock.computeSkillFolderHash).mockResolvedValue('new-hash');

      await updateGlobalSkills({ yes: true });

      expect(git.cloneRepo).toHaveBeenCalledWith('ssh://git@github.com/owner/repo', undefined);
      expect(localLock.computeSkillFolderHash).toHaveBeenCalledWith(
        join('/tmp/repo', 'plugins/example/skills/skill-a')
      );
      // An SSH URL cannot carry a subpath, so the whole repo is fetched and
      // the locked folder applied after cloning.
      expect(fetchedParsed()).toEqual([
        expect.objectContaining({ skills: ['skill-a'], fullDepth: true }),
      ]);
      expect(fetchedParsed()[0]!.parsed.subpath).toBe('plugins/example/skills/skill-a');
    });

    it('updates a global generic Git skill from its locked path when a same-name mirror exists', async () => {
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          'skill-a': {
            source: 'https://git.example.com/owner/repo.git',
            sourceUrl: 'https://git.example.com/owner/repo.git',
            skillPath: 'skills/skill-a/SKILL.md',
            sourceType: 'git',
            skillFolderHash: 'old-hash',
            installedAt: '',
            updatedAt: '',
          },
        },
      });

      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        {
          name: 'skill-a',
          path: '/tmp/repo/skills/skill-a',
          description: 'Locked location',
          rawContent: '',
        },
        {
          name: 'skill-a',
          path: '/tmp/repo/.claude/skills/skill-a',
          description: 'Mirror',
          rawContent: '',
        },
      ]);
      vi.mocked(localLock.computeSkillFolderHash).mockResolvedValue('new-hash');

      await updateGlobalSkills({ yes: true });

      expect(localLock.computeSkillFolderHash).toHaveBeenCalledWith(
        join('/tmp/repo', 'skills/skill-a')
      );
      expect(fetchedParsed()).toHaveLength(1);
      expect(fetchedParsed()[0]!.parsed.subpath).toBe('skills/skill-a');
      expect(add.installFetched).toHaveBeenCalledTimes(1);
    });

    it('uses sourceUrl when updating global non-GitHub sources with host-stripped source', async () => {
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          'skill-a': {
            source: 'acme/skills',
            sourceUrl: 'https://gitlab.example.com/acme/skills.git',
            skillPath: 'skills/skill-a/SKILL.md',
            sourceType: 'git',
            skillFolderHash: 'old-hash',
            installedAt: '',
            updatedAt: '',
          },
        },
      });

      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        { name: 'skill-a', path: '/tmp/repo/skills/skill-a', description: 'A', rawContent: '' },
      ]);
      vi.mocked(localLock.computeSkillFolderHash).mockResolvedValue('new-hash');

      await updateGlobalSkills({ yes: true });

      expect(git.cloneRepo).toHaveBeenCalledWith(
        'https://gitlab.example.com/acme/skills.git',
        undefined
      );
      expect(fetchedParsed()).toEqual([
        expect.objectContaining({
          parsed: expect.objectContaining({ url: 'https://gitlab.example.com/acme/skills.git' }),
          skills: ['skill-a'],
        }),
      ]);
    });

    it('pins public GitHub global updates to github.com when GH_HOST points elsewhere', async () => {
      vi.stubEnv('GH_HOST', 'github.example.com');
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            sourceUrl: 'https://github.com/owner/repo.git',
            skillPath: 'skills/skill-a/SKILL.md',
            sourceType: 'github',
            skillFolderHash: 'old-hash',
            installedAt: '',
            updatedAt: '',
          },
        },
      });

      vi.mocked(blob.fetchRepoTree).mockResolvedValue({
        sha: 'rootsha',
        branch: 'main',
        tree: [{ path: 'skills/skill-a/SKILL.md', type: 'blob', sha: 'new-hash' }],
      });
      vi.mocked(blob.findSkillMdPaths).mockReturnValue(['skills/skill-a/SKILL.md']);
      vi.mocked(blob.getSkillFolderHashFromTree).mockReturnValue('new-hash');

      await updateGlobalSkills({ yes: true });

      expect(fetchedParsed()).toEqual([
        expect.objectContaining({
          parsed: expect.objectContaining({
            type: 'github',
            url: 'https://github.com/owner/repo.git',
            subpath: 'skills/skill-a',
          }),
        }),
      ]);
      expect(skillLock.addSkillToLock).toHaveBeenCalledWith(
        'skill-a',
        expect.objectContaining({ skillFolderHash: 'new-hash' })
      );
    });

    it('keeps GitHub Enterprise updates on their recorded URL and targets one skill', async () => {
      vi.stubEnv('GH_HOST', 'github.example.com');
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          'skill-a': {
            source: 'https://github.example.com/acme/skills.git',
            sourceUrl: 'https://github.example.com/acme/skills.git',
            skillPath: 'skills/skill-a/SKILL.md',
            sourceType: 'git',
            skillFolderHash: 'old-hash',
            installedAt: '',
            updatedAt: '',
          },
        },
      });

      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        { name: 'skill-a', path: '/tmp/repo/skills/skill-a', description: 'A', rawContent: '' },
      ]);
      vi.mocked(localLock.computeSkillFolderHash).mockResolvedValue('new-hash');

      await updateGlobalSkills({ yes: true });

      expect(fetchedParsed()).toEqual([
        expect.objectContaining({
          parsed: expect.objectContaining({ url: 'https://github.example.com/acme/skills.git' }),
          skills: ['skill-a'],
        }),
      ]);
    });

    it('keeps the locked ref when refetching a global update', async () => {
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            skillPath: 'skills/skill-a/SKILL.md',
            sourceType: 'github',
            skillFolderHash: 'old-hash',
            ref: 'v2',
            installedAt: '',
            updatedAt: '',
          },
        },
      });
      vi.mocked(blob.fetchRepoTree).mockResolvedValue({
        sha: 'rootsha',
        branch: 'main',
        tree: [{ path: 'skills/skill-a/SKILL.md', type: 'blob', sha: 'sha1' }],
      });
      vi.mocked(blob.findSkillMdPaths).mockReturnValue(['skills/skill-a/SKILL.md']);
      vi.mocked(blob.getSkillFolderHashFromTree).mockReturnValue('new-hash');

      await updateGlobalSkills({ yes: true });

      expect(fetchedParsed()).toEqual([
        expect.objectContaining({ parsed: expect.objectContaining({ ref: 'v2' }) }),
      ]);
    });

    it('reinstalls an unchanged global skill whose folder is missing', async () => {
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            skillPath: 'skills/skill-a/SKILL.md',
            sourceType: 'github',
            skillFolderHash: 'same',
            installedAt: '',
            updatedAt: '',
          },
        },
      });
      vi.mocked(blob.fetchRepoTree).mockResolvedValue({
        sha: 'rootsha',
        branch: 'main',
        tree: [{ path: 'skills/skill-a/SKILL.md', type: 'blob', sha: 'sha1' }],
      });
      vi.mocked(blob.getSkillFolderHashFromTree).mockReturnValue('same');
      vi.mocked(installer.listInstalledSkills).mockResolvedValue([]);

      const result = await updateGlobalSkills({ yes: true });

      expect(result.successCount).toBe(1);
    });

    it('updates a renamed global skill by its source name and keeps the new name', async () => {
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          beta: {
            source: 'owner/repo',
            skillPath: 'skills/alpha/SKILL.md',
            skillName: 'alpha',
            sourceType: 'github',
            skillFolderHash: 'old',
            installedAt: '',
            updatedAt: '',
          },
        },
      });
      vi.mocked(blob.fetchRepoTree).mockResolvedValue({
        sha: 'rootsha',
        branch: 'main',
        tree: [{ path: 'skills/alpha/SKILL.md', type: 'blob', sha: 'sha1' }],
      });
      vi.mocked(blob.getSkillFolderHashFromTree).mockReturnValue('new');

      const result = await updateGlobalSkills({ yes: true });

      expect(result.successCount).toBe(1);
      expect(fetchedParsed()).toEqual([expect.objectContaining({ skills: ['alpha'] })]);
      const options = vi.mocked(add.installFetched).mock.calls[0]![1];
      expect(options.skills).toEqual(['alpha']);
      const selected = await options.select!([
        { name: 'alpha', description: '', path: '/tmp/repo/skills/alpha' },
      ]);
      expect(selected).toEqual([expect.objectContaining({ name: 'beta', renamedFrom: 'alpha' })]);
      expect(skillLock.addSkillToLock).toHaveBeenCalledWith(
        'beta',
        expect.objectContaining({ skillName: 'alpha', skillFolderHash: 'new' })
      );
    });

    it('reinstalls a copied global skill as a copy', async () => {
      skillFoldersGone();
      // Two target dirs, so the default would be a symlink.
      vi.mocked(addTargets.nonInteractiveTargetAgents).mockResolvedValue(['cursor', 'claude-code']);
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            skillPath: 'skills/skill-a/SKILL.md',
            sourceType: 'github',
            skillFolderHash: 'old',
            installedAt: '',
            updatedAt: '',
            installMode: 'copy',
          },
        },
      });
      vi.mocked(blob.fetchRepoTree).mockResolvedValue({
        sha: 'rootsha',
        branch: 'main',
        tree: [{ path: 'skills/skill-a/SKILL.md', type: 'blob', sha: 'sha1' }],
      });
      vi.mocked(blob.getSkillFolderHashFromTree).mockReturnValue('new');

      await updateGlobalSkills({ yes: true });

      expect(vi.mocked(add.installFetched).mock.calls[0]![1].placement.mode).toBe('copy');
    });

    it.each([
      { detected: ['claude-code', 'promptscript'], expected: ['claude-code'], notices: 1 },
      { detected: ['promptscript'], expected: ['promptscript'], notices: 0 },
    ] as const)(
      'selects $expected for a global update with $detected',
      async ({ detected, expected, notices }) => {
        skillFoldersGone();
        vi.mocked(addTargets.nonInteractiveTargetAgents).mockResolvedValue([...detected]);
        vi.mocked(skillLock.readSkillLock).mockResolvedValue({
          version: 3,
          skills: {
            'skill-a': {
              source: 'owner/repo',
              skillPath: 'skills/skill-a/SKILL.md',
              sourceType: 'github',
              skillFolderHash: 'old',
              installedAt: '',
              updatedAt: '',
            },
          },
        });
        vi.mocked(blob.fetchRepoTree).mockResolvedValue({
          sha: 'rootsha',
          branch: 'main',
          tree: [{ path: 'skills/skill-a/SKILL.md', type: 'blob', sha: 'sha1' }],
        });
        vi.mocked(blob.getSkillFolderHashFromTree).mockReturnValue('new');

        await updateGlobalSkills({ yes: true });

        const { targets } = vi.mocked(add.installFetched).mock.calls[0]![1].placement;
        expect(targets.map((t) => t.agent)).toEqual(expected);
        expect(p.log.info).toHaveBeenCalledTimes(notices);
      }
    );

    it('fetches every global update before installing any', async () => {
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            skillPath: 'skills/skill-a/SKILL.md',
            sourceType: 'github',
            skillFolderHash: 'old-a',
            installedAt: '',
            updatedAt: '',
          },
          'skill-b': {
            source: 'other/repo',
            skillPath: 'skills/skill-b/SKILL.md',
            sourceType: 'github',
            skillFolderHash: 'old-b',
            installedAt: '',
            updatedAt: '',
          },
        },
      });
      vi.mocked(blob.fetchRepoTree).mockImplementation(async (source) => ({
        sha: 'rootsha',
        branch: 'main',
        tree: [
          {
            path: source === 'owner/repo' ? 'skills/skill-a/SKILL.md' : 'skills/skill-b/SKILL.md',
            type: 'blob',
            sha: 'sha1',
          },
        ],
      }));
      vi.mocked(blob.getSkillFolderHashFromTree).mockReturnValue('new-hash');

      const result = await updateGlobalSkills({ yes: true });

      const batches = vi.mocked(add.fetchSources).mock.calls.filter(([r]) => r.length > 0);
      expect(batches).toHaveLength(1);
      expect(batches[0]![0].map((r) => r.skills)).toEqual([['skill-a'], ['skill-b']]);
      expect(add.installFetched).toHaveBeenCalledTimes(2);
      expect(result.successCount).toBe(2);
      // Every update is checked against the security audits once, before any is installed
      expect(securityAudit.findFlaggedAudits).toHaveBeenCalledTimes(1);
      expect(vi.mocked(securityAudit.findFlaggedAudits).mock.invocationCallOrder[0]).toBeLessThan(
        Math.min(...vi.mocked(add.installFetched).mock.invocationCallOrder)
      );
    });

    it('holds a flagged global update the user declines', async () => {
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            skillPath: 'skills/skill-a/SKILL.md',
            sourceType: 'github',
            skillFolderHash: 'old-a',
            installedAt: '',
            updatedAt: '',
          },
        },
      });
      vi.mocked(blob.fetchRepoTree).mockResolvedValue({
        sha: 'rootsha',
        branch: 'main',
        tree: [{ path: 'skills/skill-a/SKILL.md', type: 'blob', sha: 'sha1' }],
      });
      vi.mocked(blob.getSkillFolderHashFromTree).mockReturnValue('new-hash');
      vi.mocked(add.fetchSources).mockImplementation(async (requests) =>
        requests.map(({ parsed }) => ({
          parsed,
          resolved: {
            skills: [{ name: 'skill-a', description: 'A', path: '/tmp/skill-a' }],
            tempDir: null,
            blobResult: null,
          },
        }))
      );
      flagSkills('skill-a');
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.mocked(p.confirm).mockResolvedValue(false);

      const result = await updateGlobalSkills();

      expect(securityAudit.findFlaggedAudits).toHaveBeenCalledWith([
        {
          parsed: expect.objectContaining({ type: 'github' }),
          skills: [expect.objectContaining({ name: 'skill-a' })],
        },
      ]);
      expect(add.installFetched).not.toHaveBeenCalled();
      expect(add.releaseSource).toHaveBeenCalledTimes(1);
      expect(skillLock.addSkillToLock).not.toHaveBeenCalled();
      expect(result).toMatchObject({ successCount: 0, failCount: 0 });
    });

    it('updates a global entry migrated without a folder hash', async () => {
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            sourceUrl: 'https://github.com/owner/repo.git',
            sourceType: 'github',
            skillPath: 'skills/skill-a/SKILL.md',
            skillFolderHash: '',
            installedAt: '',
            updatedAt: '',
          },
        },
      });
      vi.mocked(blob.fetchRepoTree).mockResolvedValue({
        sha: 'rootsha',
        branch: 'main',
        tree: [{ path: 'skills/skill-a/SKILL.md', type: 'blob', sha: 'sha1' }],
      });
      vi.mocked(blob.getSkillFolderHashFromTree).mockReturnValue('new-hash');

      const result = await updateGlobalSkills({ yes: true });

      expect(result.successCount).toBe(1);
      expect(skillLock.addSkillToLock).toHaveBeenCalledWith(
        'skill-a',
        expect.objectContaining({ skillFolderHash: 'new-hash' })
      );
    });

    it('checks a migrated GitHub entry through the clone path', async () => {
      const newHash = 'b'.repeat(40);
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            sourceUrl: 'https://github.com/owner/repo',
            sourceType: 'github',
            skillPath: 'skills/skill-a/SKILL.md',
            skillFolderHash: '',
            installedAt: '',
            updatedAt: '',
          },
        },
      });
      vi.mocked(blob.fetchRepoTree).mockResolvedValue(null);
      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        {
          name: 'skill-a',
          path: '/tmp/repo/skills/skill-a',
          description: 'Locked location',
          rawContent: '',
        },
      ]);
      vi.mocked(git.getGitTreeHash).mockResolvedValue(newHash);

      await updateGlobalSkills({ yes: true });

      expect(git.getGitTreeHash).toHaveBeenCalledWith('/tmp/repo', 'skills/skill-a/SKILL.md');
      expect(skillLock.addSkillToLock).toHaveBeenCalledWith(
        'skill-a',
        expect.objectContaining({ skillFolderHash: newHash })
      );
    });

    describe('skills that cannot be checked', () => {
      const checked: skillLock.SkillLockEntry = {
        source: 'owner/repo',
        sourceUrl: 'https://github.com/owner/repo.git',
        skillPath: 'skills/skill-a/SKILL.md',
        sourceType: 'github',
        skillFolderHash: 'same',
        installedAt: '',
        updatedAt: '',
      };
      const unchecked: skillLock.SkillLockEntry = {
        source: 'other/repo',
        sourceUrl: 'https://github.com/other/repo.git',
        sourceType: 'github',
        skillFolderHash: '',
        installedAt: '',
        updatedAt: '',
      };

      async function output(
        skills: Record<string, skillLock.SkillLockEntry>,
        run: () => Promise<unknown>
      ) {
        vi.mocked(skillLock.readSkillLock).mockResolvedValue({ version: 3, skills });
        vi.mocked(blob.fetchRepoTree).mockResolvedValue({
          sha: 'rootsha',
          branch: 'main',
          tree: [{ path: 'skills/skill-a/SKILL.md', type: 'blob', sha: 'sha1' }],
        });
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
        await run();
        // Colors depend on the terminal (CI forces them), so compare plain text.
        const out = stripAnsi(logSpy.mock.calls.flat().join('\n'));
        logSpy.mockRestore();
        return out;
      }

      it('reports all skills up to date when none were skipped', async () => {
        vi.mocked(blob.getSkillFolderHashFromTree).mockReturnValue('same');

        const out = await output({ 'skill-a': checked }, () => updateGlobalSkills({ yes: true }));

        expect(out).toContain('All global skills are up to date');
        expect(out).not.toContain('cannot be checked');
      });

      it('lists skipped skills instead of reporting all up to date', async () => {
        vi.mocked(blob.getSkillFolderHashFromTree).mockReturnValue('same');

        const out = await output({ 'skill-a': checked, 'skill-b': unchecked }, () =>
          updateGlobalSkills({ yes: true })
        );

        expect(out).toContain('1 skill(s) cannot be checked automatically');
        expect(out).toContain('skill-b (No skill path recorded)');
        expect(out).not.toContain('All global skills are up to date');
      });

      it('lists skipped skills in check when nothing else is outdated', async () => {
        vi.mocked(blob.getSkillFolderHashFromTree).mockReturnValue('same');

        const out = await output({ 'skill-a': checked, 'skill-b': unchecked }, () =>
          runUpdate(['-g'], 'check')
        );

        expect(out).toContain('1 skill(s) cannot be checked automatically');
        expect(out).not.toContain('All global skills are up to date');
      });

      it('lists skipped skills after installing updates', async () => {
        vi.mocked(blob.getSkillFolderHashFromTree).mockReturnValue('new');

        const out = await output({ 'skill-a': checked, 'skill-b': unchecked }, () =>
          updateGlobalSkills({ yes: true })
        );

        expect(add.installFetched).toHaveBeenCalledTimes(1);
        expect(out).toContain('1 skill(s) cannot be checked automatically');
      });

      it('lists skipped skills when no skill could be checked', async () => {
        const out = await output({ 'skill-b': unchecked }, () => updateGlobalSkills({ yes: true }));

        expect(out).toContain('1 skill(s) cannot be checked automatically');
        expect(out).not.toContain('All global skills are up to date');
      });
    });
  });

  describe('runUpdate exit status', () => {
    beforeEach(() => {
      vi.mocked(localLock.readLocalLock).mockResolvedValue({
        version: 2,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            skillPath: 'skills/skill-a/SKILL.md',
            sourceType: 'github',
            computedHash: 'abc',
          },
        },
      });

      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        { name: 'skill-a', path: '/tmp/repo/skills/skill-a', description: 'A', rawContent: '' },
      ]);
    });

    it('sets a non-zero exit code when requested updates fail', async () => {
      vi.mocked(add.installToTargets).mockResolvedValue([
        {
          skill: 'skill-a',
          agent: 'cursor',
          success: false,
          path: '',
          mode: 'copy',
          error: 'boom',
        },
      ]);

      await runUpdate(['--project', '--yes']);

      expect(process.exitCode).toBe(1);
    });

    it('does not set a failure exit code when requested updates succeed', async () => {
      await runUpdate(['--project', '--yes']);

      expect(process.exitCode).toBeUndefined();
    });
  });

  describe('check', () => {
    it('picks a scope without prompting and installs no project update', async () => {
      vi.mocked(localLock.readLocalLock).mockResolvedValue({
        version: 2,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            skillPath: 'skills/skill-a/SKILL.md',
            sourceType: 'github',
            computedHash: 'old',
          },
        },
      });
      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        { name: 'skill-a', path: '/tmp/repo/skills/skill-a', description: 'A', rawContent: '' },
      ]);
      vi.mocked(localLock.computeSkillFolderHash).mockResolvedValue('new');

      await runUpdate([], 'check');

      expect(p.select).not.toHaveBeenCalled();
      expect(add.installToTargets).not.toHaveBeenCalled();
    });

    it('installs no global update', async () => {
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            skillPath: 'skills/skill-a/SKILL.md',
            sourceType: 'github',
            skillFolderHash: 'old',
            installedAt: '',
            updatedAt: '',
          },
        },
      });
      vi.mocked(blob.fetchRepoTree).mockResolvedValue({
        sha: 'rootsha',
        branch: 'main',
        tree: [{ path: 'skills/skill-a/SKILL.md', type: 'blob', sha: 'sha1' }],
      });
      vi.mocked(blob.getSkillFolderHashFromTree).mockReturnValue('new');

      await runUpdate(['-g'], 'check');

      expect(add.installFetched).not.toHaveBeenCalled();
    });
  });

  describe('tips for --prune and --discover', () => {
    it('prints a --prune tip when deleted project skills are skipped in non-interactive mode', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await promptDeletions(
        'owner/repo',
        ['skill-b'],
        false,
        { yes: true },
        undefined,
        '/tmp/repo'
      );
      const output = stripAnsi(logSpy.mock.calls.flat().join('\n'));
      expect(output).toContain('npx skills update -p --prune');
      logSpy.mockRestore();
    });

    it('prints a --prune tip when interactive deletion is declined for project skills', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.mocked(p.confirm).mockResolvedValue(false);
      await promptDeletions('owner/repo', ['skill-b'], false, {}, undefined, '/tmp/repo');
      const output = stripAnsi(logSpy.mock.calls.flat().join('\n'));
      expect(output).toContain('npx skills update -p --prune');
      logSpy.mockRestore();
    });

    it('does not print a --prune tip when interactive deletion is confirmed', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.mocked(p.confirm).mockResolvedValue(true);
      await promptDeletions('owner/repo', ['skill-b'], false, {}, undefined, '/tmp/repo');
      const output = stripAnsi(logSpy.mock.calls.flat().join('\n'));
      expect(output).not.toContain('--prune');
      logSpy.mockRestore();
    });

    it('does not print a --prune tip for global or non-Git deleted skills', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await promptDeletions('owner/repo', ['skill-b'], true, { yes: true });
      await promptDeletions('https://skills.example.com', ['skill-b'], false, { yes: true });
      const output = stripAnsi(logSpy.mock.calls.flat().join('\n'));
      expect(output).not.toContain('--prune');
      logSpy.mockRestore();
    });

    it('prints a --discover tip when a global GitHub repo tree contains new skills', async () => {
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            skillPath: 'skills/skill-a/SKILL.md',
            sourceType: 'github',
            skillFolderHash: 'same',
            installedAt: '',
            updatedAt: '',
          },
        },
      });
      vi.mocked(blob.fetchRepoTree).mockResolvedValue({
        sha: 'rootsha',
        branch: 'main',
        tree: [
          { path: 'skills/skill-a/SKILL.md', type: 'blob', sha: 'sha1' },
          { path: 'skills/skill-b/SKILL.md', type: 'blob', sha: 'sha2' },
        ],
      });
      vi.mocked(blob.findSkillMdPaths).mockReturnValue([
        'skills/skill-a/SKILL.md',
        'skills/skill-b/SKILL.md',
      ]);
      vi.mocked(blob.getSkillFolderHashFromTree).mockReturnValue('same');

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await updateGlobalSkills({ yes: true });
      const output = stripAnsi(logSpy.mock.calls.flat().join('\n'));
      expect(output).toContain('1 new skill available from owner/repo: skill-b');
      expect(output).toContain('npx skills update -g --discover');
      logSpy.mockRestore();
    });

    it('truncates long lists of new skills in the --discover tip', async () => {
      const extraNames = ['s1', 's2', 's3', 's4', 's5', 's6', 's7'];
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            skillPath: 'skills/skill-a/SKILL.md',
            sourceType: 'github',
            skillFolderHash: 'same',
            installedAt: '',
            updatedAt: '',
          },
        },
      });
      vi.mocked(blob.fetchRepoTree).mockResolvedValue({
        sha: 'rootsha',
        branch: 'main',
        tree: [
          { path: 'skills/skill-a/SKILL.md', type: 'blob', sha: 'sha1' },
          ...extraNames.map((n) => ({
            path: `skills/${n}/SKILL.md`,
            type: 'blob' as const,
            sha: `sha-${n}`,
          })),
        ],
      });
      vi.mocked(blob.findSkillMdPaths).mockReturnValue([
        'skills/skill-a/SKILL.md',
        ...extraNames.map((n) => `skills/${n}/SKILL.md`),
      ]);
      vi.mocked(blob.getSkillFolderHashFromTree).mockReturnValue('same');

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await updateGlobalSkills({ yes: true });
      const output = stripAnsi(logSpy.mock.calls.flat().join('\n'));
      expect(output).toContain(
        '7 new skills available from owner/repo: s1, s2, s3, s4, s5, and 2 more'
      );
      expect(output).toContain('npx skills update -g --discover');
      logSpy.mockRestore();
    });

    it('ignores repo-installed project skills and locked mirrors in GitHub tree --discover tips', async () => {
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          'my-alias': {
            source: 'owner/repo',
            skillName: 'skill-a',
            skillPath: 'skills/orig-a/SKILL.md',
            sourceType: 'github',
            skillFolderHash: 'same',
            installedAt: '',
            updatedAt: '',
          },
        },
      });
      vi.mocked(blob.fetchRepoTree).mockResolvedValue({
        sha: 'rootsha',
        branch: 'main',
        tree: [
          { path: 'skills-lock.json', type: 'blob', sha: 'locksha' },
          { path: 'skills/orig-a/SKILL.md', type: 'blob', sha: 'sha1' },
          { path: '.claude/skills/orig-a/SKILL.md', type: 'blob', sha: 'sha2' },
          { path: '.agents/skills/dep-skill/SKILL.md', type: 'blob', sha: 'sha3' },
        ],
      });
      vi.mocked(blob.findSkillMdPaths).mockReturnValue([
        'skills/orig-a/SKILL.md',
        '.claude/skills/orig-a/SKILL.md',
        '.agents/skills/dep-skill/SKILL.md',
      ]);
      vi.mocked(blob.getSkillFolderHashFromTree).mockReturnValue('same');

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await updateGlobalSkills({ yes: true });
      const output = stripAnsi(logSpy.mock.calls.flat().join('\n'));
      expect(output).not.toContain('--discover');
      logSpy.mockRestore();
    });

    it('prints a --discover tip when a project Git repo contains new skills', async () => {
      vi.mocked(localLock.readLocalLock).mockResolvedValue({
        version: 2,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            skillPath: 'skills/skill-a/SKILL.md',
            sourceType: 'github',
            computedHash: 'same',
          },
        },
      });
      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        { name: 'skill-a', path: '/tmp/repo/skills/skill-a', description: 'A', rawContent: '' },
        { name: 'skill-b', path: '/tmp/repo/skills/skill-b', description: 'B', rawContent: '' },
      ]);
      vi.mocked(localLock.computeSkillFolderHash).mockResolvedValue('same');

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await updateProjectSkills({ yes: true });
      const output = stripAnsi(logSpy.mock.calls.flat().join('\n'));
      expect(output).toContain('1 new skill available from owner/repo: skill-b');
      expect(output).toContain('npx skills update -p --discover');
      logSpy.mockRestore();
    });

    it('skips cloning project repos when getRemoteHeadCommit matches all pinned commits', async () => {
      const pinnedCommit = 'a'.repeat(40);
      vi.mocked(localLock.readLocalLock).mockResolvedValue({
        version: 2,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            sourceType: 'github',
            skillPath: 'skills/skill-a/SKILL.md',
            computedHash: 'same',
            commit: pinnedCommit,
          },
        },
      });
      vi.mocked(installer.listInstalledSkills).mockResolvedValue([
        {
          name: 'skill-a',
          description: 'A',
          path: '/project/.agents/skills/skill-a',
          canonicalPath: '/project/.agents/skills/skill-a',
          scope: 'project',
          agents: ['cursor'],
        },
      ]);
      vi.mocked(localLock.getLockedSkillState).mockResolvedValue('tracked');
      vi.mocked(git.getRemoteHeadCommit).mockResolvedValue(pinnedCommit);

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await updateProjectSkills({ yes: true });
      const output = stripAnsi(logSpy.mock.calls.flat().join('\n'));
      logSpy.mockRestore();

      expect(git.getRemoteHeadCommit).toHaveBeenCalledWith(
        'https://github.com/owner/repo.git',
        undefined
      );
      expect(git.cloneRepo).not.toHaveBeenCalled();
      expect(output).toContain('All project skills are up to date');
    });

    it('clones project repo when locked computedHash differs from installed files even if commit matches', async () => {
      const pinnedCommit = 'c'.repeat(40);
      vi.mocked(localLock.readLocalLock).mockResolvedValue({
        version: 2,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            sourceType: 'github',
            skillPath: 'skills/skill-a/SKILL.md',
            computedHash: '0'.repeat(64),
            commit: pinnedCommit,
          },
        },
      });
      vi.mocked(installer.listInstalledSkills).mockResolvedValue([
        {
          name: 'skill-a',
          description: 'A',
          path: '/project/.agents/skills/skill-a',
          canonicalPath: '/project/.agents/skills/skill-a',
          scope: 'project',
          agents: ['cursor'],
        },
      ]);
      vi.mocked(localLock.getLockedSkillState).mockResolvedValue('modified');
      vi.mocked(git.getRemoteHeadCommit).mockResolvedValue(pinnedCommit);
      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        { name: 'skill-a', path: '/tmp/repo/skills/skill-a', description: 'A', rawContent: '' },
      ]);
      vi.mocked(localLock.computeSkillFolderHash).mockResolvedValue('real-upstream-hash');

      await updateProjectSkills({ yes: true });

      expect(git.cloneRepo).toHaveBeenCalledTimes(1);
    });

    it('still clones when --discover is passed even if getRemoteHeadCommit matches', async () => {
      const pinnedCommit = 'b'.repeat(40);
      vi.mocked(localLock.readLocalLock).mockResolvedValue({
        version: 2,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            sourceType: 'github',
            skillPath: 'skills/skill-a/SKILL.md',
            computedHash: 'same',
            commit: pinnedCommit,
          },
        },
      });
      vi.mocked(installer.listInstalledSkills).mockResolvedValue([
        {
          name: 'skill-a',
          description: 'A',
          path: '/project/.agents/skills/skill-a',
          canonicalPath: '/project/.agents/skills/skill-a',
          scope: 'project',
          agents: ['cursor'],
        },
      ]);
      vi.mocked(git.getRemoteHeadCommit).mockResolvedValue(pinnedCommit);
      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        { name: 'skill-a', path: '/tmp/repo/skills/skill-a', description: 'A', rawContent: '' },
      ]);
      vi.mocked(localLock.computeSkillFolderHash).mockResolvedValue('same');

      await updateProjectSkills({ yes: true, discover: true });

      expect(git.getRemoteHeadCommit).not.toHaveBeenCalled();
      expect(git.cloneRepo).toHaveBeenCalledTimes(1);
    });
  });

  describe('skillPath casing self-healing (#1220)', () => {
    it('updates via GitHub Trees API and heals skillPath when repo file casing differs', async () => {
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          'logs-support': {
            source: 'owner/repo',
            sourceUrl: 'https://github.com/owner/repo.git',
            sourceType: 'github',
            skillPath: 'logs-support/SKILL.md',
            skillFolderHash: 'old-sha',
            installedAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        },
      });
      vi.mocked(blob.fetchRepoTree).mockResolvedValue({
        sha: 'rootsha',
        branch: 'main',
        tree: [
          { path: 'logs-support', type: 'tree', sha: 'new-sha' },
          { path: 'logs-support/skill.md', type: 'blob', sha: 'blobsha' },
        ],
      });
      vi.mocked(blob.findSkillMdPaths).mockReturnValue(['logs-support/skill.md']);
      vi.mocked(blob.getSkillFolderHashFromTree).mockReturnValue('new-sha');

      const result = await updateGlobalSkills({ yes: true });

      expect(result.successCount).toBe(1);
      expect(git.cloneRepo).not.toHaveBeenCalled();
      expect(blob.getSkillFolderHashFromTree).toHaveBeenCalledWith(
        expect.anything(),
        'logs-support/skill.md'
      );
      expect(fetchedParsed()[0]?.parsed.subpath).toBe('logs-support');
      expect(skillLock.addSkillToLock).toHaveBeenCalledWith(
        'logs-support',
        expect.objectContaining({
          skillPath: 'logs-support/skill.md',
          skillFolderHash: 'new-sha',
        })
      );
    });

    it('heals skillPath in place when hash is unchanged during update but not during check', async () => {
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          'logs-support': {
            source: 'owner/repo',
            sourceUrl: 'https://github.com/owner/repo.git',
            sourceType: 'github',
            skillPath: 'Logs-Support/SKILL.md',
            skillFolderHash: 'same-sha',
            installedAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        },
      });
      vi.mocked(blob.fetchRepoTree).mockResolvedValue({
        sha: 'rootsha',
        branch: 'main',
        tree: [
          { path: 'logs-support', type: 'tree', sha: 'same-sha' },
          { path: 'logs-support/skill.md', type: 'blob', sha: 'blobsha' },
        ],
      });
      vi.mocked(blob.findSkillMdPaths).mockReturnValue(['logs-support/skill.md']);
      vi.mocked(blob.getSkillFolderHashFromTree).mockReturnValue('same-sha');

      const reported: string[] = [];
      await updateGlobalSkills({ reportOutdated: (name) => reported.push(name) });
      expect(reported).toEqual([]);
      expect(skillLock.addSkillToLock).not.toHaveBeenCalled();

      await updateGlobalSkills({ yes: true });
      expect(git.cloneRepo).not.toHaveBeenCalled();
      expect(skillLock.addSkillToLock).toHaveBeenCalledWith(
        'logs-support',
        expect.objectContaining({
          skillPath: 'logs-support/skill.md',
          skillFolderHash: 'same-sha',
        })
      );
    });

    it('falls back to clone when multiple case-variant paths exist in the GitHub tree', async () => {
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          'logs-support': {
            source: 'owner/repo',
            sourceUrl: 'https://github.com/owner/repo.git',
            sourceType: 'github',
            skillPath: 'logs-support/SKILL.md',
            skillFolderHash: 'old-sha',
            installedAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        },
      });
      vi.mocked(blob.fetchRepoTree).mockResolvedValue({
        sha: 'rootsha',
        branch: 'main',
        tree: [
          { path: 'logs-support/skill.md', type: 'blob', sha: 'blob1' },
          { path: 'logs-support/Skill.md', type: 'blob', sha: 'blob2' },
        ],
      });
      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([]);

      await updateGlobalSkills({ yes: true });

      expect(git.cloneRepo).toHaveBeenCalled();
    });
  });
});

describe('parseUpdateOptions', () => {
  it('rejects unknown options instead of running the update', () => {
    expect(() => parseUpdateOptions(['--dry-run'])).toThrow('Unknown option: --dry-run');
  });

  it('rejects unknown short options', () => {
    expect(() => parseUpdateOptions(['-z'])).toThrow('Unknown option: -z');
  });

  it('accepts the documented scope flags and skill names', () => {
    expect(parseUpdateOptions(['-g', '-y', 'alpha'])).toEqual({
      global: true,
      yes: true,
      skills: ['alpha'],
    });
  });
});
