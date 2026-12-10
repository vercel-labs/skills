import { access, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { installWellKnownSkillForAgent } from '../src/agents/installer.ts';
import { collectInstalled, installToTargets } from '../src/commands/add/pipeline.ts';
import type { WellKnownSkill } from '../src/sources/wellknown.ts';

describe('installer copy mode', () => {
  it('skips a missing project agent directory for well-known installs and hashes a written copy', async () => {
    const root = await mkdtemp(join(tmpdir(), 'add-skill-copy-well-known-skip-'));
    const projectDir = join(root, 'project');
    await mkdir(projectDir, { recursive: true });

    try {
      const content = '---\nname: copy-well-known-skill\ndescription: test\n---\n';
      const wellKnown = {
        installName: 'copy-well-known-skill',
        description: 'test',
        content,
        files: new Map([['SKILL.md', content]]),
      } as unknown as WellKnownSkill;

      const single = await installWellKnownSkillForAgent(wellKnown, 'kiro-cli', {
        cwd: projectDir,
        mode: 'copy',
        global: false,
      });
      expect(single.success).toBe(true);
      expect(single.skipped).toBe(true);
      await expect(access(join(projectDir, '.kiro'))).rejects.toThrow();

      const skill = {
        name: wellKnown.installName,
        description: wellKnown.description,
        path: '',
        rawContent: content,
        wellKnown,
      };
      const results = await installToTargets(
        { skills: [], tempDir: null, blobResult: null },
        [skill],
        {
          global: false,
          cwd: projectDir,
          targets: [{ agent: 'kiro-cli' }, { agent: 'amp' }],
          mode: 'copy',
        }
      );

      expect(results[0]?.skipped).toBe(true);
      expect(results[1]?.skipped).toBeUndefined();
      const installed = await collectInstalled([skill], results);
      expect(installed).toHaveLength(1);
      expect(installed[0]?.hash).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
