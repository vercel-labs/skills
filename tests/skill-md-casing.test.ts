import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { discoverSkills, findSkillMdFile, hasSkillMd } from '../src/skills/discovery.ts';
import { getSkillRepoPaths, sourceSkillHash } from '../src/commands/add/pipeline.ts';
import {
  installSkillForAgent,
  listInstalledSkills,
  setInstalledSkillName,
} from '../src/agents/installer.ts';
import { getLockedSkillState } from '../src/lock/local.ts';

const LOWERCASE_SKILL = '---\nname: logs-support\ndescription: Support logs skill\n---\n# Logs\n';

describe('lowercase skill.md discovery and path preservation (#1220)', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'skills-casing-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('discovers lowercase skill.md and preserves exact filename casing in repo paths', async () => {
    const repo = join(root, 'repo');
    const skillDir = join(repo, 'logs-support');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'skill.md'), LOWERCASE_SKILL);

    expect(await hasSkillMd(skillDir)).toBe(true);
    expect(await findSkillMdFile(skillDir)).toBe(join(skillDir, 'skill.md'));

    const discovered = await discoverSkills(repo);
    expect(discovered).toHaveLength(1);
    expect(discovered[0]!.name).toBe('logs-support');
    expect(discovered[0]!.skillMdFile).toBe('skill.md');

    const repoPaths = getSkillRepoPaths(
      { skills: discovered, tempDir: repo, blobResult: null },
      discovered
    );
    expect(repoPaths['logs-support']).toBe('logs-support/skill.md');
  });

  it('preserves lowercase skill.md for a root-level skill', async () => {
    const repo = join(root, 'root-repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, 'skill.md'), LOWERCASE_SKILL);

    const discovered = await discoverSkills(repo);
    expect(discovered).toHaveLength(1);
    expect(discovered[0]!.skillMdFile).toBe('skill.md');

    const repoPaths = getSkillRepoPaths(
      { skills: discovered, tempDir: repo, blobResult: null },
      discovered
    );
    expect(repoPaths['logs-support']).toBe('skill.md');
  });

  it('installs and lists a skill whose entrypoint is lowercase skill.md', async () => {
    const repo = join(root, 'repo');
    const project = join(root, 'project');
    const skillDir = join(repo, 'logs-support');
    mkdirSync(skillDir, { recursive: true });
    mkdirSync(join(project, '.claude'), { recursive: true });
    writeFileSync(join(skillDir, 'skill.md'), LOWERCASE_SKILL);

    const discovered = await discoverSkills(repo);
    const result = await installSkillForAgent(discovered[0]!, 'claude-code', {
      global: false,
      cwd: project,
      mode: 'copy',
    });
    expect(result.success).toBe(true);

    const installed = await listInstalledSkills({ global: false, cwd: project });
    expect(installed.map((s) => s.name)).toContain('logs-support');
  });

  it('tracks locked state and renamed hash for a lowercase skill.md install', async () => {
    const repo = join(root, 'repo');
    const project = join(root, 'project');
    const skillDir = join(repo, 'logs-support');
    mkdirSync(skillDir, { recursive: true });
    mkdirSync(join(project, '.claude'), { recursive: true });
    writeFileSync(join(skillDir, 'skill.md'), LOWERCASE_SKILL);

    const [discovered] = await discoverSkills(repo);
    const renamed = { ...discovered!, name: 'renamed-logs', renamedFrom: 'logs-support' };
    const result = await installSkillForAgent(renamed, 'claude-code', {
      global: false,
      cwd: project,
      mode: 'copy',
    });
    expect(result.success).toBe(true);
    await setInstalledSkillName(result.canonicalPath ?? result.path, renamed.name);

    const computedHash = await sourceSkillHash(renamed);
    const state = await getLockedSkillState(
      renamed.name,
      { computedHash },
      project,
      result.canonicalPath ?? result.path
    );
    expect(state).toBe('tracked');
  });
});
