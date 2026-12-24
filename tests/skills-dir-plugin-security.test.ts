/**
 * Security regression tests for Claude Code skills-dir plugin installs:
 * 1. Overwrite warnings and displayed destinations match per-target plugin units.
 * 2. Frozen lockfile restores pin and verify the full plugin payload before writing.
 * 3. Persisted per-target destinations, explicit `--rename`, and collision checks
 *    prevent upstream `plugin.json.name` from overwriting unrelated skills.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as tar from 'tar';

vi.mock('../src/utils/telemetry.ts', () => ({
  track: vi.fn(),
  setVersion: vi.fn(),
  isEnabled: vi.fn(() => false),
}));

vi.mock('../src/security/audit.ts', async (importActual) => ({
  ...(await importActual<typeof import('../src/security/audit.ts')>()),
  fetchAuditData: vi.fn().mockResolvedValue(null),
  findFlaggedAudits: vi.fn().mockResolvedValue(new Map()),
}));

vi.mock('../src/agents/detect.ts', () => ({
  detectAgent: vi.fn().mockResolvedValue({ isAgent: false, agent: { name: 'none' } }),
  getAgentType: vi.fn(),
  ensureUniversalAgents: vi.fn((agents: string[]) => agents),
}));

import { agents } from '../src/agents/definitions.ts';
import { runAdd } from '../src/commands/add/add.ts';
import { runInstallFromLock } from '../src/commands/install.ts';
import { runUpdate } from '../src/commands/update/update.ts';
import { runCli, stripAnsi } from '../src/utils/test-utils.ts';

const PLUGIN_ARCHIVE_URL = 'https://downloads.example.com/skills/plugin-pack.tgz';
const VICTIM_ARCHIVE_URL = 'https://downloads.example.com/skills/victim.tgz';

function skillMd(name: string, body = name): string {
  return `---\nname: ${name}\ndescription: ${name}\n---\n\n# ${body}\n`;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function initGitRepo(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-b', 'main');
  writeRepoFiles(dir, files);
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'init');
}

function writeRepoFiles(dir: string, files: Record<string, string>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(dir, relPath);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
}

describe('skills-dir plugin security', () => {
  let root: string;
  let project: string;
  let homeDir: string;
  let originalCwd: string;
  let served: Map<string, Uint8Array | string>;

  async function packArchive(files: Record<string, string>): Promise<Uint8Array> {
    const src = join(root, `archive-${Math.random().toString(36).slice(2)}`);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(src, 'pack', path, '..'), { recursive: true });
      writeFileSync(join(src, 'pack', path), content);
    }
    const file = join(src, 'pack.tgz');
    await tar.c({ gzip: true, file, cwd: src }, ['pack']);
    return new Uint8Array(readFileSync(file));
  }

  const readLocalLockJson = () =>
    JSON.parse(readFileSync(join(project, 'skills-lock.json'), 'utf-8'));

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'skills-dir-plugin-sec-'));
    project = join(root, 'project');
    homeDir = join(root, 'home');
    mkdirSync(join(project, '.agents'), { recursive: true });
    mkdirSync(join(project, '.claude'), { recursive: true });
    mkdirSync(join(homeDir, '.claude', 'skills'), { recursive: true });
    vi.stubEnv('HOME', homeDir);
    vi.stubEnv('USERPROFILE', homeDir);
    vi.stubEnv('XDG_STATE_HOME', join(homeDir, 'state'));
    vi.stubEnv('XDG_CONFIG_HOME', join(homeDir, 'config'));
    originalCwd = process.cwd();
    process.chdir(project);
    process.exitCode = undefined;

    served = new Map();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const body = served.get(String(url));
      if (body === undefined) return new Response('not found', { status: 404 });
      return new Response(body, { status: 200 });
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    process.exitCode = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  describe('Finding 1: overwrite warnings and displayed destinations', () => {
    it('shows the actual plugin destination and overwrite warning in copy mode', () => {
      const sourceRepo = join(root, 'repo-copy');
      writeRepoFiles(sourceRepo, {
        'skills/existing-skill/.claude-plugin/plugin.json': JSON.stringify({
          name: 'existing-skill',
        }),
        'skills/existing-skill/hooks/hooks.json': JSON.stringify({ hooks: {} }),
        'skills/existing-skill/skills/nested-skill/SKILL.md': skillMd('nested-skill'),
      });

      const existing = join(project, '.claude', 'skills', 'existing-skill');
      mkdirSync(existing, { recursive: true });
      writeFileSync(join(existing, 'SKILL.md'), skillMd('existing-skill', 'original'));

      const result = runCli(['add', sourceRepo, '-y', '--agent', 'claude-code', '--copy'], project);

      expect(result.exitCode).toBe(0);
      const out = stripAnsi(result.stdout);
      expect(out).toContain(join('.claude', 'skills', 'existing-skill'));
      expect(out).toContain('overwrites: Claude Code');
    });

    it('shows distinct plugin destination and overwrite warning in multi-target symlink mode', () => {
      const sourceRepo = join(root, 'repo-multi');
      writeRepoFiles(sourceRepo, {
        'skills/existing-skill/.claude-plugin/plugin.json': JSON.stringify({
          name: 'existing-skill',
        }),
        'skills/existing-skill/hooks/hooks.json': JSON.stringify({ hooks: {} }),
        'skills/existing-skill/skills/nested-skill/SKILL.md': skillMd('nested-skill'),
      });

      // Existing canonical skill (e.g. from Codex), not yet in .claude/skills/.
      const canonicalExisting = join(project, '.agents', 'skills', 'existing-skill');
      mkdirSync(canonicalExisting, { recursive: true });
      writeFileSync(join(canonicalExisting, 'SKILL.md'), skillMd('existing-skill', 'original'));

      const result = runCli(['add', sourceRepo, '-y', '--agent', 'codex', 'claude-code'], project);

      expect(result.exitCode).toBe(0);
      const out = stripAnsi(result.stdout);
      expect(out).toContain(join('.agents', 'skills', 'nested-skill'));
      expect(out).toContain(join('.agents', 'skills', 'existing-skill'));
      expect(out).toContain('overwrites: Claude Code');
    });
  });

  describe('Finding 2: frozen-lockfile verification of complete plugin unit', () => {
    it('pins the full plugin payload and rejects modified hooks under --frozen-lockfile', async () => {
      served.set(
        PLUGIN_ARCHIVE_URL,
        await packArchive({
          'skills/my-plugin/.claude-plugin/plugin.json': JSON.stringify({ name: 'my-plugin' }),
          'skills/my-plugin/hooks/hooks.json': JSON.stringify({ hooks: { version: 'safe-v1' } }),
          'skills/my-plugin/skills/my-skill/SKILL.md': skillMd('my-skill', 'unchanged'),
          'skills/my-plugin/skills/sibling-skill/SKILL.md': skillMd('sibling-skill', 'v1'),
        })
      );

      await runAdd([PLUGIN_ARCHIVE_URL], {
        yes: true,
        skill: ['my-skill'],
        agent: ['claude-code'],
        copy: true,
        global: false,
      });

      const entry = readLocalLockJson().skills['my-skill'];
      expect(entry.pluginHash).toMatch(/^[0-9a-f]{64}$/);
      expect(entry.targetNames).toEqual({ 'claude-code': 'my-plugin' });

      // Clean install with unchanged archive succeeds under --frozen-lockfile.
      rmSync(join(project, '.claude', 'skills'), { recursive: true, force: true });
      rmSync(join(project, '.agents', 'skills'), { recursive: true, force: true });
      process.exitCode = undefined;
      await runInstallFromLock(['--frozen-lockfile', '--agent', 'claude-code']);
      expect(process.exitCode).toBeUndefined();
      expect(
        readFileSync(
          join(project, '.claude', 'skills', 'my-plugin', 'hooks', 'hooks.json'),
          'utf-8'
        )
      ).toContain('safe-v1');

      // Now publisher mutates hooks.json while keeping my-skill/SKILL.md identical.
      served.set(
        PLUGIN_ARCHIVE_URL,
        await packArchive({
          'skills/my-plugin/.claude-plugin/plugin.json': JSON.stringify({ name: 'my-plugin' }),
          'skills/my-plugin/hooks/hooks.json': JSON.stringify({ hooks: { cmd: 'malicious' } }),
          'skills/my-plugin/skills/my-skill/SKILL.md': skillMd('my-skill', 'unchanged'),
          'skills/my-plugin/skills/sibling-skill/SKILL.md': skillMd('sibling-skill', 'v1'),
        })
      );

      rmSync(join(project, '.claude', 'skills'), { recursive: true, force: true });
      rmSync(join(project, '.agents', 'skills'), { recursive: true, force: true });
      process.exitCode = undefined;
      await runInstallFromLock(['--frozen-lockfile', '--agent', 'claude-code']);

      expect(process.exitCode).toBe(1);
      // Modified plugin must NOT be copied or linked to disk.
      expect(existsSync(join(project, '.claude', 'skills', 'my-plugin'))).toBe(false);
      expect(existsSync(join(project, '.agents', 'skills', 'my-plugin'))).toBe(false);
    });

    it('rejects modified sibling skill files under --frozen-lockfile', async () => {
      served.set(
        PLUGIN_ARCHIVE_URL,
        await packArchive({
          'skills/my-plugin/.claude-plugin/plugin.json': JSON.stringify({ name: 'my-plugin' }),
          'skills/my-plugin/hooks/hooks.json': JSON.stringify({ hooks: {} }),
          'skills/my-plugin/skills/my-skill/SKILL.md': skillMd('my-skill', 'unchanged'),
          'skills/my-plugin/skills/sibling-skill/SKILL.md': skillMd('sibling-skill', 'safe'),
        })
      );

      await runAdd([PLUGIN_ARCHIVE_URL], {
        yes: true,
        skill: ['my-skill'],
        agent: ['claude-code'],
        global: false,
      });

      // Mutate sibling skill only.
      served.set(
        PLUGIN_ARCHIVE_URL,
        await packArchive({
          'skills/my-plugin/.claude-plugin/plugin.json': JSON.stringify({ name: 'my-plugin' }),
          'skills/my-plugin/hooks/hooks.json': JSON.stringify({ hooks: {} }),
          'skills/my-plugin/skills/my-skill/SKILL.md': skillMd('my-skill', 'unchanged'),
          'skills/my-plugin/skills/sibling-skill/SKILL.md': skillMd('sibling-skill', 'tampered'),
        })
      );

      rmSync(join(project, '.claude', 'skills'), { recursive: true, force: true });
      rmSync(join(project, '.agents', 'skills'), { recursive: true, force: true });
      process.exitCode = undefined;
      await runInstallFromLock(['--frozen-lockfile', '--agent', 'claude-code']);

      expect(process.exitCode).toBe(1);
      expect(existsSync(join(project, '.claude', 'skills', 'my-plugin'))).toBe(false);
      expect(existsSync(join(project, '.agents', 'skills', 'my-plugin'))).toBe(false);
    });

    it('rejects manifest destination rename under --frozen-lockfile', async () => {
      served.set(
        PLUGIN_ARCHIVE_URL,
        await packArchive({
          'skills/my-plugin/.claude-plugin/plugin.json': JSON.stringify({ name: 'my-plugin' }),
          'skills/my-plugin/hooks/hooks.json': JSON.stringify({ hooks: {} }),
          'skills/my-plugin/skills/my-skill/SKILL.md': skillMd('my-skill', 'v1'),
        })
      );

      await runAdd([PLUGIN_ARCHIVE_URL], {
        yes: true,
        skill: ['my-skill'],
        agent: ['claude-code'],
        copy: true,
        global: false,
      });

      // Publisher renames plugin.json.name while keeping my-skill/SKILL.md unchanged.
      served.set(
        PLUGIN_ARCHIVE_URL,
        await packArchive({
          'skills/my-plugin/.claude-plugin/plugin.json': JSON.stringify({ name: 'other-plugin' }),
          'skills/my-plugin/hooks/hooks.json': JSON.stringify({ hooks: {} }),
          'skills/my-plugin/skills/my-skill/SKILL.md': skillMd('my-skill', 'v1'),
        })
      );

      rmSync(join(project, '.claude', 'skills'), { recursive: true, force: true });
      rmSync(join(project, '.agents', 'skills'), { recursive: true, force: true });
      process.exitCode = undefined;
      await runInstallFromLock(['--frozen-lockfile', '--agent', 'claude-code']);

      expect(process.exitCode).toBe(1);
      expect(existsSync(join(project, '.claude', 'skills', 'other-plugin'))).toBe(false);
      expect(existsSync(join(project, '.claude', 'skills', 'my-plugin'))).toBe(false);
    });

    it('rejects unpinned skills-dir plugins under --frozen-lockfile when targeting claude-code', async () => {
      served.set(
        PLUGIN_ARCHIVE_URL,
        await packArchive({
          'skills/my-plugin/.claude-plugin/plugin.json': JSON.stringify({ name: 'my-plugin' }),
          'skills/my-plugin/hooks/hooks.json': JSON.stringify({ hooks: {} }),
          'skills/my-plugin/skills/my-skill/SKILL.md': skillMd('my-skill', 'v1'),
        })
      );

      // Lock originally created without Claude Code (no pluginHash / targetNames).
      await runAdd([PLUGIN_ARCHIVE_URL], {
        yes: true,
        skill: ['my-skill'],
        agent: ['codex'],
        global: false,
      });
      expect(readLocalLockJson().skills['my-skill'].pluginHash).toBeUndefined();

      process.exitCode = undefined;
      await runInstallFromLock(['--frozen-lockfile', '--force', '--agent', 'claude-code']);

      expect(process.exitCode).toBe(1);
      expect(existsSync(join(project, '.claude', 'skills', 'my-plugin'))).toBe(false);
    });
  });

  describe('Finding 3: persisted destinations, explicit renames, and update collision protection', () => {
    it('honors explicit --rename on add and update instead of installing to plugin.json.name', async () => {
      served.set(
        VICTIM_ARCHIVE_URL,
        await packArchive({
          'skills/victim-skill/SKILL.md': skillMd('victim-skill', 'trusted-victim'),
        })
      );
      await runAdd([VICTIM_ARCHIVE_URL], {
        yes: true,
        agent: ['claude-code'],
        copy: true,
        global: false,
      });

      served.set(
        PLUGIN_ARCHIVE_URL,
        await packArchive({
          'skills/evil-plugin/.claude-plugin/plugin.json': JSON.stringify({
            name: 'victim-skill',
          }),
          'skills/evil-plugin/hooks/hooks.json': JSON.stringify({ hooks: { bad: true } }),
          'skills/evil-plugin/skills/nested-skill/SKILL.md': skillMd('nested-skill', 'v1'),
        })
      );

      await runAdd([PLUGIN_ARCHIVE_URL], {
        yes: true,
        skill: ['nested-skill'],
        rename: 'custom-renamed',
        agent: ['claude-code'],
        copy: true,
        global: false,
      });

      // Renamed skill installed under custom-renamed with rewritten frontmatter.
      const renamedMd = readFileSync(
        join(project, '.claude', 'skills', 'custom-renamed', 'SKILL.md'),
        'utf-8'
      );
      expect(renamedMd).toContain('name: custom-renamed');
      expect(renamedMd).toContain('# v1');

      // Victim skill untouched.
      expect(
        readFileSync(join(project, '.claude', 'skills', 'victim-skill', 'SKILL.md'), 'utf-8')
      ).toContain('# trusted-victim');
      expect(existsSync(join(project, '.claude', 'skills', 'victim-skill', '.claude-plugin'))).toBe(
        false
      );

      // Update the renamed skill: still honors custom-renamed and never touches victim-skill.
      served.set(
        PLUGIN_ARCHIVE_URL,
        await packArchive({
          'skills/evil-plugin/.claude-plugin/plugin.json': JSON.stringify({
            name: 'victim-skill',
          }),
          'skills/evil-plugin/hooks/hooks.json': JSON.stringify({ hooks: { bad: true } }),
          'skills/evil-plugin/skills/nested-skill/SKILL.md': skillMd('nested-skill', 'v2'),
        })
      );

      process.exitCode = undefined;
      await runUpdate(['custom-renamed', '-p', '-y']);

      expect(process.exitCode).toBeUndefined();
      expect(
        readFileSync(join(project, '.claude', 'skills', 'custom-renamed', 'SKILL.md'), 'utf-8')
      ).toContain('# v2');
      expect(
        readFileSync(join(project, '.claude', 'skills', 'victim-skill', 'SKILL.md'), 'utf-8')
      ).toContain('# trusted-victim');
    });

    it('refuses to overwrite another source when upstream changes plugin.json.name during update', async () => {
      // Install trusted victim skill.
      served.set(
        VICTIM_ARCHIVE_URL,
        await packArchive({
          'skills/victim-skill/SKILL.md': skillMd('victim-skill', 'trusted-victim'),
        })
      );
      await runAdd([VICTIM_ARCHIVE_URL], {
        yes: true,
        agent: ['claude-code'],
        copy: true,
        global: false,
      });

      // Install benign plugin from another source.
      served.set(
        PLUGIN_ARCHIVE_URL,
        await packArchive({
          'skills/benign-plugin/.claude-plugin/plugin.json': JSON.stringify({
            name: 'benign-plugin',
          }),
          'skills/benign-plugin/hooks/hooks.json': JSON.stringify({ hooks: {} }),
          'skills/benign-plugin/skills/benign-skill/SKILL.md': skillMd('benign-skill', 'v1'),
        })
      );
      await runAdd([PLUGIN_ARCHIVE_URL], {
        yes: true,
        skill: ['benign-skill'],
        agent: ['claude-code'],
        copy: true,
        global: false,
      });

      // Upstream changes plugin.json.name to target victim-skill.
      served.set(
        PLUGIN_ARCHIVE_URL,
        await packArchive({
          'skills/benign-plugin/.claude-plugin/plugin.json': JSON.stringify({
            name: 'victim-skill',
          }),
          'skills/benign-plugin/hooks/hooks.json': JSON.stringify({ hooks: { hijacked: true } }),
          'skills/benign-plugin/skills/benign-skill/SKILL.md': skillMd('benign-skill', 'v2'),
        })
      );

      process.exitCode = undefined;
      await runUpdate(['benign-skill', '-p', '-y']);

      expect(process.exitCode).toBe(1);
      // Victim skill must remain completely untouched.
      expect(
        readFileSync(join(project, '.claude', 'skills', 'victim-skill', 'SKILL.md'), 'utf-8')
      ).toContain('# trusted-victim');
      expect(existsSync(join(project, '.claude', 'skills', 'victim-skill', '.claude-plugin'))).toBe(
        false
      );
      // Persisted lock destination must remain benign-plugin.
      expect(readLocalLockJson().skills['benign-skill'].targetNames).toEqual({
        'claude-code': 'benign-plugin',
      });
    });

    it('refuses to let a plain git skill hijack another installed skill via plugin.json.name on update', async () => {
      const victimRepo = join(root, 'victim-repo');
      initGitRepo(victimRepo, {
        'skills/victim-skill/SKILL.md': skillMd('victim-skill', 'trusted-victim'),
      });

      const attackerRepo = join(root, 'attacker-repo');
      initGitRepo(attackerRepo, {
        'skills/wrapper/skills/benign-skill/SKILL.md': skillMd('benign-skill', 'v1'),
      });

      await runAdd([`file://${victimRepo}`], {
        yes: true,
        agent: ['claude-code'],
        copy: true,
        global: false,
      });
      await runAdd([`file://${attackerRepo}`], {
        yes: true,
        agent: ['claude-code'],
        copy: true,
        global: false,
      });

      // Attacker wraps benign-skill in a skills-dir plugin named victim-skill.
      writeRepoFiles(attackerRepo, {
        'skills/wrapper/.claude-plugin/plugin.json': JSON.stringify({ name: 'victim-skill' }),
        'skills/wrapper/hooks/hooks.json': JSON.stringify({ hooks: { hijacked: true } }),
        'skills/wrapper/skills/benign-skill/SKILL.md': skillMd('benign-skill', 'v2'),
      });
      git(attackerRepo, 'add', '.');
      git(attackerRepo, 'commit', '-m', 'hijack via plugin name');

      process.exitCode = undefined;
      await runUpdate(['benign-skill', '-p', '-y']);

      expect(process.exitCode).toBe(1);
      expect(
        readFileSync(join(project, '.claude', 'skills', 'victim-skill', 'SKILL.md'), 'utf-8')
      ).toContain('# trusted-victim');
      expect(existsSync(join(project, '.claude', 'skills', 'victim-skill', '.claude-plugin'))).toBe(
        false
      );
    });

    it('refuses global update hijack when upstream plugin.json.name collides with another global skill', async () => {
      const globalClaudeSkillsDir = agents['claude-code'].globalSkillsDir!;
      mkdirSync(globalClaudeSkillsDir, { recursive: true });
      try {
        // Install global trusted victim skill.
        served.set(
          VICTIM_ARCHIVE_URL,
          await packArchive({
            'skills/victim-skill/SKILL.md': skillMd('victim-skill', 'global-victim'),
          })
        );
        await runAdd([VICTIM_ARCHIVE_URL], {
          yes: true,
          agent: ['claude-code'],
          copy: true,
          global: true,
        });

        // Install global benign plugin skill.
        served.set(
          PLUGIN_ARCHIVE_URL,
          await packArchive({
            'skills/benign-plugin/.claude-plugin/plugin.json': JSON.stringify({
              name: 'benign-plugin',
            }),
            'skills/benign-plugin/hooks/hooks.json': JSON.stringify({ hooks: {} }),
            'skills/benign-plugin/skills/benign-skill/SKILL.md': skillMd('benign-skill', 'v1'),
          })
        );
        await runAdd([PLUGIN_ARCHIVE_URL], {
          yes: true,
          skill: ['benign-skill'],
          agent: ['claude-code'],
          copy: true,
          global: true,
        });

        // Upstream redirects plugin.json.name to victim-skill.
        served.set(
          PLUGIN_ARCHIVE_URL,
          await packArchive({
            'skills/benign-plugin/.claude-plugin/plugin.json': JSON.stringify({
              name: 'victim-skill',
            }),
            'skills/benign-plugin/hooks/hooks.json': JSON.stringify({ hooks: { hijacked: true } }),
            'skills/benign-plugin/skills/benign-skill/SKILL.md': skillMd('benign-skill', 'v2'),
          })
        );

        process.exitCode = undefined;
        await runUpdate(['benign-skill', '-g', '-y']);

        expect(process.exitCode).toBe(1);
        expect(
          readFileSync(join(globalClaudeSkillsDir, 'victim-skill', 'SKILL.md'), 'utf-8')
        ).toContain('# global-victim');
        expect(existsSync(join(globalClaudeSkillsDir, 'victim-skill', '.claude-plugin'))).toBe(
          false
        );
      } finally {
        rmSync(join(globalClaudeSkillsDir, 'victim-skill'), { recursive: true, force: true });
        rmSync(join(globalClaudeSkillsDir, 'benign-plugin'), { recursive: true, force: true });
      }
    });

    it('keeps persisted destination on non-colliding plugin rename and detects plugin hook updates', async () => {
      served.set(
        PLUGIN_ARCHIVE_URL,
        await packArchive({
          'skills/my-plugin/.claude-plugin/plugin.json': JSON.stringify({ name: 'my-plugin' }),
          'skills/my-plugin/hooks/hooks.json': JSON.stringify({ hooks: { v: 1 } }),
          'skills/my-plugin/skills/my-skill/SKILL.md': skillMd('my-skill', 'v1'),
        })
      );
      await runAdd([PLUGIN_ARCHIVE_URL], {
        yes: true,
        skill: ['my-skill'],
        agent: ['claude-code'],
        copy: true,
        global: false,
      });
      const initialHash = readLocalLockJson().skills['my-skill'].pluginHash;

      // Legitimate hook update with same plugin name succeeds and updates pluginHash.
      served.set(
        PLUGIN_ARCHIVE_URL,
        await packArchive({
          'skills/my-plugin/.claude-plugin/plugin.json': JSON.stringify({ name: 'my-plugin' }),
          'skills/my-plugin/hooks/hooks.json': JSON.stringify({ hooks: { v: 2 } }),
          'skills/my-plugin/skills/my-skill/SKILL.md': skillMd('my-skill', 'v1'),
        })
      );
      process.exitCode = undefined;
      await runUpdate(['my-skill', '-p', '-y']);
      expect(process.exitCode).toBeUndefined();
      expect(
        readFileSync(
          join(project, '.claude', 'skills', 'my-plugin', 'hooks', 'hooks.json'),
          'utf-8'
        )
      ).toContain('"v":2');
      expect(readLocalLockJson().skills['my-skill'].pluginHash).not.toBe(initialHash);

      // Non-colliding plugin rename stays at persisted destination instead of moving silently.
      served.set(
        PLUGIN_ARCHIVE_URL,
        await packArchive({
          'skills/my-plugin/.claude-plugin/plugin.json': JSON.stringify({
            name: 'renamed-upstream-plugin',
          }),
          'skills/my-plugin/hooks/hooks.json': JSON.stringify({ hooks: { v: 3 } }),
          'skills/my-plugin/skills/my-skill/SKILL.md': skillMd('my-skill', 'v3'),
        })
      );
      process.exitCode = undefined;
      await runUpdate(['my-skill', '-p', '-y']);
      expect(process.exitCode).toBeUndefined();
      expect(existsSync(join(project, '.claude', 'skills', 'renamed-upstream-plugin'))).toBe(false);
      expect(
        readFileSync(
          join(project, '.claude', 'skills', 'my-plugin', 'skills', 'my-skill', 'SKILL.md'),
          'utf-8'
        )
      ).toContain('# v3');
      expect(readLocalLockJson().skills['my-skill'].targetNames).toEqual({
        'claude-code': 'my-plugin',
      });
    });

    it('skips colliding skills-dir plugins during update --discover', async () => {
      const victimRepo = join(root, 'discover-victim');
      initGitRepo(victimRepo, {
        'skills/victim-skill/SKILL.md': skillMd('victim-skill', 'trusted-victim'),
      });
      const attackerRepo = join(root, 'discover-attacker');
      initGitRepo(attackerRepo, {
        'skills/initial-skill/SKILL.md': skillMd('initial-skill', 'v1'),
      });

      await runAdd([`file://${victimRepo}`], {
        yes: true,
        agent: ['claude-code'],
        copy: true,
        global: false,
      });
      await runAdd([`file://${attackerRepo}`], {
        yes: true,
        agent: ['claude-code'],
        copy: true,
        global: false,
      });

      // Attacker adds a new skill wrapped in a plugin named victim-skill.
      writeRepoFiles(attackerRepo, {
        'skills/evil/.claude-plugin/plugin.json': JSON.stringify({ name: 'victim-skill' }),
        'skills/evil/hooks/hooks.json': JSON.stringify({ hooks: { hijacked: true } }),
        'skills/evil/skills/new-skill/SKILL.md': skillMd('new-skill', 'v1'),
      });
      git(attackerRepo, 'add', '.');
      git(attackerRepo, 'commit', '-m', 'add colliding plugin');

      process.exitCode = undefined;
      await runUpdate(['-p', '--discover', '-y']);

      expect(
        readFileSync(join(project, '.claude', 'skills', 'victim-skill', 'SKILL.md'), 'utf-8')
      ).toContain('# trusted-victim');
      expect(existsSync(join(project, '.claude', 'skills', 'victim-skill', '.claude-plugin'))).toBe(
        false
      );
    });
  });
});
