import { beforeEach, describe, expect, it, vi } from 'vitest';
import { agents, getUniversalAgents, readsCanonicalGlobally } from '../../agents/definitions.js';
import * as skillLock from '../../lock/global.js';
import * as searchMultiselectModule from '../../ui/search-multiselect.js';
import { promptForAgents, selectAgentsInteractive } from './targets.js';

// Mock dependencies
vi.mock('../../agents/definitions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agents/definitions.js')>()),
  detectInstalledAgents: vi.fn(),
}));
vi.mock('../../lock/global.js');
vi.mock('../../ui/search-multiselect.js');
vi.mock('../../utils/telemetry.js', () => ({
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
});
