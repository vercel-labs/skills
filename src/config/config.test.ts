import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import type { Diagnostic } from 'nostics';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { diagnostics } from '../diagnostics.ts';
import {
  CONFIG_SCHEMA_URL,
  getGlobalConfigPath,
  getLocalConfigPath,
  isAuditExcluded,
  loadConfigLayers,
  setConfigValue,
  unsetConfigValue,
} from './index.ts';

describe('config system', () => {
  let root: string;
  let cwd: string;
  let home: string;
  let xdgConfigHome: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'skills-config-test-'));
    cwd = join(root, 'project');
    home = join(root, 'home');
    xdgConfigHome = join(home, '.config');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(home, { recursive: true });
    env = {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: xdgConfigHome,
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  describe('paths', () => {
    it('uses $XDG_CONFIG_HOME/skills/config.yaml when set, falling back to ~/.config/skills/config.yaml', () => {
      expect(getGlobalConfigPath({ XDG_CONFIG_HOME: '/tmp/xdg', HOME: '/tmp/h' })).toBe(
        join('/tmp/xdg', 'skills', 'config.yaml')
      );
      expect(getGlobalConfigPath({ HOME: '/tmp/h' })).toBe(
        join('/tmp/h', '.config', 'skills', 'config.yaml')
      );
      expect(getLocalConfigPath(cwd)).toBe(join(cwd, 'skills.config.yaml'));
    });

    it('accepts .yml alias on read and warns when both .yaml and .yml exist', async () => {
      writeFileSync(join(cwd, 'skills.config.yml'), 'mode: copy\n');
      const fromYml = await loadConfigLayers({ cwd, processEnv: env, onWarning: () => {} });
      expect(fromYml.config.mode).toBe('copy');
      expect(fromYml.sources.local).toBe(join(cwd, 'skills.config.yml'));
      expect(fromYml.warnings).toHaveLength(0);

      writeFileSync(join(cwd, 'skills.config.yaml'), 'mode: symlink\n');
      const warnings: Diagnostic<unknown>[] = [];
      const fromBoth = await loadConfigLayers({
        cwd,
        processEnv: env,
        onWarning: (w) => warnings.push(w),
      });
      expect(fromBoth.config.mode).toBe('symlink');
      expect(fromBoth.sources.local).toBe(join(cwd, 'skills.config.yaml'));
      expect(warnings.some((w) => diagnostics.SKILLS_CONFIG_DUPLICATE_FILE.is(w))).toBe(true);
    });
  });

  describe('layering, merging, and trust boundary', () => {
    it('merges global -> local -> curated env with per-subkey merging for agents and audit', async () => {
      const globalPath = getGlobalConfigPath(env);
      mkdirSync(join(xdgConfigHome, 'skills'), { recursive: true });
      writeFileSync(
        globalPath,
        [
          'scope: global',
          'telemetry: true',
          'mode: symlink',
          'gitignore: true',
          'audit:',
          '  enabled: true',
          '  exclude:',
          '    - global-org/skills',
          'agents:',
          '  exclude:',
          '    - windsurf',
          '  default:',
          '    - codex',
        ].join('\n')
      );

      writeFileSync(
        getLocalConfigPath(cwd),
        ['mode: copy', 'gitignore: always', 'agents:', '  default:', '    - claude-code'].join('\n')
      );

      const loaded = await loadConfigLayers({
        cwd,
        processEnv: { ...env, DISABLE_TELEMETRY: '1', INSTALL_INTERNAL_SKILLS: '1' },
        onWarning: () => {},
      });

      expect(loaded.config).toEqual({
        scope: 'global',
        telemetry: false,
        mode: 'copy',
        gitignore: 'always',
        includeInternal: true,
        audit: {
          enabled: true,
          exclude: ['global-org/skills'],
        },
        agents: {
          exclude: ['windsurf'],
          default: ['claude-code'],
        },
      });
      expect(loaded.origins.scope).toBe('global');
      expect(loaded.origins.mode).toBe('local');
      expect(loaded.origins.telemetry).toBe('env');
      expect(loaded.origins.includeInternal).toBe('env');
      expect(loaded.origins['agents.exclude']).toBe('global');
      expect(loaded.origins['agents.default']).toBe('local');
      expect(loaded.origins['audit.enabled']).toBe('global');
      expect(loaded.origins['audit.exclude']).toBe('global');
    });

    it('ignores global-only keys (scope, telemetry, audit) in local config with a warning', async () => {
      const globalPath = getGlobalConfigPath(env);
      mkdirSync(join(xdgConfigHome, 'skills'), { recursive: true });
      writeFileSync(globalPath, 'scope: project\ntelemetry: false\naudit: true\n');
      writeFileSync(
        getLocalConfigPath(cwd),
        'scope: global\ntelemetry: true\naudit: false\nmode: copy\n'
      );

      const warnings: Diagnostic<unknown>[] = [];
      const loaded = await loadConfigLayers({
        cwd,
        processEnv: env,
        onWarning: (w) => warnings.push(w),
      });

      expect(loaded.config.scope).toBe('project');
      expect(loaded.config.telemetry).toBe(false);
      expect(loaded.config.audit).toBe(true);
      expect(loaded.config.mode).toBe('copy');
      expect(
        warnings.filter((w) => diagnostics.SKILLS_CONFIG_LOCAL_KEY_IGNORED.is(w))
      ).toHaveLength(3);
    });

    it('honors SKILLS_NO_CONFIG=1 and SKILLS_CONFIG=<path>', async () => {
      writeFileSync(getLocalConfigPath(cwd), 'mode: copy\n');

      const disabled = await loadConfigLayers({
        cwd,
        processEnv: { ...env, SKILLS_NO_CONFIG: '1' },
        onWarning: () => {},
      });
      expect(disabled.config).toEqual({});
      expect(disabled.sources).toEqual({});

      const customPath = join(root, 'custom.yaml');
      writeFileSync(customPath, 'scope: global\nmode: symlink\n');
      const explicit = await loadConfigLayers({
        cwd,
        processEnv: { ...env, SKILLS_CONFIG: customPath },
        onWarning: () => {},
      });
      expect(explicit.config).toEqual({ scope: 'global', mode: 'symlink' });
      expect(explicit.sources).toEqual({ file: customPath });
      expect(explicit.origins.scope).toBe('file');
    });
  });

  describe('validation and warnings', () => {
    it('warns and ignores unknown keys, invalid values, and unknown agent IDs while preserving valid fields', async () => {
      writeFileSync(
        getLocalConfigPath(cwd),
        [
          'mod: copy',
          'mode: invalid-mode',
          'lockfile: "yes"',
          'duplicates: error',
          'agents:',
          '  default: [claude]',
          '  exclude: [cursor]',
        ].join('\n')
      );

      const warnings: Diagnostic<unknown>[] = [];
      const loaded = await loadConfigLayers({
        cwd,
        processEnv: env,
        onWarning: (w) => warnings.push(w),
      });

      expect(loaded.config).toEqual({
        duplicates: 'error',
        agents: { exclude: ['cursor'] },
      });
      expect(warnings.some((w) => diagnostics.SKILLS_CONFIG_UNKNOWN_KEY.is(w))).toBe(true);
      expect(warnings.some((w) => diagnostics.SKILLS_CONFIG_INVALID_VALUE.is(w))).toBe(true);
      expect(warnings.some((w) => diagnostics.SKILLS_CONFIG_INVALID_AGENTS.is(w))).toBe(true);
    });

    it('matches audit.exclude entries by owner/repo, owner/repo@skill, and owner/repo@*', () => {
      expect(isAuditExcluded(['Acme/Skills'], 'acme/skills', 'foo')).toBe(true);
      expect(isAuditExcluded(['acme/skills@foo'], 'acme/skills', 'foo')).toBe(true);
      expect(isAuditExcluded(['acme/skills@foo'], 'acme/skills', 'bar')).toBe(false);
      expect(isAuditExcluded(['acme/skills@*'], 'acme/skills', 'anything')).toBe(true);
      expect(isAuditExcluded(['other/repo'], 'acme/skills', 'foo')).toBe(false);
    });
  });

  describe('comment-preserving YAML editing', () => {
    it('preserves comments when setting and unsetting keys', async () => {
      const configPath = getLocalConfigPath(cwd);
      writeFileSync(
        configPath,
        [
          `# yaml-language-server: $schema=${CONFIG_SCHEMA_URL}`,
          '# Team defaults',
          'mode: symlink # keep this comment',
          '',
          'agents:',
          '  # Only supported editors',
          '  default:',
          '    - claude-code',
          '',
        ].join('\n')
      );

      await setConfigValue(configPath, 'mode', ['copy'], { scope: 'local' });
      await setConfigValue(configPath, 'agents.exclude', ['windsurf'], { scope: 'local' });

      const afterSet = readFileSync(configPath, 'utf-8');
      expect(afterSet).toContain('# Team defaults');
      expect(afterSet).toContain('# keep this comment');
      expect(afterSet).toContain('# Only supported editors');
      expect(afterSet).toContain('mode: copy');

      const removed = await unsetConfigValue(configPath, 'agents.exclude');
      expect(removed).toBe(true);
      const afterUnset = readFileSync(configPath, 'utf-8');
      expect(afterUnset).toContain('# Team defaults');
      expect(afterUnset).not.toContain('windsurf');
    });

    it('expands scalar audit: false when setting audit.exclude in global config', async () => {
      const configPath = getGlobalConfigPath(env);
      await setConfigValue(configPath, 'audit', ['false'], { scope: 'global' });
      await setConfigValue(configPath, 'audit.exclude', ['acme/skills'], { scope: 'global' });

      const loaded = await loadConfigLayers({ cwd, processEnv: env, onWarning: () => {} });
      expect(loaded.config.audit).toEqual({ enabled: false, exclude: ['acme/skills'] });
    });
  });
});
