import { spawnSync } from 'child_process';
import { existsSync } from 'fs';
import * as cfg from '../config/index.ts';
import { diagnostics as d, formatError } from '../diagnostics.ts';
import { sanitizeMetadata } from '../skills/sanitize.ts';
import { BOLD, CYAN, DIM, pc, RESET, YELLOW } from '../ui/color.ts';
import { parseCliArgs, throwFirstError } from './args.ts';

const log = console.log;
const KEYS = cfg.CONFIG_KEY_PATHS.filter((k) => k !== 'audit');
const KEY_W = Math.max(...KEYS.map((k) => k.length));
const BADGES: Record<string, string> = {
  local: `${CYAN}local${RESET}`,
  global: pc.green('global'),
  env: `${YELLOW}env${RESET}`,
  file: `${CYAN}file${RESET}`,
};
const fmt = (v: unknown): string =>
  v === undefined
    ? `${DIM}(unset)${RESET}`
    : Array.isArray(v)
      ? v.length
        ? v.map((x) => sanitizeMetadata(String(x))).join(', ')
        : `${DIM}[]${RESET}`
      : sanitizeMetadata(typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v));
const canon = (s: 'local' | 'global', cwd: string) =>
  s === 'global' ? cfg.getGlobalConfigPath() : cfg.getLocalConfigPath(cwd);
const writePath = (s: 'local' | 'global', cwd: string) =>
  cfg.discoverConfigFile(canon(s, cwd))?.path ?? canon(s, cwd);
