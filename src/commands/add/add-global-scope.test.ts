import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as prompts from '@clack/prompts';
import { agents, detectInstalledAgents } from '../../agents/definitions.ts';
import { getCanonicalPath } from '../../agents/installer.ts';
import { wellKnownProvider } from '../../sources/wellknown.ts';
import { searchMultiselect } from '../../ui/search-multiselect.ts';
import { stripAnsi } from '../../utils/test-utils.ts';
import { runAdd } from './add.ts';

vi.mock('@clack/prompts', async (importOriginal) => {
  const actual = await importOriginal<typeof prompts>();
  return {
    ...actual,
    intro: vi.fn(),
    outro: vi.fn(),
    note: vi.fn(),
    confirm: vi.fn().mockResolvedValue(false),
    select: vi.fn(),
    multiselect: vi.fn(),
    spinner: () => ({ start: vi.fn(), stop: vi.fn(), clear: vi.fn() }),
    log: {
      ...actual.log,
      info: vi.fn(),
      message: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
  };
});
vi.mock('../../agents/definitions.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agents/definitions.ts')>()),
  detectInstalledAgents: vi.fn().mockResolvedValue([]),
}));
vi.mock('../../agents/detect.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agents/detect.ts')>()),
  detectAgent: vi.fn().mockResolvedValue({ isAgent: false }),
}));
vi.mock('../../ui/search-multiselect.ts', () => ({ searchMultiselect: vi.fn() }));

describe('interactive global add', () => {
  const skillName = 'global-scope-skill';
  const description = 'Global scope regression';
  const content = `---\nname: ${skillName}\ndescription: ${description}\n---\n`;
  const installed = getCanonicalPath(skillName, { global: true });
  let root: string;
  let localSource: string;
  let originalCwd: string;
  let originalExitCode: typeof process.exitCode;

  function mockWellKnownSource(): string {
    const url = 'https://registry.example.com';
    const skill = {
      name: skillName,
      installName: skillName,
      description,
      content,
      sourceUrl: `${url}/.well-known/agent-skills/${skillName}/SKILL.md`,
    };
    vi.spyOn(wellKnownProvider, 'discoverSkills').mockResolvedValue([
      {
        ...skill,
        filePaths: ['SKILL.md'],
        load: async () => ({
          ...skill,
          files: new Map([['SKILL.md', content]]),
          indexEntry: { name: skillName, description, files: ['SKILL.md'] },
        }),
      },
    ]);
    return url;
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.stubEnv('DISABLE_TELEMETRY', '1');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('Unexpected process.exit');
    });
    root = await mkdtemp(join(tmpdir(), 'skills-global-scope-'));
    localSource = join(root, 'source');
    const project = join(root, 'project');
    await mkdir(localSource);
    await mkdir(project);
    await writeFile(join(localSource, 'SKILL.md'), content);
    originalCwd = process.cwd();
    originalExitCode = process.exitCode;
    process.chdir(project);
    vi.mocked(detectInstalledAgents).mockResolvedValue([]);
    vi.mocked(prompts.confirm).mockResolvedValueOnce(true);
    vi.mocked(prompts.select).mockResolvedValue(true);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
    await rm(installed, { recursive: true, force: true });
  });

  it.each(['local', 'well-known'])(
    'keeps agents picked before choosing Global for a %s source',
    async (sourceType) => {
      const source = sourceType === 'well-known' ? mockWellKnownSource() : localSource;
      // With no detected agents, the picker has no locked section and runs before the scope prompt.
      vi.mocked(searchMultiselect).mockResolvedValueOnce(['codex', 'promptscript']);

      await runAdd([source], { copy: true });

      await expect(readFile(join(installed, 'SKILL.md'), 'utf8')).resolves.toBe(content);
      expect(prompts.log.message).toHaveBeenCalledWith(
        expect.stringContaining('PromptScript does not support global skill installation')
      );
      expect(process.exitCode).toBe(1);
    }
  );

  const globalAgentCount = Object.values(agents).filter(
    (agent) => agent.globalSkillsDir !== undefined
  ).length;

  it.each([
    {
      selection: 'agent detection',
      wildcard: false,
      summary: expect.stringMatching(/^Installing to: .*\bCodex\b/),
    },
    {
      selection: 'the agent wildcard',
      wildcard: true,
      summary: `Installing to all ${globalAgentCount} agents`,
    },
  ])(
    'reports final Well-Known targets after choosing Global with $selection',
    async ({ wildcard, summary }) => {
      vi.mocked(detectInstalledAgents).mockResolvedValue(['promptscript']);

      await runAdd([mockWellKnownSource()], { copy: true, ...(wildcard && { agent: ['*'] }) });

      expect(prompts.select).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Installation scope' })
      );
      const info = vi.mocked(prompts.log.info).mock.calls.map(([line]) => stripAnsi(String(line)));
      const destinations = info.filter((line) => line.startsWith('Installing to'));
      expect(destinations).toEqual([summary]);
      expect(destinations.join('\n')).not.toContain('PromptScript');
      expect(info.filter((line) => line.endsWith(': no global skills directory'))).toEqual([
        expect.stringContaining('PromptScript'),
      ]);
      expect(prompts.log.error).not.toHaveBeenCalled();
      await expect(readFile(join(installed, 'SKILL.md'), 'utf8')).resolves.toBe(content);
    }
  );

  it.each([true, undefined])(
    'skips the automatic Eve subagent prompt when Global is selected (flag: %s)',
    async (global) => {
      await mkdir(join(process.cwd(), 'agent', 'subagents', 'research'), { recursive: true });
      vi.mocked(prompts.multiselect).mockResolvedValueOnce(['', 'research']);

      await runAdd([localSource], { agent: ['*'], global, copy: true });

      expect(prompts.multiselect).not.toHaveBeenCalled();
      await expect(readFile(join(installed, 'SKILL.md'), 'utf8')).resolves.toBe(content);
      expect(process.exitCode).not.toBe(1);
    }
  );

  it('reports named Eve as unsupported globally without asking for a project subagent', async () => {
    await mkdir(join(process.cwd(), 'agent', 'subagents', 'research'), { recursive: true });
    vi.mocked(prompts.multiselect).mockResolvedValueOnce(['', 'research']);

    await runAdd([localSource], { agent: ['eve'], global: true, copy: true });

    expect(prompts.multiselect).not.toHaveBeenCalled();
    expect(prompts.log.message).toHaveBeenCalledWith(
      expect.stringContaining('Eve does not support global skill installation')
    );
    expect(process.exitCode).toBe(1);
  });

  it('offers only globally supported agents when none are detected', async () => {
    vi.mocked(searchMultiselect).mockResolvedValueOnce(['codex']);

    await runAdd([localSource], { global: true, copy: true });

    const choices = vi.mocked(searchMultiselect).mock.calls[0]![0].items.map((item) => item.value);
    expect(choices).toContain('codex');
    expect(choices).not.toContain('promptscript');
  });
});
