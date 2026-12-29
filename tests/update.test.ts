import * as p from '@clack/prompts';
import { existsSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as detect from '../src/agents/detect.ts';
import * as installer from '../src/agents/installer.ts';
import * as add from '../src/commands/add/pipeline.ts';
import * as addTargets from '../src/commands/add/targets.ts';
import * as remove from '../src/commands/remove.ts';
import {
  checkAndPromptForDeletions,
  MAX_TREE_TIP_CANDIDATES,
  parseUpdateOptions,
  promptDeletions,
  runUpdate,
  updateGlobalSkills,
  updateProjectSkills,
} from '../src/commands/update/update.ts';
import { shellQuote } from '../src/commands/update/source.ts';
import { diagnostics } from '../src/diagnostics.ts';
import * as skillLock from '../src/lock/global.ts';
import * as localLock from '../src/lock/local.ts';
import * as securityAudit from '../src/security/audit.ts';
import * as skills from '../src/skills/discovery.ts';
import * as blob from '../src/sources/blob.ts';
import * as git from '../src/sources/git.ts';
import type { Skill } from '../src/types.ts';
import { stripAnsi } from '../src/utils/test-utils.ts';

const { filterSkills } = await vi.importActual<typeof import('../src/skills/discovery.ts')>(
  '../src/skills/discovery.ts'
);

/** Audits that flag the named skills at the given severity, for findFlaggedAudits. */
function flagSkillsAt(severity: 'medium' | 'high' | 'critical', ...names: string[]) {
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
                shortSummary: `Snyk: ${severity} risk`,
                label: `FAIL · ${severity.toUpperCase()}`,
                status: 'fail',
                severity,
                summary: 'Untrusted shell command execution.',
                categories: ['COMMAND_EXECUTION'],
                reviewUrl,
              },
            ],
            diagnostic: diagnostics.SKILLS_AUDIT_FLAGGED({
              skill: skill.name,
              flagged: [`Snyk: ${severity} risk`],
              url,
            }),
          },
        ];
      })
    );
  });
}

function flagSkills(...names: string[]) {
  flagSkillsAt('high', ...names);
}

