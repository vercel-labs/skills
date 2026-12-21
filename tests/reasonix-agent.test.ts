import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({ home: '', platform: 'linux' }));
vi.mock('os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('os')>()),
  homedir: () => host.home,
  platform: () => host.platform,
}));

describe('Reasonix skill installation', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'skills-reasonix-'));
    host.home = join(root, 'home');
    host.platform = 'linux';
    vi.stubEnv('REASONIX_HOME', '');
    vi.stubEnv('APPDATA', '');
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    rmSync(root, { recursive: true, force: true });
  });

  it.each(['linux', 'darwin'])(
    'uses universal paths and detects ~/.reasonix on %s even with APPDATA set',
    async (platform) => {
      host.platform = platform;
      vi.stubEnv('APPDATA', join(root, 'roaming'));
      mkdirSync(join(host.home, '.reasonix'), { recursive: true });
      const { agents } = await import('../src/agents/definitions.ts');
      expect(agents.reasonix.globalSkillsDir).toBe(join(host.home, '.agents', 'skills'));
      expect(agents.reasonix.skillsDir).toBe('.agents/skills');
      await expect(agents.reasonix.detectInstalled()).resolves.toBe(true);
    }
  );

  it('detects the Windows roaming directory and uses universal skill paths', async () => {
    host.platform = 'win32';
    const roaming = join(root, 'roaming');
    vi.stubEnv('APPDATA', roaming);
    mkdirSync(join(roaming, 'reasonix'), { recursive: true });
    const { agents } = await import('../src/agents/definitions.ts');
    expect(agents.reasonix.globalSkillsDir).toBe(join(host.home, '.agents', 'skills'));
    await expect(agents.reasonix.detectInstalled()).resolves.toBe(true);
  });

  it('falls back to AppData/Roaming for detection when APPDATA is blank on Windows', async () => {
    host.platform = 'win32';
    vi.stubEnv('APPDATA', '   ');
    mkdirSync(join(host.home, 'AppData', 'Roaming', 'reasonix'), { recursive: true });
    const { agents } = await import('../src/agents/definitions.ts');
    expect(agents.reasonix.globalSkillsDir).toBe(join(host.home, '.agents', 'skills'));
    await expect(agents.reasonix.detectInstalled()).resolves.toBe(true);
  });

  it.each(['linux', 'win32'])(
    'detects REASONIX_HOME and installs into ~/.agents/skills on %s',
    async (platform) => {
      host.platform = platform;
      const reasonixHome = join(root, 'custom-reasonix');
      vi.stubEnv('REASONIX_HOME', reasonixHome);
      vi.stubEnv('APPDATA', join(root, 'roaming'));
      const { agents } = await import('../src/agents/definitions.ts');
      await expect(agents.reasonix.detectInstalled()).resolves.toBe(false);
      mkdirSync(reasonixHome, { recursive: true });
      await expect(agents.reasonix.detectInstalled()).resolves.toBe(true);

      const source = join(root, 'source');
      mkdirSync(source);
      const content = '---\nname: review\ndescription: Review changes.\n---\n\n# Review\n';
      writeFileSync(join(source, 'SKILL.md'), content);
      const { installSkillForAgent } = await import('../src/agents/installer.ts');
      const result = await installSkillForAgent(
        { name: 'review', description: 'Review changes.', path: source },
        'reasonix',
        { global: true, mode: 'copy' }
      );
      expect(result.success).toBe(true);
      expect(result.path).toBe(join(host.home, '.agents', 'skills', 'review'));
      expect(readFileSync(join(result.path, 'SKILL.md'), 'utf8')).toBe(content);
    }
  );
});
