import * as prompts from '@clack/prompts';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agents, getUniversalAgents, readsCanonicalGlobally } from '../../agents/definitions.js';
import * as skillLock from '../../lock/global.js';
import * as searchMultiselectModule from '../../ui/search-multiselect.js';
import { stripAnsi } from '../../utils/test-utils.js';
import { runAdd } from './add.js';
import { promptForAgents, promptForInstallScope, selectAgentsInteractive } from './targets.js';

// Mock dependencies
vi.mock('@clack/prompts', async (importOriginal) => {
  const actual = await importOriginal<typeof prompts>();
  return {
    ...actual,
    intro: vi.fn(),
    outro: vi.fn(),
    note: vi.fn(),
    select: vi.fn(),
    isCancel: (value: unknown): value is symbol => typeof value === 'symbol',
    confirm: vi.fn().mockResolvedValue(true),
    cancel: vi.fn(),
    spinner: () => ({ start: vi.fn(), stop: vi.fn(), clear: vi.fn() }),
    log: {
      ...actual.log,
      info: vi.fn(),
      message: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      step: vi.fn(),
      success: vi.fn(),
    },
  };
});
vi.mock('../../agents/definitions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agents/definitions.js')>()),
  detectInstalledAgents: vi.fn(),
}));
vi.mock('../../agents/detect.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agents/detect.js')>()),
  detectAgent: vi.fn().mockResolvedValue({ isAgent: false }),
}));
vi.mock('../../lock/global.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lock/global.js')>()),
  getLastSelectedAgents: vi.fn(),
  getLastSelectedScope: vi.fn(),
  saveSelectedScope: vi.fn(),
}));
vi.mock('../../ui/search-multiselect.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../ui/search-multiselect.js')>()),
  searchMultiselect: vi.fn(),
}));
vi.mock('../../utils/telemetry.js', () => ({
  isEnabled: vi.fn(() => false),
  setVersion: vi.fn(),
  track: vi.fn(),
}));
vi.mock('../../../package.json', () => ({
  default: { version: '1.0.0' },
}));

describe('promptForAgents', () => {
  // Cast to any to avoid AgentType validation in tests
  const choices: any[] = [
    { value: 'opencode', label: 'OpenCode' },
    { value: 'cursor', label: 'Cursor' },
    { value: 'claude-code', label: 'Claude Code' },
    { value: 'grok', label: 'Grok Build' },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should use default agents if all history agents are invalid', async () => {
    vi.mocked(skillLock.getLastSelectedAgents).mockResolvedValue(['invalid-agent']);
    vi.mocked(searchMultiselectModule.searchMultiselect).mockResolvedValue(['opencode']);

    await promptForAgents('Select agents', choices);

    // When history is invalid, should fall back to defaults (claude-code, opencode, codex, grok)
    // filtered by available choices
    expect(searchMultiselectModule.searchMultiselect).toHaveBeenCalledWith(
      expect.objectContaining({
        initialSelected: ['claude-code', 'opencode', 'grok'],
      })
    );
  });
});

describe('selectAgentsInteractive', () => {
  const promptArgs = () => vi.mocked(searchMultiselectModule.searchMultiselect).mock.calls[0]![0];
  const values = (items: Array<{ value: unknown }>) => items.map((item) => item.value);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(skillLock.getLastSelectedAgents).mockResolvedValue(undefined);
    vi.mocked(searchMultiselectModule.searchMultiselect).mockResolvedValue([]);
  });

  it('offers Antigravity as a selectable agent in global mode', async () => {
    await selectAgentsInteractive({ global: true });

    const { items, lockedSection } = promptArgs();
    expect(items).toContainEqual({
      value: 'antigravity',
      label: agents.antigravity.displayName,
      hint: agents.antigravity.globalSkillsDir,
    });
    expect(values(lockedSection!.items)).not.toContain('antigravity');
    expect(values(items)).not.toContain('antigravity-cli');

    const lockedUniversal = getUniversalAgents().filter(
      (a) => agents[a].globalSkillsDir && readsCanonicalGlobally(a)
    );
    expect(lockedUniversal).toContain('antigravity-cli');
    expect(values(lockedSection!.items)).toContain('codex');
    expect(lockedUniversal).toEqual(expect.arrayContaining(values(lockedSection!.items)));
    expect(lockedSection!.hiddenCount).toBe(lockedUniversal.length - lockedSection!.items.length);
  });

  it('keeps prior history over detected agents even when history has only universal agents', async () => {
    vi.mocked(skillLock.getLastSelectedAgents).mockResolvedValue(['cursor']);

    await selectAgentsInteractive({ global: true, installedAgents: ['claude-code'] });

    expect(promptArgs().initialSelected).toEqual([]);
  });

  it('sorts detected non-universal agents to the top of the selectable list', async () => {
    await selectAgentsInteractive({
      global: false,
      installedAgents: ['continue', 'trae'],
    });

    const itemValues = values(promptArgs().items);
    expect(itemValues.slice(0, 2)).toEqual(expect.arrayContaining(['continue', 'trae']));
  });

  it('offers CAT CLI as a selectable agent in both project and global scopes and prioritizes it when detected', async () => {
    await selectAgentsInteractive({ global: false, installedAgents: ['cat-cli'] });
    const projectArgs = promptArgs();
    expect(projectArgs.items).toContainEqual({
      value: 'cat-cli',
      label: agents['cat-cli'].displayName,
      hint: '.cat/skills',
    });
    expect(projectArgs.items[0]?.value).toBe('cat-cli');

    vi.mocked(searchMultiselectModule.searchMultiselect).mockClear();
    await selectAgentsInteractive({ global: true, installedAgents: ['cat-cli'] });
    const globalArgs = promptArgs();
    expect(globalArgs.items).toContainEqual({
      value: 'cat-cli',
      label: agents['cat-cli'].displayName,
      hint: agents['cat-cli'].globalSkillsDir,
    });
    expect(globalArgs.items[0]?.value).toBe('cat-cli');
  });
});

