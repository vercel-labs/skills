import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installSkillForAgent, setInstalledSkillName } from '../src/agents/installer.ts';
import { getSkillRepoPaths, sourceSkillHash } from '../src/commands/add/pipeline.ts';
import { getLockedSkillState } from '../src/lock/local.ts';
import { discoverSkills } from '../src/skills/discovery.ts';

const LOWERCASE_SKILL = '---\nname: logs-support\ndescription: Support logs skill\n---\n# Logs\n';

describe('lowercase skill.md discovery and path preservation (#1220)', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'skills-casing-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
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
