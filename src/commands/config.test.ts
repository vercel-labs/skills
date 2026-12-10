import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../utils/test-utils.ts';

describe('skills config CLI & integration', () => {
  let root: string;
  let projectDir: string;
  let homeDir: string;
  let skillSourceDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'skills-config-cli-'));
    projectDir = join(root, 'project');
    homeDir = join(root, 'home');
    skillSourceDir = join(root, 'source');
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(join(skillSourceDir, 'skills', 'demo-skill'), { recursive: true });
    writeFileSync(
      join(skillSourceDir, 'skills', 'demo-skill', 'SKILL.md'),
      '---\nname: demo-skill\ndescription: Demo skill for config tests\n---\n\n# Demo\n'
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const cli = (args: string[], extraEnv: Record<string, string> = {}) =>
    runCli(args, projectDir, {
      HOME: homeDir,
      USERPROFILE: homeDir,
      XDG_CONFIG_HOME: join(homeDir, '.config'),
      ...extraEnv,
    });

  it('supports init, set, get, list, unset, path, and validate (local default, -g global)', () => {
    const initLocal = cli(['config', 'init']);
    expect(initLocal.exitCode).toBe(0);
    expect(existsSync(join(projectDir, 'skills.config.yaml'))).toBe(true);

    const setMode = cli(['config', 'set', 'mode', 'copy']);
    expect(setMode.exitCode).toBe(0);

    // Global-only key rejected on local
    const setScopeLocal = cli(['config', 'set', 'scope', 'global']);
    expect(setScopeLocal.exitCode).toBe(1);
    expect(setScopeLocal.stderr).toContain('SKILLS_CONFIG_KEY_GLOBAL_ONLY');

    // Global-only key allowed with -g
    const setScopeGlobal = cli(['config', 'set', '-g', 'scope', 'global']);
    expect(setScopeGlobal.exitCode).toBe(0);
    expect(existsSync(join(homeDir, '.config', 'skills', 'config.yaml'))).toBe(true);

    const setAuditExcludeLocal = cli([
      'config',
      'set',
      'audit.exclude',
      'acme-org/internal-skills',
    ]);
    expect(setAuditExcludeLocal.exitCode).toBe(1);
    expect(setAuditExcludeLocal.stderr).toContain('SKILLS_CONFIG_KEY_GLOBAL_ONLY');

    const setAuditExclude = cli([
      'config',
      'set',
      '-g',
      'audit.exclude',
      'acme-org/internal-skills',
    ]);
    expect(setAuditExclude.exitCode).toBe(0);

    // Top-level exclude is allowed in both local and global config
    const setExcludeGlobal = cli(['config', 'set', '-g', 'exclude', 'global-skip']);
    expect(setExcludeGlobal.exitCode).toBe(0);
    const setExcludeLocal = cli(['config', 'set', 'exclude', 'legacy-*', 'draft-skill']);
    expect(setExcludeLocal.exitCode).toBe(0);

    const getExclude = cli(['config', 'get', 'exclude']);
    expect(getExclude.exitCode).toBe(0);
    expect(getExclude.stdout.trim().split('\n')).toEqual(['legacy-*', 'draft-skill']);

    const getMode = cli(['config', 'get', 'mode']);
    expect(getMode.exitCode).toBe(0);
    expect(getMode.stdout.trim()).toBe('copy');

    const listJson = cli(['config', 'list', '--json']);
    expect(listJson.exitCode).toBe(0);
    const parsed = JSON.parse(listJson.stdout);
    expect(parsed.effective.mode).toEqual({ value: 'copy', source: 'local' });
    expect(parsed.effective.scope).toEqual({ value: 'global', source: 'global' });
    expect(parsed.effective.exclude).toEqual({
      value: ['legacy-*', 'draft-skill'],
      source: 'local',
    });
    expect(parsed.effective['audit.exclude']).toEqual({
      value: ['acme-org/internal-skills'],
      source: 'global',
    });

    const validateOk = cli(['config', 'validate']);
    expect(validateOk.exitCode).toBe(0);
    expect(validateOk.stdout).toContain('Valid');

    const unsetExclude = cli(['config', 'unset', 'exclude']);
    expect(unsetExclude.exitCode).toBe(0);
    expect(cli(['config', 'get', 'exclude']).stdout.trim()).toBe('global-skip');

    const unsetMode = cli(['config', 'unset', 'mode']);
    expect(unsetMode.exitCode).toBe(0);
    expect(cli(['config', 'get', 'mode']).stdout.trim()).toBe('auto');

    // Starter comments survived set & unset
    expect(readFileSync(join(projectDir, 'skills.config.yaml'), 'utf-8')).toContain(
      'yaml-language-server'
    );
  });

  it('fails `skills config validate` on warnings (unknown keys or global-only keys in local)', () => {
    writeFileSync(join(projectDir, 'skills.config.yaml'), 'scope: global\nunknownOption: true\n');
    const res = cli(['config', 'validate', '--local']);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain('SKILLS_CONFIG_LOCAL_KEY_IGNORED');
    expect(res.stderr).toContain('SKILLS_CONFIG_UNKNOWN_KEY');
  });

  it.each([
    ['explicit', ['custom.yaml']],
    ['local', ['project', 'skills.config.yaml']],
    ['global', ['home', '.config', 'skills', 'config.yaml']],
  ] as const)('skips malformed %s config with either opt-out', (layer, pathParts) => {
    const path = join(root, ...pathParts);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'mode: [\n');

    const args = ['list', '--json'];
    const env = layer === 'explicit' ? { SKILLS_CONFIG: path } : undefined;
    const normal = cli(args, env);
    expect(normal.exitCode).toBe(1);
    expect(normal.stderr).toContain('SKILLS_CONFIG_PARSE_ERROR');

    const envOptOut = cli(args, { ...env, SKILLS_NO_CONFIG: '1' });
    expect(envOptOut.exitCode).toBe(0);
    expect(envOptOut.stdout.trim()).toBe('[]');
    expect(envOptOut.stderr).toBe('');
    expect(cli([...args, '--no-config'], env)).toEqual(envOptOut);
  });

  it.each<[string, string[], Record<string, string>]>([
    ['--no-config', ['--no-config'], {}],
    ['SKILLS_NO_CONFIG=1', [], { SKILLS_NO_CONFIG: '1' }],
  ])(
    'skips explicit agent restrictions with %s and honors INSTALL_INTERNAL_SKILLS',
    (_, flags, optOutEnv) => {
      const path = join(root, 'custom.yaml');
      writeFileSync(path, 'agents:\n  include: [claude-code]\n');
      writeFileSync(
        join(skillSourceDir, 'skills', 'demo-skill', 'SKILL.md'),
        '---\nname: demo-skill\ndescription: Demo skill for config tests\nmetadata:\n  internal: true\n---\n'
      );

      const args = ['add', skillSourceDir, '-a', 'universal', '-y'];
      const env = { SKILLS_CONFIG: path, INSTALL_INTERNAL_SKILLS: '1' };
      const restricted = cli(args, env);
      expect(restricted.exitCode).toBe(1);
      expect(restricted.stderr + restricted.stdout).toContain('SKILLS_AGENT_NOT_ALLOWED');

      const installed = cli([...args, ...flags], { ...env, ...optOutEnv });
      expect(installed.exitCode).toBe(0);
      expect(existsSync(join(projectDir, '.agents', 'skills', 'demo-skill', 'SKILL.md'))).toBe(
        true
      );
    }
  );

  it('applies local config defaults to `skills add` and lets CLI flags override them', () => {
    mkdirSync(join(projectDir, '.claude'), { recursive: true });
    mkdirSync(join(projectDir, '.cursor'), { recursive: true });
    writeFileSync(
      join(projectDir, 'skills.config.yaml'),
      [
        'mode: copy',
        'lockfile: false',
        'agents:',
        '  include: [claude-code, cursor]',
        '  default: [claude-code]',
      ].join('\n')
    );

    // 1. Disallowed agent is rejected by config.agents.include
    const disallowed = cli(['add', skillSourceDir, '-a', 'windsurf', '-y']);
    expect(disallowed.exitCode).toBe(1);
    expect(disallowed.stderr + disallowed.stdout).toContain('SKILLS_AGENT_NOT_ALLOWED');

    // 2. Default agents + copy mode + lockfile: false apply automatically
    const installed = cli(['add', skillSourceDir, '-y']);
    expect(installed.exitCode).toBe(0);
    const claudeSkillPath = join(projectDir, '.claude', 'skills', 'demo-skill');
    expect(existsSync(join(claudeSkillPath, 'SKILL.md'))).toBe(true);
    expect(lstatSync(claudeSkillPath).isSymbolicLink()).toBe(false);
    expect(existsSync(join(projectDir, 'skills-lock.json'))).toBe(false);

    // 3. --no-config bypasses skills.config.yaml so lockfile is written
    const noConfig = cli(['add', skillSourceDir, '-a', 'claude-code', '-y', '--no-config']);
    expect(noConfig.exitCode).toBe(0);
    expect(existsSync(join(projectDir, 'skills-lock.json'))).toBe(true);
  });

  it('applies global scope: global to `skills add` and `skills list`, overridden by -p', () => {
    mkdirSync(join(homeDir, '.config', 'skills'), { recursive: true });
    mkdirSync(join(homeDir, '.claude'), { recursive: true });
    writeFileSync(
      join(homeDir, '.config', 'skills', 'config.yaml'),
      'scope: global\nagents:\n  default: [claude-code]\n'
    );

    const addGlobal = cli(['add', skillSourceDir, '-y']);
    expect(addGlobal.exitCode).toBe(0);
    expect(existsSync(join(homeDir, '.claude', 'skills', 'demo-skill', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(projectDir, '.claude', 'skills', 'demo-skill', 'SKILL.md'))).toBe(false);

    const listDefault = cli(['list', '--json']);
    expect(listDefault.exitCode).toBe(0);
    const listItems = JSON.parse(listDefault.stdout);
    expect(listItems.some((item: { name: string }) => item.name === 'demo-skill')).toBe(true);

    // Override back to project with -p
    const listProject = cli(['list', '-p', '--json']);
    expect(listProject.exitCode).toBe(0);
    expect(JSON.parse(listProject.stdout)).toEqual([]);
  });

  it('strips terminal escape sequences from non-JSON `config get` and `config list` while keeping `--json` lossless', () => {
    const ansiPattern = '\x1b[31mdanger-*\x1b[0m';
    const osc52Pattern = '\x1b]52;c;cHduZWQ=\x07draft-skill';
    writeFileSync(
      join(projectDir, 'skills.config.yaml'),
      [
        'exclude:',
        '  - "\\x1b[31mdanger-*\\x1b[0m"',
        '  - "\\x1b]52;c;cHduZWQ=\\x07draft-skill"',
      ].join('\n') + '\n'
    );

    const getEffective = cli(['config', 'get', 'exclude']);
    expect(getEffective.exitCode).toBe(0);
    expect(getEffective.stdout).not.toContain('\x1b');
    expect(getEffective.stdout).not.toContain('\x07');
    expect(getEffective.stdout).not.toContain('cHduZWQ=');
    expect(getEffective.stdout.trim().split('\n')).toEqual(['danger-*', 'draft-skill']);

    const getLocal = cli(['config', 'get', 'exclude', '--local']);
    expect(getLocal.exitCode).toBe(0);
    expect(getLocal.stdout).not.toContain('\x1b');
    expect(getLocal.stdout).not.toContain('\x07');
    expect(getLocal.stdout).not.toContain('cHduZWQ=');
    expect(getLocal.stdout.trim().split('\n')).toEqual(['danger-*', 'draft-skill']);

    const listEffective = cli(['config', 'list']);
    expect(listEffective.exitCode).toBe(0);
    expect(listEffective.stdout).not.toContain('\x1b[31m');
    expect(listEffective.stdout).not.toContain(']52;c;');
    expect(listEffective.stdout).not.toContain('\x07');
    expect(listEffective.stdout).not.toContain('cHduZWQ=');
    expect(listEffective.stdout).toContain('danger-*, draft-skill');

    const listLocal = cli(['config', 'list', '--local']);
    expect(listLocal.exitCode).toBe(0);
    expect(listLocal.stdout).not.toContain('\x1b[31m');
    expect(listLocal.stdout).not.toContain(']52;c;');
    expect(listLocal.stdout).not.toContain('\x07');
    expect(listLocal.stdout).not.toContain('cHduZWQ=');
    expect(listLocal.stdout).toContain('danger-*, draft-skill');

    const getJson = cli(['config', 'get', 'exclude', '--json']);
    expect(getJson.exitCode).toBe(0);
    expect(JSON.parse(getJson.stdout)).toEqual({
      key: 'exclude',
      value: [ansiPattern, osc52Pattern],
      source: 'local',
    });

    const getLocalJson = cli(['config', 'get', 'exclude', '--local', '--json']);
    expect(getLocalJson.exitCode).toBe(0);
    expect(JSON.parse(getLocalJson.stdout)).toEqual({
      key: 'exclude',
      value: [ansiPattern, osc52Pattern],
      source: 'local',
    });
  });

  it('supports set/get/unset for wellKnown.maxIndexSize in both local and global config and enforces 64MiB cap', () => {
    expect(cli(['config', 'get', 'wellKnown.maxIndexSize']).stdout.trim()).toBe('1MiB');

    const setGlobal = cli(['config', 'set', '-g', 'wellKnown.maxIndexSize', '4MiB']);
    expect(setGlobal.exitCode).toBe(0);
    expect(cli(['config', 'get', 'wellKnown.maxIndexSize']).stdout.trim()).toBe('4MiB');

    const setLocal = cli(['config', 'set', 'wellKnown.maxIndexSize', '8MiB']);
    expect(setLocal.exitCode).toBe(0);
    expect(cli(['config', 'get', 'wellKnown.maxIndexSize']).stdout.trim()).toBe('8MiB');

    const listJson = JSON.parse(cli(['config', 'list', '--json']).stdout);
    expect(listJson.effective['wellKnown.maxIndexSize']).toEqual({
      value: '8MiB',
      source: 'local',
    });

    const overCap = cli(['config', 'set', 'wellKnown.maxIndexSize', '65MiB']);
    expect(overCap.exitCode).toBe(1);
    expect(overCap.stderr).toContain('SKILLS_INVALID_OPTION_VALUE');

    const unsetLocal = cli(['config', 'unset', 'wellKnown.maxIndexSize']);
    expect(unsetLocal.exitCode).toBe(0);
    expect(cli(['config', 'get', 'wellKnown.maxIndexSize']).stdout.trim()).toBe('4MiB');
  });
});