describe('promptForInstallScope', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('preselects the remembered scope and persists the newly chosen scope', async () => {
    vi.mocked(skillLock.getLastSelectedScope).mockResolvedValue('global');
    vi.mocked(prompts.select).mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    await expect(promptForInstallScope()).resolves.toBe(true);
    expect(prompts.select).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Installation scope', initialValue: true })
    );
    expect(skillLock.saveSelectedScope).toHaveBeenCalledWith('global');

    await expect(promptForInstallScope()).resolves.toBe(false);
    expect(skillLock.saveSelectedScope).toHaveBeenCalledWith('project');
  });

  it('omits initialValue when nothing is remembered and skips saving on cancel', async () => {
    vi.mocked(skillLock.getLastSelectedScope).mockResolvedValue(undefined);
    vi.mocked(prompts.select).mockResolvedValueOnce(true);

    await promptForInstallScope();
    expect(vi.mocked(prompts.select).mock.calls[0]![0]).not.toHaveProperty('initialValue');

    vi.mocked(skillLock.saveSelectedScope).mockClear();
    vi.mocked(prompts.select).mockResolvedValueOnce(Symbol.for('clack:cancel'));
    await expect(
      promptForInstallScope(async () => {
        throw new Error('cancelled');
      })
    ).rejects.toThrow('cancelled');
    expect(skillLock.saveSelectedScope).not.toHaveBeenCalled();
  });
});

describe('multi-plugin skill prompt and --list', () => {
  let base: string;
  let fixture: string;
  let project: string;
  let origCwd: string;

  async function writeSkill(dir: string, name: string): Promise<void> {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} skill\n---\n`);
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(prompts.confirm).mockResolvedValue(true);
    base = await mkdtemp(join(tmpdir(), 'multi-plugin-'));
    fixture = join(base, 'repo');
    await writeSkill(join(fixture, 'skills/xlsx'), 'xlsx');
    await writeSkill(join(fixture, 'skills/docx'), 'docx');
    await writeSkill(join(fixture, 'skills/standalone'), 'standalone');
    await mkdir(join(fixture, '.claude-plugin'), { recursive: true });
    await writeFile(
      join(fixture, '.claude-plugin/marketplace.json'),
      JSON.stringify({
        plugins: [
          { name: 'document-skills', source: './', skills: ['./skills/xlsx', './skills/docx'] },
          { name: 'office-tools', source: './', skills: ['./skills/xlsx'] },
        ],
      })
    );

    project = join(base, 'project');
    await mkdir(project, { recursive: true });
    origCwd = process.cwd();
    process.chdir(project);
  });

  afterEach(async () => {
    process.chdir(origCwd);
    await rm(base, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('shows the skill under every group in the prompt, installs it once, and summarizes it once', async () => {
    vi.mocked(searchMultiselectModule.searchMultiselect).mockImplementation(async ({ items }) => [
      items.find((item) => item.label === 'xlsx')!.value,
    ]);

    await runAdd([fixture], { agent: ['codex'], global: false, copy: true });

    const { items } = vi.mocked(searchMultiselectModule.searchMultiselect).mock.calls[0]![0];
    expect(items.map((item) => [item.group, item.label])).toEqual([
      ['Document Skills', 'docx'],
      ['Document Skills', 'xlsx'],
      ['Office Tools', 'xlsx'],
      ['Other', 'standalone'],
    ]);
    const xlsxItems = items.filter((item) => item.label === 'xlsx');
    expect(xlsxItems[0]!.value).toBe(xlsxItems[1]!.value);
    expect(existsSync(join(project, '.agents/skills/xlsx/SKILL.md'))).toBe(true);
    expect(existsSync(join(project, '.agents/skills/docx'))).toBe(false);
    expect(
      Object.keys(JSON.parse(readFileSync(join(project, 'skills-lock.json'), 'utf8')).skills)
    ).toEqual(['xlsx']);

    const summaryCall = vi
      .mocked(prompts.log.step)
      .mock.calls.find(([message]) =>
        stripAnsi(String(message)).startsWith('Installation Summary')
      );
    expect(stripAnsi(String(summaryCall?.[0]))).toContain('Document Skills');
    expect(stripAnsi(String(summaryCall?.[0]))).not.toContain('Office Tools');
  });

  it('lists the skill under every group with --list', async () => {
    const lines: string[] = [];
    const record = (...args: unknown[]) => lines.push(stripAnsi(args.join(' ')).trim());
    vi.mocked(prompts.log.step).mockImplementation(record);
    vi.mocked(prompts.log.message).mockImplementation(record);
    vi.spyOn(console, 'log').mockImplementation(record);
    vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called');
    }) as never);

    await expect(runAdd([fixture], { list: true })).rejects.toThrow('process.exit called');

    const headersAndNames = lines
      .slice(lines.indexOf('Available Skills'))
      .filter((line) => line && !line.endsWith(' skill'));
    expect(headersAndNames).toEqual([
      'Available Skills',
      'Document Skills',
      'docx',
      'xlsx',
      'Office Tools',
      'xlsx',
      'General',
      'standalone',
    ]);
  });
});