const j = (v: unknown, pretty = true) => log(JSON.stringify(v, null, pretty ? 2 : undefined));
const OPTS = {
  local: { type: 'boolean', short: 'l' },
  global: { type: 'boolean', short: 'g' },
  json: { type: 'boolean' },
  force: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

const validateScopes = async (scopes: Array<'local' | 'global'>, cwd: string, json?: true) => {
  const issues: Array<{ scope: string; path: string; code: string; message: string }> = [];
  const checked: string[] = [];
  for (const scope of scopes) {
    const disc = cfg.discoverConfigFile(canon(scope, cwd));
    if (!disc) continue;
    checked.push(disc.path);
    const push = (path: string, x: { code: string; message: string }) =>
      issues.push({ scope, path, code: x.code, message: x.message });
    if (disc.warning) push(disc.path, disc.warning);
    try {
      (await cfg.readConfigFile(disc.path, scope, cwd)).warnings.forEach((w) => push(disc.path, w));
    } catch (err) {
      if (d.is(err)) push(disc.path, err);
      else throw err;
    }
  }
  if (json) j({ valid: !issues.length, checked, issues });
  else if (!checked.length) log(`${DIM}No config files found to validate.${RESET}`);
  else if (!issues.length) log(`${pc.green('Valid')} (${checked.join(', ')})`);
  else issues.forEach((i) => console.error(`${YELLOW}${i.code}${RESET}: ${i.message}`));
  if (issues.length) process.exitCode = 1;
};

export async function runConfig(args: string[], cwd: string = process.cwd()): Promise<void> {
  const { values: v, positionals, errors } = parseCliArgs(args, OPTS);
  if (v.help) {
    const b = (s: string) => `${BOLD}${s}${RESET}`;
    const c = (s: string) => `${CYAN}${s}${RESET}`;
    const $ = `${DIM}$${RESET}`;
    return log(
      `\n${b('Usage:')} skills config [subcommand] [options]\n\n${b('Description:')}\n  View, edit, and validate skills CLI YAML configuration.\n  Write commands target local (${c('./skills.config.yaml')}) by default; pass ${c('-g, --global')}\n  to target global config (${c('~/.config/skills/config.yaml')}), mirroring ${c('git config')}.\n\n${b('Subcommands:')}\n  list (default)            Show effective merged config with source origin\n  get <key>                 Print a single config value (dot-notation, e.g. agents.default)\n  set <key> <value...>      Set a config key (preserves YAML comments)\n  unset <key>               Remove a config key (preserves YAML comments)\n  edit                      Open config in $VISUAL / $EDITOR and validate on close\n  path                      Print resolved config file path(s)\n  init                      Create a commented starter config file\n  validate                  Validate config file(s) strictly (exits 1 on any warning or error)\n\n${b('Options:')}\n  -l, --local               Target local project config (./skills.config.yaml)\n  -g, --global              Target global user config (~/.config/skills/config.yaml)\n  --json                    Output as JSON (for list / get / path / validate)\n  --force                   Overwrite existing file (for init)\n  -h, --help                Show this help message\n\n${b('Keys:')}\n  scope                     'project' | 'global' (global only)\n  telemetry                 true | false (global only)\n  mode                      'auto' | 'symlink' | 'copy'\n  lockfile                  true | false\n  gitignore                 'auto' | 'always' | false (true aliases 'auto')\n  audit                     true | false (global only)\n  audit.enabled             true | false (global only)\n  audit.exclude             <owner/repo | owner/repo@skill>... (global only)\n  fullDepth                 true | false\n  includeInternal           true | false\n  duplicates                'first' | 'error'\n  symlinks                  'follow' | 'reject'\n  agents.include            <agent>...\n  agents.exclude            <agent>...\n  agents.default            <agent>...\n\n${b('Examples:')}\n  ${$} skills config\n  ${$} skills config set mode copy\n  ${$} skills config set -g scope global\n  ${$} skills config set agents.default claude-code codex\n  ${$} skills config set audit.exclude acme-org/internal-skills\n  ${$} skills config get agents.default\n  ${$} skills config edit\n  ${$} skills config validate\n`
    );
  }
  throwFirstError(errors);
  const [sub, ...rest] = positionals;
  if (
    sub &&
    ![
      'list',
      'ls',
      'get',
      'set',
      'unset',
      'rm',
      'delete',
      'edit',
      'path',
      'init',
      'validate',
      'check',
    ].includes(sub)
  )
    throw d.SKILLS_INVALID_OPTION_VALUE({
      option: `config ${sub}`,
      expected: `one of: list, get, set, unset, edit, path, init, validate (or a valid key with get/set: ${cfg.CONFIG_KEY_PATHS.join(', ')})`,
    });
  if ((sub === 'get' || sub === 'unset' || sub === 'rm' || sub === 'delete') && !rest[0])
    throw d.SKILLS_OPTION_REQUIRES_VALUE({
      option: `config ${sub === 'get' ? 'get' : 'unset'}`,
      value: 'a key name',
    });
  if (sub === 'set' && !rest[0])
    throw d.SKILLS_OPTION_REQUIRES_VALUE({ option: 'config set', value: '<key> <value>' });
  if (sub === 'get') cfg.assertValidConfigKey(rest[0]!);
  if (v.local && v.global)
    throw d.SKILLS_INVALID_OPTION_VALUE({
      option: '--local / --global',
      expected: 'only one of --local or --global',
    });

  const scope: 'local' | 'global' = v.global ? 'global' : 'local';
  const scoped = Boolean(v.local || v.global);
  const cPath = canon(scope, cwd);
  const wPath = writePath(scope, cwd);
  const loadAll = () => cfg.loadConfigLayers({ cwd, ...(v.json && { onWarning: () => {} }) });
  const disc = scoped ? cfg.discoverConfigFile(cPath) : null;
  if (sub === 'validate' || sub === 'check')
    return validateScopes(scoped ? [scope] : ['local', 'global'], cwd, v.json);
  if (!sub || sub === 'list' || sub === 'ls') {
    if (scoped) {
      if (!disc)
        return v.json
          ? j({ scope, path: cPath, exists: false, config: {} })
          : log(`${DIM}No ${scope} config file found at ${cPath}${RESET}`);
      if (disc.warning && !v.json) console.warn(formatError(disc.warning));
      const parsed = await cfg.readConfigFile(disc.path, scope, cwd);
      if (v.json) return j({ scope, path: parsed.path, exists: true, config: parsed.config });
      parsed.warnings.forEach((w) => console.warn(formatError(w)));
      log(`${BOLD}${scope} config${RESET} ${DIM}(${parsed.path})${RESET}`);
      const rows = KEYS.map((k) => [k, cfg.getRawConfigValue(parsed.config, k)] as const).filter(
        ([, x]) => x !== undefined
      );
      return rows.length
        ? rows.forEach(([k, x]) => log(`  ${k.padEnd(KEY_W)}  ${fmt(x)}`))
        : log(`  ${DIM}(empty)${RESET}`);
    }
    const { sources, config, origins } = await loadAll();
    if (v.json)
      return j({
        sources,
        config,
        effective: Object.fromEntries(
          KEYS.map((k) => [
            k,
            { value: cfg.getEffectiveConfigValue(config, k), source: origins[k] ?? 'default' },
          ])
        ),
      });
    const srcs = (['file', 'local', 'global'] as const)
      .filter((k) => sources[k])
      .map((k) => `${k}: ${sources[k]}`);
    log(
      `${BOLD}Effective config${RESET} ${DIM}(${srcs.length ? srcs.join(', ') : 'defaults'})${RESET}`
    );
    return KEYS.forEach((k) =>
      log(
        `  ${k.padEnd(KEY_W)}  ${fmt(cfg.getEffectiveConfigValue(config, k))}  ${DIM}[${RESET}${BADGES[origins[k] ?? 'default'] ?? `${DIM}default${RESET}`}${DIM}]${RESET}`
      )
    );
  }
  if (sub === 'get') {
    const key = rest[0]!;
    if (scoped) {
      const val = disc
        ? cfg.getRawConfigValue((await cfg.readConfigFile(disc.path, scope, cwd)).config, key)
        : undefined;
      if (v.json)
        return j({ key, value: val ?? null, source: val !== undefined ? scope : null }, false);
      return val === undefined
        ? void (process.exitCode = 1)
        : log(
            Array.isArray(val)
              ? val.join('\n')
              : typeof val === 'object'
                ? JSON.stringify(val)
                : String(val)
          );
    }
    const { config, origins } = await loadAll();
    const val = cfg.getEffectiveConfigValue(config, key);
    if (v.json) return j({ key, value: val, source: origins[key] ?? 'default' }, false);
    return Array.isArray(val)
      ? val.forEach((x) => log(x))
      : log(typeof val === 'object' && val !== null ? JSON.stringify(val, null, 2) : String(val));
  }
  if (sub === 'path') {
    if (scoped) return v.json ? j({ path: wPath, exists: existsSync(wPath) }, false) : log(wPath);
    const [lo, gl] = [writePath('local', cwd), writePath('global', cwd)];
    if (v.json)
      return j({
        local: { path: lo, exists: existsSync(lo) },
        global: { path: gl, exists: existsSync(gl) },
      });
    return [
      ['local: ', lo],
      ['global:', gl],
    ].forEach(([l, p]) =>
      log(`${l} ${p} ${existsSync(p!) ? pc.green('(exists)') : `${DIM}(not created)${RESET}`}`)
    );
  }
  if (sub === 'set')
    return log(
      `${pc.green('Set')} ${BOLD}${rest[0]}${RESET} = ${fmt(await cfg.setConfigValue(wPath, rest[0]!, rest.slice(1), { scope }))} ${DIM}(${wPath})${RESET}`
    );
  if (sub === 'unset' || sub === 'rm' || sub === 'delete')
    return log(
      (await cfg.unsetConfigValue(wPath, rest[0]!, scope))
        ? `${pc.green('Unset')} ${BOLD}${rest[0]}${RESET} ${DIM}(${wPath})${RESET}`
        : `${DIM}${rest[0]} is not set in ${wPath}${RESET}`
    );
  if (sub === 'init')
    return (
      await cfg.initConfigFile(cPath, { scope, force: v.force }),
      log(`${pc.green('Created')} ${scope} config at ${CYAN}${cPath}${RESET}`)
    );
  if (!existsSync(wPath)) await cfg.initConfigFile(wPath, { scope });
  const [cmd, ...eArgs] = (
    process.env.VISUAL?.trim() ||
    process.env.EDITOR?.trim() ||
    (process.platform === 'win32' ? 'notepad' : 'vi')
  ).split(/\s+/);
  const res = spawnSync(cmd!, [...eArgs, wPath], { stdio: 'inherit' });
  if (res.error) throw res.error;
  return res.status ? void (process.exitCode = res.status) : validateScopes([scope], cwd);
}
