import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import type { Diagnostic } from 'nostics';
import { tmpdir } from 'os';
import { join, posix, win32 } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { diagnostics } from '../diagnostics.ts';
import {
  CONFIG_SCHEMA_URL,
  getEffectiveConfigValue,
  getGlobalConfigPath,
  getLocalConfigPath,
  initConfigFile,
  isAuditExcluded,
  loadConfigLayers,
  readConfigFile,
  setConfigValue,
  unsetConfigValue,
} from './index.ts';
import { applyRuntimeConfig, loadCliConfig } from './cli.ts';
import { isPathInsideDir } from './loader.ts';
import { loadConfig } from '../api/load-config.ts';
import { setCommitPolicy } from '../security/commit-policy.ts';
import { getSubmodulesPolicy, setSubmodulesPolicy } from '../sources/git.ts';
import {
  DEFAULT_MAX_INDEX_BYTES,
  getWellKnownMaxIndexBytes,
  setWellKnownMaxIndexBytes,
} from '../sources/wellknown.ts';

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
    setSubmodulesPolicy(undefined);
    setCommitPolicy(undefined);
    vi.unstubAllEnvs();
    setWellKnownMaxIndexBytes(undefined);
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
          'exclude:',
          '  - global-skip',
        ].join('\n')
      );

      writeFileSync(
        getLocalConfigPath(cwd),
        [
          'mode: copy',
          'gitignore: always',
          'exclude:',
          '  - local-skip',
          '  - legacy-*',
          'agents:',
          '  default:',
          '    - claude-code',
        ].join('\n')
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
        exclude: ['local-skip', 'legacy-*'],
        audit: {
          enabled: true,
          exclude: ['global-org/skills'],
        },
        agents: {
          exclude: ['windsurf'],
          default: ['claude-code'],
        },
      });
      expect(Object.isFrozen(loaded.config.exclude)).toBe(true);
      expect(loaded.origins.scope).toBe('global');
      expect(loaded.origins.mode).toBe('local');
      expect(loaded.origins.telemetry).toBe('env');
      expect(loaded.origins.includeInternal).toBe('env');
      expect(loaded.origins.exclude).toBe('local');
      expect(loaded.origins['agents.exclude']).toBe('global');
      expect(loaded.origins['agents.default']).toBe('local');
      expect(loaded.origins['audit.enabled']).toBe('global');
      expect(loaded.origins['audit.exclude']).toBe('global');
    });

    it('allows exclude in both global and local config and lets local override global per key', async () => {
      const globalPath = getGlobalConfigPath(env);
      mkdirSync(join(xdgConfigHome, 'skills'), { recursive: true });
      writeFileSync(globalPath, 'exclude:\n  - alpha\n  - beta\n');

      const warnings: Diagnostic<unknown>[] = [];
      const globalOnly = await loadConfigLayers({
        cwd,
        processEnv: env,
        onWarning: (w) => warnings.push(w),
      });
      expect(globalOnly.config.exclude).toEqual(['alpha', 'beta']);
      expect(globalOnly.origins.exclude).toBe('global');
      expect(warnings).toHaveLength(0);

      // Local `exclude: []` overrides global `exclude` per key
      writeFileSync(getLocalConfigPath(cwd), 'exclude: []\n');
      const overridden = await loadConfigLayers({
        cwd,
        processEnv: env,
        onWarning: (w) => warnings.push(w),
      });
      expect(overridden.config.exclude).toEqual([]);
      expect(overridden.origins.exclude).toBe('local');
      expect(Object.isFrozen(overridden.config.exclude)).toBe(true);
      expect(warnings).toHaveLength(0);
    });

    it('ignores global-only keys (scope, telemetry, audit, git) in local config with a warning', async () => {
      const globalPath = getGlobalConfigPath(env);
      mkdirSync(join(xdgConfigHome, 'skills'), { recursive: true });
      writeFileSync(
        globalPath,
        'scope: project\ntelemetry: false\naudit: true\ngit:\n  submodules: same-host\n'
      );
      writeFileSync(
        getLocalConfigPath(cwd),
        'scope: global\ntelemetry: true\naudit: false\ngit:\n  submodules: all\nmode: copy\n'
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
      expect(loaded.config.git).toEqual({ submodules: 'same-host' });
      expect(Object.isFrozen(loaded.config.git)).toBe(true);
      expect(loaded.config.mode).toBe('copy');
      expect(
        warnings.filter((w) => diagnostics.SKILLS_CONFIG_LOCAL_KEY_IGNORED.is(w))
      ).toHaveLength(4);
    });

    it('loads git.submodules: all from global config and applies/resets runtime policy', async () => {
      const globalPath = getGlobalConfigPath(env);
      mkdirSync(join(xdgConfigHome, 'skills'), { recursive: true });
      writeFileSync(globalPath, 'git:\n  submodules: all\n');

      const loaded = await loadConfigLayers({ cwd, processEnv: env, onWarning: () => {} });
      expect(loaded.config.git).toEqual({ submodules: 'all' });
      expect(Object.isFrozen(loaded.config.git)).toBe(true);
      expect(loaded.origins['git.submodules']).toBe('global');

      applyRuntimeConfig(loaded.config);
      expect(getSubmodulesPolicy()).toBe('all');

      // --no-config resets runtime policy back to same-host
      await loadCliConfig(['--no-config'], { cwd });
      expect(getSubmodulesPolicy()).toBe('same-host');
    });

    it('warns and ignores invalid git values or unknown git subkeys in global config', async () => {
      const globalPath = getGlobalConfigPath(env);
      mkdirSync(join(xdgConfigHome, 'skills'), { recursive: true });

      writeFileSync(globalPath, 'git:\n  submodules: always\n  unknownSubkey: true\n');
      const subkeyWarnings: Diagnostic<unknown>[] = [];
      const invalidSubkey = await loadConfigLayers({
        cwd,
        processEnv: env,
        onWarning: (w) => subkeyWarnings.push(w),
      });
      expect(invalidSubkey.config.git).toBeUndefined();
      expect(subkeyWarnings.some((w) => diagnostics.SKILLS_CONFIG_INVALID_VALUE.is(w))).toBe(true);
      expect(subkeyWarnings.some((w) => diagnostics.SKILLS_CONFIG_UNKNOWN_KEY.is(w))).toBe(true);

      writeFileSync(globalPath, 'git: all\n');
      const nonObjectWarnings: Diagnostic<unknown>[] = [];
      const nonObject = await loadConfigLayers({
        cwd,
        processEnv: env,
        onWarning: (w) => nonObjectWarnings.push(w),
      });
      expect(nonObject.config.git).toBeUndefined();
      expect(nonObjectWarnings.some((w) => diagnostics.SKILLS_CONFIG_INVALID_VALUE.is(w))).toBe(
        true
      );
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

      writeFileSync(customPath, 'mode: [\n');
      const envDisabledExplicit = await loadConfigLayers({
        cwd,
        processEnv: {
          ...env,
          SKILLS_CONFIG: customPath,
          SKILLS_NO_CONFIG: '1',
          INSTALL_INTERNAL_SKILLS: '1',
        },
        onWarning: () => {},
      });
      expect(envDisabledExplicit.sources).toEqual({});
      expect(envDisabledExplicit.config).toEqual({ includeInternal: true });

      const optionDisabledExplicit = await loadConfigLayers({
        cwd,
        disableFiles: true,
        processEnv: { ...env, SKILLS_CONFIG: customPath, INSTALL_INTERNAL_SKILLS: '1' },
        onWarning: () => {},
      });
      expect(optionDisabledExplicit.sources).toEqual({});
      expect(optionDisabledExplicit.config).toEqual({ includeInternal: true });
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

    it('reports the line and column of a YAML syntax error when reading or editing', async () => {
      const path = getLocalConfigPath(cwd);
      const content = '# Team defaults\nmode: copy\nlockfile: true\nmode: symlink\n';
      writeFileSync(path, content);

      const expected = 'skills.config.yaml:4:1: Map keys must be unique';
      await expect(loadConfigLayers({ cwd, processEnv: env })).rejects.toThrow(expected);
      await expect(setConfigValue(path, 'mode', ['auto'], { scope: 'local' })).rejects.toThrow(
        expected
      );
      expect(readFileSync(path, 'utf-8')).toBe(content);
    });

    it('warns and ignores invalid exclude values', async () => {
      writeFileSync(getLocalConfigPath(cwd), 'exclude: "not-an-array"\n');
      const warnings1: Diagnostic<unknown>[] = [];
      const res1 = await loadConfigLayers({
        cwd,
        processEnv: env,
        onWarning: (w) => warnings1.push(w),
      });
      expect(res1.config.exclude).toBeUndefined();
      expect(warnings1.some((w) => diagnostics.SKILLS_CONFIG_INVALID_VALUE.is(w))).toBe(true);

      writeFileSync(getLocalConfigPath(cwd), 'exclude:\n  - alpha\n  - "  "\n');
      const warnings2: Diagnostic<unknown>[] = [];
      const res2 = await loadConfigLayers({
        cwd,
        processEnv: env,
        onWarning: (w) => warnings2.push(w),
      });
      expect(res2.config.exclude).toBeUndefined();
      expect(warnings2.some((w) => diagnostics.SKILLS_CONFIG_INVALID_VALUE.is(w))).toBe(true);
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

    it('edits nested keys of an empty section and rejects a section that is not a mapping', async () => {
      const configPath = getLocalConfigPath(cwd);
      const emptySection = 'mode: copy\nagents:\n#   include: [codex]\n';
      writeFileSync(configPath, emptySection);

      expect(await unsetConfigValue(configPath, 'agents.default')).toBe(false);
      expect(readFileSync(configPath, 'utf-8')).toBe(emptySection);

      await setConfigValue(configPath, 'agents.default', ['claude-code'], { scope: 'local' });
      const loaded = await loadConfigLayers({ cwd, processEnv: env, onWarning: () => {} });
      expect(loaded.config).toEqual({ mode: 'copy', agents: { default: ['claude-code'] } });
      expect(readFileSync(configPath, 'utf-8')).toContain('#   include: [codex]');

      for (const section of ['agents: codex\n', 'agents: [codex]\n']) {
        writeFileSync(configPath, section);
        const isParseError = (error: unknown) => diagnostics.SKILLS_CONFIG_PARSE_ERROR.is(error);
        await expect(
          setConfigValue(configPath, 'agents.default', ['claude-code'], { scope: 'local' })
        ).rejects.toSatisfy(isParseError);
        await expect(unsetConfigValue(configPath, 'agents.default')).rejects.toSatisfy(
          isParseError
        );
        expect(readFileSync(configPath, 'utf-8')).toBe(section);
      }
    });

    it('sets and unsets exclude in both local and global config while preserving glob syntax', async () => {
      const localPath = getLocalConfigPath(cwd);
      const globalPath = getGlobalConfigPath(env);

      await setConfigValue(globalPath, 'exclude', ['global-one,global-two'], { scope: 'global' });
      await setConfigValue(localPath, 'exclude', ['draft-{one,two}', 'beta', 'beta'], {
        scope: 'local',
      });

      const loaded = await loadConfigLayers({ cwd, processEnv: env, onWarning: () => {} });
      expect(loaded.config.exclude).toEqual(['draft-{one,two}', 'beta']);
      expect(loaded.origins.exclude).toBe('local');

      expect(await unsetConfigValue(localPath, 'exclude', 'local')).toBe(true);
      const afterUnset = await loadConfigLayers({ cwd, processEnv: env, onWarning: () => {} });
      expect(afterUnset.config.exclude).toEqual(['global-one', 'global-two']);
      expect(afterUnset.origins.exclude).toBe('global');

      await expect(
        setConfigValue(localPath, 'exclude', [' , '], { scope: 'local' })
      ).rejects.toSatisfy((error: unknown) => diagnostics.SKILLS_INVALID_OPTION_VALUE.is(error));
    });

    it('expands scalar audit: false when setting audit.exclude in global config', async () => {
      const configPath = getGlobalConfigPath(env);
      await setConfigValue(configPath, 'audit', ['false'], { scope: 'global' });
      await setConfigValue(configPath, 'audit.exclude', ['acme/skills'], { scope: 'global' });

      const loaded = await loadConfigLayers({ cwd, processEnv: env, onWarning: () => {} });
      expect(loaded.config.audit).toEqual({ enabled: false, exclude: ['acme/skills'] });
    });

    it('keeps the Git age policy global and distinguishes omitted verification from false', async () => {
      const path = getGlobalConfigPath(env);
      const global = { scope: 'global' } as const;
      const load = async () =>
        (await loadConfigLayers({ cwd, processEnv: env, onWarning: () => {} })).config;
      expect(getEffectiveConfigValue(await load(), 'git.verifiedOnly')).toBe(false);
      await setConfigValue(path, 'git.minimumAge', ['60'], global);
      writeFileSync(getLocalConfigPath(cwd), 'git:\n  verifiedOnly: false\n  minimumAge: 0\n');
      expect(getEffectiveConfigValue(await load(), 'git.verifiedOnly')).toBe(true);
      await setConfigValue(path, 'git.verifiedOnly', ['false'], global);
      expect((await load()).git).toEqual({ minimumAge: 60, verifiedOnly: false });
      await unsetConfigValue(path, 'git.verifiedOnly', 'global');
      expect(getEffectiveConfigValue(await load(), 'git.verifiedOnly')).toBe(true);
      for (const value of ['-1', '1.5', '1d', '9007199254740992']) {
        await expect(setConfigValue(path, 'git.minimumAge', [value], global)).rejects.toThrow(
          /git.minimumAge/
        );
      }
    });

    it('sets, unsets, and validates global-only git.submodules', async () => {
      const configPath = getLocalConfigPath(cwd);
      await expect(
        setConfigValue(configPath, 'git.submodules', ['all'], { scope: 'local' })
      ).rejects.toSatisfy((error: unknown) => diagnostics.SKILLS_CONFIG_KEY_GLOBAL_ONLY.is(error));
      expect(existsSync(configPath)).toBe(false);

      const globalPath = getGlobalConfigPath(env);
      expect(await setConfigValue(globalPath, 'git.submodules', ['all'], { scope: 'global' })).toBe(
        'all'
      );
      expect(await unsetConfigValue(globalPath, 'git.submodules', 'global')).toBe(true);
      expect(readFileSync(globalPath, 'utf-8')).not.toContain('git:');
      await expect(
        setConfigValue(globalPath, 'git.submodules', ['invalid'], { scope: 'global' })
      ).rejects.toSatisfy((error: unknown) => diagnostics.SKILLS_INVALID_OPTION_VALUE.is(error));
    });
  });

  describe('wellKnown.maxIndexSize', () => {
    it('supports local and global config with local overriding global, and ignores SKILLS_MAX_INDEX_SIZE env var', async () => {
      const globalPath = getGlobalConfigPath(env);
      mkdirSync(join(xdgConfigHome, 'skills'), { recursive: true });
      writeFileSync(globalPath, 'wellKnown:\n  maxIndexSize: 4MiB\n');

      const fromGlobal = await loadConfigLayers({
        cwd,
        processEnv: { ...env, SKILLS_MAX_INDEX_SIZE: '32MiB' },
        onWarning: () => {},
      });
      expect(fromGlobal.config.wellKnown).toEqual({ maxIndexSize: '4MiB' });
      expect(fromGlobal.origins['wellKnown.maxIndexSize']).toBe('global');
      expect(getEffectiveConfigValue(fromGlobal.config, 'wellKnown.maxIndexSize')).toBe('4MiB');

      writeFileSync(getLocalConfigPath(cwd), 'wellKnown:\n  maxIndexSize: 2097152\n');
      const fromLocal = await loadConfigLayers({
        cwd,
        processEnv: { ...env, SKILLS_MAX_INDEX_SIZE: '32MiB' },
        onWarning: () => {},
      });
      expect(fromLocal.config.wellKnown).toEqual({ maxIndexSize: 2097152 });
      expect(fromLocal.origins['wellKnown.maxIndexSize']).toBe('local');
      expect(Object.isFrozen(fromLocal.config.wellKnown)).toBe(true);
    });

    it('accepts valid string units up to 64MiB and defaults to 1MiB when unset', async () => {
      const empty = await loadConfigLayers({ cwd, processEnv: env, onWarning: () => {} });
      expect(empty.origins['wellKnown.maxIndexSize']).toBe('default');
      expect(getEffectiveConfigValue(empty.config, 'wellKnown.maxIndexSize')).toBe('1MiB');

      for (const value of ['512KiB', '8MiB', '64MiB', '67108864']) {
        writeFileSync(getLocalConfigPath(cwd), `wellKnown:\n  maxIndexSize: ${value}\n`);
        const warnings: Diagnostic<unknown>[] = [];
        const loaded = await loadConfigLayers({
          cwd,
          processEnv: env,
          onWarning: (w) => warnings.push(w),
        });
        expect(warnings).toHaveLength(0);
        expect(loaded.config.wellKnown?.maxIndexSize).toBe(
          /^\d+$/.test(value) ? Number(value) : value
        );
      }
    });

    it('warns and ignores over-cap (> 64MiB), malformed, non-positive, and prototype-key values', async () => {
      const invalidValues = [
        '65MiB',
        '67108865',
        '1GiB',
        '0',
        '-1',
        '1.5',
        '"not-a-size"',
        '"8XiB"',
        '"8constructor"',
        '"8__proto__"',
        'true',
        'null',
      ];
      for (const value of invalidValues) {
        writeFileSync(getLocalConfigPath(cwd), `wellKnown:\n  maxIndexSize: ${value}\n`);
        const warnings: Diagnostic<unknown>[] = [];
        const loaded = await loadConfigLayers({
          cwd,
          processEnv: env,
          onWarning: (w) => warnings.push(w),
        });
        expect(loaded.config.wellKnown).toBeUndefined();
        expect(
          warnings.some((w) => diagnostics.SKILLS_CONFIG_INVALID_VALUE.is(w)),
          `expected SKILLS_CONFIG_INVALID_VALUE for ${value}`
        ).toBe(true);
      }

      writeFileSync(
        getLocalConfigPath(cwd),
        'wellKnown:\n  constructor: 1\n  unknownKey: 2\n  maxIndexSize: 8MiB\n'
      );
      const subWarnings: Diagnostic<unknown>[] = [];
      const loaded = await loadConfigLayers({
        cwd,
        processEnv: env,
        onWarning: (w) => subWarnings.push(w),
      });
      expect(loaded.config.wellKnown).toEqual({ maxIndexSize: '8MiB' });
      expect(subWarnings.filter((w) => diagnostics.SKILLS_CONFIG_UNKNOWN_KEY.is(w))).toHaveLength(
        2
      );
    });

    it('supports setConfigValue and unsetConfigValue in both local and global config', async () => {
      const localPath = getLocalConfigPath(cwd);
      const globalPath = getGlobalConfigPath(env);

      expect(
        await setConfigValue(localPath, 'wellKnown.maxIndexSize', ['8MiB'], { scope: 'local' })
      ).toBe('8MiB');
      expect(
        await setConfigValue(globalPath, 'wellKnown.maxIndexSize', ['2097152'], { scope: 'global' })
      ).toBe(2097152);

      const loaded = await loadConfigLayers({ cwd, processEnv: env, onWarning: () => {} });
      expect(loaded.config.wellKnown).toEqual({ maxIndexSize: '8MiB' });

      await expect(
        setConfigValue(localPath, 'wellKnown.maxIndexSize', ['65MiB'], { scope: 'local' })
      ).rejects.toSatisfy((error: unknown) => diagnostics.SKILLS_INVALID_OPTION_VALUE.is(error));

      await expect(
        setConfigValue(localPath, 'wellKnown.maxIndexSize', ['8constructor'], { scope: 'local' })
      ).rejects.toSatisfy((error: unknown) => diagnostics.SKILLS_INVALID_OPTION_VALUE.is(error));

      expect(await unsetConfigValue(localPath, 'wellKnown.maxIndexSize', 'local')).toBe(true);
      const afterUnset = await loadConfigLayers({ cwd, processEnv: env, onWarning: () => {} });
      expect(afterUnset.config.wellKnown).toEqual({ maxIndexSize: 2097152 });
      expect(afterUnset.origins['wellKnown.maxIndexSize']).toBe('global');
    });

    it('applies local and explicit wellKnown.maxIndexSize via loadCliConfig and resets to 1MiB on --no-config', async () => {
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      vi.stubEnv('XDG_CONFIG_HOME', xdgConfigHome);
      vi.stubEnv('SKILLS_NO_CONFIG', undefined);
      vi.stubEnv('INSTALL_INTERNAL_SKILLS', '1');

      const explicitPath = join(root, 'custom.yaml');
      for (const layer of ['local', 'explicit'] as const) {
        const path = layer === 'local' ? getLocalConfigPath(cwd) : explicitPath;
        writeFileSync(path, 'wellKnown:\n  maxIndexSize: 8MiB\n');
        vi.stubEnv('SKILLS_CONFIG', layer === 'explicit' ? path : undefined);

        await loadCliConfig([], { cwd });
        expect(getWellKnownMaxIndexBytes()).toBe(8 * 1024 * 1024);

        const disabled = await loadCliConfig(
          layer === 'local' ? ['--no-config'] : [],
          layer === 'local' ? { cwd } : { cwd, noConfig: true }
        );
        expect(disabled.sources).toEqual({});
        expect(disabled.config.includeInternal).toBe(true);
        expect(disabled.origins.includeInternal).toBe('env');
        expect(getWellKnownMaxIndexBytes()).toBe(DEFAULT_MAX_INDEX_BYTES);
      }
    });

    it('preserves every key across concurrent setConfigValue calls', async () => {
      const localPath = getLocalConfigPath(cwd);
      await Promise.all([
        setConfigValue(localPath, 'mode', ['copy'], { scope: 'local' }),
        setConfigValue(localPath, 'lockfile', ['false'], { scope: 'local' }),
        setConfigValue(localPath, 'fullDepth', ['true'], { scope: 'local' }),
        setConfigValue(localPath, 'duplicates', ['error'], { scope: 'local' }),
      ]);

      const loaded = await loadConfigLayers({ cwd, processEnv: env, onWarning: () => {} });
      expect(loaded.config.mode).toBe('copy');
      expect(loaded.config.lockfile).toBe(false);
      expect(loaded.config.fullDepth).toBe(true);
      expect(loaded.config.duplicates).toBe('error');
    });
  });

  describe('local symlink containment', () => {
    it('evaluates containment across POSIX paths, ..-prefixed names, and Windows drives', () => {
      expect(isPathInsideDir('/project', '/project', posix)).toBe(true);
      expect(isPathInsideDir('/project/..config/skills.config.yaml', '/project', posix)).toBe(true);
      expect(isPathInsideDir('/project/../outside/skills.config.yaml', '/project', posix)).toBe(
        false
      );
      expect(isPathInsideDir('/project-other/skills.config.yaml', '/project', posix)).toBe(false);

      expect(isPathInsideDir('C:\\project', 'C:\\project', win32)).toBe(true);
      expect(
        isPathInsideDir('C:\\project\\..config\\skills.config.yaml', 'C:\\project', win32)
      ).toBe(true);
      expect(
        isPathInsideDir('C:\\project\\..\\outside\\skills.config.yaml', 'C:\\project', win32)
      ).toBe(false);
      expect(isPathInsideDir('D:\\outside\\skills.config.yaml', 'C:\\project', win32)).toBe(false);
      expect(isPathInsideDir('\\\\server\\share\\skills.config.yaml', 'C:\\project', win32)).toBe(
        false
      );
    });

    it('allows in-project ..-prefixed directories and rejects escaping or dangling local symlinks', async () => {
      const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
      const dotDotDir = join(cwd, '..config');
      const dotDotConfig = join(dotDotDir, 'skills.config.yaml');
      mkdirSync(dotDotDir, { recursive: true });
      writeFileSync(dotDotConfig, 'mode: copy\n');

      const parsedDirect = await readConfigFile(dotDotConfig, 'local', cwd);
      expect(parsedDirect.config.mode).toBe('copy');

      const inProjectDirLink = join(cwd, 'linked-config');
      symlinkSync(dotDotDir, inProjectDirLink, dirLinkType);
      const parsedViaLink = await readConfigFile(
        join(inProjectDirLink, 'skills.config.yaml'),
        'local',
        cwd
      );
      expect(parsedViaLink.config.mode).toBe('copy');

      const outsideDir = join(root, 'outside');
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(join(outsideDir, 'skills.config.yaml'), 'mode: symlink\n');

      const escapedDirLink = join(cwd, 'escaped');
      symlinkSync(outsideDir, escapedDirLink, dirLinkType);
      await expect(
        readConfigFile(join(escapedDirLink, 'skills.config.yaml'), 'local', cwd)
      ).rejects.toSatisfy((error: unknown) => diagnostics.SKILLS_CONFIG_PARSE_ERROR.is(error));

      const danglingLocalPath = getLocalConfigPath(cwd);
      symlinkSync(join(outsideDir, 'missing-target'), danglingLocalPath, dirLinkType);
      await expect(
        setConfigValue(danglingLocalPath, 'mode', ['copy'], { scope: 'local' })
      ).rejects.toSatisfy((error: unknown) => diagnostics.SKILLS_CONFIG_PARSE_ERROR.is(error));
      await expect(initConfigFile(danglingLocalPath, { scope: 'local' })).rejects.toSatisfy(
        (error: unknown) => diagnostics.SKILLS_CONFIG_PARSE_ERROR.is(error)
      );
      rmSync(danglingLocalPath, { force: true });

      const probePath = join(cwd, 'probe-file-symlink.yaml');
      let canCreateFileSymlink = true;
      try {
        symlinkSync(dotDotConfig, probePath);
        rmSync(probePath, { force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EPERM') {
          canCreateFileSymlink = false;
        } else {
          throw error;
        }
      }

      if (canCreateFileSymlink) {
        const localPath = getLocalConfigPath(cwd);
        symlinkSync(dotDotConfig, localPath);
        const loaded = await loadConfigLayers({ cwd, processEnv: env, onWarning: () => {} });
        expect(loaded.config.mode).toBe('copy');
        await setConfigValue(localPath, 'mode', ['symlink'], { scope: 'local' });
        expect(readFileSync(dotDotConfig, 'utf-8')).toContain('mode: symlink');
        rmSync(localPath, { force: true });

        symlinkSync(join(outsideDir, 'skills.config.yaml'), localPath);
        await expect(loadConfigLayers({ cwd, processEnv: env })).rejects.toSatisfy(
          (error: unknown) => diagnostics.SKILLS_CONFIG_PARSE_ERROR.is(error)
        );
        await expect(
          setConfigValue(localPath, 'mode', ['copy'], { scope: 'local' })
        ).rejects.toSatisfy((error: unknown) => diagnostics.SKILLS_CONFIG_PARSE_ERROR.is(error));
        await expect(initConfigFile(localPath, { scope: 'local', force: true })).rejects.toSatisfy(
          (error: unknown) => diagnostics.SKILLS_CONFIG_PARSE_ERROR.is(error)
        );
        rmSync(localPath, { force: true });
      }
    });
  });
});
