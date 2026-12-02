import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as prompts from '@clack/prompts';
import { searchMultiselect } from '../../ui/search-multiselect.ts';
import { getCanonicalPath } from '../../agents/installer.ts';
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
vi.mock('../../ui/search-multiselect.ts', () => ({ searchMultiselect: vi.fn() }));
vi.mock('../../agents/detect.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agents/detect.ts')>()),
  detectAgent: vi.fn().mockResolvedValue({ isAgent: false }),
}));

describe('interactive global add', () => {
  const skillName = 'global-scope-skill';
  const description = 'Global scope regression';
  const content = `---\nname: ${skillName}\ndescription: ${description}\n---\n`;
  const installed = getCanonicalPath(skillName, { global: true });
  let root: string;
  let localSource: string;
  let originalCwd: string;
  let originalExitCode: typeof process.exitCode;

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
    vi.mocked(prompts.confirm).mockResolvedValueOnce(true);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
    await rm(installed, { recursive: true, force: true });
  });

  it('skips the Eve subagent prompt for an automatic global target', async () => {
    await mkdir(join(process.cwd(), 'agent', 'subagents', 'research'), { recursive: true });
    vi.mocked(prompts.multiselect).mockResolvedValueOnce(['', 'research']);

    await runAdd([localSource], { agent: ['*'], global: true, copy: true });

    expect(prompts.multiselect).not.toHaveBeenCalled();
    await expect(readFile(join(installed, 'SKILL.md'), 'utf8')).resolves.toBe(content);
    expect(process.exitCode).not.toBe(1);
  });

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