// Mock dependencies
vi.mock('../src/sources/git.ts');
vi.mock('../src/skills/discovery.ts');
vi.mock('../src/sources/blob.ts');
vi.mock('../src/lock/local.ts');
vi.mock('../src/lock/global.ts');
vi.mock('../src/commands/remove.ts');
vi.mock('../src/agents/detect.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/agents/detect.ts')>()),
  isRunningInAgent: vi.fn(),
}));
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
    vi.mocked(detect.isRunningInAgent).mockResolvedValue(false);
    vi.mocked(skills.filterSkills).mockImplementation(filterSkills);
    vi.mocked(blob.findSkillMdPaths).mockReturnValue([]);
    vi.mocked(blob.fetchTreeSkillFrontmatters).mockResolvedValue([]);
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
    it('prints a refresh command for only the project skill that cannot be updated', async () => {
      const entry = { source: 'owner/repo', sourceType: 'github', computedHash: '' };
      vi.mocked(localLock.readLocalLock).mockResolvedValue({
        version: 2,
        skills: { alpha: entry, local: { ...entry, skillName: 'upstream', installMode: 'copy' } },
      });
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      await updateProjectSkills({ yes: true });

      const out = stripAnsi(logSpy.mock.calls.flat().join('\n'));
      logSpy.mockRestore();
      expect(out.match(/(?<=To refresh: ).*/g)).toEqual([
        'npx skills add owner/repo --skill alpha -y',
        'npx skills add owner/repo --skill upstream --rename local --copy -y',
      ]);
    });

    it('omits unsafe Windows refresh commands when legacy lock names or sources contain shell metacharacters', async () => {
      const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const entry = { source: 'owner/repo', sourceType: 'github', computedHash: '' };
      vi.mocked(localLock.readLocalLock).mockResolvedValue({
        version: 2,
        skills: {
          'evil$x&calc': entry,
          'bad"rename': { ...entry, skillName: 'upstream' },
          safe: { ...entry, source: 'owner/repo%COMSPEC%' },
        },
      });
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      try {
        await updateProjectSkills({ yes: true });
      } finally {
        platformSpy.mockRestore();
      }

      const out = stripAnsi(logSpy.mock.calls.flat().join('\n'));
      logSpy.mockRestore();
      const hints = out.match(/(?<=To refresh: ).*/g) ?? [];
      expect(hints).toHaveLength(3);
      for (const hint of hints) {
        expect(hint).not.toContain('npx skills add');
        expect(hint).toContain('reinstall manually');
      }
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
        vi.mocked(p.confirm).mockResolvedValue(false);

        const result = await updateProjectSkills();

        const warnText = stripAnsi(
          [...vi.mocked(p.log.warn).mock.calls, ...vi.mocked(p.log.message).mock.calls]
            .map((call) => String(call[0] ?? ''))
            .join('\n')
        );
        expect(warnText).toContain('SKILLS_AUDIT_FLAGGED');
        expect(warnText).toContain('Untrusted shell command execution.');
        expect(warnText).toContain('https://skills.sh/owner/repo/skill-b');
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

      it('installs the update with a warning and no prompt under --yes', async () => {
        const result = await updateProjectSkills({ yes: true });

        expect(p.confirm).not.toHaveBeenCalled();
        expect(
          stripAnsi(
            vi
              .mocked(p.log.warn)
              .mock.calls.map((call) => String(call[0] ?? ''))
              .join(' ')
          )
        ).toContain('SKILLS_AUDIT_FLAGGED');
        expect(add.installToTargets).toHaveBeenCalledTimes(1);
        expect(result.successCount).toBe(1);
      });

      it('prompts on critical findings in interactive TTY and warns without throwing on high in non-TTY / host agent', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});

        // Interactive TTY on critical: prompts with default No and installs when accepted
        flagSkillsAt('critical', 'skill-b');
        vi.mocked(p.confirm).mockResolvedValueOnce(true);
        const ttyResult = await updateProjectSkills();
        expect(p.confirm).toHaveBeenCalledWith(
          expect.objectContaining({
            message: 'Install the update for skill-b anyway?',
            initialValue: false,
          })
        );
        expect(ttyResult.successCount).toBe(1);

        // Non-TTY without -y on high: warns and proceeds
        flagSkillsAt('high', 'skill-b');
        Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
        vi.mocked(p.confirm).mockClear();
        const nonTtyHigh = await updateProjectSkills();
        expect(p.confirm).not.toHaveBeenCalled();
        expect(nonTtyHigh.successCount).toBe(1);

        // Host agent in TTY without -y on high: warns and proceeds
        Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
        vi.mocked(detect.isRunningInAgent).mockResolvedValueOnce(true);
        const agentHigh = await updateProjectSkills();
        expect(p.confirm).not.toHaveBeenCalled();
        expect(agentHigh.successCount).toBe(1);
      });

      it('blocks critical updates in non-TTY or host agent without -y, and allows explicit -y or --bypass-audit', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        flagSkillsAt('critical', 'skill-b');

        // Non-TTY without -y: throws SKILLS_AUDIT_BLOCKED without installing
        Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
        await expect(updateProjectSkills()).rejects.toMatchObject({
          code: 'SKILLS_AUDIT_BLOCKED',
          data: { skills: ['skill-b'], url: 'https://skills.sh/owner/repo/skill-b' },
        });
        expect(add.installToTargets).not.toHaveBeenCalled();
        expect(localLock.addSkillToLocalLock).not.toHaveBeenCalled();

        // Host agent in TTY without -y: throws SKILLS_AUDIT_BLOCKED
        Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
        vi.mocked(detect.isRunningInAgent).mockResolvedValueOnce(true);
        await expect(updateProjectSkills()).rejects.toMatchObject({
          code: 'SKILLS_AUDIT_BLOCKED',
        });
        expect(add.installToTargets).not.toHaveBeenCalled();

        // Explicit --yes bypasses critical
        Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
        const yesResult = await updateProjectSkills({ yes: true });
        expect(yesResult.successCount).toBe(1);

        // --bypass-audit skips audit check completely
        vi.mocked(securityAudit.findFlaggedAudits).mockClear();
        const bypassResult = await updateProjectSkills({ bypassAudit: true });
        expect(securityAudit.findFlaggedAudits).not.toHaveBeenCalled();
        expect(bypassResult.successCount).toBe(1);
      });

      it('skips security audits for unchanged skills', async () => {
        vi.mocked(localLock.computeSkillFolderHash).mockResolvedValue('hash-b-old');
        vi.mocked(securityAudit.findFlaggedAudits).mockClear();

        const result = await updateProjectSkills();

        expect(securityAudit.findFlaggedAudits).not.toHaveBeenCalled();
        expect(result).toMatchObject({ successCount: 0, failCount: 0 });
      });

      it('blocks critical global updates in non-TTY without -y and releases all fetched sources', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
        vi.mocked(skillLock.readSkillLock).mockResolvedValue({
          version: 3,
          skills: {
            'skill-a': {
              source: 'owner/repo',
              sourceType: 'github',
              sourceUrl: 'https://github.com/owner/repo.git',
              skillPath: 'skills/skill-a/SKILL.md',
              skillFolderHash: 'old-a',
              installedAt: '',
              updatedAt: '',
            },
            'skill-b': {
              source: 'owner/repo',
              sourceType: 'github',
              sourceUrl: 'https://github.com/owner/repo.git',
              skillPath: 'skills/skill-b/SKILL.md',
              skillFolderHash: 'old-b',
              installedAt: '',
              updatedAt: '',
            },
          },
        });
        vi.mocked(blob.fetchRepoTree).mockResolvedValue({
          sha: 'rootsha',
          branch: 'main',
          tree: [
            { path: 'skills/skill-a/SKILL.md', type: 'blob', sha: 'blob-a' },
            { path: 'skills/skill-a', type: 'tree', sha: 'new-a' },
            { path: 'skills/skill-b/SKILL.md', type: 'blob', sha: 'blob-b' },
            { path: 'skills/skill-b', type: 'tree', sha: 'new-b' },
          ],
        });
        vi.mocked(blob.findSkillMdPaths).mockReturnValue([
          'skills/skill-a/SKILL.md',
          'skills/skill-b/SKILL.md',
        ]);
        vi.mocked(blob.getSkillFolderHashFromTree).mockImplementation((_tree, path) =>
          path.includes('skill-a') ? 'new-a' : 'new-b'
        );
        vi.mocked(add.fetchSources).mockImplementation(async (requests) =>
          requests.map(({ parsed, skills: requested }) => ({
            parsed,
            resolved: {
              skills: requested.map((name) => ({
                name,
                description: name,
                path: `/tmp/${name}`,
                rawContent: '',
              })),
              tempDir: `/tmp/${requested[0]}`,
              blobResult: null,
            },
          }))
        );
        flagSkillsAt('critical', 'skill-a');

        await expect(updateGlobalSkills()).rejects.toMatchObject({
          code: 'SKILLS_AUDIT_BLOCKED',
          data: { skills: ['skill-a'], url: 'https://skills.sh/owner/repo/skill-a' },
        });
        expect(add.installFetched).not.toHaveBeenCalled();
        expect(add.releaseSource).toHaveBeenCalledTimes(2);
      });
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

    it('compares mixed GitHub hashes in their locked formats when the Trees API recovers', async () => {
      const commit = 'd'.repeat(40);
      const treeHash = 'a'.repeat(40);
      const contentHash = 'b'.repeat(64);
      const entry = {
        source: 'owner/repo',
        sourceUrl: 'https://github.com/owner/repo.git',
        sourceType: 'github' as const,
        installedAt: '',
        updatedAt: '',
      };
      vi.mocked(skillLock.readSkillLock).mockResolvedValue({
        version: 3,
        skills: {
          root: { ...entry, skillPath: 'SKILL.md', skillFolderHash: commit },
          'skill-a': {
            ...entry,
            skillPath: 'skills\\Skill-A\\SKILL.md',
            skillFolderHash: treeHash,
          },
          'skill-b': {
            ...entry,
            skillPath: 'skills/skill-b/SKILL.md',
            skillFolderHash: contentHash,
          },
        },
      });
      vi.mocked(blob.fetchRepoTree).mockResolvedValue({
        sha: commit,
        branch: 'main',
        tree: [
          { path: 'SKILL.md', type: 'blob', sha: 'sha0' },
          { path: 'skills/skill-a/SKILL.md', type: 'blob', sha: 'sha1' },
          { path: 'skills/skill-b/SKILL.md', type: 'blob', sha: 'sha2' },
        ],
      });
      vi.mocked(blob.findSkillMdPaths).mockReturnValue([
        'skills/skill-a/SKILL.md',
        'skills/skill-b/SKILL.md',
      ]);
      vi.mocked(blob.getSkillFolderHashFromTree).mockReturnValue(treeHash);
      vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
      vi.mocked(skills.discoverSkills).mockResolvedValue([
        { name: 'root', path: '/tmp/repo', description: 'Root' },
        { name: 'skill-a', path: '/tmp/repo/skills/skill-a', description: 'A' },
        { name: 'skill-b', path: '/tmp/repo/skills/skill-b', description: 'B' },
      ]);
      vi.mocked(git.getHeadCommit).mockResolvedValueOnce(commit);
      vi.mocked(git.getGitTreeHash).mockResolvedValue(treeHash);
      vi.mocked(localLock.computeSkillFolderHash).mockResolvedValue(contentHash);

      const reportOutdated = vi.fn();
      await updateGlobalSkills({ yes: true, reportOutdated });
      expect(reportOutdated).not.toHaveBeenCalled();
      expect(skillLock.addSkillToLock).not.toHaveBeenCalled();

      const changed = 'c'.repeat(64);
      const nextCommit = 'e'.repeat(40);
      vi.mocked(git.getHeadCommit).mockResolvedValueOnce(nextCommit);
      vi.mocked(localLock.computeSkillFolderHash).mockResolvedValue(changed);
      const result = await updateGlobalSkills({ yes: true });
      expect(result).toMatchObject({ successCount: 2, failCount: 0 });
      expect(skillLock.addSkillToLock).toHaveBeenCalledWith(
        'root',
        expect.objectContaining({ skillFolderHash: nextCommit })
      );
      expect(skillLock.addSkillToLock).toHaveBeenCalledWith(
        'skill-a',
        expect.objectContaining({ skillPath: 'skills/skill-a/SKILL.md', skillFolderHash: treeHash })
      );
      expect(skillLock.addSkillToLock).toHaveBeenCalledWith(
        'skill-b',
        expect.objectContaining({ skillFolderHash: changed })
      );

      // A named check falls back to Git when the API goes down again.
      const lock = await skillLock.readSkillLock();
      lock.skills.root!.skillFolderHash = nextCommit;
      vi.mocked(blob.fetchRepoTree).mockResolvedValueOnce(null);
      vi.mocked(git.getHeadCommit).mockResolvedValueOnce(nextCommit);
      const named = await updateGlobalSkills({ yes: true, skills: ['root'], reportOutdated });
      expect(named).toMatchObject({ checkedCount: 1, failCount: 0 });
      expect(reportOutdated).not.toHaveBeenCalled();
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
      if (!onDisk) {
        vi.mocked(installer.listInstalledSkills).mockResolvedValue([]);
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        try {
          await runUpdate(['-g', '--json'], 'check');
          expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([
            {
              name: 'skill-a',
              scope: 'global',
              source: 'owner/private-repo',
              status: 'missing',
              hash: treeHash,
            },
          ]);
        } finally {
          log.mockRestore();
          process.exitCode = undefined;
        }
      }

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

    it('syncs plugin groups from the source tree when skill files are unchanged', async () => {
      const entry = {
        source: 'owner/repo',
        sourceUrl: 'https://github.com/owner/repo.git',
        sourceType: 'github' as const,
        skillFolderHash: 'same',
        installedAt: '',
        updatedAt: '',
      };
      const lock = {
        version: 3,
        skills: {
          added: { ...entry, skillPath: 'skills/added/SKILL.md' },
          renamed: { ...entry, skillPath: 'skills/renamed/SKILL.md', pluginName: 'old-name' },
          current: { ...entry, skillPath: 'skills/current/SKILL.md', pluginName: 'demo' },
          removed: { ...entry, skillPath: 'skills/removed/SKILL.md', pluginName: 'demo' },
          copied: { ...entry, skillPath: 'skills/copied/SKILL.md', pluginName: 'demo' },
        },
      };
      vi.mocked(skillLock.readSkillLock).mockResolvedValue(lock);
      // `other/removed` shares a folder name with a locked skill, `other/mirror` a skill name.
      const skillFiles = [
        ...Object.values(lock.skills).map(({ skillPath }) => skillPath),
        'other/removed/SKILL.md',
        'other/mirror/SKILL.md',
      ].map((path) => ({ path, type: 'blob' as const, sha: 's1' }));
      vi.mocked(blob.fetchTreeSkillFrontmatters).mockImplementation(async (_repo, _branch, files) =>
        files.map(({ path }) => ({
          name: { 'other/removed': 'unrelated', 'other/mirror': 'copied' }[dirname(path)] ?? path,
          metadata: undefined,
        }))
      );
      const tree = {
        sha: 'rootsha',
        branch: 'main',
        tree: [
          ...skillFiles,
          { path: '.claude-plugin/plugin.json', type: 'blob' as const, sha: 'm1' },
        ],
      };
      vi.mocked(blob.fetchRepoTree).mockResolvedValue(tree);
      vi.mocked(blob.getSkillFolderHashFromTree).mockReturnValue('same');
      vi.mocked(blob.fetchTreeFile).mockResolvedValue(
        JSON.stringify({
          name: 'demo',
          skills: [
            './skills/added',
            './skills/renamed',
            './skills/current',
            './other/removed',
            './other/mirror',
            './../skills/removed',
          ],
        })
      );
      const written = () =>
        Object.fromEntries(
          vi
            .mocked(skillLock.addSkillToLock)
            .mock.calls.map(([name, { pluginName }]) => [name, pluginName])
        );

      // `check` neither reads manifests nor writes the lock.
      await updateGlobalSkills({ yes: true, reportOutdated: vi.fn() });
      expect(blob.fetchTreeFile).not.toHaveBeenCalled();
      expect(written()).toEqual({});

      await updateGlobalSkills({ yes: true });
      expect(written()).toStrictEqual({ added: 'demo', renamed: 'demo', removed: undefined });
      expect(add.installFetched).not.toHaveBeenCalled();
      expect(git.cloneRepo).not.toHaveBeenCalled();

      // Groups stay as they are when a manifest exists but cannot be read or is malformed.
      vi.mocked(skillLock.addSkillToLock).mockClear();
      for (const content of [null, '{ "name": "demo", }', '{"name":"demo","skills":[1]}']) {
        vi.mocked(blob.fetchTreeFile).mockResolvedValue(content);
        expect(await updateGlobalSkills({ yes: true })).toMatchObject({ failCount: 0 });
      }
      for (const link of [
        { path: '.claude-plugin', type: 'blob' as const, sha: 'l1', mode: '120000' },
        { path: '.Claude-Plugin/plugin.json', type: 'blob' as const, sha: 'l1' },
      ]) {
        vi.mocked(blob.fetchRepoTree).mockResolvedValue({ ...tree, tree: [...skillFiles, link] });
        await updateGlobalSkills({ yes: true });
      }
      expect(written()).toEqual({});

      // Changed skills get the current group along with the new hash.
      vi.mocked(blob.fetchRepoTree).mockResolvedValue({ ...tree, tree: skillFiles });
      vi.mocked(blob.getSkillFolderHashFromTree).mockReturnValue('new');
      await updateGlobalSkills({ yes: true, skills: ['renamed'] });
      expect(skillLock.addSkillToLock).toHaveBeenCalledWith(
        'renamed',
        expect.objectContaining({ skillFolderHash: 'new', pluginName: undefined })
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

      it('lists skipped skills instead of reporting all up to date', async () => {
        vi.mocked(blob.getSkillFolderHashFromTree).mockReturnValue('same');

        const out = await output({ 'skill-a': checked, 'skill-b': unchecked }, () =>
          updateGlobalSkills({ yes: true })
        );

        expect(out).toContain('1 skill(s) cannot be checked automatically');
        expect(out).toContain('skill-b (No skill path recorded)');
        expect(out).not.toContain('All global skills are up to date');
      });

      it('prints reinstall commands that keep the skill selection, name, and copy mode', async () => {
        const entry = { ...unchecked, sourceType: 'local', sourceUrl: "/tmp/my team's skills" };

        const out = await output(
          {
            alpha: { ...entry, installMode: 'copy' },
            'Beta Two': { ...entry, installMode: 'copy' },
            gamma: entry,
            local: { ...entry, skillName: 'upstream', installMode: 'copy' },
            other: unchecked,
          },
          () => updateGlobalSkills({ yes: true })
        );

        const source = shellQuote(entry.sourceUrl);
        expect(out.match(/(?<=To update: ).*/g)).toEqual([
          `npx skills add ${source} --skill alpha ${shellQuote('Beta Two')} --copy -g -y`,
          `npx skills add ${source} --skill gamma -g -y`,
          `npx skills add ${source} --skill upstream --rename local --copy -g -y`,
          'npx skills add https://github.com/other/repo.git --skill other -g -y',
        ]);
      });

      it('omits unsafe Windows update hints and falls back to a manual reinstall message', async () => {
        const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
        try {
          const out = await output(
            {
              alpha: unchecked,
              'evil$x&calc': unchecked,
              '--no-config': unchecked,
              badSource: { ...unchecked, sourceUrl: 'C:\\skills\\$x&calc' },
            },
            () => updateGlobalSkills({ yes: true })
          );

          expect(out.match(/(?<=To update: ).*/g)).toEqual([
            'npx skills add https://github.com/other/repo.git --skill alpha -g -y',
            'reinstall evil$x&calc, --no-config manually; the source or skill name cannot be safely represented as a command.',
            'reinstall manually; the source or skill name cannot be safely represented as a command.',
          ]);
        } finally {
          platformSpy.mockRestore();
        }
      });

      it('prints one JSON entry per selected skill with --json', async () => {
        const lock: Record<string, skillLock.SkillLockEntry> = {
          'skill-a': checked,
          'skill-b': unchecked,
          'skill-c': { ...checked, skillPath: 'skills/skill-c/SKILL.md' },
        };
        vi.mocked(skillLock.addSkillToLock).mockImplementation(async (name, entry) => {
          lock[name] = entry as skillLock.SkillLockEntry;
        });
        vi.mocked(blob.getSkillFolderHashFromTree).mockImplementation((_tree, path) =>
          path.includes('skill-c') ? 'new' : 'same'
        );

        const mockTree = () => {
          vi.mocked(blob.fetchRepoTree).mockResolvedValue({
            sha: 'rootsha',
            branch: 'main',
            tree: ['skill-a', 'skill-c'].map((name) => ({
              path: `skills/${name}/SKILL.md`,
              type: 'blob',
              sha: name,
            })),
          });
        };

        const checkOut = await output(lock, () => {
          mockTree();
          return runUpdate(['-g', '--json'], 'check');
        });
        const checkEntries = JSON.parse(checkOut.slice(checkOut.lastIndexOf('\n[') + 1));
        const base = { scope: 'global', source: 'owner/repo' };
        expect(checkEntries).toEqual([
          { ...base, name: 'skill-a', status: 'up_to_date', hash: 'same' },
          {
            ...base,
            name: 'skill-b',
            source: 'other/repo',
            status: 'skipped',
            hash: null,
            reason: 'No skill path recorded',
          },
          { ...base, name: 'skill-c', status: 'outdated', hash: 'same', latestHash: 'new' },
        ]);
        expect(process.exitCode).toBe(1);
        process.exitCode = undefined;

        // `output` serves this same object as the lock, so the update's writes show in the JSON.
        const out = await output(lock, () => {
          mockTree();
          return runUpdate(['-g', '-y', '--json']);
        });

        // The JSON array is the last thing printed; progress went to stderr.
        const entries = JSON.parse(out.slice(out.lastIndexOf('\n[') + 1));
        expect(entries).toEqual([
          { ...base, name: 'skill-a', status: 'up_to_date', hash: 'same' },
          {
            ...base,
            name: 'skill-b',
            source: 'other/repo',
            status: 'skipped',
            hash: null,
            reason: 'No skill path recorded',
          },
          { ...base, name: 'skill-c', status: 'updated', hash: 'new' },
        ]);
        expect(process.exitCode).toBeUndefined();
        vi.mocked(skillLock.addSkillToLock).mockReset();
        vi.mocked(blob.getSkillFolderHashFromTree).mockReset();
      });

      it('selects a skill by its installed folder name unless another name matches exactly', async () => {
        const webDesign = { ...checked, source: 'owner/design' };
        const select = async (lock: Record<string, skillLock.SkillLockEntry>, name: string) => {
          vi.mocked(blob.getSkillFolderHashFromTree).mockReturnValue('same');
          const out = await output(lock, () => runUpdate([name, '-g', '-y', '--json']));
          return JSON.parse(out.slice(out.lastIndexOf('\n[') + 1));
        };

        const lock = { 'Web Design': webDesign, 'skill-a': checked };
        const entry = { scope: 'global', status: 'up_to_date', hash: 'same' };
        const expected = [{ ...entry, name: 'Web Design', source: 'owner/design' }];
        expect(await select(lock, 'web-design')).toEqual(expected);
        expect(await select(lock, 'web design')).toEqual(expected);
        expect(await select(lock, 'web')).toEqual([]);
        expect(await select({ ...lock, 'web-design': checked }, 'web-design')).toEqual([
          { ...entry, name: 'web-design', source: 'owner/repo' },
        ]);
        // Both install into `web-design`, so the folder name does not say which one is meant.
        expect(await select({ ...lock, 'Web:Design': checked }, 'web-design')).toEqual([]);
        expect(await select({ '코드 리뷰': webDesign }, '코드-리뷰'.normalize('NFD'))).toEqual([
          { ...entry, name: '코드 리뷰', source: 'owner/design' },
        ]);
        vi.mocked(blob.getSkillFolderHashFromTree).mockReset();
      });

      it('reports failed checks and updates in JSON and requires -y only for update', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        const err = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
          await runUpdate(['--json']);

          expect(p.select).not.toHaveBeenCalled();
          expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([
            {
              status: 'failed',
              error: 'The --json flag requires --yes to run non-interactively.',
            },
          ]);
          expect(process.exitCode).toBe(1);

          process.exitCode = undefined;
          vi.mocked(skillLock.readSkillLock).mockResolvedValue({
            version: 3,
            skills: { 'skill-a': checked },
          });
          vi.mocked(blob.fetchRepoTree).mockResolvedValue(null);
          vi.mocked(git.cloneRepo).mockRejectedValue('offline');

          await runUpdate(['-g', '-y', '--json']);

          expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([
            {
              name: 'skill-a',
              scope: 'global',
              source: 'owner/repo',
              status: 'failed',
              hash: null,
              error: 'Failed to check skills from owner/repo',
            },
          ]);
          expect(process.exitCode).toBe(1);

          process.exitCode = undefined;
          vi.mocked(skillLock.readSkillLock).mockResolvedValue({
            version: 3,
            skills: {
              'skill-a': checked,
              'skill-b': unchecked,
              unselected: checked,
              private: {
                ...checked,
                source: 'https://user:secret@example.com/private.git',
                sourceType: 'git',
                sourceUrl: 'https://example.com/private.git',
              },
            },
          });
          await runUpdate(['-g', '--json', 'skill-a', 'skill-b', 'private'], 'check');
          expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([
            {
              name: 'skill-a',
              scope: 'global',
              source: 'owner/repo',
              status: 'failed',
              hash: null,
              error: 'Failed to check skills from owner/repo',
            },
            {
              name: 'skill-b',
              scope: 'global',
              source: 'other/repo',
              status: 'skipped',
              hash: null,
              reason: 'No skill path recorded',
            },
            {
              name: 'private',
              scope: 'global',
              source: null,
              status: 'failed',
              hash: null,
              error: 'Failed to check skill source',
            },
          ]);
          expect(process.exitCode).toBe(1);
        } finally {
          log.mockRestore();
          err.mockRestore();
        }
      });

      it.each(
        (['update', 'check'] as const).flatMap((mode) => [
          [mode, 'cannot be fetched', () => vi.mocked(git.cloneRepo).mockRejectedValue('offline')],
          [
            mode,
            'cannot be read after cloning',
            () => vi.mocked(skills.discoverSkills).mockRejectedValue('unreadable'),
          ],
        ])
      )('%s -g exits 1 when the source %s', async (mode, _title, fail) => {
        vi.mocked(git.cloneRepo).mockResolvedValue('/tmp/repo');
        fail();

        const out = await output({ 'skill-a': checked }, () => {
          vi.mocked(blob.fetchRepoTree).mockResolvedValue(null);
          return runUpdate(['-g', '-y'], mode);
        });

        expect(out).toContain('Failed to check skills from owner/repo');
        expect(out).toContain(`Failed to ${mode} 1 skill(s)`);
        expect(out).not.toContain('All global skills are up to date');
        expect(process.exitCode).toBe(1);
      });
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
  });

  describe('deletion filtering by selected skills', () => {
    it('only prompts for and removes selected deleted skills', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.mocked(p.confirm).mockResolvedValue(true);

      await promptDeletions(
        'owner/repo',
        ['alpha', 'beta'],
        false,
        { skills: ['alpha'] },
        {
          alpha: { skillPath: 'skills/alpha/SKILL.md' },
          beta: { skillPath: 'skills/beta/SKILL.md' },
        },
        '/tmp/repo'
      );

      const output = stripAnsi(logSpy.mock.calls.flat().join('\n'));
      logSpy.mockRestore();
      expect(remove.removeCommand).toHaveBeenCalledTimes(1);
      expect(remove.removeCommand).toHaveBeenCalledWith(
        ['alpha'],
        expect.objectContaining({ yes: true, global: false })
      );
      expect(output).toContain('alpha');
      expect(output).not.toContain('beta');
    });

    it('filters resolution deletions and reports to selected skill names', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const reportResult = vi.fn();

      const resolution = await checkAndPromptForDeletions(
        'owner/repo',
        ['alpha', 'beta', 'gamma', 'delta'],
        {
          alpha: { skillPath: 'skills/alpha/SKILL.md' },
          beta: { skillPath: 'skills/beta/SKILL.md' },
          gamma: { skillPath: 'skills/gamma/SKILL.md' },
          delta: { skillPath: 'skills/delta/SKILL.md' },
        },
        false,
        { skills: ['alpha', 'beta'], yes: true, reportResult },
        [
          { name: 'alpha', skillPath: 'skills/alpha/SKILL.md' },
          { name: 'delta', skillPath: 'skills/delta-a/SKILL.md' },
          { name: 'delta', skillPath: 'skills/delta-b/SKILL.md' },
        ]
      );

      const output = stripAnsi(logSpy.mock.calls.flat().join('\n'));
      logSpy.mockRestore();
      expect(resolution.deletedSkills).toEqual(['beta']);
      expect(resolution.ambiguousSkills).toEqual([]);
      expect(resolution.resolvedPaths.get('alpha')).toBe('skills/alpha/SKILL.md');
      expect(reportResult).toHaveBeenCalledTimes(1);
      expect(reportResult).toHaveBeenCalledWith('beta', 'skipped', 'Deleted upstream');
      expect(output).toContain('beta');
      expect(output).not.toContain('gamma');
      expect(output).not.toContain('delta');
    });

    it('filters deleted skills by selected names without a lock map (well-known flow)', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await promptDeletions('https://skills.example.com/pack', ['alpha', 'beta'], false, {
        skills: ['ALPHA'],
        yes: true,
      });
      const output = stripAnsi(logSpy.mock.calls.flat().join('\n'));
      logSpy.mockRestore();
      expect(output).toContain('alpha');
      expect(output).not.toContain('beta');
    });
  });

  describe('tips for --prune and --discover', () => {
    it('prints a --prune tip when interactive deletion is declined for project skills', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.mocked(p.confirm).mockResolvedValue(false);
      await promptDeletions('owner/repo', ['skill-b'], false, {}, undefined, '/tmp/repo');
      const output = stripAnsi(logSpy.mock.calls.flat().join('\n'));
      expect(output).toContain('npx skills update -p --prune');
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

    it('sanitizes terminal escape sequences in ambiguous and deleted skill notices', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await checkAndPromptForDeletions(
        'owner/\x1b]0;pwned-src\x07\x1b[2Jrepo',
        ['gone-\x1b]0;pwned-del\x07\x1b[2Jskill', 'dup-\x1b]0;pwned-dup\x07\x1b[2Jskill'],
        {
          'gone-\x1b]0;pwned-del\x07\x1b[2Jskill': { skillPath: 'skills/gone/SKILL.md' },
          'dup-\x1b]0;pwned-dup\x07\x1b[2Jskill': {
            skillPath: 'skills/old-dup/SKILL.md',
            skillName: 'dup',
          },
        },
        false,
        { yes: true },
        [
          { name: 'dup', skillPath: 'skills/dup-a/SKILL.md' },
          { name: 'dup', skillPath: 'skills/dup-b/SKILL.md' },
        ]
      );
      const rawOutput = logSpy.mock.calls.flat().join('\n');
      expect(rawOutput).not.toContain('pwned-src');
      expect(rawOutput).not.toContain('pwned-del');
      expect(rawOutput).not.toContain('pwned-dup');
      expect(rawOutput).not.toContain('\x1b]0;');
      expect(rawOutput).not.toContain('\x1b[2J');
      expect(rawOutput).not.toContain('\x07');
      const output = stripAnsi(rawOutput);
      expect(output).toContain('owner/repo');
      expect(output).toContain('gone-skill');
      expect(output).toContain('dup-skill');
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
      vi.mocked(blob.fetchTreeSkillFrontmatters).mockImplementation(
        async (_repo, _branch, candidates) =>
          candidates.map(({ blobSha }) => ({
            name: blobSha.replace('sha-', ''),
            metadata: undefined,
          }))
      );

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await updateGlobalSkills({ yes: true });
      const output = stripAnsi(logSpy.mock.calls.flat().join('\n'));
      expect(output).toContain(
        '7 new skills available from owner/repo: s1, s2, s3, s4, s5, and 2 more'
      );
      expect(output).toContain('npx skills update -g --discover');
      logSpy.mockRestore();
    });

    it('reads tree candidates, omits internal/unreadable/duplicate skills, and keeps public .agents/skills entries', async () => {
      const sha = (c: string) => c.repeat(40);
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
      const paths = [
        'skills/skill-a/SKILL.md',
        'skills/public-folder/SKILL.md',
        '.agents/skills/dev-copy/SKILL.md',
        '.agents/skills/agent-public/SKILL.md',
        'skills/unreadable/SKILL.md',
        'skills/dup-one/SKILL.md',
        'skills/dup-two/SKILL.md',
        '.agents/skills/internal-same-name/SKILL.md',
      ];
      vi.mocked(blob.fetchRepoTree).mockResolvedValue({
        sha: 'rootsha',
        branch: 'main',
        tree: paths.map((path, i) => ({ path, type: 'blob' as const, sha: sha(String(i)) })),
      });
      vi.mocked(blob.findSkillMdPaths).mockReturnValue(paths);
      vi.mocked(blob.getSkillFolderHashFromTree).mockReturnValue('same');
      vi.mocked(skills.isInternalSkill).mockImplementation(
        (metadata) => (metadata as { internal?: unknown } | undefined)?.internal === true
      );
      const frontmatterBySha = new Map([
        [sha('1'), { name: 'public-skill', metadata: undefined }],
        [sha('2'), { name: 'dev-copy', metadata: { internal: true } }],
        [sha('3'), { name: 'agent-public', metadata: undefined }],
        [sha('5'), { name: 'ambiguous-skill', metadata: undefined }],
        [sha('6'), { name: 'Ambiguous Skill', metadata: undefined }],
        [sha('7'), { name: 'public-skill', metadata: { internal: true } }],
      ]);
      vi.mocked(blob.fetchTreeSkillFrontmatters).mockImplementation(
        async (_repo, _branch, candidates) =>
          candidates.map(({ blobSha }) => frontmatterBySha.get(blobSha) ?? null)
      );

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await updateGlobalSkills({ yes: true });
      const output = stripAnsi(logSpy.mock.calls.flat().join('\n'));
      expect(output).toContain(
        '2 new skills available from owner/repo: public-skill, agent-public'
      );
      expect(output).not.toContain('dev-copy');
      expect(output).not.toContain('unreadable');
      expect(output).not.toContain('ambiguous-skill');
      expect(output).not.toContain('Ambiguous Skill');
      const requestedPaths = vi
        .mocked(blob.fetchTreeSkillFrontmatters)
        .mock.calls.flatMap(([, , candidates]) => candidates.map((c) => c.path));
      expect(requestedPaths).not.toContain('skills/skill-a/SKILL.md');
      logSpy.mockRestore();
    });

    it('checks root SKILL.md frontmatter for internal/public status and caps large candidate catalogs', async () => {
      const sha = (n: number) => n.toString(16).padStart(40, '0');
      const locked = {
        version: 3 as const,
        skills: {
          'skill-a': {
            source: 'owner/repo',
            skillPath: 'skills/skill-a/SKILL.md',
            sourceType: 'github' as const,
            skillFolderHash: 'same',
            installedAt: '',
            updatedAt: '',
          },
        },
      };
      vi.mocked(skillLock.readSkillLock).mockResolvedValue(locked);
      vi.mocked(blob.getSkillFolderHashFromTree).mockReturnValue('same');
      vi.mocked(skills.isInternalSkill).mockImplementation(
        (metadata) => (metadata as { internal?: unknown } | undefined)?.internal === true
      );

      // 1. Internal root SKILL.md must not be blindly suggested as an unnamed skill.
      const rootPaths = ['SKILL.md', 'skills/skill-a/SKILL.md'];
      vi.mocked(blob.fetchRepoTree).mockResolvedValue({
        sha: 'rootsha',
        branch: 'main',
        tree: rootPaths.map((path, i) => ({ path, type: 'blob' as const, sha: sha(i + 1) })),
      });
      vi.mocked(blob.findSkillMdPaths).mockReturnValue(rootPaths);
      vi.mocked(blob.fetchTreeSkillFrontmatters).mockResolvedValueOnce([
        { name: 'internal-root', metadata: { internal: true } },
      ]);

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      await updateGlobalSkills({ yes: true });
      let output = stripAnsi(logSpy.mock.calls.flat().join('\n'));
      expect(output).not.toContain('new skill available');
      expect(output).not.toContain('internal-root');

      // 2. Public root SKILL.md prints its declared name and hides nested skills.
      logSpy.mockClear();
      const rootWithNested = ['SKILL.md', 'skills/skill-a/SKILL.md', 'skills/nested/SKILL.md'];
      vi.mocked(blob.fetchRepoTree).mockResolvedValue({
        sha: 'rootsha',
        branch: 'main',
        tree: rootWithNested.map((path, i) => ({ path, type: 'blob' as const, sha: sha(i + 1) })),
      });
      vi.mocked(blob.findSkillMdPaths).mockReturnValue(rootWithNested);
      vi.mocked(blob.fetchTreeSkillFrontmatters).mockResolvedValueOnce([
        { name: 'root-public', metadata: undefined },
      ]);

      await updateGlobalSkills({ yes: true });
      output = stripAnsi(logSpy.mock.calls.flat().join('\n'));
      expect(output).toContain('1 new skill available from owner/repo: root-public');
      expect(output).not.toContain('nested');

      // 3. Large catalog with 50 untracked skills caps candidate reads at MAX_TREE_TIP_CANDIDATES.
      logSpy.mockClear();
      vi.mocked(blob.fetchTreeSkillFrontmatters).mockClear();
      const manyPaths = [
        'skills/skill-a/SKILL.md',
        ...Array.from({ length: 50 }, (_, i) => `skills/extra-${i}/SKILL.md`),
      ];
      vi.mocked(blob.fetchRepoTree).mockResolvedValue({
        sha: 'rootsha',
        branch: 'main',
        tree: manyPaths.map((path, i) => ({ path, type: 'blob' as const, sha: sha(i + 10) })),
      });
      vi.mocked(blob.findSkillMdPaths).mockReturnValue(manyPaths);
      vi.mocked(blob.fetchTreeSkillFrontmatters).mockImplementation(
        async (_repo, _branch, candidates) =>
          candidates.map((c) => ({
            name: c.path.split('/')[1]!,
            metadata: undefined,
          }))
      );

      await updateGlobalSkills({ yes: true });
      const fetchedBatch = vi.mocked(blob.fetchTreeSkillFrontmatters).mock.calls[0]?.[2];
      expect(fetchedBatch).toHaveLength(MAX_TREE_TIP_CANDIDATES);
      output = stripAnsi(logSpy.mock.calls.flat().join('\n'));
      expect(output).toContain(
        `${MAX_TREE_TIP_CANDIDATES} new skills available from owner/repo: extra-0, extra-1, extra-2, extra-3, extra-4, and ${MAX_TREE_TIP_CANDIDATES - 5} more`
      );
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
  });
});

describe('parseUpdateOptions', () => {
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
