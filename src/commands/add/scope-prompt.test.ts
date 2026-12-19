import * as prompts from '@clack/prompts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as skillLock from '../../lock/global.js';
import { promptForInstallScope } from './targets.js';

vi.mock('@clack/prompts', async (importOriginal) => ({
  ...(await importOriginal<typeof prompts>()),
  select: vi.fn(),
}));
vi.mock('../../lock/global.js');
vi.mock('../../utils/telemetry.js', () => ({
  setVersion: vi.fn(),
  track: vi.fn(),
}));
vi.mock('../../../package.json', () => ({
  default: { version: '1.0.0' },
}));

describe('promptForInstallScope', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('preselects the remembered scope and saves it again', async () => {
    vi.mocked(skillLock.getLastSelectedScope).mockResolvedValue('global');
    vi.mocked(prompts.select).mockResolvedValue(true);

    await expect(promptForInstallScope()).resolves.toBe(true);

    expect(prompts.select).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Installation scope', initialValue: true })
    );
    expect(skillLock.saveSelectedScope).toHaveBeenCalledWith('global');
  });

  it('saves a newly chosen project scope', async () => {
    vi.mocked(skillLock.getLastSelectedScope).mockResolvedValue('global');
    vi.mocked(prompts.select).mockResolvedValue(false);

    await expect(promptForInstallScope()).resolves.toBe(false);

    expect(skillLock.saveSelectedScope).toHaveBeenCalledWith('project');
  });

  it('leaves the prompt without a preselection when nothing is remembered', async () => {
    vi.mocked(skillLock.getLastSelectedScope).mockResolvedValue(undefined);
    vi.mocked(prompts.select).mockResolvedValue(true);

    await promptForInstallScope();

    expect(vi.mocked(prompts.select).mock.calls[0]![0]).not.toHaveProperty('initialValue');
  });
});
